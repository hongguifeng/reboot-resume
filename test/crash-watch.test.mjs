/**
 * Interrupted-turn detection tests.
 *
 * The detection rule is the Harness's own: a stored log whose last turn
 * boundary is `turn/start` is one that a dead process left open.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  alreadyHandled,
  buildInterruptedPrompt,
  buildInterruptedTitle,
  candidatesInWindow,
  hasOpenTurn,
  lastTurnBoundary,
  isProcessAlive,
  planScan,
  readHandled,
  readScanState,
  readStoredEvents,
  writeScanState,
  writeHandled,
  writeMarker,
  readMarker,
  clearMarker,
} from '../lib/crash-watch.js';

/** A pid that is very unlikely to exist. */
const DEAD_PID = 0x7ffffffe;

/**
 * Build a liveness marker.
 * @param overrides - Fields to replace.
 * @returns Marker object.
 */
function marker(overrides = {}) {
  return {
    version: 1,
    pid: DEAD_PID,
    bootId: 'old-boot',
    at: new Date().toISOString(),
    ...overrides,
  };
}

test('a dead owner is scanned; a live one is not', () => {
  const dead = planScan({ marker: marker(), currentPid: process.pid, currentBootId: 'old-boot' });
  assert.equal(dead.scan, true);
  assert.equal(dead.reason, 'process-gone');
  assert.ok(dead.since < Date.now() && dead.until > Date.now() - 1000);

  const same = planScan({ marker: marker({ pid: process.pid }), currentPid: process.pid, currentBootId: 'b' });
  assert.equal(same.reason, 'same-process');

  const alive = planScan({
    marker: marker({ pid: process.ppid, bootId: 'b' }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.equal(alive.reason, 'previous-owner-alive');
});

test('a recycled pid after a reboot does not hide the crash', () => {
  // The pid in the marker is alive again because the number was reused by an
  // unrelated process started during boot; the boot id proves it is not the
  // owner.
  const plan = planScan({
    marker: marker({ pid: process.ppid, bootId: 'previous-boot' }),
    currentPid: process.pid,
    currentBootId: 'this-boot',
  });
  assert.equal(plan.scan, true);
  assert.equal(plan.reason, 'new-boot');

  // Within the same boot the pid really does mean another live instance.
  const sameBoot = planScan({
    marker: marker({ pid: process.ppid, bootId: 'this-boot' }),
    currentPid: process.pid,
    currentBootId: 'this-boot',
  });
  assert.equal(sameBoot.scan, false);
  assert.equal(sameBoot.reason, 'previous-owner-alive');
});

test('a machine reboot is still an unexpected exit', () => {
  const plan = planScan({ marker: marker(), currentPid: process.pid, currentBootId: 'new-boot' });
  assert.equal(plan.scan, true);
  assert.equal(plan.reason, 'new-boot');
});

test('no anchor and an armed reboot both suppress the scan', () => {
  assert.equal(
    planScan({ marker: null, scanState: null, currentPid: process.pid, currentBootId: 'b' }).reason,
    'no-anchor',
  );
  const beat = new Date().toISOString();
  const expected = planScan({
    marker: marker({ at: beat, expectedExitAt: beat }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.equal(expected.scan, false);
  assert.equal(expected.reason, 'expected-exit');

  const stale = planScan({
    marker: marker({ at: beat, expectedExitAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.equal(stale.scan, true);
});

test('a missed scan is caught up from the previous scan anchor', () => {
  const now = Date.now();
  // No marker at all (removed, unreadable): the last completed scan still
  // anchors the window, so an interruption is not lost.
  const plan = planScan({
    marker: null,
    scanState: { version: 1, at: new Date(now - 60 * 1000).toISOString(), bootId: 'b' },
    currentPid: process.pid,
    currentBootId: 'b',
    now,
  });
  assert.equal(plan.scan, true);
  assert.equal(plan.reason, 'previous-scan');
  assert.ok(plan.since <= now - 60 * 1000);

  // The earlier of the two anchors wins, so an older interruption is included.
  const both = planScan({
    marker: { version: 1, pid: DEAD_PID, bootId: 'b', at: new Date(now - 5 * 60 * 1000).toISOString() },
    scanState: { version: 1, at: new Date(now - 60 * 1000).toISOString(), bootId: 'b' },
    currentPid: process.pid,
    currentBootId: 'b',
    now,
  });
  assert.ok(both.since <= now - 5 * 60 * 1000);
});

test('without any anchor nothing is scanned', () => {
  const plan = planScan({ marker: null, scanState: null, currentPid: process.pid, currentBootId: 'b' });
  assert.equal(plan.scan, false);
  assert.equal(plan.reason, 'no-anchor');
});

test('the scan state round-trips', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crash-scan-'));
  const file = path.join(directory, 'crash-watch-scan.json');
  try {
    assert.equal(await readScanState(file), null);
    await writeScanState(file, { at: new Date().toISOString(), bootId: 'b' });
    const read = await readScanState(file);
    assert.equal(read.bootId, 'b');
    assert.equal(read.version, 1);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a stale expected exit from an earlier reboot does not mask a crash', () => {
  // The bug seen in the field: an expected exit declared at 13:09, a new
  // process keeps beating until it crashes at 13:13. The old timestamp must not
  // make that later death look deliberate.
  const now = Date.now();
  const plan = planScan({
    marker: marker({
      at: new Date(now).toISOString(),
      expectedExitAt: new Date(now - 4 * 60 * 1000).toISOString(),
    }),
    currentPid: process.pid,
    currentBootId: 'old-boot',
  });
  assert.equal(plan.scan, true);
  assert.equal(plan.reason, 'process-gone');

  // An expected exit with no beat after it means the process died right after
  // arming the reboot, which is the case it describes.
  const armed = planScan({
    marker: marker({
      at: new Date(now - 30 * 1000).toISOString(),
      expectedExitAt: new Date(now - 20 * 1000).toISOString(),
    }),
    currentPid: process.pid,
    currentBootId: 'b',
  });
  assert.equal(armed.reason, 'expected-exit');
});

test('the open-turn rule matches turn/start without turn/end', () => {
  assert.equal(hasOpenTurn([]), false);
  assert.equal(hasOpenTurn([{ type: 'turn/start' }]), true);
  assert.equal(hasOpenTurn([{ type: 'turn/start' }, { type: 'turn/end' }]), false);
  assert.equal(
    hasOpenTurn([{ type: 'turn/start' }, { type: 'turn/end' }, { type: 'turn/start' }, { type: 'step/start' }]),
    true,
  );
  assert.equal(
    hasOpenTurn([{ type: 'turn/start' }, { type: 'step/start' }, { type: 'step/end' }, { type: 'turn/end' }]),
    false,
  );
});

test('a repaired interruption still counts, a normal end does not', () => {
  const open = lastTurnBoundary([{ type: 'turn/start', seq: 5 }, { type: 'step/start', seq: 6 }]);
  assert.equal(open.state, 'open');
  assert.equal(open.seq, 5);

  const repaired = lastTurnBoundary([
    { type: 'turn/start', seq: 5 },
    { type: 'turn/end', seq: 9, data: { reason: { kind: 'interrupted' } } },
    { type: 'session/end-seed', seq: 10 },
  ]);
  assert.equal(repaired.state, 'interrupted');
  assert.equal(repaired.seq, 9);

  const closed = lastTurnBoundary([
    { type: 'turn/start', seq: 5 },
    { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } },
  ]);
  assert.equal(closed.state, 'closed');

  // Only the last boundary matters: an older interrupted turn that was
  // followed by a normal one is history, not a pending crash.
  const followed = lastTurnBoundary([
    { type: 'turn/end', seq: 9, data: { reason: { kind: 'interrupted' } } },
    { type: 'turn/start', seq: 20 },
    { type: 'turn/end', seq: 30, data: { reason: { kind: 'completed' } } },
  ]);
  assert.equal(followed.state, 'closed');
  assert.equal(followed.seq, 30);
  assert.equal(lastTurnBoundary([]).state, 'closed');
});

test('candidates are filtered by artifact time and delegation', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crash-candidates-'));
  try {
    const fresh = path.join(directory, 'fresh.jsonl.zstd');
    const old = path.join(directory, 'old.jsonl.zstd');
    await fs.writeFile(fresh, 'x');
    await fs.writeFile(old, 'x');
    const now = Date.now();
    await fs.utimes(fresh, new Date(now), new Date(now));
    await fs.utimes(old, new Date(now - 10 * 60 * 1000), new Date(now - 10 * 60 * 1000));

    const snapshot = (id, file) => ({ header: { id }, location: { kind: 'jsonl', path: file } });
    const found = await candidatesInWindow({
      snapshots: [
        snapshot('fresh', fresh),
        snapshot('old', old),
        { header: { id: 'sub', origin: 'subagent' }, location: { kind: 'jsonl', path: fresh } },
        { header: { id: 'nested', delegationDepth: 1 }, location: { kind: 'jsonl', path: fresh } },
        { header: { id: 'nofile' } },
      ],
      since: now - 60 * 1000,
      until: now + 60 * 1000,
      limit: 5,
    });
    assert.deepEqual(found, ['fresh']);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('candidates are capped and newest first', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crash-candidates-'));
  try {
    const now = Date.now();
    const rows = [];
    for (const [index, id] of ['a', 'b', 'c'].entries()) {
      const file = path.join(directory, `${id}.jsonl.zstd`);
      await fs.writeFile(file, 'x');
      await fs.utimes(file, new Date(now - index * 1000), new Date(now - index * 1000));
      rows.push({ header: { id }, location: { kind: 'jsonl', path: file } });
    }
    const found = await candidatesInWindow({
      snapshots: rows,
      since: now - 60 * 1000,
      until: now + 60 * 1000,
      limit: 2,
    });
    assert.deepEqual(found, ['a', 'b']);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a read failure returns null instead of throwing', async () => {
  const persistence = {
    open: async () => ({
      read: async () => {
        throw new Error('corrupt tail');
      },
      close: async () => {},
    }),
  };
  const events = await readStoredEvents({ persistence, sessionId: 's', log: { warn() {} } });
  assert.equal(events, null);

  const ok = {
    open: async () => ({ read: async () => ({ events: [{ type: 'turn/start' }] }), close: async () => {} }),
  };
  assert.deepEqual(await readStoredEvents({ persistence: ok, sessionId: 's' }), [{ type: 'turn/start' }]);
});

test('the marker round-trips and clears', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crash-marker-'));
  const file = path.join(directory, 'crash-watch.json');
  try {
    assert.equal(await readMarker(file), null);
    await writeMarker(file, { pid: 42, bootId: 'b', at: new Date().toISOString() });
    const read = await readMarker(file);
    assert.equal(read.pid, 42);
    assert.equal(read.version, 1);
    await clearMarker(file);
    assert.equal(await readMarker(file), null);
    await clearMarker(file);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('handled records round-trip and expire', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'crash-handled-'));
  const file = path.join(directory, 'handled.json');
  try {
    await writeHandled(file, [{ sessionId: 'a', lastSeq: 10 }, { sessionId: 'b', lastSeq: 4 }]);
    const read = await readHandled(file);
    assert.equal(read.get('a').lastSeq, 10);
    assert.equal(read.get('b').lastSeq, 4);

    const stale = [{ sessionId: 'ancient', lastSeq: 1, at: new Date(Date.now() - 48 * 3600 * 1000).toISOString() }];
    await fs.writeFile(file, JSON.stringify(stale));
    assert.equal((await readHandled(file)).size, 0);

    await fs.writeFile(file, '{ not json');
    assert.equal((await readHandled(file)).size, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('dedupe is per interruption, not per session', () => {
  const handled = new Map([['s', { lastSeq: 10, at: Date.now() }]]);
  // The same interrupted tail: nothing was appended since we armed.
  assert.equal(alreadyHandled({ handled, sessionId: 's', lastSeq: 10 }), true);
  assert.equal(alreadyHandled({ handled, sessionId: 's', lastSeq: 8 }), true);
  // The log grew: the session ran again and was interrupted again.
  assert.equal(alreadyHandled({ handled, sessionId: 's', lastSeq: 11 }), false);
  // Unknown session.
  assert.equal(alreadyHandled({ handled, sessionId: 'other', lastSeq: 1 }), false);
});

test('an old handled entry is retried so a lost delivery cannot block forever', () => {
  const handled = new Map([['s', { lastSeq: 10, at: Date.now() - 2 * 3600 * 1000 }]]);
  assert.equal(alreadyHandled({ handled, sessionId: 's', lastSeq: 10 }), false);
});

test('isProcessAlive knows this process and rejects nonsense', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(DEAD_PID), false);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(1.5), false);
});

test('the prompt explains the unknown tool outcomes', () => {
  const prompt = buildInterruptedPrompt({ continuationId: 'c-1', sessionId: 's-1' });
  assert.match(prompt, /中断后续跑 c-1/);
  assert.match(prompt, /exited before this turn finished/);
  assert.match(prompt, /Unfinished tool calls have unknown results/);
  assert.match(prompt, /verify the current external state first/);

  const custom = buildInterruptedPrompt({ continuationId: 'c-2', sessionId: 's', custom: '先跑测试' });
  assert.match(custom, /Additional instructions:\n先跑测试/);
});

test('the title stays inside the Schedule limit', () => {
  assert.match(buildInterruptedTitle('session-1'), /中断恢复：session-1/);
  assert.ok(buildInterruptedTitle('x'.repeat(200)).length <= 120);
});
