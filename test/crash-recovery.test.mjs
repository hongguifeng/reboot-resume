/**
 * Interrupted-turn recovery flow.
 *
 * The fake persistence exposes the same surface the plugin uses (`list` plus
 * `open(..., 'read')`), and the artifacts are real files so the modification
 * window filter is exercised for real.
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
 * Build a fake persistence service.
 * @param logs - Events per session id.
 * @param directory - Where to materialize the artifacts.
 * @returns Persistence service plus the artifact paths.
 */
async function fakePersistence(logs, directory) {
  const artifacts = new Map();
  const snapshots = [];
  const now = Date.now();
  for (const [sessionId, events] of Object.entries(logs)) {
    const file = path.join(directory, `${sessionId}.jsonl.zstd`);
    await fs.writeFile(file, 'x');
    await fs.utimes(file, new Date(now), new Date(now));
    artifacts.set(sessionId, file);
    snapshots.push({ header: { id: sessionId }, location: { kind: 'jsonl', path: file } });
  }
  return {
    snapshots,
    async list() {
      return snapshots;
    },
    async open(id, access) {
      assert.equal(access, 'read');
      return {
        async read() {
          return { events: logs[id] ?? [] };
        },
        async close() {},
      };
    },
  };
}

/**
 * Build a fake Schedule service.
 * @returns Schedule service plus its task array.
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
 * Build a fake profile scope.
 * @param options - Services to expose.
 * @returns Fake scope and the disposers registered by the plugin.
 */
function fakeScope({ schedule, persistence, agents = [] }) {
  const disposers = [];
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
      if (typeof dispose === 'function') disposers.push(dispose);
      return () => dispose?.();
    },
    on() {
      return () => {};
    },
    get(name) {
      if (name === 'agents') {
        return { list: () => agents, get: (id) => agents.find((entry) => entry.id === id) };
      }
      if (name === 'sessionPersistence') return persistence;
      return undefined;
    },
    waterfall: async () => [],
  };
  return { context, disposers };
}

/**
 * Create a state directory with a dead marker.
 * @param extra - Marker fields to replace.
 * @returns Directory path.
 */
async function makeDirectory(extra = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-interrupted-'));
  await fs.writeFile(
    path.join(directory, 'crash-watch.json'),
    `${JSON.stringify({
      version: 1,
      pid: DEAD_PID,
      bootId: 'previous-boot',
      at: new Date().toISOString(),
      ...extra,
    }, null, 2)}\n`,
  );
  return directory;
}

/**
 * Wait until a predicate holds.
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

/** An open-turn log. */
const OPEN_LOG = [
  { type: 'turn/start', seq: 5 },
  { type: 'step/start', seq: 6 },
  { type: 'tool/call', seq: 7 },
];
/** A log whose turn closed normally. */
const CLOSED_LOG = [
  { type: 'turn/start', seq: 5 },
  { type: 'step/start', seq: 6 },
  { type: 'step/end', seq: 7 },
  { type: 'turn/end', seq: 8, data: { reason: { kind: 'completed' } } },
];
/** A log the Harness already repaired after the crash. */
const REPAIRED_LOG = [
  { type: 'turn/start', seq: 5 },
  { type: 'step/start', seq: 6 },
  { type: 'tool/call', seq: 7 },
  { type: 'turn/end', seq: 8, data: { reason: { kind: 'interrupted' } } },
  { type: 'session/end-seed', seq: 9 },
];

test('a log left open by the previous process is resumed', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const persistence = await fakePersistence({ 's-open': OPEN_LOG, 's-closed': CLOSED_LOG }, directory);
  const { context } = fakeScope({ schedule: fakeSchedule(tasks), persistence });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    await waitFor(() => tasks.length === 1);

    assert.equal(tasks[0].target.sessionId, 's-open');
    assert.match(tasks[0].title, /中断恢复/);
    assert.match(tasks[0].prompt, /Unfinished tool calls have unknown results/);

    // The marker is taken over by this process.
    const marker = JSON.parse(await fs.readFile(path.join(directory, 'crash-watch.json'), 'utf8'));
    assert.equal(marker.pid, process.pid);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('a second interruption of the same session is resumed again', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const logs = { s: [...OPEN_LOG] };

  /**
   * Simulate one process start: fresh scope, fresh marker written by a dead pid.
   * @returns Disposers registered by this boot.
   */
  const boot = async () => {
    await fs.writeFile(
      path.join(directory, 'crash-watch.json'),
      `${JSON.stringify({ version: 1, pid: DEAD_PID, bootId: 'b', at: new Date().toISOString() })}\n`,
    );
    const persistence = await fakePersistence(logs, directory);
    const scope = fakeScope({ schedule: fakeSchedule(tasks), persistence });
    apply(scope.context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    return scope.disposers;
  };

  let disposers = await boot();
  try {
    await waitFor(() => tasks.length === 1);
    assert.equal(tasks[0].target.sessionId, 's');

    // The session resumes, runs, and is interrupted again: the log grows and
    // still ends inside an open turn.
    for (const dispose of disposers) dispose();
    logs.s.push({ type: 'turn/start', seq: 10 }, { type: 'step/start', seq: 11 }, { type: 'tool/call', seq: 12 });

    disposers = await boot();
    await waitFor(() => tasks.length === 2);
    assert.equal(tasks[1].target.sessionId, 's');
  } finally {
    for (const dispose of disposers) dispose();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('the same interrupted tail is not resumed twice', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const logs = { s: [...OPEN_LOG] };
  const boot = async () => {
    await fs.writeFile(
      path.join(directory, 'crash-watch.json'),
      `${JSON.stringify({ version: 1, pid: DEAD_PID, bootId: 'b', at: new Date().toISOString() })}\n`,
    );
    const persistence = await fakePersistence(logs, directory);
    const scope = fakeScope({ schedule: fakeSchedule(tasks), persistence });
    apply(scope.context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    return scope.disposers;
  };

  let disposers = await boot();
  try {
    await waitFor(() => tasks.length === 1);
    for (const dispose of disposers) dispose();
    // No new events: the log still shows the tail we already armed.
    disposers = await boot();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(tasks.length, 1);
  } finally {
    for (const dispose of disposers) dispose();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('an already-repaired interruption is still resumed', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const persistence = await fakePersistence({ repaired: REPAIRED_LOG }, directory);
  const { context } = fakeScope({ schedule: fakeSchedule(tasks), persistence });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    await waitFor(() => tasks.length === 1);
    assert.equal(tasks[0].target.sessionId, 'repaired');
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('a delivered continuation does not re-arm the repaired tail', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  // Delivering a continuation appends messages but no new turn boundary.
  const logs = { repaired: [...REPAIRED_LOG, { type: 'user/message', seq: 10 }] };
  const boot = async () => {
    await fs.writeFile(
      path.join(directory, 'crash-watch.json'),
      `${JSON.stringify({ version: 1, pid: DEAD_PID, bootId: 'b', at: new Date().toISOString() })}\n`,
    );
    const persistence = await fakePersistence(logs, directory);
    const scope = fakeScope({ schedule: fakeSchedule(tasks), persistence });
    apply(scope.context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    return scope.disposers;
  };

  let disposers = await boot();
  try {
    await waitFor(() => tasks.length === 1);
    for (const dispose of disposers) dispose();
    disposers = await boot();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(tasks.length, 1);
  } finally {
    for (const dispose of disposers) dispose();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('a closed log is not resumed', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const persistence = await fakePersistence({ 's-closed': CLOSED_LOG }, directory);
  const { context } = fakeScope({ schedule: fakeSchedule(tasks), persistence });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(tasks.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('sessions a reboot already covers are skipped', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const persistence = await fakePersistence({ covered: OPEN_LOG, other: OPEN_LOG }, directory);
  const { context } = fakeScope({ schedule: fakeSchedule(tasks), persistence });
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
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    await waitFor(() => tasks.length === 1);
    assert.equal(tasks[0].target.sessionId, 'other');
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('an armed reboot suppresses the scan', async () => {
  const directory = await makeDirectory({ expectedExitAt: new Date().toISOString() });
  const tasks = [];
  const persistence = await fakePersistence({ 's-open': OPEN_LOG }, directory);
  const { context } = fakeScope({ schedule: fakeSchedule(tasks), persistence });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(tasks.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('no marker means nothing is scanned', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-interrupted-'));
  const tasks = [];
  const persistence = await fakePersistence({ 's-open': OPEN_LOG }, directory);
  const { context } = fakeScope({ schedule: fakeSchedule(tasks), persistence });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(tasks.length, 0);
    const marker = JSON.parse(await fs.readFile(path.join(directory, 'crash-watch.json'), 'utf8'));
    assert.equal(marker.pid, process.pid);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('the switch disables the scan', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const persistence = await fakePersistence({ 's-open': OPEN_LOG }, directory);
  const { context } = fakeScope({ schedule: fakeSchedule(tasks), persistence });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: false });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(tasks.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('a dispose keeps the marker so a shutdown is still checked', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-interrupted-'));
  const tasks = [];
  const persistence = await fakePersistence({}, directory);
  const { context, disposers } = fakeScope({ schedule: fakeSchedule(tasks), persistence });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    await waitFor(async () => (await fs.readFile(path.join(directory, 'crash-watch.json'), 'utf8').catch(() => ''))
      .includes(String(process.pid)));
    for (const dispose of disposers) dispose();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const marker = JSON.parse(await fs.readFile(path.join(directory, 'crash-watch.json'), 'utf8'));
    assert.equal(marker.pid, process.pid);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('a beat preserves an armed expected exit', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-interrupted-'));
  const tasks = [];
  const persistence = await fakePersistence({}, directory);
  const { context, disposers } = fakeScope({ schedule: fakeSchedule(tasks), persistence });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    const file = path.join(directory, 'crash-watch.json');
    await waitFor(async () => (await fs.readFile(file, 'utf8').catch(() => '')).includes(String(process.pid)));
    const marker = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...marker, expectedExitAt: new Date().toISOString() }));
    for (const dispose of disposers) dispose();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.ok(typeof after.expectedExitAt === 'string');
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('a session that is already live is not treated as a leftover', async () => {
  const directory = await makeDirectory();
  const tasks = [];
  const persistence = await fakePersistence({ live: OPEN_LOG }, directory);
  const live = { id: 'live', status: 'running', session: { id: 'live' } };
  const { context } = fakeScope({ schedule: fakeSchedule(tasks), persistence, agents: [live] });

  try {
    apply(context, { pendingDir: directory, coldBoot: { enabled: false }, resumeInterruptedTurns: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(tasks.length, 0);
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
