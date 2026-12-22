// The sign of a project whose tickets wait and do not go (ticket auto-todo): a yellow "!" after the
// project name in the bar, the Focus column head, the Overview card and the Map head. It shows at
// once when the project is paused, and after `SIGN_GRACE_MS` when no ticket went (user
// decision 3). It pulses as a waiting card does; a click opens the board and calms it to a still
// mark until the waiting tickets change; the switch Pulse off and reduced motion leave the still
// mark (user decision 2). No imports and no access to the page, so a test can load this file with
// Node (tests/ticketsign.test.ts). main.ts gives the facts.

/** What main.ts knows of the queue of a project. */
export interface SignFacts {
  /** The New tickets whose plan did not start yet. */
  waiting: number;
  /** The user paused the project (ticket pause-tasks). */
  paused: boolean;
  /** How long the queue has waited with tickets, in milliseconds. */
  waitedMs: number;
}

/** Why the tickets do not go. */
export type SignReason = "paused" | "stuck";

/** The queue gets this time to go before the sign shows (user decision 3). */
export const SIGN_GRACE_MS = 60_000;

/**
 * The reason for the sign, or null: no sign without a waiting ticket; at once for a paused project;
 * else after the grace time.
 */
export function signReason(facts: SignFacts): SignReason | null {
  if (facts.waiting <= 0) return null;
  if (facts.paused) return "paused";
  return facts.waitedMs >= SIGN_GRACE_MS ? "stuck" : null;
}

/** The ids of the waiting tickets in their order, joined: a click calms the sign until it changes. */
export function signStamp(ids: readonly string[]): string {
  return ids.join(", ");
}

/** The look of the sign: none, a still mark, or the pulse. */
export type SignLook = "none" | "still" | "pulse";

/** No sign without a reason. The still mark after a click on the same tickets, with the switch Pulse off, or with reduced motion. Else the pulse. */
export function signLook(reason: SignReason | null, stamp: string, seen: string | undefined, pulse: boolean, reducedMotion: boolean): SignLook {
  if (reason === null) return "none";
  if (stamp === seen || !pulse || reducedMotion) return "still";
  return "pulse";
}

/** The tooltip of the sign: how many tickets wait, why, and what a click does. Empty without a reason. */
export function signTitle(name: string, waiting: number, reason: SignReason | null): string {
  if (reason === null) return "";
  const head = waiting === 1 ? `1 ticket of ${name} waits` : `${waiting} tickets of ${name} wait`;
  const why = reason === "paused" ? "the project is paused" : "triage has not taken a ticket for a minute";
  return `${head}: ${why}. Click to open the board.`;
}
