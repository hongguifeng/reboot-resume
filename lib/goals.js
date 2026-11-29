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
 * Read the active goal that a reboot is about to interrupt.
 *
 * Only `phase: 'active'` matters: paused, blocked, and complete goals were
 * already stopped on purpose and must stay stopped.
 *
 * @param ctx - Plugin scope that may expose the goal service.
 * @param agent - Live agent whose session owns the goal.
 * @returns A serializable goal summary, or null when there is nothing to rearm.
 */
export function readActiveGoal(ctx, agent) {
  if (agent === undefined || agent === null) return null;
  let service;
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('goals') : undefined;
  } catch {
    return null;
  }
  if (service === undefined || typeof service.get !== 'function') return null;
  let view;
  try {
    view = service.get(agent);
  } catch {
    // A composition without the goal projection, or an agent the service does
    // not consider live, simply has no goal to carry over.
    return null;
  }
  if (view === undefined || view === null || view.phase !== 'active') return null;
  const id = typeof view.id === 'string' ? view.id : '';
  if (id === '') return null;
  return {
    id,
    revision: Number.isSafeInteger(view.revision) ? view.revision : 0,
    objective: typeof view.objective === 'string' ? view.objective : '',
    phase: view.phase,
    roundsStarted: Number.isSafeInteger(view.roundsStarted) ? view.roundsStarted : 0,
    maxGoalRounds: Number.isSafeInteger(view.maxGoalRounds) ? view.maxGoalRounds : 0,
    // Recorded for diagnostics only: the resumed process always starts disarmed.
    wasArmed: view.activation === 'armed',
  };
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
