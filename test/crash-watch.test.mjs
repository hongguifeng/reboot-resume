/**
 * Crash-watch unit tests: when the previous process's record counts as a crash,
 * and what the resumed prompt says.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildInterruptedPrompt,
  buildInterruptedTitle,
  isProcessAlive,
  planRecovery,
} from '../lib/crash-watch.js';

/** A pid that is very unlikely to exist. */
const DEAD_PID = 0x7ffffffe;

/**
 * Build a recorded state.
 * @param overrides - Fields to replace.
 * @returns State object.
 */
function state(overrides = {}) {
  return {
    version: 1,
    pid: DEAD_PID,
    bootId: 'old-boot',
    updatedAt: new Date().toISOString(),
    sessions: [{ sessionId: 's-1', since: new Date().toISOString() }],
    ...overrides,
  };
}

test('a dead owner with running sessions is a crash', () => {
  const plan = planRecovery({ state: state(), currentPid: process.pid, currentBootId: 'old-boot' });
  assert.equal(plan.recover, true);
  assert.equal(plan.reason, 'process-gone');
  assert.deepEqual(plan.sessions, ['s-1']);
});

test('a reboot of the machine still counts as an unexpected exit', () => {
  const plan = planRecovery({ state: state(), currentPid: process.pid, currentBootId: 'new-boot' });
  assert.equal(plan.recover, true);
  assert.equal(plan.reason, 'new-boot');
});

test('no record means the previous process shut down cleanly', () => {
  assert.deepEqual(planRecovery({ state: null, currentPid: process.pid, currentBootId: 'b' }), {
    recover: false,
    reason: 'no-state',
    sessions: [],
  });
});

test('a record without running sessions does nothing', () => {
  const plan = planRecovery({ state: state({ sessions: [] }), currentPid: process.pid, currentBootId: 'b' });
  assert.equal(plan.recover, false);
  assert.equal(plan.reason, 'nothing-running');
});

test('an armed reboot suppresses crash recovery', () => {
  const plan = planRecovery({
    state: state({ expectedExitAt: new Date().toISOString() }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.equal(plan.recover, false);
  assert.equal(plan.reason, 'expected-exit');
});

test('an old expected exit no longer suppresses recovery', () => {
  const plan = planRecovery({
    state: state({ expectedExitAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.equal(plan.recover, true);
});

test('a live owner means another instance is running', () => {
  const plan = planRecovery({
    state: state({ pid: process.pid }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.equal(plan.recover, false);
  assert.equal(plan.reason, 'same-process');

  const plan2 = planRecovery({
    state: state({ pid: process.ppid }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.equal(plan2.recover, false);
  assert.equal(plan2.reason, 'previous-owner-alive');
});

test('isProcessAlive knows this process and rejects nonsense', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(DEAD_PID), false);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(1.5), false);
});

test('sessions may be recorded as plain ids or rows', () => {
  const plan = planRecovery({
    state: state({ sessions: ['a', { sessionId: 'b', since: 'x' }, {}, null] }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.deepEqual(plan.sessions, ['a', 'b']);
});

test('the prompt explains the unknown tool outcomes', () => {
  const prompt = buildInterruptedPrompt({ continuationId: 'c-1', sessionId: 's-1' });
  assert.match(prompt, /DSH 异常退出后续跑 c-1/);
  assert.match(prompt, /exited before this turn finished/);
  assert.match(prompt, /Unfinished tool calls have unknown results/);
  assert.match(prompt, /verify the current external state first/);
  assert.match(prompt, /s-1/);

  const custom = buildInterruptedPrompt({ continuationId: 'c-2', sessionId: 's', custom: '先跑测试' });
  assert.match(custom, /Additional instructions:\n先跑测试/);
});

test('the title stays inside the Schedule limit', () => {
  const short = buildInterruptedTitle('session-1');
  assert.match(short, /中断恢复：session-1/);
  const long = buildInterruptedTitle('x'.repeat(200));
  assert.ok(long.length <= 120);
});
