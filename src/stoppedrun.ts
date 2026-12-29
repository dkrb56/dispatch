// A run that failed, stopped, hangs or did not start goes on by itself while "Fully autonomous" is on
// (ticket fully-autonomous-starts-a-stopped-run): a plan run without a plan, a work run without a report, a
// run at a usage limit, a run that is idle or hangs on a background command, and a plan whose start failed.
// Each task gets three tries with a pause between them. After the last one it counts as failed, and a run
// that still holds its work folder is stopped, so the other tasks go on. A work run at a connection error
// keeps its own rule (src/errorstop.ts).
// No access to the page, so a test can load this file with Node (tests/stoppedrun.test.ts). main.ts gives
// the facts, because only it knows the workers, the queue and the switch.
import { CONTINUE_DELAY_MS, CONTINUE_MAX_TRIES, PROGRESS_MS } from "./errorstop.ts";
import { resetTime } from "./tokens.ts";

/** The time from a stop, or from a try without effect, to the next try: as after a connection error. */
export const TRY_DELAY_MS = CONTINUE_DELAY_MS;

/** The tries of one task. */
export const MAX_TRIES = CONTINUE_MAX_TRIES;

/** An older stop stays asleep when the switch goes on or Dispatch starts again (user decision 4). */
export const RUN_STOP_MAX_AGE_MS = 24 * 60 * 60_000;

/** A run at a usage limit goes on this long after the reset. */
export const RESET_MARGIN_MS = 2 * 60_000;

/** The wait after a usage limit whose message names no time that this file can read. */
export const LIMIT_WAIT_MS = 5 * 60 * 60_000;

/**
 * What stopped: a plan run at an error (`plan`) or without a plan (`replan`), a work run without its report,
 * a run at a usage limit, a run idle with no turn, a run that hangs on a command, or a start that failed.
 */
export type StopKind = "plan" | "replan" | "work" | "limit" | "idle" | "stuck" | "start";

/** One stop of a task. */
export interface RunStopFacts {
  kind: StopKind;
  /** The same stop has the same id at each poll: the run, with the command that hangs, or the plan of the start. */
  id: string;
  /** The start of the run in ms, or null. */
  startedAt: number | null;
  /** The time of the stop in ms, or null when nobody knows it (an idle run). */
  endedAt: number | null;
  /** The times of the report and of the plan of the task, or null: a new one starts the count again. */
  report: number | null;
  plan: number | null;
  /** The message of Claude Code at a usage limit. */
  message?: string;
  /** False while background work of the run is open: it can wake the session, and a new run would be a copy. */
  finished?: boolean | null;
}

/** What Dispatch remembers of the stops of one task: memory only, so a restart starts the count again. */
export interface StopRecord {
  id: string;
  report: number | null;
  plan: number | null;
  /** The try that this stop gets; 0 after a click of the user. */
  count: number;
  /** When this window first saw the stop. */
  seen: number;
  /**
   * The last try of this stop: null before it, `open` from its start until its end is known, then its end.
   * It stays `open` when the user takes the Continue back, so Dispatch leaves the task to the user.
   */
  tried: null | "open" | { at: number; ok: boolean };
}

/** The record with this stop: each stop counts once, and progress starts the count at 1 again, also when the same run wrote its report. */
export function countRunStop(last: StopRecord | undefined, stop: RunStopFacts, now: number): StopRecord {
  if (last?.id === stop.id && last.report === stop.report && last.plan === stop.plan) return last;
  // Only a usage limit asks how long the run worked (user decision 1): a run that hangs always ran 30 minutes or more.
  const ran = stop.kind !== "limit" || stop.startedAt === null ? 0 : (stop.endedAt ?? now) - stop.startedAt;
  const row = last && last.report === stop.report && last.plan === stop.plan && ran < PROGRESS_MS;
  return { id: stop.id, report: stop.report, plan: stop.plan, count: row ? last.count + 1 : 1, seen: now, tried: null };
}

/** The user clicked: the count starts again, and the same stop gets a try only when the click had no effect. */
export function userTookStop(record: StopRecord, now: number): StopRecord {
  return { ...record, count: 0, tried: { at: now, ok: true } };
}

/** The first `hour:minute` after `from`, in local time. */
function nextClock(hour: number, minute: number, from: number): number {
  const time = new Date(from);
  time.setHours(hour, minute, 0, 0);
  if (time.getTime() <= from) time.setDate(time.getDate() + 1);
  return time.getTime();
}

/**
 * The reset in the message of a usage limit ("You've hit your weekly limit · resets 7pm (Europe/Ljubljana)",
 * "… resets Nov 17, 9am"), read as local time of this window as `resetTime` does, or null. An hour alone is
 * the first such hour after the stop.
 */
export function limitReset(message: string | null | undefined, stopped: number): number | null {
  const text = /\bresets?\s+(?:at\s+|on\s+)?(.*)$/is.exec(message ?? "")?.[1];
  if (!text) return null;
  const day = resetTime(text, stopped);
  if (day !== null) return day;
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (!match || (!match[2] && !match[3])) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  const half = match[3]?.toLowerCase();
  if (minute > 59 || hour > (half ? 12 : 23) || (half && hour === 0)) return null;
  if (half === "pm" && hour < 12) hour += 12;
  if (half === "am" && hour === 12) hour = 0;
  return nextClock(hour, minute, stopped);
}

/** Why Dispatch leaves a stop to the user. */
export type LeaveReason = "taken" | "old" | "background";

/**
 * What Dispatch does about a stop: it waits until `at`, acts now, waits for the effect of a try that went
 * (`sent`), ends the task after the last try, or leaves it. `count` is the try, 1 to `MAX_TRIES`; 0 after a
 * click of the user, which is no try.
 */
export type RunStop =
  | { step: "wait"; kind: StopKind; at: number; count: number }
  | { step: "act" | "sent"; kind: StopKind; count: number }
  | { step: "end"; kind: StopKind }
  | { step: "leave"; kind: StopKind; why: LeaveReason };

/**
 * The step for a stop. `busy`: an action of the task runs now. `read` is the time at which the older one of the
 * last task read and the last worker read began: a try counts as without effect only when both lists are newer.
 */
export function runStop(record: StopRecord, stop: RunStopFacts, now: number, facts: { busy: boolean; read: number }): RunStop {
  const { kind } = stop;
  const { tried } = record;
  if (tried === "open") return facts.busy ? { step: "sent", kind, count: record.count } : { step: "leave", kind, why: "taken" };
  if (tried?.ok && (now < tried.at + TRY_DELAY_MS || facts.read <= tried.at)) return { step: "sent", kind, count: record.count };
  const count = record.count + (tried ? 1 : 0);
  if (count > MAX_TRIES) return { step: "end", kind };
  const due = (at: number): RunStop => (now < at ? { step: "wait", kind, at, count } : { step: "act", kind, count });
  if (tried) {
    const at = tried.at + TRY_DELAY_MS;
    return facts.read <= tried.at ? { step: "wait", kind, at, count } : due(at);
  }
  if (stop.finished === false) return { step: "leave", kind, why: "background" };
  const ended = stop.endedAt ?? record.seen;
  if (kind === "limit") {
    const reset = limitReset(stop.message, ended);
    if (now - (reset ?? ended + LIMIT_WAIT_MS) > RUN_STOP_MAX_AGE_MS) return { step: "leave", kind, why: "old" };
    return due(reset === null ? ended + LIMIT_WAIT_MS : reset + RESET_MARGIN_MS);
  }
  if (now - ended > RUN_STOP_MAX_AGE_MS) return { step: "leave", kind, why: "old" };
  // A command that hangs was quiet for 30 minutes: no more pause before the first try.
  return due(kind === "stuck" ? ended : ended + TRY_DELAY_MS);
}

/** Dispatch still works on the stop, so nobody else must. */
export function stopGoesOn(stop: RunStop | null): boolean {
  return stop !== null && stop.step !== "end" && stop.step !== "leave";
}

const STOPPED: Record<StopKind, string> = {
  plan: "Plan run stopped",
  replan: "Plan run ended without a plan",
  work: "Work run stopped",
  limit: "Stopped at a usage limit",
  idle: "Run idle, no turn",
  stuck: "Hangs on a background command",
  start: "Start failed",
};

/** What one try does, after "Dispatch". */
const DOES: Record<StopKind, string> = {
  plan: "sends Continue",
  replan: "plans it again",
  work: "sends Continue",
  limit: "sends Continue",
  idle: "sends Continue",
  stuck: "ends this command",
  start: "starts it again",
};

/** The words for a try; empty after a click of the user, which is no try. */
export const tryText = (count: number): string => (count > 0 ? `try ${count} of ${MAX_TRIES}` : "");

/** The status of the task: `done` while Dispatch acts, `failed` after the last try, null when it leaves the stop. `time` gives a short local time. */
export function runStopStatus(stop: RunStop, time: (millis: number) => string): { kind: "done" | "failed"; text: string } | null {
  if (stop.step === "leave") return null;
  if (stop.step === "end") return { kind: "failed", text: `failed · Dispatch tried ${MAX_TRIES} times` };
  const when = stop.step === "wait" ? `goes on at ${time(stop.at)}` : stop.step === "act" ? "goes on at the next check" : "goes on now";
  return { kind: "done", text: `${STOPPED[stop.kind]} · ${[when, tryText(stop.count)].filter(Boolean).join(" · ")}` };
}

/** The status of a task that Dispatch stopped after the last try. */
export const ENDED_STATUS = `stopped · Dispatch tried ${MAX_TRIES} times`;

/** The status of a task whose Continue waits in the queue; `why` names what holds it. */
export function stopWaitsStatus(why: string | undefined): string {
  return `Run stopped · ${why ?? "Continue goes out at the next check"}`;
}

/** The line above the buttons of the card, or null when the stop is the user's. */
export function runStopRow(stop: RunStop, time: (millis: number) => string): string | null {
  const { kind } = stop;
  switch (stop.step) {
    case "wait":
    case "act":
      return `Dispatch ${DOES[kind]} by itself at ${stop.step === "wait" ? time(stop.at) : "the next check"} (${tryText(stop.count)}).${kind === "start" ? "" : " The button does it now."}`;
    case "sent":
      return stop.count > 0 ? `Dispatch started this again (${tryText(stop.count)}).` : null;
    case "end":
      return `Dispatch tried ${MAX_TRIES} times, and the run did not go on. The task counts as failed.`;
    case "leave":
      if (stop.why === "old") return "This run stopped more than 24 hours ago, so Dispatch does not start it again by itself.";
      return stop.why === "background" ? "A background command of this run is still open, so Dispatch does not start it again by itself." : null;
  }
}

/** The start of the mark of this Continue. Not that of `AUTO_CONTINUE`: those words mean a merge or a connection error. */
const STOP_CONTINUE = "Dispatch goes on with the stopped run";

/** The mark of the reply when Dispatch sends this Continue to the worker. */
export function stopContinueLine(task: string, count: number): string {
  return `${STOP_CONTINUE} of ${task} (${tryText(count)}). The worker continues.`;
}

/** Whether a reply line is the line of the Continue of this rule. */
export function isStopContinue(line: string): boolean {
  return line.startsWith(STOP_CONTINUE);
}

/** The title of the card of the waiting Continue. */
export const STOP_CONTINUE_TITLE = "This run stopped. Dispatch sends Continue by itself when the reason below is gone";

/** The tooltip of Take back on that card. */
export const STOP_TAKE_BACK_TIP = "Dispatch does not send this Continue. The task then waits for your click";

/** The line above Resume of a task that Dispatch stopped after the last try. */
export const ENDED_ROW = `Dispatch tried ${MAX_TRIES} times, and the run did not go on. So Dispatch stopped the task, and other tasks can use its work folder.`;
