/**
 * Discover the other chats that a reboot would interrupt.
 *
 * A reboot stops every turn in the process, but only the chat that asked for it
 * used to get a continuation. This module finds the sessions that still have
 * running work so the caller can arm a generic continuation for each of them.
 *
 * Busy means one of:
 *   - the session's Agent is inside a turn (waiting for an approval included);
 *   - it owns a running background job;
 *   - it has a running subagent.
 *
 * The `schedule` family is deliberately *not* busy evidence. The Schedule
 * plugin reports it for every session that owns an active reminder, which is a
 * standing property rather than work in progress; a reminder-driven session
 * already continues on its own schedule and does not need a generic
 * continuation. `resumeScheduledSessions: true` opts such sessions back in,
 * and then only when they also show real work.
 *
 * Only the plugin's own `turn` fallback is local; nothing here mutates state.
 */

import { readActiveGoal } from './goals.js';

/** Activity families that mean work is running right now. */
const WORK_KINDS = new Set(['turn', 'job', 'subagent']);

/**
 * Read the Session id of one live Agent.
 * @param agent - Live agent from the registry.
 * @returns Session id, or null when the agent has none.
 */
function sessionIdOf(agent) {
  const id = agent?.session?.id ?? agent?.id;
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * Report whether one Agent is a delegated child rather than a top-level chat.
 * @param agent - Live agent from the registry.
 * @returns Whether the agent runs as a delegated child.
 */
function isDelegated(agent) {
  const headerDepth = agent?.session?.header?.delegationDepth;
  if (Number.isSafeInteger(headerDepth) && headerDepth > 0) return true;
  const runtimeDepth = agent?.options?.subagentDepth;
  return Number.isSafeInteger(runtimeDepth) && runtimeDepth > 0;
}

/**
 * Ask the composed activity providers what still runs for one session.
 * @param ctx - Plugin scope that can dispatch the waterfall.
 * @param sessionId - Session to inspect.
 * @returns Activity entries, or null when the waterfall is unavailable.
 */
async function readActivity(ctx, sessionId) {
  if (typeof ctx?.waterfall !== 'function') return null;
  try {
    const activity = await ctx.waterfall(
      'workspace/session-activity',
      { sessionId },
      () => Promise.resolve([]),
    );
    return Array.isArray(activity) ? activity : null;
  } catch {
    // The event is declared by the Workspace package; without it the waterfall
    // cannot be dispatched, and the Agent status below is the only signal.
    return null;
  }
}

/**
 * Group activity entries into the family names the caller reports.
 * @param activity - Entries from the waterfall.
 * @returns Sorted unique family names.
 */
function activityKinds(activity) {
  const kinds = new Set();
  for (const entry of activity) {
    if (entry !== null && typeof entry === 'object' && typeof entry.kind === 'string' && entry.kind !== '') {
      kinds.add(entry.kind);
    }
  }
  return [...kinds].sort();
}

/**
 * Read the display title of a session when one is available.
 *
 * The title is cosmetic: it only names the armed Schedule task, so a
 * composition without the title service simply falls back to the session id.
 *
 * @param ctx - Plugin scope that may expose `sessionTitle`.
 * @param agent - Live agent from the registry.
 * @returns Title, or an empty string.
 */
function titleOf(ctx, agent) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined;
    if (typeof service?.get !== 'function' || agent?.session === undefined) return '';
    const snapshot = service.get(agent.session);
    return typeof snapshot?.title === 'string' ? snapshot.title.trim() : '';
  } catch {
    return '';
  }
}

/**
 * Collect the sessions whose running work the coming reboot would interrupt.
 *
 * The caller's own session and the optional continuation target are excluded,
 * because the caller already arms a continuation for those. Delegated child
 * sessions are excluded too: they belong to a parent turn and cannot be
 * resumed on their own.
 *
 * @param options - Log, scope, excluded ids, and a result cap.
 * @returns Up to `limit` busy sessions, each with its activity families.
 */
export async function collectOtherBusySessions({
  ctx,
  excludeSessionIds = [],
  limit = 5,
  resumeScheduledSessions = false,
  log,
}) {
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  const registry = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined;
  if (registry === undefined || typeof registry.list !== 'function') return [];

  const excluded = new Set(excludeSessionIds.filter((id) => typeof id === 'string' && id !== ''));
  const found = [];
  for (const agent of registry.list()) {
    const sessionId = sessionIdOf(agent);
    if (sessionId === null || excluded.has(sessionId)) continue;
    if (isDelegated(agent)) continue;

    const activity = await readActivity(ctx, sessionId);
    const kinds = activity === null ? [] : activityKinds(activity);
    const running = agent?.status === 'running';
    const working = kinds.filter((kind) => WORK_KINDS.has(kind));
    // A goal drives the session in rounds, so it is idle between them. A
    // restart disarms that continuation, and nothing else would restart it, so
    // an active goal is work in progress even when the agent is idle.
    const goal = await readActiveGoal(ctx, agent);
    if (working.length === 0 && !running && goal === null) continue;

    // An active reminder is a standing property of the session, not work in
    // progress; those sessions continue on their own schedule. A goal is
    // different: its continuation is process-local and a restart kills it.
    const scheduled = kinds.includes('schedule');
    if (scheduled && !resumeScheduledSessions && goal === null) continue;

    found.push({
      sessionId,
      title: titleOf(ctx, agent),
      activity: working.length > 0 ? working : goal === null ? ['turn'] : ['goal'],
      scheduled,
      running,
      goal,
      // Not serializable and never stored: the caller reads the goal from it.
      agent,
    });
    if (found.length >= limit) break;
  }
  return found;
}

/**
 * Build the generic continuation prompt used for a chat this reboot caught.
 *
 * It cannot name the task, so it points the resumed model at its own history
 * and tells it not to repeat the reboot.
 *
 * @param options - Continuation id, reboot reason, and optional extra text.
 * @returns Prompt text for the Schedule task.
 */
export function buildOtherSessionPrompt({
  continuationId,
  reason,
  tool = 'system_reboot',
  custom = '',
  goalLines = [],
}) {
  const cold = tool === 'system_cold_boot';
  const lines = [
    cold
      ? `[Automatic continuation after cold boot / 冷启动后自动续跑 ${continuationId}]`
      : `[Automatic continuation after reboot / 重启后自动续跑 ${continuationId}]`,
    cold
      ? 'Another chat cold-booted this computer through the system_cold_boot tool (mains power was cut and '
        + 'restored), which interrupted the work running in this chat as well.'
      : 'Another chat restarted this computer through the system_reboot tool, which interrupted the work running '
        + 'in this chat as well.',
    'DeepSeek Harness is running again.',
    `Reboot reason given by the other chat: ${reason}`,
    'Resume the work that was in progress in this chat before the restart, using this conversation history as the '
      + 'source of truth. If nothing was in progress, or it was already finished, reply with one short line and stop.',
    `Do not call ${tool} again because of this message.`,
  ];
  if (goalLines.length > 0) lines.push(...goalLines);
  if (custom !== '') {
    lines.push('', 'Additional instructions:', custom);
  }
  return lines.join('\n');
}
