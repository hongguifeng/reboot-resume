/**
 * Interrupted-turn recovery, following the Harness's own rule.
 *
 * The Harness closes an unterminated turn when it resumes a session
 * (`interruptedTurnClosers` in `@deepseek-ai/dsh-session` appends the missing
 * `step/end` and `turn/end`, which is what makes the client say "the DSH
 * process exited before this turn finished"). That repair is a pure function
 * over the persisted log, so this module applies the same predicate directly
 * to the stored events instead of inventing a second notion of "was running":
 *
 *   a log is interrupted when its last turn boundary is `turn/start`.
 *
 * Two things the log alone cannot answer, and how this module handles them:
 *
 *   - *Which sessions to read.* Reading every log is far too expensive (a
 *     session here can be 9 MB compressed). A tiny liveness marker records when
 *     the previous process was last alive, and only artifacts modified around
 *     that moment are considered.
 *   - *Whether the exit was deliberate.* The marker is removed on a clean
 *     dispose, and a reboot this plugin arranged writes `expectedExitAt`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** Marker schema version. */
const MARKER_VERSION = 1;
/**
 * How long after declaring an expected exit the process may still be alive.
 *
 * The reboot flows declare it a few seconds before the shutdown, so a beat that
 * lands much later means the process survived and the expectation is stale.
 * Treating a stale one as a crash is harmless: the reboot record already covers
 * its own sessions, and anything else interrupted by that shutdown should be
 * resumed anyway.
 */
const EXPECTED_EXIT_WINDOW_MS = 2 * 60 * 1000;
/** How far around the last liveness beat an artifact may have been written. */
const DEFAULT_SCAN_WINDOW_MS = 10 * 60 * 1000;

/**
 * Write a small file atomically and durably.
 *
 * These records must survive a power cut: the whole point of the marker is to
 * describe a machine that died, and a buffered write that never reached the
 * disk turns "crashed at 13:46" into "no evidence at all".
 *
 * @param file - Absolute target path.
 * @param text - Full contents.
 */
async function writeDurable(file, text) {
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = await fs.open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
}

/**
 * Read the liveness marker.
 * @param file - Absolute marker path.
 * @returns Marker fields, or null when absent or unreadable.
 */
export async function readMarker(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
  try {
    const marker = JSON.parse(text);
    if (marker === null || typeof marker !== 'object' || Array.isArray(marker)) return null;
    if (marker.version !== MARKER_VERSION) return null;
    return marker;
  } catch {
    return null;
  }
}

/**
 * Write the liveness marker.
 * @param file - Absolute marker path.
 * @param marker - Process identity and timestamp.
 */
export async function writeMarker(file, marker) {
  await writeDurable(file, `${JSON.stringify({ version: MARKER_VERSION, ...marker }, null, 2)}\n`);
}

/**
 * Remove the marker, treating absence as success.
 * @param file - Absolute marker path.
 */
export async function clearMarker(file) {
  try {
    await fs.unlink(file);
  } catch (error) {
    if (String(error?.code ?? '') !== 'ENOENT') throw error;
  }
}

/**
 * Report whether a pid is alive.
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
 * Read the last completed scan.
 * @param file - Absolute scan-state path.
 * @returns The record, or null when absent or unreadable.
 */
export async function readScanState(file) {
  try {
    const state = JSON.parse(await fs.readFile(file, 'utf8'));
    if (state === null || typeof state !== 'object' || Array.isArray(state)) return null;
    if (state.version !== MARKER_VERSION || typeof state.at !== 'string') return null;
    return state;
  } catch {
    return null;
  }
}

/**
 * Record that a scan completed, so a missed one is retried on the next start.
 * @param file - Absolute scan-state path.
 * @param state - Timestamp and boot identity.
 */
export async function writeScanState(file, state) {
  await writeDurable(file, `${JSON.stringify({ version: MARKER_VERSION, ...state }, null, 2)}\n`);
}

/**
 * Decide which stored logs to examine after a start.
 *
 * The window is anchored on the earliest trustworthy "the previous process was
 * still alive" fact — the last liveness beat, or the last completed scan. Using
 * both means a scan that never ran (early crash, skipped start) is caught up on
 * the next start instead of being lost.
 *
 * @param options - Marker, scan state, current identity, clock, and windows.
 * @returns Whether to scan, why, and the artifact modification window.
 */
export function planScan({
  marker,
  scanState = null,
  currentPid,
  currentBootId,
  now = Date.now(),
  scanWindowMs = DEFAULT_SCAN_WINDOW_MS,
  expectedExitWindowMs = EXPECTED_EXIT_WINDOW_MS,
}) {
  if (marker !== null && marker !== undefined && marker.pid === currentPid) {
    return { scan: false, reason: 'same-process', since: 0, until: 0 };
  }
  const bootChanged = marker !== null && marker !== undefined
    && typeof marker.bootId === 'string'
    && currentBootId !== null
    && marker.bootId !== currentBootId;
  // A pid only identifies the previous owner within one boot. After a reboot
  // the number is recycled almost immediately (the pid in a marker written
  // before the restart was observed alive during the next one), so the check
  // must be skipped when the boot identity changed.
  if (!bootChanged && marker !== null && marker !== undefined && isProcessAlive(marker.pid)) {
    return { scan: false, reason: 'previous-owner-alive', since: 0, until: 0 };
  }
  const beat = marker !== null && marker !== undefined && typeof marker.at === 'string'
    ? Date.parse(marker.at)
    : Number.NaN;
  // An expected exit only explains THIS death: it was declared while the
  // process was still alive, so the last beat must follow it closely. A stale
  // marker from an earlier reboot (beat much later, or no beat at all after it)
  // must not mask a real crash.
  const expectedExitAt = marker !== null && marker !== undefined && typeof marker.expectedExitAt === 'string'
    ? Date.parse(marker.expectedExitAt)
    : Number.NaN;
  if (Number.isFinite(expectedExitAt)
    && Number.isFinite(beat)
    && Math.abs(beat - expectedExitAt) <= expectedExitWindowMs) {
    return { scan: false, reason: 'expected-exit', since: 0, until: 0 };
  }
  const previousScan = scanState !== null && scanState !== undefined && typeof scanState.at === 'string'
    ? Date.parse(scanState.at)
    : Number.NaN;
  const anchors = [beat, previousScan].filter((value) => Number.isFinite(value));
  if (anchors.length === 0) {
    return { scan: false, reason: 'no-anchor', since: 0, until: 0 };
  }
  return {
    scan: true,
    reason: bootChanged ? 'new-boot' : (Number.isFinite(beat) ? 'process-gone' : 'previous-scan'),
    since: Math.min(...anchors) - scanWindowMs,
    until: now + 60 * 1000,
  };
}

/**
 * Apply the Harness's rule to a stored event list.
 *
 * The Harness closes an interrupted turn with a synthetic
 * `turn/end(reason: interrupted)` when it loads the session, so both forms mean
 * the same thing: the process died inside that turn.
 *
 *   `open`        no closer yet — the session has not been opened since;
 *   `interrupted` the closer was already appended by the repair;
 *   `closed`      the turn ended normally and there is nothing to resume.
 *
 * The returned `seq` is the boundary event itself, not the log tail: delivering
 * a continuation appends messages but no turn boundary, so this seq stays
 * stable while the resumed turn runs.
 *
 * @param events - Stored events in seq order.
 * @returns State and the seq of the boundary that produced it.
 */
export function lastTurnBoundary(events) {
  let state = 'closed';
  let seq = -1;
  for (const event of events) {
    if (event?.type === 'turn/start') {
      state = 'open';
      seq = Number.isSafeInteger(event.seq) ? event.seq : -1;
    } else if (event?.type === 'turn/end') {
      const reason = event?.data?.reason;
      state = reason !== null && typeof reason === 'object' && reason.kind === 'interrupted'
        ? 'interrupted'
        : 'closed';
      seq = Number.isSafeInteger(event.seq) ? event.seq : -1;
    }
  }
  return { state, seq };
}

/**
 * Whether the log ends inside a turn no closer closed yet.
 * @param events - Stored events in seq order.
 * @returns Whether the last boundary is a `turn/start`.
 */
export function hasOpenTurn(events) {
  return lastTurnBoundary(events).state === 'open';
}

/**
 * Filter stored sessions down to the artifacts written around the last beat.
 *
 * @param options - Stored snapshots, the window, and a stat function.
 * @returns Candidate session ids, newest artifact first.
 */
export async function candidatesInWindow({
  snapshots,
  since,
  until,
  limit,
  statFile = (file) => fs.stat(file).catch(() => null),
}) {
  const found = [];
  for (const snapshot of snapshots) {
    const artifact = snapshot?.location?.path;
    const sessionId = snapshot?.header?.id;
    if (typeof artifact !== 'string' || typeof sessionId !== 'string' || sessionId === '') continue;
    // A delegated child belongs to its parent's turn and cannot resume alone.
    if (snapshot.header?.origin === 'subagent') continue;
    if (Number.isSafeInteger(snapshot.header?.delegationDepth) && snapshot.header.delegationDepth > 0) continue;
    const info = await statFile(artifact);
    if (info === null) continue;
    if (info.mtimeMs < since || info.mtimeMs > until) continue;
    found.push({ sessionId, mtimeMs: info.mtimeMs });
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit).map((entry) => entry.sessionId);
}

/**
 * Read one stored log through the persistence seam.
 * @param options - Persistence service and session id.
 * @returns Stored events, or null when the log cannot be read.
 */
export async function readStoredEvents({ persistence, sessionId, log }) {
  let handle;
  try {
    handle = await persistence.open(sessionId, 'read');
    const read = await handle.read(0, undefined);
    return Array.isArray(read?.events) ? read.events : null;
  } catch (error) {
    log?.warn?.(`could not read ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    await handle?.close?.().catch(() => {});
  }
}

/**
 * Build the continuation prompt for a session whose turn was cut short.
 *
 * The wording mirrors the session layer's repair note: the turn was closed on
 * restart and unfinished tool calls have unknown outcomes, so side effects must
 * be verified before anything is retried.
 *
 * @param options - Continuation id, session id, and optional extra instruction.
 * @returns Prompt text for the Schedule task.
 */
export function buildInterruptedPrompt({ continuationId, sessionId, custom = '', goalLines = [] }) {
  const lines = [
    `[Automatic continuation after an interrupted turn / 中断后续跑 ${continuationId}]`,
    'The previous DeepSeek Harness process exited before this turn finished (it was killed, crashed, or timed out '
      + 'during shutdown), so the turn was closed when DSH restarted.',
    `Session ${sessionId} is resuming on its own; no user message has been sent since the interruption.`,
    'Continue the task that was in progress from this conversation history.',
    'Unfinished tool calls have unknown results. Before retrying anything that may have side effects (file writes, '
      + 'git push, system changes, deployments), verify the current external state first; retry read-only or '
      + 'idempotent operations directly.',
    'If the task was already finished, or nothing was in progress, reply with one short line and stop.',
  ];
  if (goalLines.length > 0) lines.push(...goalLines);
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
  const title = `中断恢复：${String(sessionId).replace(/\s+/g, '')}`;
  return title.length <= 120 ? title : `${title.slice(0, 119)}…`;
}

/**
 * Read the interruptions already resumed, keyed by session.
 *
 * An entry records the last event seq of the log at the moment the
 * continuation was armed, so a later scan can tell "the same interrupted tail"
 * from "a new interruption after the session ran again".
 *
 * @param file - Absolute handled-record path.
 * @param now - Clock.
 * @param retentionMs - How long an entry is kept.
 * @returns Map of session id to its newest record.
 */
export async function readHandled(file, now = Date.now(), retentionMs = 24 * 60 * 60 * 1000) {
  const handled = new Map();
  let rows;
  try {
    rows = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return handled;
  }
  if (!Array.isArray(rows)) return handled;
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    if (typeof row.sessionId !== 'string' || row.sessionId === '') continue;
    const at = Date.parse(row.at);
    if (!Number.isFinite(at) || now - at > retentionMs) continue;
    const lastSeq = Number.isSafeInteger(row.lastSeq) ? row.lastSeq : -1;
    const previous = handled.get(row.sessionId);
    if (previous === undefined || lastSeq > previous.lastSeq) {
      handled.set(row.sessionId, { lastSeq, at });
    }
  }
  return handled;
}

/**
 * Decide whether an interruption was already handled.
 *
 * The same interrupted tail (nothing appended since we armed) is skipped
 * unless the entry is old enough that the continuation clearly never ran. A log
 * that grew means the session ran again and was interrupted again, which is a
 * new interruption and must be resumed.
 *
 * @param options - Handled map, session id, current last seq, clock, and retry window.
 * @returns Whether to skip the session.
 */
export function alreadyHandled({
  handled,
  sessionId,
  lastSeq,
  now = Date.now(),
  retryAfterMs = 60 * 60 * 1000,
}) {
  const entry = handled.get(sessionId);
  if (entry === undefined) return false;
  if (lastSeq > entry.lastSeq) return false;
  // The continuation never appended anything: re-arm rather than wait forever.
  return now - entry.at < retryAfterMs;
}

/**
 * Record the interruptions resumed now.
 * @param file - Absolute handled-record path.
 * @param entries - `{ sessionId, lastSeq }` rows.
 */
export async function writeHandled(file, entries) {
  if (entries.length === 0) return;
  const at = new Date().toISOString();
  const previous = [...(await readHandled(file)).entries()]
    .map(([sessionId, entry]) => ({ sessionId, lastSeq: entry.lastSeq, at }));
  const merged = new Map(previous.map((row) => [row.sessionId, row]));
  for (const entry of entries) {
    merged.set(entry.sessionId, { sessionId: entry.sessionId, lastSeq: entry.lastSeq, at });
  }
  await writeDurable(file, `${JSON.stringify([...merged.values()], null, 2)}\n`);
}
