/**
 * Startup recovery tests: after a real boot the hook must deliver the caller's
 * continuation and every other chat's continuation, then clear the record.
 *
 * `apply()` is called as the profile-level instance (not `toolOnly`), which is
 * where the startup hook lives. The boot id is faked by writing a record whose
 * `bootId` differs from `/proc/sys/kernel/random/boot_id`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { apply } from '../index.js';

/**
 * Build a fake Schedule that already holds the given tasks.
 * @param tasks - Task rows to expose.
 * @returns Schedule service plus its task array.
 */
function fakeSchedule(tasks) {
  return {
    tasks,
    async create(input, sessionId) {
      const entry = { id: `task-${tasks.length + 1}`, sessionId, ...input };
      tasks.push(entry);
      return entry;
    },
    async view({ id }) {
      return tasks.find((task) => task.id === id) ?? { code: 'schedule_not_found' };
    },
    async run() {
      return { code: 'ok' };
    },
    async edit({ id, action }) {
      if (action === 'delete') {
        const index = tasks.findIndex((task) => task.id === id);
        if (index >= 0) tasks.splice(index, 1);
      }
      return { code: 'ok' };
    },
  };
}

/**
 * Build the fake profile scope the startup hook runs in.
 * @param options - Schedule, agents, and activity.
 * @returns Fake scope.
 */
function fakeScope({ schedule, agents = [], activity = {} }) {
  const context = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    tools: { register: () => () => {}, get: () => undefined },
    systemPrompt: { getSectionOrder: () => 600, section() {} },
    schedule,
    inject(_names, callback) {
      callback(context);
      return () => {};
    },
    effect(callback) {
      const dispose = callback();
      return () => dispose?.();
    },
    get(name) {
      if (name === 'agents') return { list: () => agents };
      return undefined;
    },
    waterfall: async (_event, request) => activity[request.sessionId] ?? [],
  };
  return context;
}

/**
 * Wait until a predicate holds.
 * @param predicate - Checked every 10ms.
 * @param timeoutMs - Deadline.
 */
async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for the startup hook');
}

/**
 * Write a pending record with an old boot id.
 * @param directory - State directory.
 * @param record - Extra record fields.
 */
async function writePending(directory, record) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(directory, 'pending.json'), `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });
}

test('the startup hook delivers the caller and every other chat', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-startup-'));
  const tasks = [
    { id: 'main', sessionId: 'me', target: { kind: 'session', sessionId: 'me' }, status: 'active' },
    { id: 'sib-1', sessionId: 'other-1', target: { kind: 'session', sessionId: 'other-1' }, status: 'active' },
    { id: 'sib-2', sessionId: 'other-2', target: { kind: 'session', sessionId: 'other-2' }, status: 'active' },
  ];
  const schedule = fakeSchedule(tasks);
  const context = fakeScope({ schedule });
  await writePending(directory, {
    version: 1,
    continuationId: 'c-1',
    scheduleId: 'main',
    sessionId: 'me',
    bootId: 'a-boot-id-that-is-not-current',
    createdAt: new Date().toISOString(),
    reason: '换内核',
    siblings: [
      { scheduleId: 'sib-1', sessionId: 'other-1' },
      { scheduleId: 'sib-2', sessionId: 'other-2' },
    ],
  });

  try {
    apply(context, { pendingDir: directory, allowUnattended: true, coldBoot: { enabled: false } });
    await waitFor(async () => !(await fs.access(path.join(directory, 'pending.json')).then(() => true, () => false)));

    assert.equal(tasks.length, 0, 'every continuation task must be consumed');
    const events = (await fs.readFile(path.join(directory, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const outcomes = events.filter((event) => event.event === 'other-session-delivery');
    assert.equal(outcomes.length, 2);
    assert.deepEqual(outcomes.map((event) => event.sessionId), ['other-1', 'other-2']);
    assert.ok(outcomes.every((event) => event.outcome === 'delivered'));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a missing sibling task does not stop the others', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-startup-'));
  // The second sibling's task is gone; the first must still be delivered.
  const tasks = [
    { id: 'main', sessionId: 'me', target: { kind: 'session', sessionId: 'me' }, status: 'active' },
    { id: 'sib-1', sessionId: 'other-1', target: { kind: 'session', sessionId: 'other-1' }, status: 'active' },
  ];
  const schedule = fakeSchedule(tasks);
  const context = fakeScope({ schedule });
  await writePending(directory, {
    version: 1,
    continuationId: 'c-2',
    scheduleId: 'main',
    sessionId: 'me',
    bootId: 'a-boot-id-that-is-not-current',
    createdAt: new Date().toISOString(),
    reason: '换内核',
    siblings: [
      { scheduleId: 'sib-1', sessionId: 'other-1' },
      { scheduleId: 'sib-gone', sessionId: 'other-2' },
    ],
  });

  try {
    apply(context, { pendingDir: directory, allowUnattended: true, coldBoot: { enabled: false } });
    // A missing task is retried four times before it is reported.
    await waitFor(
      async () => !(await fs.access(path.join(directory, 'pending.json')).then(() => true, () => false)),
      20000,
    );

    const events = (await fs.readFile(path.join(directory, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const outcomes = new Map(
      events
        .filter((event) => event.event === 'other-session-delivery')
        .map((event) => [event.sessionId, event.outcome]),
    );
    assert.equal(outcomes.get('other-1'), 'delivered');
    assert.equal(outcomes.get('other-2'), 'schedule-not-found');
    const delivered = events.filter((event) => event.event === 'continuation-delivered');
    assert.ok(delivered.some((event) => event.scheduleId === 'main'));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('the same boot id leaves the record and the tasks alone', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-startup-'));
  const tasks = [
    { id: 'main', sessionId: 'me', target: { kind: 'session', sessionId: 'me' }, status: 'active' },
  ];
  const schedule = fakeSchedule(tasks);
  const context = fakeScope({ schedule });
  const bootId = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  await writePending(directory, {
    version: 1,
    continuationId: 'c-3',
    scheduleId: 'main',
    sessionId: 'me',
    bootId,
    createdAt: new Date().toISOString(),
    reason: '还没重启',
    siblings: [],
  });

  try {
    apply(context, { pendingDir: directory, allowUnattended: true, coldBoot: { enabled: false } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(tasks.length, 1, 'the task must survive');
    await fs.access(path.join(directory, 'pending.json'));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
