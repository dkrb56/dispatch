// A work run that stopped at a connection error (ticket a-work-run-that-ends-on-an-api-error). Claude
// Code ends the turn of a run when the connection to the API is lost, times out or meets an overloaded
// server. Such a run used no folder any more, so the next waiting task took its work folder at once, and
// the run waited for hours. Now the run keeps its place, and Dispatch sends Continue by itself a few
// minutes after the stop, at most three times in a row; then it waits for the user.
// No access to the page, so a test can load this file with Node (tests/errorstop.test.ts). main.ts gives
// the facts, because only it knows the workers and the queue.
import { AUTO_CONTINUE } from "./mergewait.ts";

/** The time from the stop to the Continue of Dispatch (user decision 1). */
export const CONTINUE_DELAY_MS = 3 * 60_000;

/** The number of stops in a row that get a Continue by itself (user decision 2). */
export const CONTINUE_MAX_TRIES = 3;

/** A run that worked this long before its stop made progress: the count starts at 1 again. */
export const PROGRESS_MS = 10 * 60_000;

/** An older stop gets no Continue by itself, so an update or a late start of Dispatch wakes no old task. */
export const STOP_MAX_AGE_MS = 60 * 60_000;

/** The start of the status of such a task. */
export const ERROR_STOP_TEXT = "Stopped: connection error";

/** The title of the card of the waiting Continue. */
export const ERROR_CONTINUE_TITLE = "The connection stopped this work run. Dispatch sends Continue by itself when the reason below is gone";

/** The tooltip of Take back on that card. */
export const ERROR_TAKE_BACK_TIP = "Dispatch does not send this Continue. The task then waits for your click, and another task can take its place";

/**
 * The messages of Claude Code for a lost connection, a timeout and an overloaded server (user decision 4),
 * from the timelines of the jobs. "Autocompact is thrashing" is none: Continue would run into it again.
 */
const CONNECTION_ERRORS = [/\brequest timed out\b/i, /\bresponse stopped arriving\b/i, /\bconnection (?:refused|lost)\b/i, /\bcan.?t reach the api server\b/i, /\boverloaded\b/i];

/** The kinds of a stop that Continue cannot help: they need the user or a later time. */
const OTHER_KINDS = ["rate_limit", "authentication_failed"];

/** Whether the message at which a run stopped is a connection error. `kind` as in `LostWorker.errorKind`. */
export function isConnectionError(error: string | null | undefined, kind: string | null | undefined): boolean {
  if (!error || (kind && OTHER_KINDS.includes(kind))) return false;
  return CONNECTION_ERRORS.some((rule) => rule.test(error));
}

/** The stops in a row of a task: the run of the last counted stop, the time of the report then, and the count. */
export interface StopCount {
  id: string;
  report: number | null;
  count: number;
}

/** A stop as `countStop` needs it: the run with its start and end, and the time of the report of the task. */
export interface CountedStop {
  id: string;
  startedAt: number | null;
  endedAt: string | null;
  report: number | null;
}

/**
 * The count with this stop: each run counts once. A run that worked `PROGRESS_MS` or more before its stop,
 * or a report since the last stop, starts the count at 1 again.
 */
export function countStop(last: StopCount | undefined, stop: CountedStop): StopCount {
  if (last?.id === stop.id) return last;
  const ran = stop.startedAt === null ? 0 : Date.parse(stop.endedAt ?? "") - stop.startedAt;
  const row = last && last.report === stop.report && !(ran >= PROGRESS_MS);
  return { id: stop.id, report: stop.report, count: row ? last.count + 1 : 1 };
}

/** The facts of one stop. */
export interface ErrorStopFacts {
  /** The time of the stop (ISO), or null when Dispatch could not read it. */
  endedAt: string | null;
  /** False while background work of the run is open: it can wake the session, and a resume would start a copy. */
  finished?: boolean | null;
  /** The stops in a row with this one (`countStop`). */
  count: number;
  /** A Continue for this stop was queued or went out before. */
  handled: boolean;
}

/** Why Dispatch sends no Continue by itself. */
export type AskReason = "handled" | "tries" | "time" | "background" | "old";

/** What Dispatch does about a stop: it waits until `at`, sends Continue now, or leaves it to the user. */
export type ErrorStop = { step: "wait"; at: number; count: number } | { step: "send"; count: number } | { step: "ask"; why: AskReason; count: number };

export function errorStop(facts: ErrorStopFacts, now: number): ErrorStop {
  const { count } = facts;
  const ask = (why: AskReason): ErrorStop => ({ step: "ask", why, count });
  if (facts.handled) return ask("handled");
  if (count > CONTINUE_MAX_TRIES) return ask("tries");
  const ended = Date.parse(facts.endedAt ?? "");
  if (Number.isNaN(ended)) return ask("time");
  if (facts.finished === false) return ask("background");
  if (now - ended > STOP_MAX_AGE_MS) return ask("old");
  const at = ended + CONTINUE_DELAY_MS;
  return now < at ? { step: "wait", at, count } : { step: "send", count };
}

/** The status of the task: `done` while Dispatch acts, `failed` when it needs the click. `time` gives a short local time. */
export function errorStopStatus(stop: ErrorStop, time: (millis: number) => string): { kind: "done" | "failed"; text: string } {
  if (stop.step === "ask") return { kind: "failed", text: `${ERROR_STOP_TEXT} · waits for your Continue` };
  return { kind: "done", text: `${ERROR_STOP_TEXT} · Continue goes out at ${stop.step === "wait" ? time(stop.at) : "the next check"}` };
}

/** The line above the Continue button of the task card. */
export function errorStopRow(stop: ErrorStop, time: (millis: number) => string): string {
  if (stop.step !== "ask") {
    const when = stop.step === "wait" ? time(stop.at) : "the next check";
    return `Dispatch sends Continue by itself at ${when} (try ${stop.count} of ${CONTINUE_MAX_TRIES}). The button sends it now.`;
  }
  switch (stop.why) {
    case "tries": return `Dispatch sent Continue ${CONTINUE_MAX_TRIES} times, and the connection failed again each time. Click Continue when the connection is back.`;
    case "old": return "The connection failed more than an hour ago, so Dispatch does not send Continue by itself. Click Continue to go on.";
    case "background": return "A background command of this run is still open, so Dispatch does not send Continue by itself. Click Continue to go on.";
    case "time": return "Dispatch does not know when the run stopped, so it does not send Continue by itself. Click Continue to go on.";
    case "handled": return "Dispatch does not send Continue again for this stop. Click Continue to go on.";
  }
}

/** The start of the mark of this Continue; it starts as each automatic Continue (`isAutoContinue`). */
const ERROR_CONTINUE = `${AUTO_CONTINUE} after a connection error`;

/** The mark of the reply when Dispatch sends this Continue to the worker. */
export function errorContinueLine(task: string, count: number): string {
  return `${ERROR_CONTINUE} to ${task} (try ${count} of ${CONTINUE_MAX_TRIES}). The worker continues.`;
}

/** Whether a reply line is the line of the automatic Continue after a connection error. */
export function isErrorContinue(line: string): boolean {
  return line.startsWith(ERROR_CONTINUE);
}
