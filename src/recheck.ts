// The line of a finished task that checks again because another task was merged after its check (ticket
// a-task-that-checks-again-after-a-merge): how many check runs, which merges caused it, and when the line
// shows. The record stands on the board of the backend (`rechecks` in shared.ts), so every window shows the same.
// No access to the page, so a test can load this file with Node (tests/recheck.test.ts).
import { mergeParts } from "./merged.ts";
import type { SharedRecheck } from "./shared.ts";

/** A task of the project with its branch: `base` and `merge` as the branch file has them. */
export interface MergedTask {
  name: string;
  base: string;
  merge: string;
}

/** A number with its English ending: 2nd, 3rd, 11th, 21st. */
export function ordinal(count: number): string {
  const teen = count % 100 >= 11 && count % 100 <= 13;
  return `${count}${teen ? "th" : (["th", "st", "nd", "rd"][count % 10] ?? "th")}`;
}

/** Two short hashes of one commit: git and the host can cut them to different lengths. */
function sameCommit(one: string, two: string): boolean {
  return one !== "" && two !== "" && (one.startsWith(two) || two.startsWith(one));
}

/**
 * The names of the tasks whose merge moved the base after the check of `self`, oldest merge first. The
 * time of a merge counts from the report; the hash finds a merge between the check and the report, or
 * one from a host in another time zone. `baseHead`: the tip of the base, empty from an older host.
 */
export function mergedSince(tasks: readonly MergedTask[], self: { name: string; base: string; report: number; baseHead: string }): string[] {
  return tasks
    .flatMap((task) => {
      const parts = task.name !== self.name && task.base === self.base ? mergeParts(task.merge) : null;
      if (!parts || parts.what === "nothing-to-merge") return [];
      const time = Date.parse(parts.time);
      return time > self.report || sameCommit(parts.what, self.baseHead) ? [{ name: task.name, time: time || 0 }] : [];
    })
    .sort((a, b) => a.time - b.time)
    .map((task) => task.name);
}

/** The record of the next check run: the first check has no record, so the first new one is number 2. */
export function nextRecheck(last: SharedRecheck | undefined, now: { report: number; at: number; after: string[] }): SharedRecheck {
  return { ...now, count: (last?.count ?? 1) + 1 };
}

/**
 * Whether the line shows now. A report with another time means that the new check run ended; the record
 * stays for the count. `active`: the new run works, its request waits in the queue, or the request goes out.
 */
export function recheckShown(record: SharedRecheck | undefined, report: number, active: boolean): record is SharedRecheck {
  return record !== undefined && active && record.report === report;
}

/** The longest hold of the other automatic merges, from the request for the new check run (user decision 1 of ticket a-task-that-repeats-its-gate-holds-the). */
export const MERGE_HOLD_MS = 2 * 60 * 60_000;

/** What `mergeHold` knows about a task. */
export interface HoldTask {
  name: string;
  /** The record of its new check run, or of the refusal just before that record; undefined without one. */
  asked: { report: number; at: number } | undefined;
  /** Its branch exists and is not merged. */
  open: boolean;
  /** The user stopped it. */
  stopped: boolean;
  /** Its work run ended without a report and does not go on by itself. */
  lost: boolean;
  /** The time of its report now, 0 when no report can be read. */
  report: number;
  /** That report says done. */
  done: boolean;
  /** The automatic merge was tried for that report. */
  tried: boolean;
}

/**
 * The task that checks again after a merge and merges before every other task of the project, with the end of
 * the hold at the latest, or null (ticket a-task-that-repeats-its-gate-holds-the). While its report is the old
 * one, its new run waits or works, and the try of the old report does not count. After the new report the hold
 * stays only for a done report that nobody tried to merge. Of two such tasks the earlier request holds.
 */
export function mergeHold(tasks: readonly HoldTask[], now: number): { task: string; until: number } | null {
  let first: { task: string; until: number } | null = null;
  for (const task of tasks) {
    if (!task.asked || !task.open || task.stopped || task.lost) continue;
    const until = task.asked.at + MERGE_HOLD_MS;
    const checks = task.report === 0 || task.report === task.asked.report;
    if (now >= until || !(checks || (task.done && !task.tried))) continue;
    if (!first || until < first.until) first = { task: task.name, until };
  }
  return first;
}

/** The line for the card and the queue. `label` gives the ticket title of a task name. */
export function recheckText(record: SharedRecheck, base: string, label: (name: string) => string): string {
  const main = `${base.charAt(0).toUpperCase()}${base.slice(1)} changed after this task was finished. It checks again (${ordinal(record.count)} time).`;
  const titles = record.after.map(label);
  if (titles.length === 0) return main;
  const names = titles.length === 1 ? titles[0] : `${titles.slice(0, -1).join(", ")} and ${titles[titles.length - 1]}`;
  return `${main} Merged since then: ${names}${/[.!?]$/.test(names) ? "" : "."}`;
}
