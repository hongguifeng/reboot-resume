import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { apply } from '../index.js';
import { writeRearmIntents } from '../lib/goals.js';

test('a recorded intent rearms the goal once its agent is live', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rearm-flow-'));
  const calls = [];
  const agent = { id: 's-1', session: { id: 's-1' }, status: 'idle' };
  const context = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    tools: { register: () => () => {}, get: () => undefined },
    systemPrompt: { getSectionOrder: () => 600, section() {} },
    inject(_n, cb) { cb(context); return () => {}; },
    effect(cb) { const d = cb(); return () => d?.(); },
    on() { return () => {}; },
    get(name) {
      if (name === 'agents') return { list: () => [agent], get: (id) => (id === 's-1' ? agent : undefined) };
      if (name === 'goals') return { resume: (a, ref) => { calls.push({ id: a.id, ref }); return { id: ref.id, revision: ref.revision + 1, phase: 'active' }; } };
      if (name === 'sessionPersistence') return { list: async () => [], open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }) };
      if (name === 'schedule') return { create: async () => ({ id: 't' }), view: async () => ({ code: 'schedule_not_found' }), edit: async () => ({ code: 'ok' }), run: async () => ({ code: 'ok' }) };
      return undefined;
    },
    waterfall: async () => [],
  };
  await writeRearmIntents(path.join(directory, 'goal-rearm.json'), [{ sessionId: 's-1', goalId: 'goal-9', revision: 4 }]);
  apply(context, { pendingDir: directory, coldBoot: { enabled: false } });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && calls.length === 0) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(calls, [{ id: 's-1', ref: { id: 'goal-9', revision: 4 } }]);
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
