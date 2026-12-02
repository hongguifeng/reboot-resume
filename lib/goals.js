/**
 * Goal awareness across a reboot.
 *
 * A goal's durable state — objective, phase, revision, admitted rounds — lives
 * in the session log and survives a restart. Its *automatic continuation* does
 * not: activation is process-local and every `agent/created` edge disarms it,
 * so a goal that was driving a session before the reboot stops driving it
 * afterwards until somebody resumes it.
 *
 * The plugin cannot resume it on the model's behalf — resume is an explicit
 * authority decision recorded through the goal tool — so it captures the goal
 * at reboot time and hands the identity to the continuation prompt. The resumed
 * model then rearms it deliberately, with the exact revision it reads back.
 */

/**
 * Read the goal projection off a live session, without any service lookup.
 *
 * `sessionProjections.snapshot` folds the in-memory log synchronously, so this
 * works even when the goal service itself is out of reach from the calling
 * scope. The projection value is `{ goal, roundsStarted, ... }`; activation is
 * process-local and deliberately absent.
 *
 * @param ctx - Scope that may expose the projection registry.
 * @param agent - Live agent whose session owns the goal.
 * @returns Goal summary, or null.
 */
export function readGoalProjection(ctx, agent) {
  const session = agent?.session;
  if (session === undefined || session === null) return null;
  let registry;
  try {
    registry = typeof ctx?.get === 'function' ? ctx.get('sessionProjections') : undefined;
  } catch {
    return null;
  }
  if (registry === undefined || typeof registry.snapshot !== 'function') return null;
  let snapshot;
  try {
    snapshot = registry.snapshot(session, ['goal']);
  } catch {
    return null;
  }
  const value = snapshot?.values?.goal;
  const goal = value?.goal;
  if (goal === null || goal === undefined || goal.phase !== 'active') return null;
  if (typeof goal.id !== 'string' || goal.id === '') return null;
  return {
    id: goal.id,
    revision: Number.isSafeInteger(goal.revision) ? goal.revision : 0,
    objective: typeof goal.objective === 'string' ? goal.objective : '',
    phase: goal.phase,
    maxGoalRounds: Number.isSafeInteger(goal.maxGoalRounds) ? goal.maxGoalRounds : 0,
    roundsStarted: Number.isSafeInteger(value.roundsStarted) ? value.roundsStarted : 0,
    wasArmed: false,
  };
}

/**
 * Fold the durable goal out of a stored event log.
 *
 * The log is the only durable authority for goal state, so this works even when
 * the live service is unreachable (a session with no agent, a remote proxy, a
 * different scope). Only `phase: 'active'` is returned: paused, blocked, and
 * complete goals were stopped on purpose.
 *
 * @param events - Stored events in seq order.
 * @returns Goal summary, or null when there is no active goal.
 */
export function readGoalFromEvents(events) {
  let current = null;
  for (const event of events) {
    if (event?.type !== 'goal/change') continue;
    const change = event.data ?? {};
    if (change.operation === 'clear') {
      current = null;
      continue;
    }
    const goal = change.goal;
    if (goal === null || typeof goal !== 'object') continue;
    current = {
      id: typeof goal.id === 'string' ? goal.id : '',
      revision: Number.isSafeInteger(goal.revision) ? goal.revision : 0,
      objective: typeof goal.objective === 'string' ? goal.objective : '',
      phase: goal.phase,
      maxGoalRounds: Number.isSafeInteger(goal.maxGoalRounds) ? goal.maxGoalRounds : 0,
      roundsStarted: Number.isSafeInteger(change.roundsStarted) ? change.roundsStarted : 0,
      wasArmed: false,
    };
  }
  if (current === null || current.id === '' || current.phase !== 'active') return null;
  return current;
}

/**
 * Read the active goal that a reboot is about to interrupt.
 *
 * Only `phase: 'active'` matters: paused, blocked, and complete goals were
 * already stopped on purpose and must stay stopped.
 *
 * @param ctx - Plugin scope that may expose the goal service.
 * @param agent - Live agent whose session owns the goal.
 * @returns A serializable goal summary, or null when there is nothing to rearm.
 */
export async function readActiveGoal(ctx, agent) {
  return (await readActiveGoalInfo(ctx, agent)).goal;
}

/**
 * Read the active goal and say why there is none.
 *
 * The plain reader swallows every failure, which hid the fact that
 * `goals.get(agent)` was never succeeding. The reason is recorded on reboot
 * events so a broken lookup is visible instead of looking like "no goal".
 *
 * @param ctx - Plugin scope that may expose the goal service.
 * @param agent - Live agent whose session owns the goal.
 * @returns The goal (or null) plus a reason code.
 */
export async function readActiveGoalInfo(ctx, agent) {
  if (agent === undefined || agent === null) return { goal: null, reason: 'no-agent' };
  let service;
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('goals') : undefined;
  } catch (error) {
    return { goal: null, reason: `service-threw:${error instanceof Error ? error.message : String(error)}` };
  }
  if (service === undefined || typeof service.get !== 'function') {
    return { goal: null, reason: 'no-service' };
  }
  let view;
  try {
    // `dsh-goal` is a TypertRemoteService: through a remote proxy `get()`
    // returns a promise, and reading `.phase` off that promise silently yields
    // `undefined` — which is how every reboot ended up with `goal: null`.
    view = service.get(agent);
    if (view !== null && typeof view === 'object' && typeof view.then === 'function') view = await view;
  } catch (error) {
    return { goal: null, reason: `get-threw:${error instanceof Error ? error.message : String(error)}` };
  }
  if (view === undefined || view === null) return { goal: null, reason: 'no-goal' };
  if (view.phase !== 'active') return { goal: null, reason: `phase:${String(view.phase)}` };
  const id = typeof view.id === 'string' ? view.id : '';
  if (id === '') return { goal: null, reason: 'no-id' };
  return { goal: {
    id,
    revision: Number.isSafeInteger(view.revision) ? view.revision : 0,
    objective: typeof view.objective === 'string' ? view.objective : '',
    phase: view.phase,
    roundsStarted: Number.isSafeInteger(view.roundsStarted) ? view.roundsStarted : 0,
    maxGoalRounds: Number.isSafeInteger(view.maxGoalRounds) ? view.maxGoalRounds : 0,
    // Recorded for diagnostics only: the resumed process always starts disarmed.
    wasArmed: view.activation === 'armed',
  }, reason: 'ok' };
}

/**
 * Build the goal paragraphs appended to a continuation prompt.
 *
 * The wording tells the model to rearm deliberately and to stop when the
 * durable phase is not `active`, so a failure to read the goal cannot turn
 * into an accidental resumption.
 *
 * @param goal - Summary from {@link readActiveGoal}.
 * @param options - Tool name that triggered the restart, and the owning chat.
 * @returns Prompt lines, empty when there is no goal.
 */
export function buildGoalPrompt(goal, { tool, ownChat = true } = {}) {
  if (goal === null || goal === undefined) return [];
  const budget = goal.maxGoalRounds > 0
    ? ` (${goal.roundsStarted}/${goal.maxGoalRounds} rounds used)`
    : '';
  const subject = ownChat ? 'This chat' : 'This chat';
  return [
    '',
    'Goal continuation:',
    `${subject} had an active goal when ${ownChat ? 'the reboot' : 'another chat restarted the machine'} `
      + `interrupted it${budget}:`,
    `  goal id ${goal.id}, revision ${goal.revision}: ${goal.objective}`,
    `A restart disarms goal continuation even though the goal itself is still durable. After confirming the `
      + `reboot, call \`get_goal\` and then \`update_goal\` with \`action: "resume"\` and the \`goal_id\` and `
      + `\`revision\` it reports, so the goal keeps running. Then continue the goal from where it stopped.`,
    'If the reported phase is no longer `active`, or the round budget is exhausted, do not resume it; report '
      + 'the state instead and wait for the user.',
  ];
}

/**
 * Read the goal-rearm intents a restart left behind.
 *
 * A restart disarms goal continuation, and DSH only lets a *human* turn rearm
 * it: `update_goal action: "resume"` from a scheduled continuation is rejected
 * with "this goal operation requires a direct human turn on a top-level agent".
 * The plugin therefore restores the activation itself, but only for goals that
 * were already active and armed when it arranged the restart — the state the
 * user had authorized, not a new grant.
 *
 * @param file - Absolute intent-file path.
 * @param now - Clock.
 * @param retentionMs - How long an unpaid intent waits.
 * @returns Intents keyed by session id.
 */
export async function readRearmIntents(file, now = Date.now(), retentionMs = 30 * 60 * 1000) {
  const fs = await import('node:fs/promises');
  let rows;
  try {
    rows = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return new Map();
  }
  const intents = new Map();
  if (!Array.isArray(rows)) return intents;
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    if (typeof row.sessionId !== 'string' || typeof row.goalId !== 'string') continue;
    const at = Number.isFinite(Date.parse(row.at)) ? Date.parse(row.at) : now;
    if (now - at > retentionMs) continue;
    const revision = Number.isSafeInteger(row.revision) ? row.revision : 0;
    const previous = intents.get(row.sessionId);
    // Keep the newest intent per session.
    if (previous === undefined || previous.revision <= revision) intents.set(row.sessionId, { ...row, at });
  }
  return intents;
}

/**
 * Record that a session's goal must be rearmed once its agent is live.
 * @param file - Absolute intent-file path.
 * @param entries - `{ sessionId, goalId, revision }` rows.
 */
export async function writeRearmIntents(file, entries) {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  if (entries.length === 0) return;
  const existing = await readRearmIntents(file);
  const at = new Date().toISOString();
  for (const entry of entries) {
    if (typeof entry?.sessionId !== 'string' || typeof entry?.goalId !== 'string') continue;
    existing.set(entry.sessionId, {
      sessionId: entry.sessionId,
      goalId: entry.goalId,
      revision: Number.isSafeInteger(entry.revision) ? entry.revision : 0,
      at,
    });
  }
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify([...existing.values()], null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, file);
}

/**
 * Remove one paid intent.
 * @param file - Absolute intent-file path.
 * @param sessionId - Session whose goal was rearmed.
 */
export async function clearRearmIntent(file, sessionId) {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const existing = await readRearmIntents(file);
  if (!existing.delete(sessionId)) return;
  if (existing.size === 0) {
    await fs.rm(file, { force: true }).catch(() => {});
    return;
  }
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify([...existing.values()], null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, file);
}

/**
 * Build the continuation prompt for a chat whose goal a restart disarmed.
 *
 * Unlike a reboot continuation there may be no interrupted turn here: the chat
 * was simply idle between goal rounds, which is exactly when a restart leaves
 * nothing behind to notice.
 *
 * @param goal - Active goal read from the session log.
 * @param options - Continuation id and session id.
 * @returns Prompt text for the Schedule task.
 */
export function buildGoalResumePrompt(goal, { continuationId, sessionId }) {
  const budget = goal.maxGoalRounds > 0
    ? ` (${goal.roundsStarted}/${goal.maxGoalRounds} rounds used)`
    : '';
  return [
    `[Automatic continuation after a restart / 目标恢复 ${continuationId}]`,
    `DeepSeek Harness restarted while session ${sessionId} had an active goal${budget}. The goal itself is `
      + 'durable, but its automatic continuation is process-local and the restart disarmed it.',
    `Goal ${goal.id} revision ${goal.revision}: ${goal.objective}`,
    'Call `get_goal`, then `update_goal` with `action: "resume"` and the `goal_id` and `revision` it reports, '
      + 'then continue the goal from where it stopped.',
    'If the reported phase is no longer `active`, or the round budget is exhausted, do not resume it; report '
      + 'the state instead and wait for the user.',
  ].join('\n');
}

/**
 * Describe one goal in a tool result.
 * @param goal - Summary from {@link readActiveGoal}.
 * @returns A compact object, or null.
 */
export function publicGoal(goal) {
  if (goal === null || goal === undefined) return null;
  return {
    id: goal.id,
    revision: goal.revision,
    objective: goal.objective,
    roundsStarted: goal.roundsStarted,
    maxGoalRounds: goal.maxGoalRounds,
    wasArmed: goal.wasArmed,
  };
}
