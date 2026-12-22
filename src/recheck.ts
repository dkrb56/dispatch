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

/** The line for the card and the queue. `label` gives the ticket title of a task name. */
export function recheckText(record: SharedRecheck, base: string, label: (name: string) => string): string {
  const main = `${base.charAt(0).toUpperCase()}${base.slice(1)} changed after this task was finished. It checks again (${ordinal(record.count)} time).`;
  const titles = record.after.map(label);
  if (titles.length === 0) return main;
  const names = titles.length === 1 ? titles[0] : `${titles.slice(0, -1).join(", ")} and ${titles[titles.length - 1]}`;
  return `${main} Merged since then: ${names}${/[.!?]$/.test(names) ? "" : "."}`;
}
