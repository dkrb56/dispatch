// The place of each started task in the merge order (ticket a-big-number-on-each-ticket-card-shows): 1 goes
// into main next, 2 after it. The ticket card and the Queue view show the same number. The order of the
// merges, the starts and the answers is not made here: it comes from `takeOrder` in workstart.ts, the rule
// of the poll. Dispatch merges only finished work, so finished work stands before running work, and running
// work before waiting work (user decision 3).
// No access to the page, so a test can load this file with Node (tests/mergeorder.test.ts). main.ts gives
// the facts, because only it knows the workers, the reports and the queues.
import type { Step } from "./workstart.ts";

/** A task of the project as the merge order sees it. */
export interface MergeTask {
  name: string;
  /** It has its task files, and its ticket is In progress. False for a stopped task without a branch to merge. */
  started: boolean;
  /** Its work is in main (`countsMerged`). */
  merged: boolean;
  /** Its merge runs now. */
  merging: boolean;
  /** Its place in the group that merges now with one test run, from 0 (ticket dispatch-starts-the-groups-and-the-cards); absent without a group. */
  mergeAt?: number;
  /** Its work run or its answer starts now. */
  starting: boolean;
  /** Its work run works now or waits at a prompt; not a stopped run that keeps its folder. */
  working: boolean;
  /** Its work is done: only the merge is left, and no reply to it waits. */
  finished: boolean;
  /** The time of its report when it is finished, the start of its work run when it works, else null. */
  time: number | null;
  /** Past Approve, a plan that waits for Approve, or a plan that is being written. */
  stage: "work" | "plan" | "planning";
  /** The tasks whose merge it waits for. */
  pending: readonly string[];
  /** Its card shows a wait for the user, or a failed run. */
  asks: boolean;
}

/** The merge number of a task. */
export interface MergePlace {
  /** 1 merges next. */
  number: number;
  /** It goes on only after the user did something. */
  waitsForUser: boolean;
}

const STAGES = ["work", "plan", "planning"];

/**
 * The merge number of each started task that is not in main, by task name. The groups, first to last: the
 * merge that runs now (a group in its own order), the merges that Dispatch takes (`steps`), the other finished tasks, the tasks at work,
 * the other steps, the rest. The steps keep their order; in the other groups the order of the user
 * (`userOrder`) goes first. A task that waits for merges stands behind the last of them.
 */
export function mergePlaces(tasks: readonly MergeTask[], steps: readonly Step[], userOrder: readonly string[]): Map<string, MergePlace> {
  const stepAt = new Map(steps.map((step, at) => [step.task, at]));
  /** The group, the place in it, and what decides between tasks without a place. */
  const rank = (task: MergeTask): [number, number, number] => {
    const step = stepAt.get(task.name);
    const placed = userOrder.indexOf(task.name);
    const place = placed < 0 ? Infinity : placed;
    const time = task.time ?? Infinity;
    if (task.merging) return [0, task.mergeAt ?? 0, 0];
    if (step !== undefined && steps[step].kind === "merge") return [1, step, 0];
    if (task.starting || task.working) return [3, place, time];
    if (task.finished) return [2, place, time];
    if (step !== undefined) return [4, step, 0];
    return [5, place, STAGES.indexOf(task.stage)];
  };
  let left = tasks
    .filter((task) => task.started && !task.merged)
    .map((task) => ({ task, rank: rank(task) }))
    .sort((a, b) => {
      const at = a.rank.findIndex((value, index) => value !== b.rank[index]);
      return at < 0 ? 0 : a.rank[at] < b.rank[at] ? -1 : 1;
    })
    .map((one) => one.task);
  const places = new Map<string, MergePlace>();
  while (left.length > 0) {
    // The first task that waits for no task behind it; in a circle of waits the first one.
    const next = left.find((task) => !left.some((other) => other !== task && task.pending.includes(other.name))) ?? left[0];
    left = left.filter((task) => task !== next);
    places.set(next.name, { number: places.size + 1, waitsForUser: next.asks && !next.merging && !next.starting && !stepAt.has(next.name) });
  }
  return places;
}
