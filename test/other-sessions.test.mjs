/**
 * Unit tests for the other-session discovery and the generic prompt.
 *
 * The fake registry exposes the same surface the plugin uses: `list()` over
 * live Agents, each with `status`, `session.id`, and optional header depth.
 * The fake scope answers the `workspace/session-activity` waterfall, and one
 * case omits it to exercise the fallback.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildOtherSessionPrompt, collectOtherBusySessions } from '../lib/other-sessions.js';

/**
 * Build one fake live Agent.
 * @param options - Session id, status, delegation depth, and title.
 * @returns Fake agent.
 */
function agent({ id, status = 'idle', depth = 0, title = '' }) {
  return {
    id,
    status,
    session: {
      id,
      header: { delegationDepth: depth },
      projection: (name) => (name === 'title' ? { val: title } : undefined),
    },
  };
}

/**
 * Build a fake plugin scope.
 * @param options - Live agents and an optional activity map.
 * @returns Fake scope.
 */
function scope({ agents, activity, withWaterfall = true, titles = {} }) {
  const context = {
    get: (name) => {
      if (name === 'agents') return { list: () => agents };
      if (name === 'sessionTitle') {
        return { get: (session) => (titles[session.id] === undefined ? undefined : { title: titles[session.id] }) };
      }
      return undefined;
    },
  };
  if (withWaterfall) {
    context.waterfall = async (_event, request) => activity?.[request.sessionId] ?? [];
  }
  return context;
}

test('a running turn is discovered, an idle session is not', async () => {
  const ctx = scope({
    agents: [agent({ id: 'a', status: 'running' }), agent({ id: 'b' })],
    activity: { a: [{ kind: 'turn' }] },
    titles: { a: '迁移数据库' },
  });
  const found = await collectOtherBusySessions({ ctx, excludeSessionIds: ['me'] });
  assert.deepEqual(found.map((entry) => entry.sessionId), ['a']);
  assert.deepEqual(found[0].activity, ['turn']);
  assert.equal(found[0].title, '迁移数据库');
});

test('background jobs and subagents count as running work', async () => {
  const ctx = scope({
    agents: [agent({ id: 'a' }), agent({ id: 'b' })],
    activity: {
      a: [{ kind: 'job', items: [{ id: 'job-1' }] }],
      b: [{ kind: 'subagent', items: [{ id: 's-1' }] }, { kind: 'turn' }],
    },
  });
  const found = await collectOtherBusySessions({ ctx });
  assert.deepEqual(found.map((entry) => entry.sessionId), ['a', 'b']);
  assert.deepEqual(found[1].activity, ['subagent', 'turn']);
});

test('an active reminder alone is not interrupted work', async () => {
  // The Schedule provider reports `schedule` for every session that owns an
  // active reminder, at all times. Such a session continues on its own
  // schedule, so a reboot must not hand it a generic continuation.
  const ctx = scope({
    agents: [agent({ id: 'cron', status: 'idle' })],
    activity: { cron: [{ kind: 'schedule', items: [{ id: 'schedule-1' }] }] },
  });
  const found = await collectOtherBusySessions({ ctx });
  assert.deepEqual(found, []);
});

test('a reminder-driven session with a running turn is skipped by default', async () => {
  const ctx = scope({
    agents: [agent({ id: 'cron' })],
    activity: { cron: [{ kind: 'schedule', items: [{ id: 's-1' }] }, { kind: 'turn' }] },
  });
  assert.deepEqual(await collectOtherBusySessions({ ctx }), []);

  const opted = await collectOtherBusySessions({ ctx, resumeScheduledSessions: true });
  assert.deepEqual(opted.map((entry) => entry.sessionId), ['cron']);
  assert.deepEqual(opted[0].activity, ['turn']);
  assert.equal(opted[0].scheduled, true);
});

test('the caller, its target, and delegated children are excluded', async () => {
  const ctx = scope({
    agents: [
      agent({ id: 'me', status: 'running' }),
      agent({ id: 'target', status: 'running' }),
      agent({ id: 'child', status: 'running', depth: 2 }),
      agent({ id: 'other', status: 'running' }),
    ],
    activity: {},
  });
  const found = await collectOtherBusySessions({
    ctx,
    excludeSessionIds: ['me', 'target'],
  });
  assert.deepEqual(found.map((entry) => entry.sessionId), ['other']);
});

test('a session with only runtime subagent depth is excluded', async () => {
  const delegated = agent({ id: 'child', status: 'running' });
  delegated.options = { subagentDepth: 1 };
  const ctx = scope({ agents: [delegated], activity: {} });
  const found = await collectOtherBusySessions({ ctx });
  assert.equal(found.length, 0);
});

test('without the activity waterfall the Agent status is the fallback', async () => {
  const ctx = scope({
    agents: [agent({ id: 'a', status: 'running' }), agent({ id: 'b' })],
    withWaterfall: false,
  });
  const found = await collectOtherBusySessions({ ctx });
  assert.deepEqual(found.map((entry) => entry.sessionId), ['a']);
  assert.deepEqual(found[0].activity, ['turn']);
});

test('a rejecting waterfall falls back instead of failing', async () => {
  const ctx = {
    get: () => ({ list: () => [agent({ id: 'a', status: 'running' })] }),
    waterfall: async () => {
      throw new Error('no such event');
    },
  };
  const found = await collectOtherBusySessions({ ctx });
  assert.deepEqual(found.map((entry) => entry.sessionId), ['a']);
});

test('the result is capped', async () => {
  const ctx = scope({
    agents: ['a', 'b', 'c', 'd'].map((id) => agent({ id, status: 'running' })),
    activity: {},
  });
  const found = await collectOtherBusySessions({ ctx, limit: 2 });
  assert.equal(found.length, 2);
  const none = await collectOtherBusySessions({ ctx, limit: 0 });
  assert.equal(none.length, 0);
});

test('a composition without the agent registry is inert', async () => {
  const found = await collectOtherBusySessions({ ctx: { get: () => undefined } });
  assert.deepEqual(found, []);
});

test('the generic prompt points at history and forbids a second reboot', () => {
  const cold = buildOtherSessionPrompt({
    continuationId: 'abc',
    reason: '安装驱动',
    tool: 'system_cold_boot',
  });
  assert.match(cold, /冷启动后自动续跑 abc/);
  assert.match(cold, /system_cold_boot/);
  assert.match(cold, /Another chat/);
  assert.match(cold, /Resume the work that was in progress/);
  assert.match(cold, /Do not call system_cold_boot again/);
  assert.ok(!cold.includes('Continue the interrupted task from the conversation history.'));

  const warm = buildOtherSessionPrompt({ continuationId: 'def', reason: '更新内核' });
  assert.match(warm, /重启后自动续跑 def/);
  assert.match(warm, /system_reboot/);

  const custom = buildOtherSessionPrompt({ continuationId: 'x', reason: 'r', custom: '先跑一遍测试' });
  assert.match(custom, /Additional instructions:\n先跑一遍测试/);
});
