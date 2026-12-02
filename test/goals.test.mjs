/**
 * Goal carry-over tests.
 *
 * The fake goal service mirrors the real contract: `get(agent)` returns a live
 * view or undefined, and the activation flag is process-local (`disarmed`
 * after a restart) while the durable phase stays `active`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildGoalPrompt,
  buildGoalResumePrompt,
  publicGoal,
  readActiveGoal,
  clearRearmIntent,
  readGoalFromEvents,
  readGoalProjection,
  readRearmIntents,
  writeRearmIntents,
} from '../lib/goals.js';

/**
 * Build a fake live agent.
 * @param id - Session id.
 * @returns Fake agent.
 */
function agent(id) {
  return { id, session: { id } };
}

/**
 * Build a scope exposing a goal service.
 * @param views - Goal view per agent id.
 * @returns Fake scope.
 */
function scope(views) {
  return {
    get: (name) => {
      if (name !== 'goals') return undefined;
      return {
        get: (subject) => {
          const view = views[subject?.session?.id ?? subject?.id];
          return view === undefined ? undefined : { ...view };
        },
      };
    },
  };
}

const ACTIVE_VIEW = {
  id: 'goal-1',
  revision: 7,
  objective: '把 NVLink 全部训练到 Gen4',
  phase: 'active',
  roundsStarted: 3,
  maxGoalRounds: 256,
  activation: 'disarmed',
};

test('an active goal is carried over with its exact revision', async () => {
  const goal = await readActiveGoal(scope({ a: ACTIVE_VIEW }), agent('a'));
  assert.equal(goal.id, 'goal-1');
  assert.equal(goal.revision, 7);
  assert.equal(goal.objective, '把 NVLink 全部训练到 Gen4');
  assert.equal(goal.roundsStarted, 3);
  assert.equal(goal.maxGoalRounds, 256);
  // The restart disarmed it; that is exactly why the prompt must rearm it.
  assert.equal(goal.wasArmed, false);
});

test('paused, blocked, complete, and missing goals are ignored', async () => {
  for (const phase of ['paused', 'blocked', 'complete']) {
    const goal = await readActiveGoal(scope({ a: { ...ACTIVE_VIEW, phase } }), agent('a'));
    assert.equal(goal, null, `${phase} must not be resumed`);
  }
  assert.equal(await readActiveGoal(scope({}), agent('a')), null);
});

test('a composition without the goal service is inert', async () => {
  assert.equal(await readActiveGoal({ get: () => undefined }, agent('a')), null);
  assert.equal(await readActiveGoal({}, agent('a')), null);
  assert.equal(await readActiveGoal(scope({}), undefined), null);
});

test('a throwing goal service does not break the reboot', async () => {
  const ctx = {
    get: () => ({
      get: () => {
        throw new Error('not a live agent');
      },
    }),
  };
  assert.equal(await readActiveGoal(ctx, agent('a')), null);
});

test('the prompt asks for get_goal then update_goal resume', async () => {
  const goal = await readActiveGoal(scope({ a: ACTIVE_VIEW }), agent('a'));
  const lines = buildGoalPrompt(goal, { tool: 'system_reboot' }).join('\n');
  assert.match(lines, /Goal continuation:/);
  assert.match(lines, /goal id goal-1, revision 7/);
  assert.match(lines, /3\/256 rounds used/);
  assert.match(lines, /`get_goal`/);
  assert.match(lines, /`update_goal`/);
  assert.match(lines, /action: "resume"/);
  assert.match(lines, /stop|wait for the user/);
});

test('the prompt names the other chat for a sibling session', async () => {
  const goal = await readActiveGoal(scope({ a: ACTIVE_VIEW }), agent('a'));
  const lines = buildGoalPrompt(goal, { tool: 'system_reboot', ownChat: false }).join('\n');
  assert.match(lines, /another chat restarted the machine/);
});

test('no goal produces no extra prompt lines', async () => {
  assert.deepEqual(buildGoalPrompt(null), []);
  assert.deepEqual(buildGoalPrompt(undefined), []);
});

test('the public goal hides nothing secret and survives JSON', async () => {
  const goal = await readActiveGoal(scope({ a: ACTIVE_VIEW }), agent('a'));
  const pub = publicGoal(goal);
  assert.deepEqual(pub, {
    id: 'goal-1',
    revision: 7,
    objective: '把 NVLink 全部训练到 Gen4',
    roundsStarted: 3,
    maxGoalRounds: 256,
    wasArmed: false,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(pub)), pub);
  assert.equal(publicGoal(null), null);
});

test('the durable log fold tracks create, edit, block, resume, and clear', async () => {
  const change = (operation, goal, extra = {}) => ({
    type: 'goal/change',
    data: {
      kind: 'goal/change',
      version: 1,
      operation,
      ...goal === null ? {} : { goal },
      ...extra,
    },
  });
  const goal = (phase, revision) => ({
    id: 'goal-1',
    revision,
    objective: 'ship it',
    phase,
    maxGoalRounds: 256,
  });

  assert.equal(readGoalFromEvents([]), null);
  assert.equal(readGoalFromEvents([{ type: 'turn/start' }]), null);

  const created = [change('create', goal('active', 1), { roundsStarted: 2 })];
  const active = readGoalFromEvents(created);
  assert.equal(active.id, 'goal-1');
  assert.equal(active.revision, 1);
  assert.equal(active.roundsStarted, 2);
  assert.equal(active.objective, 'ship it');

  // Paused and blocked goals were stopped on purpose and must stay stopped.
  assert.equal(readGoalFromEvents([...created, change('pause', goal('paused', 2))]), null);
  assert.equal(readGoalFromEvents([...created, change('block', goal('blocked', 2))]), null);
  assert.equal(readGoalFromEvents([...created, change('complete', goal('complete', 2))]), null);

  // A later resume makes it active again.
  const resumed = [...created, change('pause', goal('paused', 2)), change('resume', goal('active', 3))];
  assert.equal(readGoalFromEvents(resumed).revision, 3);

  // A clear tombstone removes it.
  assert.equal(
    readGoalFromEvents([...resumed, change('clear', null, { cleared: { id: 'goal-1', revision: 4 } })]),
    null,
  );
});

test('a remote goal service that returns a promise is understood', async () => {
  // `dsh-goal` is a TypertRemoteService: through a proxy `get()` resolves
  // asynchronously, and reading `.phase` off the promise is what silently made
  // every reboot carry `goal: null`.
  const ctx = {
    get: () => ({
      get: async () => ({ ...ACTIVE_VIEW }),
    }),
  };
  const goal = await readActiveGoal(ctx, agent('a'));
  assert.equal(goal.id, ACTIVE_VIEW.id);
  assert.equal(goal.revision, ACTIVE_VIEW.revision);
});

test('an idle agent with an active goal still counts as busy', async () => {
  const { collectOtherBusySessions } = await import('../lib/other-sessions.js');
  const idleAgent = { id: 'idle', session: { id: 'idle' }, status: 'idle' };
  const plainAgent = { id: 'plain', session: { id: 'plain' }, status: 'idle' };
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [idleAgent, plainAgent] };
      if (name === 'goals') {
        return {
          get: (target) => (target.id === 'idle' ? { ...ACTIVE_VIEW } : undefined),
        };
      }
      return undefined;
    },
    waterfall: async () => [],
  };
  const found = await collectOtherBusySessions({ ctx, limit: 5 });
  assert.deepEqual(found.map((entry) => entry.sessionId), ['idle']);
  assert.deepEqual(found[0].activity, ['goal']);
  assert.equal(found[0].goal.id, ACTIVE_VIEW.id);
});

test('the goal-only continuation asks for an explicit rearm', async () => {
  const goal = { ...ACTIVE_VIEW, roundsStarted: 4, maxGoalRounds: 256 };
  const prompt = buildGoalResumePrompt(goal, { continuationId: 'c-9', sessionId: 's-9' });
  assert.match(prompt, /目标恢复 c-9/);
  assert.match(prompt, /active goal \(4\/256 rounds used\)/);
  assert.match(prompt, new RegExp(goal.id));
  assert.match(prompt, /`update_goal` with `action: "resume"`/);
  assert.match(prompt, /If the reported phase is no longer `active`/);
});

test('the projection is a fallback when the service is unreachable', async () => {
  const session = { id: 's' };
  const ctx = {
    get: (name) => {
      if (name === 'goals') return undefined;
      if (name === 'sessionProjections') {
        return {
          snapshot: (target, keys) => {
            assert.equal(target, session);
            assert.deepEqual(keys, ['goal']);
            return {
              asOfSeq: 7,
              values: {
                goal: {
                  goal: { id: 'goal-7', revision: 3, objective: 'finish the migration', phase: 'active', maxGoalRounds: 256 },
                  roundsStarted: 5,
                  createdAt: 1,
                  updatedAt: 2,
                },
              },
            };
          },
        };
      }
      return undefined;
    },
  };
  const goal = readGoalProjection(ctx, { session });
  assert.equal(goal.id, 'goal-7');
  assert.equal(goal.roundsStarted, 5);

  // A paused goal is not resumable.
  const paused = {
    get: () => ({
      snapshot: () => ({
        values: { goal: { goal: { id: 'g', revision: 1, objective: 'x', phase: 'paused', maxGoalRounds: 1 }, roundsStarted: 0 } },
      }),
    }),
  };
  assert.equal(readGoalProjection(paused, { session }), null);
  // A composition without the registry is inert.
  assert.equal(readGoalProjection({ get: () => undefined }, { session }), null);
  assert.equal(readGoalProjection({}, { session }), null);
  assert.equal(readGoalProjection(ctx, undefined), null);
});

test('rearm intents round-trip, expire, and clear one by one', async () => {
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-rearm-'));
  const file = path.join(directory, 'goal-rearm.json');
  try {
    await writeRearmIntents(file, [
      { sessionId: 's-1', goalId: 'goal-1', revision: 9 },
      { sessionId: 's-2', goalId: 'goal-2', revision: 3 },
    ]);
    const read = await readRearmIntents(file);
    assert.equal(read.size, 2);
    assert.equal(read.get('s-1').revision, 9);

    await clearRearmIntent(file, 's-1');
    const left = await readRearmIntents(file);
    assert.deepEqual([...left.keys()], ['s-2']);

    // Old intents are dropped rather than rearming a goal long after the fact.
    const stale = [{ sessionId: 's-3', goalId: 'goal-3', revision: 1, at: new Date(Date.now() - 3600 * 1000).toISOString() }];
    await fs.writeFile(file, JSON.stringify(stale));
    assert.equal((await readRearmIntents(file)).size, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
