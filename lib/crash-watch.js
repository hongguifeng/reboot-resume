/**
 * Crash watch: notice that the previous DSH process died mid-turn and resume
 * those sessions on the next start.
 *
 * Detecting a crash after the fact is awkward because the session layer repairs
 * the log on load: an open turn is closed with a synthetic `turn/end`
 * (`reason: { kind: 'interrupted' }`), so "no open turn" no longer means "the
 * process exited cleanly". Instead this module keeps a small state file that
 * records which sessions were running inside the live process:
 *
 *   { pid, bootId, updatedAt, expectedExitAt, sessions: [...] }
 *
 * The file is written while turns run and removed during a normal plugin
 * dispose. On the next start:
 *
 *   - no file            -> the previous process shut down cleanly;
 *   - `expectedExitAt`   -> a reboot the plugin itself arranged (its own
 *                           continuation record owns those sessions);
 *   - pid still alive    -> another instance owns the file;
 *   - otherwise          -> the process disappeared without disposing, which is
 *                           a crash, a kill, or a shutdown timeout.
 *
 * Only the recorded sessions are resumed, so a crash while nothing was running
 * does nothing.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** State file schema version. */
const STATE_VERSION = 1;
/** How long an armed reboot keeps the state file from looking like a crash. */
const EXPECTED_EXIT_WINDOW_MS = 15 * 60 * 1000;

/**
 * Read the crash-watch state.
 * @param file - Absolute state path.
 * @returns The state, or null when absent or unreadable.
 */
export async function readWatchState(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
  let state;
  try {
    state = JSON.parse(text);
  } catch {
    return null;
  }
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return null;
  if (state.version !== STATE_VERSION) return null;
  return state;
}

/**
 * Write the crash-watch state atomically with owner-only permissions.
 * @param file - Absolute state path.
 * @param state - State fields to persist.
 */
export async function writeWatchState(file, state) {
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(
    temporary,
    `${JSON.stringify({ version: STATE_VERSION, ...state }, null, 2)}\n`,
    { mode: 0o600 },
  );
  await fs.rename(temporary, file);
}

/**
 * Remove the state file, treating absence as success.
 * @param file - Absolute state path.
 */
export async function clearWatchState(file) {
  try {
    await fs.unlink(file);
  } catch (error) {
    if (String(error?.code ?? '') !== 'ENOENT') throw error;
  }
}

/**
 * Report whether a pid is alive.
 *
 * A pid that cannot be signalled without actually sending one is alive; ESRCH
 * means it is gone. Permission errors mean the process exists but belongs to
 * somebody else, which still counts as alive.
 *
 * @param pid - Process id to probe.
 * @returns Whether the process exists.
 */
export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return String(error?.code ?? '') === 'EPERM';
  }
}

/**
 * Decide whether the previous process left work behind.
 * @param options - Recorded state, current identity, and the clock.
 * @returns Whether to recover, why, and which sessions to resume.
 */
export function planRecovery({
  state,
  currentPid,
  currentBootId,
  now = Date.now(),
  expectedExitWindowMs = EXPECTED_EXIT_WINDOW_MS,
}) {
  if (state === null || state === undefined) {
    return { recover: false, reason: 'no-state', sessions: [] };
  }
  const sessions = Array.isArray(state.sessions)
    ? state.sessions
      .map((entry) => (typeof entry === 'string' ? entry : entry?.sessionId))
      .filter((id) => typeof id === 'string' && id !== '')
    : [];

  if (sessions.length === 0) {
    return { recover: false, reason: 'nothing-running', sessions: [] };
  }

  const expectedExitAt = typeof state.expectedExitAt === 'string'
    ? Date.parse(state.expectedExitAt)
    : Number.NaN;
  if (Number.isFinite(expectedExitAt) && Math.abs(now - expectedExitAt) <= expectedExitWindowMs) {
    return { recover: false, reason: 'expected-exit', sessions: [] };
  }

  const sameInstance = state.pid === currentPid;
  if (sameInstance) {
    return { recover: false, reason: 'same-process', sessions: [] };
  }
  if (isProcessAlive(state.pid)) {
    return { recover: false, reason: 'previous-owner-alive', sessions: [] };
  }

  if (typeof state.bootId === 'string' && currentBootId !== null && state.bootId !== currentBootId) {
    // The machine rebooted while the process was running: the turns were cut by
    // the power cycle, which is still an unexpected exit from this queue's view.
    return { recover: true, reason: 'new-boot', sessions };
  }
  return { recover: true, reason: 'process-gone', sessions };
}

/**
 * Build the continuation prompt for a session whose turn a crash cut short.
 *
 * The wording mirrors the session layer's own repair note: the turn was closed
 * on restart and unfinished tool calls have unknown outcomes, so side effects
 * must be verified before anything is retried.
 *
 * @param options - Continuation id, session id, and optional extra instruction.
 * @returns Prompt text for the Schedule task.
 */
export function buildInterruptedPrompt({ continuationId, sessionId, custom = '' }) {
  const lines = [
    `[Automatic continuation after an unexpected exit / DSH 异常退出后续跑 ${continuationId}]`,
    `The previous DeepSeek Harness process exited before this turn finished (it was killed, crashed, or timed out `
      + `during shutdown), so the turn was closed when DSH restarted.`,
    `This is the session ${sessionId} resuming on its own; no user message has been sent since the interruption.`,
    'Continue the task that was in progress from this conversation history.',
    'Unfinished tool calls have unknown results. Before retrying anything that may have side effects (file writes, '
      + 'git push, system changes, deployments), verify the current external state first; retry read-only or '
      + 'idempotent operations directly.',
    'If the task was already finished, or nothing was in progress, reply with one short line and stop.',
  ];
  if (custom !== '') {
    lines.push('', 'Additional instructions:', custom);
  }
  return lines.join('\n');
}

/**
 * Build the Schedule title for an interrupted session.
 * @param sessionId - Session being resumed.
 * @returns A bounded title.
 */
export function buildInterruptedTitle(sessionId) {
  const suffix = String(sessionId).replace(/\s+/g, '');
  const title = `中断恢复：${suffix}`;
  return title.length <= 120 ? title : `${title.slice(0, 119)}…`;
}
