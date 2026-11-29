/**
 * End-to-end control-flow tests for the cold-boot tool.
 *
 * The plugin is loaded with a fake Cordis context (tools, systemPrompt,
 * Schedule, approval) and a fake miIO plug, so the complete order of
 * operations is asserted without touching real hardware:
 *
 *   schedule continuation -> write pending record -> run restore command ->
 *   switch the plug off -> close the turn
 *
 * and, on any failure before the power cut, the durable parts are rolled back.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { apply } from '../index.js';
import { decryptPacket, encryptPacket, parsePacket, verifyChecksum } from '../lib/miio.js';

const TOKEN = '00112233445566778899aabbccddeeff';
const DEVICE_ID = 0x0badf00d;

/** @param value - Bytes. @returns MD5 digest. */
function md5(value) {
  return crypto.createHash('md5').update(value).digest();
}

/**
 * Start a fake Wi-Fi plug.
 * @param options - Token and initial relay state.
 * @returns Server handle.
 */
function startFakePlug({ token, power = 'on' }) {
  const state = { power, calls: [] };
  const server = dgram.createSocket('udp4');
  server.on('message', (message, remote) => {
    const header = parsePacket(message);
    if (header.magic === 0x2131 && header.body.length === 0) {
      const reply = Buffer.alloc(16);
      reply.writeUInt16BE(0x2131, 0);
      reply.writeUInt16BE(32, 2);
      reply.writeUInt32BE(0xffffffff, 4);
      reply.writeUInt32BE(DEVICE_ID, 8);
      reply.writeUInt32BE(Math.floor(Date.now() / 1000), 12);
      server.send(
        Buffer.concat([reply, md5(Buffer.concat([reply, Buffer.from(token, 'hex')]))]),
        remote.port,
        remote.address,
      );
      return;
    }
    if (!verifyChecksum(header, message, token)) return;
    const request = decryptPacket(header, token);
    state.calls.push(request);
    let result = [];
    if (request.method === 'get_prop') result = [state.power];
    else if (request.method === 'set_power') {
      state.power = request.params[0];
      result = ['ok'];
    } else if (request.method === 'miIO.info') result = { model: 'fake.plug', fw_ver: '1.0' };
    server.send(
      encryptPacket({ token, deviceId: DEVICE_ID, stamp: header.stamp, payload: { id: request.id, result } }),
      remote.port,
      remote.address,
    );
  });
  return new Promise((resolve) => {
    server.bind(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        state,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

/**
 * Build the fake Cordis context the plugin understands.
 * @returns Context handle exposing registered tools and created tasks.
 */
function createContext({ agents = [], activity = {}, goals = {}, withWaterfall = true } = {}) {
  const tools = new Map();
  const sections = new Map();
  const tasks = [];
  const context = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
      get: (name) => tools.get(name),
    },
    systemPrompt: {
      getSectionOrder: () => 600,
      section(definition) {
        sections.set(definition.name, definition);
      },
    },
    schedule: {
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
    },
    inject(_names, callback) {
      callback(context);
      return () => {};
    },
    effect(callback) {
      const dispose = callback();
      return () => dispose?.();
    },
    get(name) {
      if (name === 'approval') {
        return { request: async () => 'allowed-once' };
      }
      if (name === 'agents') {
        return {
          list: () => agents,
          get: (id) => agents.find((candidate) => candidate.id === id),
        };
      }
      if (name === 'goals') {
        return {
          get: (subject) => {
            const view = goals[subject?.session?.id ?? subject?.id];
            return view === undefined ? undefined : { ...view };
          },
        };
      }
      return undefined;
    },
  };
  if (withWaterfall) {
    context.waterfall = async (_event, request) => activity[request.sessionId] ?? [];
  }
  return { context, tools, tasks, sections };
}

/**
 * Run one test body with a fake plug and a temporary state directory.
 * @param callback - Receives the fake plug, state directory, and context handle.
 */
async function withRig(callback, options = {}) {
  const fake = await startFakePlug({ token: TOKEN });
  const pendingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'reboot-resume-cold-'));
  await fs.writeFile(
    path.join(pendingDir, 'plug.json'),
    `${JSON.stringify({
      version: 1,
      device: {
        host: `127.0.0.1:${fake.port}`,
        token: TOKEN,
        did: String(DEVICE_ID),
        name: 'fake',
        model: 'fake.plug',
      },
    }, null, 2)}\n`,
    { mode: 0o600 },
  );
  try {
    await callback({ fake, pendingDir, ...createContext(options) });
  } finally {
    await fake.close();
    await fs.rm(pendingDir, { recursive: true, force: true });
  }
}

/**
 * Load the plugin into a fake context with the given cold-boot block.
 * @param context - Fake Cordis context.
 * @param pendingDir - State directory.
 * @param coldBoot - Raw cold-boot configuration.
 * @returns Registered tools by name.
 */
function loadPlugin({ context, pendingDir, coldBoot, allowUnattended = true, reboot = false, extra = {} }) {
  const config = { toolOnly: true, pendingDir, allowUnattended, coldBoot, ...extra };
  if (reboot) {
    config.rebootCommand = ['/bin/true'];
    config.rebootDelaySeconds = 2;
    config.fallbackDelaySeconds = 30;
  }
  apply(context, config);
  return context.tools;
}

/**
 * Build one fake live Agent for the registry.
 * @param options - Session id and lifecycle status.
 * @returns Fake agent.
 */
function fakeAgent({ id, status = 'running' }) {
  return {
    id,
    status,
    session: { id, header: {}, projection: () => undefined },
  };
}

test('dry run reports readiness and leaves the plug on', async () => {
  await withRig(async ({ fake, pendingDir, context }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: {
      enabled: true,
      haltCommand: ['/bin/true'],
      restore: { mode: 'command', command: ['/bin/true'] },
      outageSeconds: 20,
    },
    });
    const tool = context.tools.get('system_cold_boot');
    assert.ok(tool !== undefined, 'the cold-boot tool must be registered');

    const result = await tool.execute({ reason: 'PCIe 重新枚举', dry_run: true }, { agent: { session: { id: 's-1' } } });
    assert.equal(result.ok, true);
    assert.equal(result.code, 'cold_boot_ready');
    assert.equal(fake.state.power, 'on');
    assert.equal(fake.state.calls.filter((call) => call.method === 'set_power').length, 0);
  });
});

test('cold boot schedules the continuation, arms restore, then cuts power', async () => {
  await withRig(async ({ fake, pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: {
      enabled: true,
      haltCommand: ['/bin/true'],
      restore: { mode: 'command', command: ['/bin/true'] },
      outageSeconds: 20,
    },
    });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute({ reason: '驱动需要真正断电' }, { agent: { session: { id: 's-1' } } });

    assert.equal(result.ok, true);
    assert.equal(result.code, 'cold_boot_started');
    // The local relay is untouched: the machine shuts down first and the
    // restore mechanism owns the power cycle.
    assert.equal(fake.state.power, 'on');
    assert.equal(tasks.length, 1);
    assert.match(tasks[0].title, /冷启动续跑/);
    assert.match(tasks[0].prompt, /system_cold_boot/);
    // grace 5 + cut 30 + outage 20 (from this test's config) + fallback 90
    assert.equal(tasks[0].timing.after_seconds, 5 + 30 + 20 + 90);

    const record = JSON.parse(await fs.readFile(path.join(pendingDir, 'pending.json'), 'utf8'));
    assert.equal(record.kind, 'cold-boot');
    assert.equal(record.restoreMode, 'command');
    assert.equal(record.powerCutDelaySeconds, 30);
    assert.equal(record.plug.tokenConfigured, true);
    assert.equal(record.plug.host, '127.0.0.1');
  });
});

test('a reboot arms a generic continuation for other busy chats', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      reboot: true,
      coldBoot: { enabled: false },
      extra: { resumeOtherSessions: true, maxOtherSessions: 5 },
    });
    const tool = context.tools.get('system_reboot');
    const result = await tool.execute({ reason: '换内核' }, { agent: { session: { id: 'me' } } });

    assert.equal(result.ok, true);
    assert.equal(result.code, 'reboot_scheduled');
    // One task for the caller, one for the other chat.
    assert.equal(tasks.length, 2);
    const other = tasks.find((task) => task.target.sessionId === 'other');
    assert.ok(other !== undefined, 'the other chat must get a task');
    assert.match(other.title, /其他会话/);
    assert.match(other.prompt, /Another chat restarted this computer/);
    assert.match(other.prompt, /Do not call system_reboot again/);
    assert.equal(other.timing.after_seconds, 2 + 30);

    const record = JSON.parse(await fs.readFile(path.join(pendingDir, 'pending.json'), 'utf8'));
    assert.equal(record.siblings.length, 1);
    assert.equal(record.siblings[0].sessionId, 'other');
    assert.equal(result.otherSessions[0].sessionId, 'other');
  }, {
    agents: [fakeAgent({ id: 'me' }), fakeAgent({ id: 'other' }), fakeAgent({ id: 'idle', status: 'idle' })],
    activity: { me: [{ kind: 'turn' }], other: [{ kind: 'job', items: [{ id: 'j1' }] }] },
  });
});

test('resumeOtherSessions: false keeps the reboot single-session', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      reboot: true,
      coldBoot: { enabled: false },
      extra: { resumeOtherSessions: false },
    });
    const tool = context.tools.get('system_reboot');
    const result = await tool.execute({ reason: '换内核' }, { agent: { session: { id: 'me' } } });

    assert.equal(result.ok, true);
    assert.equal(tasks.length, 1);
    const record = JSON.parse(await fs.readFile(path.join(pendingDir, 'pending.json'), 'utf8'));
    assert.deepEqual(record.siblings, []);
  }, {
    agents: [fakeAgent({ id: 'me' }), fakeAgent({ id: 'other' })],
    activity: { other: [{ kind: 'turn' }] },
  });
});

test('maxOtherSessions caps how many chats are resumed', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      reboot: true,
      coldBoot: { enabled: false },
      extra: { resumeOtherSessions: true, maxOtherSessions: 1 },
    });
    const tool = context.tools.get('system_reboot');
    await tool.execute({ reason: '换内核' }, { agent: { session: { id: 'me' } } });
    assert.equal(tasks.length, 2);
  }, {
    agents: ['me', 'a', 'b', 'c'].map((id) => fakeAgent({ id })),
    activity: { a: [{ kind: 'turn' }], b: [{ kind: 'turn' }], c: [{ kind: 'turn' }] },
  });
});

test('the dry run lists other chats without arming anything', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      reboot: true,
      coldBoot: { enabled: false },
      extra: { resumeOtherSessions: true },
    });
    const tool = context.tools.get('system_reboot');
    const result = await tool.execute(
      { reason: '换内核', dry_run: true },
      { agent: { session: { id: 'me' } } },
    );

    assert.equal(result.dryRun, true);
    assert.equal(result.otherSessions.length, 1);
    assert.equal(result.otherSessions[0].sessionId, 'other');
    assert.equal(tasks.length, 0);
    await assert.rejects(() => fs.access(path.join(pendingDir, 'pending.json')));
  }, {
    agents: [fakeAgent({ id: 'me' }), fakeAgent({ id: 'other' })],
    activity: { other: [{ kind: 'subagent', items: [{ id: 's1' }] }] },
  });
});

test('a cold boot arms the other chats too', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: {
        enabled: true,
        haltCommand: ['/bin/true'],
        restore: { mode: 'command', command: ['/bin/true'] },
        outageSeconds: 20,
      },
      extra: { resumeOtherSessions: true, maxOtherSessions: 5 },
    });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute({ reason: 'PCIe 重新枚举' }, { agent: { session: { id: 'me' } } });

    assert.equal(result.ok, true);
    assert.equal(tasks.length, 2);
    const other = tasks.find((task) => task.target.sessionId === 'other');
    assert.match(other.prompt, /Another chat cold-booted this computer/);
    assert.match(other.prompt, /冷启动后自动续跑/);
    // Cold boot: grace 5 + cut 30 + outage 20 + fallback 90.
    assert.equal(other.timing.after_seconds, 5 + 30 + 20 + 90);

    const record = JSON.parse(await fs.readFile(path.join(pendingDir, 'pending.json'), 'utf8'));
    assert.equal(record.siblings.length, 1);
    assert.equal(result.otherSessions.length, 1);
  }, {
    agents: [fakeAgent({ id: 'me' }), fakeAgent({ id: 'other' })],
    activity: { other: [{ kind: 'turn' }] },
  });
});

test('a failed cold boot rolls back the other chats as well', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: {
        enabled: true,
        haltCommand: ['/bin/true'],
        restore: { mode: 'command', command: ['/bin/false'] },
        outageSeconds: 20,
      },
      extra: { resumeOtherSessions: true },
    });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute({ reason: '失败回滚' }, { agent: { session: { id: 'me' } } });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'restore_failed');
    assert.equal(tasks.length, 0, 'every continuation must be deleted');
    await assert.rejects(() => fs.access(path.join(pendingDir, 'pending.json')));
  }, {
    agents: [fakeAgent({ id: 'me' }), fakeAgent({ id: 'other' })],
    activity: { other: [{ kind: 'turn' }] },
  });
});

/** Active goal view used by the goal tests. */
const ACTIVE_GOAL = {
  id: 'goal-1',
  revision: 4,
  objective: '把 A100 的 FP64 模式验证完',
  phase: 'active',
  roundsStarted: 2,
  maxGoalRounds: 256,
  activation: 'disarmed',
};

test('an active goal is carried into the caller continuation and the record', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      reboot: true,
      coldBoot: { enabled: false },
      extra: { resumeGoals: true },
    });
    const tool = context.tools.get('system_reboot');
    const result = await tool.execute({ reason: '切模式验证' }, { agent: { session: { id: 'me' } } });

    assert.equal(result.ok, true);
    assert.equal(result.goal.id, 'goal-1');
    assert.equal(result.goal.revision, 4);
    const main = tasks.find((task) => task.target.sessionId === 'me');
    assert.match(main.prompt, /Goal continuation:/);
    assert.match(main.prompt, /把 A100 的 FP64 模式验证完/);
    assert.match(main.prompt, /action: "resume"/);

    const record = JSON.parse(await fs.readFile(path.join(pendingDir, 'pending.json'), 'utf8'));
    assert.equal(record.goal.id, 'goal-1');
    assert.equal(record.goal.revision, 4);
  }, {
    agents: [fakeAgent({ id: 'me' }), fakeAgent({ id: 'other' })],
    activity: { other: [{ kind: 'turn' }] },
    goals: { me: ACTIVE_GOAL },
  });
});

test('a paused goal is not resumed', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({ context, pendingDir, reboot: true, coldBoot: { enabled: false } });
    const tool = context.tools.get('system_reboot');
    const result = await tool.execute({ reason: '切模式验证' }, { agent: { session: { id: 'me' } } });

    assert.equal(result.goal, null);
    const main = tasks.find((task) => task.target.sessionId === 'me');
    assert.ok(!main.prompt.includes('Goal continuation:'));
  }, {
    agents: [fakeAgent({ id: 'me' })],
    goals: { me: { ...ACTIVE_GOAL, phase: 'paused' } },
  });
});

test('resumeGoals: false leaves goals disarmed', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      reboot: true,
      coldBoot: { enabled: false },
      extra: { resumeGoals: false },
    });
    const tool = context.tools.get('system_reboot');
    const result = await tool.execute({ reason: '切模式验证' }, { agent: { session: { id: 'me' } } });

    assert.equal(result.goal, null);
    const main = tasks.find((task) => task.target.sessionId === 'me');
    assert.ok(!main.prompt.includes('Goal continuation:'));
  }, {
    agents: [fakeAgent({ id: 'me' })],
    goals: { me: ACTIVE_GOAL },
  });
});

test("a sibling's active goal is carried into its own prompt", async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: {
        enabled: true,
        haltCommand: ['/bin/true'],
        restore: { mode: 'command', command: ['/bin/true'] },
        outageSeconds: 20,
      },
      extra: { resumeOtherSessions: true },
    });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute({ reason: 'PCIe 重新枚举' }, { agent: { session: { id: 'me' } } });

    assert.equal(result.ok, true);
    const other = tasks.find((task) => task.target.sessionId === 'other');
    assert.match(other.prompt, /Goal continuation:/);
    assert.match(other.prompt, /another chat restarted the machine/);
    assert.match(other.prompt, /goal id goal-1, revision 4/);
    assert.equal(result.otherSessions.length, 1);

    const record = JSON.parse(await fs.readFile(path.join(pendingDir, 'pending.json'), 'utf8'));
    assert.equal(record.siblings[0].goal.id, 'goal-1');
  }, {
    agents: [fakeAgent({ id: 'me' }), fakeAgent({ id: 'other' })],
    activity: { other: [{ kind: 'turn' }] },
    goals: { other: { ...ACTIVE_GOAL, objective: '跑完 nvdriver 的迁移' } },
  });
});

test('per-call timings override the profile values', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: {
        enabled: true,
        haltCommand: ['/bin/true'],
        restore: { mode: 'command', command: ['/bin/true'] },
        shutdownGraceSeconds: 5,
        powerCutDelaySeconds: 30,
        outageSeconds: 20,
      },
    });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute(
      { reason: '自定义时序', shutdown_grace_seconds: 3, power_cut_delay_seconds: 45, outage_seconds: 60 },
      { agent: { session: { id: 's-1' } } },
    );

    assert.equal(result.ok, true);
    assert.equal(result.timings.shutdownGraceSeconds, 3);
    assert.equal(result.timings.powerCutDelaySeconds, 45);
    assert.equal(result.timings.outageSeconds, 60);
    // 3 + 45 + 60 + 90 fallback
    assert.equal(tasks[0].timing.after_seconds, 3 + 45 + 60 + 90);
    const record = JSON.parse(await fs.readFile(path.join(pendingDir, 'pending.json'), 'utf8'));
    assert.equal(record.powerCutDelaySeconds, 45);
    assert.equal(record.outageSeconds, 60);
  });
});

test('per-call timings are clamped to the safe ranges', async () => {
  await withRig(async ({ pendingDir, context }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: {
        enabled: true,
        haltCommand: ['/bin/true'],
        restore: { mode: 'command', command: ['/bin/true'] },
        outageSeconds: 30,
      },
    });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute(
      { reason: '越界时序', power_cut_delay_seconds: 1, outage_seconds: 5, shutdown_grace_seconds: 1 },
      { agent: { session: { id: 's-1' } } },
    );
    assert.equal(result.ok, true);
    assert.equal(result.timings.shutdownGraceSeconds, 2);
    assert.equal(result.timings.powerCutDelaySeconds, 10);
    assert.equal(result.timings.outageSeconds, 10);
  });
});

test('a non-integer timing is rejected before doing anything', async () => {
  await withRig(async ({ pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: { enabled: true, haltCommand: ['/bin/true'], restore: { mode: 'command', command: ['/bin/true'] } },
    });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute(
      { reason: '坏参数', outage_seconds: 'lots' },
      { agent: { session: { id: 's-1' } } },
    );
    assert.equal(result.ok, false);
    assert.equal(result.code, 'invalid_arguments');
    assert.equal(tasks.length, 0);
  });
});

test('a failed restore command aborts before the power cut and rolls back', async () => {
  await withRig(async ({ fake, pendingDir, context, tasks }) => {
    loadPlugin({
      context,
      pendingDir,
      coldBoot: {
      enabled: true,
      haltCommand: ['/bin/true'],
      restore: { mode: 'command', command: ['/bin/false'] },
      outageSeconds: 20,
    },
    });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute({ reason: '测试回滚' }, { agent: { session: { id: 's-1' } } });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'restore_failed');
    assert.equal(fake.state.power, 'on');
    assert.equal(tasks.length, 0);
    await assert.rejects(() => fs.access(path.join(pendingDir, 'pending.json')));
  });
});

test('cold boot is blocked when no restore path is configured', async () => {
  await withRig(async ({ fake, pendingDir, context }) => {
    loadPlugin({ context, pendingDir, coldBoot: { enabled: true, haltCommand: ['/bin/true'], outageSeconds: 20 } });
    const tool = context.tools.get('system_cold_boot');
    const result = await tool.execute({ reason: '没有恢复手段' }, { agent: { session: { id: 's-1' } } });

    assert.equal(result.ok, false);
    assert.equal(result.code, 'cold_boot_blocked');
    assert.equal(fake.state.power, 'on');
  });
});
