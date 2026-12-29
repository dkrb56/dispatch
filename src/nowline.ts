// The status line at the top of a task card (ticket one-clear-status-line-at-the-top-of-the): the first
// sentence says what happens now and since when, the second what the user must do. main.ts gives the
// facts, because only it knows the workers, the queues and the merges. No access to the page, so a test
// can load this file with Node (tests/nowline.test.ts).
import { durationText } from "./duration.ts";
import type { StopKind } from "./stoppedrun.ts";
import { holdingMerge, type WaitFacts } from "./waitreason.ts";

export type NowRun = "plan" | "work" | null;

/**
 * A plan that waits only because it changes guarded files (ticket the-card-of-an-answered-plan-says-why-it):
 * these files, and whether the plan has decisions, which the user then answered all.
 */
export interface PlanGuard {
  files: readonly string[];
  answered: boolean;
}

/**
 * The state of a task with the facts of its line. `since` is the start of a running time in ms, or null
 * when nobody knows it; `at` is a clock time as ready text, empty without one.
 */
export type NowFacts =
  | { state: "plan-starts" | "work-starts" | "reply-sending" | "answered" | "checks-pick" }
  | { state: "run"; run: NowRun; since: number | null; update?: boolean }
  /** `approve` is the text of the Approve button; `hold`: a decision that only the user can take; `guard` wins over it. */
  | { state: "plan-ready"; at: string; approve: string; hold: boolean; guard?: PlanGuard | null }
  /** `text`: what night mode does (`text` of `nightPlan`), or with `starts` false why it does not (`why`). */
  | { state: "plan-night"; at: string; approve: string; hold: boolean; starts: boolean; text: string; guard?: PlanGuard | null }
  /** `files`: changed files hold the start; `step`: the decision that names one of them. */
  | { state: "approval-waits"; at: string; waits: string | null; files: boolean; step: number | null }
  /** `last` as in `NowLine`; a stuck command does not show it. `bare`: the name is the command itself. */
  | { state: "quiet" | "stuck"; name: string; bare?: boolean; since: number; last?: number | null }
  | { state: "prompt" | "limit"; run: NowRun }
  | { state: "question"; at: string; count: number }
  | { state: "check-result" | "permission" | "no-question" | "repeated" | "done"; at: string }
  /** `reply`: an answer of the user, or a message of Dispatch after merges, after a connection error, to a stopped run or for a new check. */
  /** `kept`: the user answered the report before the connection error (ticket an-answer-stays-given-when-its-run-loses). */
  | { state: "reply-waits"; at: string; reply: "answer" | "merged" | "error" | "stopped" | "regate"; waits: string | null; kept?: boolean }
  | { state: "merge-wait"; at: string; titles: readonly string[]; wait: "waits" | "ready" | "problem" }
  | { state: "ended"; run: NowRun; button: "Continue" | "Plan again" }
  /** `next`: the time of the Continue of Dispatch, empty for the next check, null when the user must click. `kept` as above. */
  | { state: "connection"; at: string; next: string | null; kept?: boolean }
  /**
   * "Fully autonomous" starts the run again by itself (ticket fully-autonomous-starts-a-stopped-run). `next` as
   * above, `tries` like "try 1 of 3", empty after a click of the user.
   */
  | { state: "goes-on"; run: NowRun; stop: StopKind; next: string; tries: string }
  /**
   * `blocked`: the Merge button is off, and the card says why. `hold`: for `auto`, the title of the task that merges
   * first and the clock time at which that wait ends at the latest (ticket a-task-that-repeats-its-gate-holds-the).
   */
  | { state: "merge"; at: string; base: string; step: "click" | "auto" | "failed" | "blocked"; hold?: { title: string; until: string } | null }
  /** `check`: the check-again command that the merge runs now (ticket after-main-changed-a-script-checks-a). */
  /** `together`: the titles of the other tasks that merge with it in one test run (ticket dispatch-starts-the-groups-and-the-cards). */
  | { state: "merge-runs"; base: string; since: number | null; check?: { command: string; since: number | null } | null; together?: readonly string[] }
  | { state: "checks-run"; since: number | null }
  | { state: "checks-picked"; button: boolean }
  | { state: "checks-failed"; names: readonly string[] }
  /** `approve`: the text of the Approve button, or null without one. */
  | { state: "away"; approve: string | null }
  | { state: "unverified"; reason: string }
  /** `merge`: the base branch when the card also has Merge. */
  | { state: "stopped"; at: string; resume: boolean; merge: string | null }
  | { state: "failed"; at: string; report: boolean };

/** The name of a state; each return of `taskStatus` in main.ts gives one. */
export type NowState = NowFacts["state"];

/** The line in parts: the running time from `since` stands between `before` and `after`. */
export interface NowLine {
  before: string;
  since: number | null;
  after: string;
  action: string;
  /** The time of the last run of the same command in ms, null when nobody measured one; absent when the line does not name it. */
  last?: number | null;
}

/** The second sentence when the user must do nothing. */
export const NOTHING = "You need to do nothing.";

/** The user answered, and then the connection stopped the run (ticket an-answer-stays-given-when-its-run-loses). */
const KEPT = "Your answer is kept; the work goes on after the connection error.";

const line = (before: string, action = NOTHING): NowLine => ({ before, since: null, after: "", action });
/** "<text>, <time> so far." */
const running = (text: string, since: number | null): NowLine => (since === null ? line(`${text}.`) : { before: `${text}, `, since, after: " so far.", action: NOTHING });
/** " since <at>", or nothing without a time. */
const from = (at: string): string => (at ? ` since ${at}` : "");
/** ", since <at>", or nothing without a time. */
const commaFrom = (at: string): string => (at ? `, since ${at}` : "");
const commaAt = (at: string): string => (at ? `, ${at}` : "");
const runName = (run: NowRun): string => (run === "plan" ? "plan run" : run === "work" ? "work run" : "worker");
const commandName = (name: string, bare?: boolean): string => (!name ? "A long command" : bare ? `A long command (${name})` : `“${name}”`);

/** A longer command is cut on the card and on the phone page. */
const COMMAND_CUT = 80;

/** What a merge does while it runs a check-again command (ticket after-main-changed-a-script-checks-a). */
export function checksAgain(base: string, command: string): string {
  const shown = command.length > COMMAND_CUT ? `${command.slice(0, COMMAND_CUT - 1)}…` : command;
  return `Dispatch checks this task again on the new ${base}: “${shown}”`;
}

/** The names as `a`, `a and b` or `a, b and c`. */
function joinNames(names: readonly string[], word = "and"): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} ${word} ${names[names.length - 1]}`;
}

/**
 * What a task waits for, in a few words after "waits for", or null when nothing holds it. The order is
 * that of `waitReason`, and with `reply` that of `answerWait`, with the same rule for a merge in the merge folder. The facts hold titles (`namedFacts`).
 */
export function waitsFor(facts: WaitFacts, reply = false): string | null {
  const merge = holdingMerge(facts);
  if (merge) return facts.ownMerge ? "its merge in the merge folder" : `the merge of ${merge}`;
  if (reply && facts.fullRun) return "the full run of all checks";
  if (facts.folders && facts.folders.length > 0) return "a free work folder";
  if (!reply && facts.pipeline && facts.pipeline.tasks.length > 0) return `the end of ${joinNames(facts.pipeline.tasks, "or")}`;
  if (facts.folder) return `the work run of ${facts.folder}`;
  if (facts.editing) return `the work run of ${facts.editing}`;
  if (facts.checkout) return `the project folder, which ${facts.checkout.task} uses`;
  if (reply) return facts.approval ? `the start of ${facts.approval}` : null;
  const changed = facts.dirty.length;
  return changed > 0 ? `${changed} changed ${changed === 1 ? "file" : "files"} of this task` : null;
}

/** What the user does with a plan that waits. */
function planAction(approve: string, hold: boolean): string {
  return hold ? "Click Decisions and choose." : `Read it, then click ${approve} or Reject.`;
}

/** The guarded files that a text names before it only counts the others (user decision 1). */
const GUARDED_NAMES = 3;

/** "the guarded file a", "the guarded files a and b" or "the guarded files a, b, c and 2 more". */
export function guardedNames(files: readonly string[]): string {
  const more = files.length - GUARDED_NAMES;
  const names = more > 0 ? [...files.slice(0, GUARDED_NAMES), `${more} more`] : files;
  return `the guarded ${files.length === 1 ? "file" : "files"} ${joinNames(names)}`;
}

/** The title of the card of a plan that waits only because of its guarded files. */
export function guardTitle(files: readonly string[], approve: string): string {
  return `Plan ready · changes ${guardedNames(files)} · Click ${approve}`;
}

/** The line of such a plan, the same by day and at night. */
function guardLine(guard: PlanGuard, at: string, approve: string): NowLine {
  const waits = `${guard.answered ? "Your answers are saved, and the plan" : "The plan"} waits for you${from(at)}`;
  return line(`${waits}, because it changes ${guardedNames(guard.files)}.`, `Click ${approve} to start the work run.`);
}

export function nowLine(facts: NowFacts): NowLine {
  switch (facts.state) {
    case "plan-starts":
      return line("The plan run starts now.");
    case "work-starts":
      return line("The plan is approved, and the work run starts now.");
    case "run": {
      const plan = facts.update ? "The plan run adds the steps for your choice" : "The plan run writes the plan";
      return running(facts.run === "plan" ? plan : facts.run === "work" ? "The work run does the approved plan" : "The worker works", facts.since);
    }
    case "plan-ready":
      if (facts.guard) return guardLine(facts.guard, facts.at, facts.approve);
      return line(`The plan is ready${from(facts.at)}.`, planAction(facts.approve, facts.hold));
    case "plan-night": {
      if (facts.guard && !facts.starts) return guardLine(facts.guard, facts.at, facts.approve);
      const ready = `The plan is ready${from(facts.at)}`;
      if (facts.starts) return line(`${ready}, and ${facts.text}.`);
      const why = facts.text === "a HOLD decision" ? "a decision that only you can take" : facts.text;
      return line(`${ready}, but night mode leaves it to you: ${why}.`, planAction(facts.approve, facts.hold));
    }
    case "approval-waits": {
      if (!facts.waits) return line("The plan is approved, and the work run starts soon.");
      const action = facts.step !== null ? `Do the step of decision ${facts.step} yourself.` : facts.files ? "Commit or undo these files, then it starts." : NOTHING;
      return line(`The plan is approved and waits for ${facts.waits}${commaFrom(facts.at)}.`, action);
    }
    case "quiet": {
      const shown = running(`${commandName(facts.name, facts.bare)} is running`, facts.since);
      // An older host sends no `last`: then the line says nothing about it.
      return facts.last === undefined ? shown : { ...shown, last: facts.last };
    }
    case "stuck":
      return { before: `${commandName(facts.name, facts.bare)} has done nothing for `, since: facts.since, after: ".", action: "Click Stop the command or Stop the task." };
    case "prompt":
      return line(`The ${runName(facts.run)} waits for your permission.`, "Open the run and answer it.");
    case "question":
      return line(`The worker has ${facts.count > 1 ? `${facts.count} questions` : "a question"} for you${from(facts.at)}.`, "Answer below.");
    case "check-result":
      return line(`A check result waits for you${from(facts.at)}.`, "Click Confirm, or write what to change.");
    case "permission":
      return line(`The worker may not do a step${commaFrom(facts.at)}.`, "Change the rule, then click Continue.");
    case "no-question":
      return line(`The worker waits but asks no question${commaFrom(facts.at)}.`, "Read the report, then click Continue or Stop.");
    case "repeated":
      return line(`The worker asks again what you answered${commaFrom(facts.at)}.`, "Click Continue, Send the answer again or Stop.");
    case "reply-waits": {
      const { waits, reply } = facts;
      const wait = waits ? `waits for ${waits}${commaFrom(facts.at)}.` : "";
      if (reply === "answer") return line(`Your answer ${wait || "goes to the worker soon."}`);
      if (reply === "regate") return line(`The new check after a merge ${wait || "starts soon."}`);
      if (reply === "error" && facts.kept) return line(wait ? `Your answer is kept; after the connection error this task ${wait}` : KEPT);
      return line(`${reply === "error" ? "The connection to Claude failed" : reply === "stopped" ? "The run stopped" : "The other tasks are merged"}, and this task ${wait || "goes on soon."}`);
    }
    case "reply-sending":
      return line("Your answer goes to the worker now.");
    case "answered":
      return line("The worker has your answer.");
    case "merge-wait":
      if (facts.wait === "ready") return line("The other tasks are merged, and this task goes on soon.");
      if (facts.wait === "waits") return line(`This task waits for the merge of ${joinNames(facts.titles)}${commaFrom(facts.at)}.`);
      return line(
        facts.titles.length > 0 ? `This task waits for ${joinNames(facts.titles)}, which cannot finish.` : "This task waits for a task that cannot finish.",
        "Click Go on now, or stop this task.",
      );
    case "limit":
      return line(`The usage limit of Claude stopped the ${runName(facts.run)}.`, "Click Continue when the limit is over.");
    case "ended":
      return line(`The ${runName(facts.run)} stopped before it was done.`, `Click ${facts.button}.`);
    case "connection":
      if (facts.kept && facts.next === null) return line(`Your answer is kept, but the connection to Claude stopped the work run${commaAt(facts.at)}.`, "Click Continue.");
      if (facts.kept) return line(facts.next ? `${KEPT.slice(0, -1)}, at ${facts.next}.` : KEPT);
      if (facts.next === null) return line(`The connection to Claude stopped the work run${commaAt(facts.at)}.`, "Click Continue.");
      return line(`The connection to Claude failed, and Dispatch sends Continue ${facts.next ? `at ${facts.next}` : "soon"}.`);
    case "goes-on": {
      const run = runName(facts.run);
      const what = facts.stop === "stuck" ? `A command of the ${run} hangs, and Dispatch ends it` : facts.stop === "start" ? "The work run did not start, and Dispatch starts it again" : facts.stop === "limit" ? `The usage limit of Claude stopped the ${run}, and Dispatch goes on` : `The ${run} stopped, and Dispatch starts it again`;
      return line(`${what} ${facts.next ? `at ${facts.next}` : "soon"}${facts.tries ? ` (${facts.tries})` : ""}.`);
    }
    case "merge": {
      const done = `The work is done${from(facts.at)}`;
      if (facts.step === "auto" && facts.hold) return line(`${done}, and waits for the merge of ${facts.hold.title}, until ${facts.hold.until} at the latest.`);
      if (facts.step === "auto") return line(`${done}, and Dispatch merges it by itself.`);
      if (facts.step === "failed") return line("The merge did not go through.", "Read the reason below, then click Merge again.");
      if (facts.step === "blocked") return line(`${done}, but the merge cannot start yet.`, "Read the reason below.");
      return line(`${done}.`, `Click Merge into ${facts.base}.`);
    }
    case "merge-runs": {
      const shown = facts.check ? running(checksAgain(facts.base, facts.check.command), facts.check.since) : running(`The work goes into ${facts.base} now`, facts.since);
      if (!facts.together?.length) return shown;
      const others = ` Merges together with: ${facts.together.join(", ")}.`;
      return shown.since === null ? { ...shown, before: shown.before + others } : { ...shown, after: shown.after + others };
    }
    case "checks-pick":
      return line("Dispatch picks the checks for this work now.");
    case "checks-run":
      return running("The checks are running", facts.since);
    case "checks-picked":
      return facts.button ? line("The checks for this work are picked.", "Click Run checks.") : line("The checks for this work are picked and run at the merge.");
    case "checks-failed":
      return line(`${facts.names.length === 1 ? "This check" : "These checks"} failed: ${joinNames(facts.names)}.`, "Read the result below.");
    case "away":
      return line("This task ran on another computer.", `Get its result from there${facts.approve ? `, or click ${facts.approve} to run it here` : ""}.`);
    case "unverified":
      return line(`The report is not proved: ${facts.reason}.`, "Read it, then click Take as done.");
    case "stopped": {
      const merge = facts.merge ? `Merge into ${facts.merge}` : "";
      const action = facts.resume ? `Click Resume to go on${merge ? `, or ${merge}` : ""}.` : merge ? `Click ${merge}.` : NOTHING;
      return line(`This task is stopped${from(facts.at)}.`, action);
    }
    case "failed":
      return line(`The work failed${commaAt(facts.at)}.`, facts.report ? "Read the report." : "Open the run and read why.");
    case "done":
      return line(`The work is done${from(facts.at)}.`);
  }
}

/**
 * The line on the phone page (ticket the-phone-page-shows-the-same-status): the first sentence of the
 * card, then an action that the phone offers, or one on the computer. `continues`: the row has Continue.
 */
export function phoneLine(facts: NowFacts, continues: boolean): NowLine {
  const card = nowLine(facts);
  return card.action === NOTHING ? card : { ...card, action: phoneAction(facts, continues) };
}

function phoneAction(facts: NowFacts, continues: boolean): string {
  switch (facts.state) {
    case "plan-ready":
    case "plan-night":
      if (facts.guard) return "Tap Approve to start the work run.";
      return facts.hold ? "Read it and choose, then tap Approve." : "Read it, then tap Approve or Reject.";
    case "approval-waits":
      return facts.step !== null ? `Do the step of decision ${facts.step} on the computer.` : "Commit or undo these files on the computer, then it starts.";
    case "stuck":
      return "Stop the command or the run on the computer.";
    case "prompt":
      return "Answer it on the computer.";
    case "question":
      return "Tap to answer.";
    case "check-result":
      return "Tap to confirm, or write what to change.";
    case "permission":
      return "Change the rule and continue it on the computer.";
    case "no-question":
      return "Tap to write a reply.";
    case "repeated":
      return "Continue it, send the answer again or stop it on the computer.";
    case "merge-wait":
      return "Go on or stop it on the computer.";
    case "limit":
      return continues ? "Tap Continue when the limit is over." : "Continue it on the computer when the limit is over.";
    case "ended":
      if (facts.button === "Plan again") return "Plan it again on the computer.";
      return continues ? "Tap Continue." : "Continue it on the computer.";
    case "connection":
      return continues ? "Tap Continue." : "Continue it on the computer.";
    case "merge":
      if (facts.step === "failed") return "Read the reason and merge it again on the computer.";
      return facts.step === "blocked" ? "Read the reason on the computer." : "Merge it on the computer.";
    case "checks-picked":
      return "Run them on the computer.";
    case "checks-failed":
      return "Read the result on the computer.";
    case "away":
      return "Get its result from there.";
    case "unverified":
      return "Read it and take it as done on the computer.";
    case "stopped":
      if (!facts.resume) return "Merge it on the computer.";
      return facts.merge ? "Resume it or merge it on the computer." : "Resume it on the computer.";
    case "failed":
      return facts.report ? "Read the report on the computer." : "Open the run on the computer and read why.";
    // The states in which the card never asks for anything.
    case "plan-starts":
    case "work-starts":
    case "reply-sending":
    case "reply-waits":
    case "answered":
    case "goes-on":
    case "checks-pick":
    case "checks-run":
    case "run":
    case "quiet":
    case "merge-runs":
    case "done":
      return NOTHING;
  }
}

/**
 * The text after the running time `passed` (ms) with the time of the last run of the same command
 * (ticket the-task-card-shows-when-a-long-test-can): " so far, last time 58 min.". It compares whole
 * minutes, as it shows them, so it never says "58 min so far, longer than the last time (58 min)".
 */
export function afterTime(shown: Pick<NowLine, "after" | "last">, passed: number): string {
  const { after, last } = shown;
  if (last === undefined) return after;
  if (last === null) return `${after} End time not known.`;
  const minutes = (ms: number): number => Math.floor(ms / 60_000);
  const text = minutes(passed) > minutes(last) ? `longer than the last time (${durationText(last)})` : `last time ${durationText(last)}`;
  return `${after.replace(/\.$/, "")}, ${text}.`;
}

/** The whole line as one text, for the tooltip and the tests. */
export function nowText(shown: NowLine, now: number): string {
  if (shown.since === null) return `${shown.before}${shown.after} ${shown.action}`;
  const passed = now - shown.since;
  return `${shown.before}${durationText(passed)}${afterTime(shown, passed)} ${shown.action}`;
}
