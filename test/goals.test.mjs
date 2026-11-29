/**
 * Goal carry-over tests.
 *
 * The fake goal service mirrors the real contract: `get(agent)` returns a live
 * view or undefined, and the activation flag is process-local (`disarmed`
 * after a restart) while the durable phase stays `active`.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildGoalPrompt, publicGoal, readActiveGoal } from '../lib/goals.js';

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

test('an active goal is carried over with its exact revision', () => {
  const goal = readActiveGoal(scope({ a: ACTIVE_VIEW }), agent('a'));
  assert.equal(goal.id, 'goal-1');
  assert.equal(goal.revision, 7);
  assert.equal(goal.objective, '把 NVLink 全部训练到 Gen4');
  assert.equal(goal.roundsStarted, 3);
  assert.equal(goal.maxGoalRounds, 256);
  // The restart disarmed it; that is exactly why the prompt must rearm it.
  assert.equal(goal.wasArmed, false);
});

test('paused, blocked, complete, and missing goals are ignored', () => {
  for (const phase of ['paused', 'blocked', 'complete']) {
    const goal = readActiveGoal(scope({ a: { ...ACTIVE_VIEW, phase } }), agent('a'));
    assert.equal(goal, null, `${phase} must not be resumed`);
  }
  assert.equal(readActiveGoal(scope({}), agent('a')), null);
});

test('a composition without the goal service is inert', () => {
  assert.equal(readActiveGoal({ get: () => undefined }, agent('a')), null);
  assert.equal(readActiveGoal({}, agent('a')), null);
  assert.equal(readActiveGoal(scope({}), undefined), null);
});

test('a throwing goal service does not break the reboot', () => {
  const ctx = {
    get: () => ({
      get: () => {
        throw new Error('not a live agent');
      },
    }),
  };
  assert.equal(readActiveGoal(ctx, agent('a')), null);
});

test('the prompt asks for get_goal then update_goal resume', () => {
  const goal = readActiveGoal(scope({ a: ACTIVE_VIEW }), agent('a'));
  const lines = buildGoalPrompt(goal, { tool: 'system_reboot' }).join('\n');
  assert.match(lines, /Goal continuation:/);
  assert.match(lines, /goal id goal-1, revision 7/);
  assert.match(lines, /3\/256 rounds used/);
  assert.match(lines, /`get_goal`/);
  assert.match(lines, /`update_goal`/);
  assert.match(lines, /action: "resume"/);
  assert.match(lines, /stop|wait for the user/);
});

test('the prompt names the other chat for a sibling session', () => {
  const goal = readActiveGoal(scope({ a: ACTIVE_VIEW }), agent('a'));
  const lines = buildGoalPrompt(goal, { tool: 'system_reboot', ownChat: false }).join('\n');
  assert.match(lines, /another chat restarted the machine/);
});

test('no goal produces no extra prompt lines', () => {
  assert.deepEqual(buildGoalPrompt(null), []);
  assert.deepEqual(buildGoalPrompt(undefined), []);
});

test('the public goal hides nothing secret and survives JSON', () => {
  const goal = readActiveGoal(scope({ a: ACTIVE_VIEW }), agent('a'));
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
