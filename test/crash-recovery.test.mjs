/**
 * Crash recovery flow: the profile-level instance must resume the sessions a
 * dead process left behind, skip the ones a reboot already covers, and then
 * take ownership of the record.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { apply } from '../index.js';

/** A pid that is very unlikely to exist. */
const DEAD_PID = 0x7ffffffe;

/**
 * Build a fake Schedule service.
 * @param tasks - Task rows the service exposes.
 * @returns Schedule service plus its array.
 */
function fakeSchedule(tasks) {
  return {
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
 * Build a fake profile scope with an event bus.
 * @param options - Schedule and live agents.
 * @returns Fake scope plus its listener map.
 */
function fakeScope({ schedule, agents = [] }) {
  const listeners = new Map();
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
    on(event, listener) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    get(name) {
      if (name === 'agents') {
        return { list: () => agents, get: (id) => agents.find((entry) => entry.id === id) };
      }
      return undefined;
    },
    waterfall: async () => [],
  };
  return { context, listeners };
}

/**
 * Create a temporary state directory.
 * @returns Directory path.
 */
async function makeDirectory() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-crash-'));
}

/**
 * Write the crash-watch record.
 * @param directory - State directory.
 * @param state - Record fields.
 */
async function writeWatch(directory, state) {
  await fs.writeFile(
    path.join(directory, 'crash-watch.json'),
    `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/**
 * Wait until a predicate is true.
 * @param predicate - Checked every 10ms.
 * @param timeoutMs - Deadline.
 */
async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

test('sessions left by a dead process are resumed', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const { context } = fakeScope({ schedule: fakeSchedule(tasks) });
  await writeWatch(directory, {
    pid: DEAD_PID,
    bootId: 'previous-boot',
    updatedAt: new Date().toISOString(),
    sessions: [{ sessionId: 's-1' }, { sessionId: 's-2' }],
  });

  try {
    apply(context, {
      pendingDir: directory,
      coldBoot: { enabled: false },
      resumeInterruptedTurns: true,
    });
    await waitFor(() => tasks.length === 2);

    assert.deepEqual(tasks.map((task) => task.target.sessionId), ['s-1', 's-2']);
    assert.match(tasks[0].title, /中断恢复/);
    assert.match(tasks[0].prompt, /Unfinished tool calls have unknown results/);
    assert.equal(tasks[0].timing.after_seconds, 15);
    assert.equal(tasks[1].timing.after_seconds, 20);

    // The record is taken over by this process, not deleted.
    await waitFor(async () => {
      const text = await fs.readFile(path.join(directory, 'crash-watch.json'), 'utf8').catch(() => '');
      return text.includes(String(process.pid));
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('sessions a reboot already covers are not resumed twice', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const { context } = fakeScope({ schedule: fakeSchedule(tasks) });
  await writeWatch(directory, {
    pid: DEAD_PID,
    bootId: 'previous-boot',
    updatedAt: new Date().toISOString(),
    sessions: [{ sessionId: 'covered' }, { sessionId: 'other' }],
  });
  const bootId = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  await fs.writeFile(
    path.join(directory, 'pending.json'),
    `${JSON.stringify({
      version: 1,
      continuationId: 'c-1',
      scheduleId: 'task-main',
      sessionId: 'covered',
      bootId,
      createdAt: new Date().toISOString(),
      reason: 'reboot',
      siblings: [],
    }, null, 2)}\n`,
  );

  try {
    apply(context, {
      pendingDir: directory,
      coldBoot: { enabled: false },
      resumeInterruptedTurns: true,
    });
    await waitFor(() => tasks.length === 1);
    assert.deepEqual(tasks.map((task) => task.target.sessionId), ['other']);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('an armed reboot suppresses crash recovery for the whole window', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const { context } = fakeScope({ schedule: fakeSchedule(tasks) });
  await writeWatch(directory, {
    pid: DEAD_PID,
    bootId: 'previous-boot',
    updatedAt: new Date().toISOString(),
    expectedExitAt: new Date().toISOString(),
    sessions: [{ sessionId: 's-1' }],
  });

  try {
    apply(context, {
      pendingDir: directory,
      coldBoot: { enabled: false },
      resumeInterruptedTurns: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(tasks.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('no record means nothing is resumed', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const { context } = fakeScope({ schedule: fakeSchedule(tasks) });

  try {
    apply(context, {
      pendingDir: directory,
      coldBoot: { enabled: false },
      resumeInterruptedTurns: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(tasks.length, 0);
    // The watch still takes ownership so a later crash is detectable.
    const text = await fs.readFile(path.join(directory, 'crash-watch.json'), 'utf8').catch(() => '');
    assert.match(text, new RegExp(`"pid": ${process.pid}`));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('the switch turns the whole feature off', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const { context } = fakeScope({ schedule: fakeSchedule(tasks) });
  await writeWatch(directory, {
    pid: DEAD_PID,
    bootId: 'previous-boot',
    updatedAt: new Date().toISOString(),
    sessions: [{ sessionId: 's-1' }],
  });

  try {
    apply(context, {
      pendingDir: directory,
      coldBoot: { enabled: false },
      resumeInterruptedTurns: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(tasks.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('a running agent is recorded and an idle one is dropped', async () => {
  const directory = await makeDirectory();
  const agent = { id: 'live', status: 'running', session: { id: 'live' } };
  const { context, listeners } = fakeScope({ schedule: fakeSchedule([]), agents: [agent] });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false } });
    await waitFor(async () => {
      const text = await fs.readFile(path.join(directory, 'crash-watch.json'), 'utf8').catch(() => '');
      return text.includes('"sessionId": "live"');
    });

    const listener = listeners.get('agent/status');
    assert.equal(typeof listener, 'function');
    listener({ agent, status: 'idle' });
    await waitFor(async () => {
      const text = await fs.readFile(path.join(directory, 'crash-watch.json'), 'utf8').catch(() => '');
      return text.includes('"sessions": []');
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
