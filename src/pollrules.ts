// The rules that decide what the window starts, sends or drops by itself (ticket
// the-rules-of-the-poll-move-out-of-main). They stood in main.ts, which no test can import.
// No access to the page, the clock or the storage, so a test can load this file with Node
// (tests/pollrules.test.ts). main.ts gives the facts and does the result. A fact that is a function is
// costly or changes something: the rule asks it only when the facts before it leave the result open.
import { mergeOffered } from "./merged.ts";
import type { ReadTimes } from "./workstart.ts";

/** The part of a task that `workRuns` reads. */
export interface RunTask {
  workers: readonly { state: string | null }[];
  info: { state: string; report: object | null; elsewhere?: boolean } | null;
}

/** A worker of the task runs or waits. */
function liveWorker(workers: readonly { state: string | null }[]): boolean {
  return workers.some((worker) => worker.state === "working" || worker.state === "blocked");
}

/**
 * The tasks whose work runs edit the project now: the script state is `approved` or `working` and
 * a worker of the task runs or waits. A task just approved has no worker in the list yet; until its
 * report exists it counts too. `held` says whether a stopped run keeps its place, and counts the stop.
 */
export function workRuns<T extends RunTask>(tasks: readonly T[], held: (task: T) => boolean): T[] {
  return tasks.filter((task) => {
    const info = task.info;
    if (info?.state !== "approved" && info?.state !== "working") return false;
    // A run of another computer edits nothing here (ticket second-computer).
    if (task.workers.length === 0) return info.report === null && !info.elsewhere;
    // A run that stopped at a connection error keeps its place until its Continue went out (ticket a-work-run-that-ends-on-an-api-error).
    return liveWorker(task.workers) || held(task);
  });
}

/** The facts of a waiting reply and its task. */
export interface ReplyStandFacts {
  /** The script state of the task, or null without info. */
  state: string | null;
  /** The time of its report, or null without a report. */
  report: number | null;
  /** Its work run or its plan run ended without a result. */
  lost: boolean;
  /** A worker of it runs or waits. */
  live: boolean;
  /** The time of the report that the reply is for; 0 for a run without a report. */
  replyReport: number;
}

/**
 * A waiting reply still has its worker: the task is not stopped, its report is the one that the reply is
 * for, and no worker of it runs. Else the worker went on without it.
 */
export function replyStands(facts: ReplyStandFacts): boolean {
  if (facts.state === null || facts.state === "stopped") return false;
  // A Continue of a work run that ended without a report has no report (ticket a-work-run-that-ended-without-a-report),
  // nor has the Continue of a plan run that stopped at an error (ticket a-run-that-stopped-at-a-login-or-limit).
  const kept = facts.report !== null || facts.lost;
  return kept && (facts.report ?? 0) === facts.replyReport && !facts.live;
}

/** What the window knows of one waiting reply. */
export interface ReplyFacts {
  /** Its task is in the list and `replyStands` holds. */
  stands: boolean;
  /** When this window first saw a reply of another window, else 0. */
  seen: number;
  /** Its task is busy, or the worker script refused it for a work folder in the last 60 s. */
  held: boolean;
}

/** The queue of the replies and the lists of one project. */
export interface WaitingFacts<R> {
  /** The project key. */
  folder: string;
  /** The last read of the task list of the project failed. */
  readFailed: boolean;
  /** The replies of all projects by `queueKey`, in queue order. */
  queue: Iterable<readonly [string, R]>;
  /** When the lists of the project were read. */
  reads: ReadTimes;
  /** The facts of one reply of this project, by its key and the name of its task. */
  look: (key: string, name: string, reply: R) => ReplyFacts;
}

/**
 * The replies of a project that wait for the checkout and can go out (`due`), and the keys of the
 * replies to drop (`gone`), both in queue order. A reply whose task is gone or stopped, whose report
 * changed, or whose worker runs again is dropped: the worker went on without it. A held reply stays.
 * A reply of another window can be newer than the lists of this one: it is dropped only by newer lists.
 */
export function waitingReplies<R>(facts: WaitingFacts<R>): { due: R[]; gone: string[] } {
  const due: R[] = [];
  const gone: string[] = [];
  // An old list drops no reply and sends none (ticket a-failed-read-of-the-task-list-drops-no).
  if (facts.readFailed) return { due, gone };
  for (const [key, reply] of facts.queue) {
    const at = key.lastIndexOf("\n");
    if (key.slice(0, at) !== facts.folder) continue;
    const { stands, seen, held } = facts.look(key, key.slice(at + 1), reply);
    if (!stands) {
      if (Math.min(facts.reads.tasks, facts.reads.workers) >= seen) gone.push(key);
      continue;
    }
    // A reply that the worker script refused for a work folder waits 60 s (ticket the-page-lets-more-than-one-work-run).
    if (!held) due.push(reply);
  }
  return { due, gone };
}

/** The end of a start that Dispatch made by itself. Each refusal can note its wait and take the error off the card. */
export interface RefusedStart {
  /** The work run started. */
  started: boolean;
  /** The time of the plan with its written decisions, or null when they were not written. */
  written: number | null;
  /** The script refused it for the branch of another task in the checkout. */
  branchRefusal: () => boolean;
  /** The script refused it for a merge. */
  mergeRefusal: () => boolean;
  /** The script refused it for a work folder. */
  folderRefusal: () => boolean;
  /** The script refused it for a running work run of another task in the files of this task (ticket an-approval-waits-while-a-running-work). */
  runRefusal: () => boolean;
}

/**
 * The plan time with which the approval of a refused start waits in the queue, or null when it does not
 * wait: it started, its plan was not written, or the error is no wait and stays on the card.
 */
export function queueRefused(facts: RefusedStart): number | null {
  if (facts.started || facts.written === null) return null;
  return facts.branchRefusal() || facts.mergeRefusal() || facts.folderRefusal() || facts.runRefusal() ? facts.written : null;
}

/** The facts of a waiting approval besides the project. */
export interface ApprovalFacts {
  /** The time of the plan in the task list, 0 without a plan. */
  planTime: number;
  /** The time of the plan that the user approved. */
  approvedTime: number;
  /** The plan can start: it is ready, or its work run started on another computer. */
  ready: boolean;
  /** Files of the task have changes that no commit holds. */
  changedFiles: boolean;
  /** A click of the task runs. */
  busy: boolean;
  /** The worker script refused the start for a work folder in the last 60 s. */
  refused: boolean;
  /** A running work run of another task in the files of the task holds it. Ends a wait that is over. */
  otherRun: () => boolean;
}

/**
 * What holds a waiting approval besides the project: `blocked` stays also in a free project, `waits` ends by
 * itself, `refused` keeps the turn of the approval.
 */
export function approvalHolds(facts: ApprovalFacts): { blocked: boolean; waits: boolean; refused: boolean } {
  return {
    // An older time: the list was read before the decisions were written.
    // A change in a file of the task keeps it queued; the next one can start (ticket leftover-files-block-tasks).
    blocked: facts.planTime !== facts.approvedTime || !facts.ready || facts.changedFiles,
    // A fresh refusal for a work folder keeps it queued for 60 s too (ticket the-page-lets-more-than-one-work-run).
    // A running work run of another task in the files of the task keeps it queued until it has ended (ticket an-approval-waits-while-a-running-work).
    waits: facts.busy || facts.refused || facts.otherRun(),
    // Only that refusal: the approval keeps its turn before the answers below it (ticket small-faults-of-the-start-and-merge).
    refused: facts.refused && !facts.busy && !facts.otherRun(),
  };
}

/** The facts of a task with a branch. The functions are costly: each draw asks this rule for each task. */
export interface MergeWaitFacts {
  info: {
    state: string;
    report: object | null;
    header: { state: string; needs: string } | null;
    branch?: { exists: boolean; merge: string } | null;
  } | null;
  /** A worker of the task runs or waits. */
  live: boolean;
  /** Its plan or a question of its report waits for the user. */
  open: () => boolean;
  /** An answer of the user waits in the queue for its worker. */
  queued: () => boolean;
  /** An answer of the user goes to its worker now. */
  sending: () => boolean;
  /** An agent picks the checks of the task now. */
  picking: () => boolean;
}

/**
 * Whether the branch of a task waits for the Merge click (ticket task-branches): the branch exists and
 * is not merged, its work run ended (a report, or the task was stopped), no worker of the task runs,
 * no plan and no question waits for the user.
 */
export function mergeWaits(facts: MergeWaitFacts): boolean {
  const info = facts.info;
  const branch = info?.branch;
  if (!info || !branch?.exists || branch.merge) return false;
  if (!info.report && info.state !== "stopped") return false;
  if (facts.open()) return false;
  // Merge only a done report with no answer in the queue or on its way (ticket 1): a queued answer leaves no open question.
  if (!mergeOffered({ report: info.header?.state, stopped: info.state === "stopped", queued: facts.queued(), sending: facts.sending() })) return false;
  // A work run that waits for the merge of other tasks has nothing to merge yet (ticket a-task-that-waits-for-the-merge-of).
  if (info.header?.needs === "merge") return false;
  // The picked checks run at the merge: the merge waits for the pick (ticket test-picker-an-agent-picks-the-checks).
  if (facts.picking()) return false;
  return !facts.live;
}
