// One work run per project (ticket one-work-run-race). Dispatch starts a work run by calling the
// verb `approve` of the worker script. That call takes seconds: the script writes the state file of
// the task late, and the new session shows in `claude agents` later still. The rule "no work run
// runs" of main.ts reads the last task list and the last worker list, so during the call it saw
// nothing, and the next poll started the next plan (four starts within seven seconds on 2026-11-14).
// The start lease closes that gap: Dispatch claims it before the call, in the same tick, and it
// holds until a task read and a worker read of the project began after the call ended. From then on
// the state file and the session show the work run.
// No imports and no access to the page, so a test can load this file with Node
// (tests/workstart.test.ts). main.ts gives the facts, because only it knows the tasks and workers.

/** The start of a work run that Dispatch called and whose result the lists may not show yet. */
interface StartLease {
  task: string;
  /** The time the call ended well; null while it runs. */
  ended: number | null;
}

/** The times the last reads of a project began: its task list and the worker list of its host. */
export interface ReadTimes {
  tasks: number;
  workers: number;
}

/** The start leases of the projects, by project key. At most one per project. */
export class StartLeases {
  private readonly leases = new Map<string, StartLease>();

  /**
   * The task whose start holds the project, or null. A lease whose call ended well holds until a
   * task read and a worker read began after its end; then it goes.
   */
  holder(project: string, reads: ReadTimes): string | null {
    const lease = this.leases.get(project);
    if (!lease) return null;
    if (lease.ended !== null && reads.tasks > lease.ended && reads.workers > lease.ended) {
      this.leases.delete(project);
      return null;
    }
    return lease.task;
  }

  /** Claims the start of a task. Refused (false) while a lease of the project holds. */
  claim(project: string, task: string, reads: ReadTimes): boolean {
    if (this.holder(project, reads) !== null) return false;
    this.leases.set(project, { task, ended: null });
    return true;
  }

  /** The call of the start ended well at `now`: the lease holds until the next reads. */
  settle(project: string, task: string, now: number): void {
    const lease = this.leases.get(project);
    if (lease?.task === task && lease.ended === null) lease.ended = now;
  }

  /** The start failed: the project is free at once. */
  release(project: string, task: string): void {
    if (this.leases.get(project)?.task === task) this.leases.delete(project);
  }
}

/** A running work run of the project (ticket the-page-lets-more-than-one-work-run): its task. */
export interface WorkRun {
  task: string;
  /**
   * The run stopped at a connection error and keeps its place until its Continue went out (ticket
   * a-work-run-that-ends-on-an-api-error). It holds every other task like a running one.
   */
  held?: boolean;
}

/**
 * What holds every start of a project back. An uncommitted change holds only the task whose files it
 * touches (`StartCandidate.blocked`, ticket leftover-files-block-tasks), not the project.
 */
export interface BusyFacts {
  /** The task whose branch Dispatch merges now, or null. */
  merging: string | null;
  /** The running work runs of the project, in the order of the task list. */
  runs: readonly WorkRun[];
  /**
   * The work folders of the project (ticket the-page-lets-more-than-one-work-run): up to this many
   * work runs run at the same time. Absent or below 2: one work run at a time, as before.
   */
  slots?: number;
  /** The task of the start lease, or null. */
  leased: string | null;
  /**
   * "Merge folder" is on (ticket a-work-folder-that-only-merges): a merge takes no work folder, so the
   * work runs do not hold it, and it holds only its own task (`mergeHolder`, ticket
   * new-tasks-and-answers-start-while-a). Absent or false: a merge needs a free work folder and holds
   * the project, as before.
   */
  mergeFolder?: boolean;
  /**
   * The tasks of the group that merges now with one test run, in their order (ticket
   * dispatch-starts-the-groups-and-the-cards); `merging` names the first one. Absent or empty: no group merges.
   */
  mergeGroup?: readonly string[];
}

/** The number of work runs that can run in the project at the same time: 1 at least. */
function slotCount(facts: BusyFacts): number {
  const slots = Math.floor(facts.slots ?? 1);
  return Number.isFinite(slots) && slots > 1 ? slots : 1;
}

/**
 * The merge that holds a task, or null (ticket new-tasks-and-answers-start-while-a): with "Merge folder" on
 * a running merge holds only its own task, and a group each of its tasks; without it, every task of the project.
 */
export function mergeHolder(facts: Pick<BusyFacts, "merging" | "mergeFolder" | "mergeGroup">, task: string): string | null {
  return !facts.mergeFolder || facts.merging === task || facts.mergeGroup?.includes(task) ? facts.merging : null;
}

/**
 * Whether a work run of the project can start now. Run queue off does not hold it: it holds only New
 * tickets (ticket when-project-has-run-queue-disabled-it).
 * A merge or a start in flight holds the project; the running work runs hold it when they use every
 * work folder (ticket the-page-lets-more-than-one-work-run). With "Merge folder" on a merge does not
 * count: the choice of a task leaves out the merging one (`mergeHolder`).
 */
export function projectBusy(facts: BusyFacts): boolean {
  return (facts.merging !== null && !facts.mergeFolder) || facts.leased !== null || facts.runs.length >= slotCount(facts);
}

/**
 * The limit of pipeline work runs of a project (ticket pipeline-tickets-use-at-most-a-set): the
 * setting "Pipeline work folders" (0: no limit) and the tasks whose tickets have the mark pipeline.
 */
export interface PipelineCap {
  limit: number;
  tasks: readonly string[];
}

/**
 * The running pipeline tasks that hold the start of `task` (ticket pipeline-tickets-use-at-most-a-set),
 * or an empty list. They hold it only when `task` is a pipeline task, the limit is 1 or more, the
 * project has 2 or more work folders and that many other pipeline tasks run. Only running work runs
 * count (user decision 2).
 */
export function pipelineHolders(cap: PipelineCap | undefined, slots: number | undefined, runs: readonly WorkRun[], task: string): string[] {
  if (!cap || cap.limit < 1 || !cap.tasks.includes(task)) return [];
  if (slotCount({ merging: null, leased: null, runs, slots }) < 2) return [];
  const running = runs.map((run) => run.task).filter((name) => name !== task && cap.tasks.includes(name));
  return running.length >= cap.limit ? running : [];
}

/** The facts of `ticketFolder` for one task. */
export interface TicketFolderFacts {
  /** Work folder is on in the project. */
  workFolders: boolean;
  /** The work run of the task is working or blocked. */
  running: boolean;
  /** The merge of the task runs. */
  merging: boolean;
  /** The folder number from the cwd of its newest `[work]` worker, or null. */
  session: number | null;
  /** The ticket of the record of each work folder, from folder 1. */
  users: readonly (string | null)[];
  /** The task that an older host names as the user of folder 1 (the single field), or null. */
  legacyUser?: string | null;
  /** The name of the task. */
  task: string;
}

/**
 * The work folder number that a ticket card shows (ticket show-the-work-folder-of-a-ticket-on-its),
 * or null: only while the work run or the merge of the task runs, and only with Work folder on. A
 * record alone is stale (a work run leaves its record), so it never gives a label by itself. After an
 * answer moved to another folder, the worker list shows the old folder for some seconds: its record
 * names another task then, and the record that names this task gives the number (ticket
 * a-waiting-answer-goes-out-in-any-free).
 */
export function ticketFolder(facts: TicketFolderFacts): number | null {
  if (!facts.workFolders || (!facts.running && !facts.merging)) return null;
  const at = facts.users.indexOf(facts.task);
  if (facts.running && facts.session !== null) {
    const user = facts.users[facts.session - 1];
    return user && user !== facts.task && at >= 0 ? at + 1 : facts.session;
  }
  if (at >= 0) return at + 1;
  return facts.legacyUser === facts.task && facts.users.length === 0 ? 1 : null;
}

/** The facts of `answerFolderNote`. */
export interface AnswerFolderFacts {
  /** The number of work folders of the project. */
  slots: number;
  /** The names of the tasks whose work runs edit now. */
  runs: readonly string[];
  /** The task whose merge runs, or null. */
  merging: string | null;
  /** The ticket of the record of each work folder, from folder 1. */
  users: readonly (string | null)[];
  /** The names of the tasks that wait for an answer of the user. */
  waiting: readonly string[];
  /** The name of the task that starts. */
  task: string;
}

/**
 * The work folder where the work run of a task will start on top of a task that waits for an answer
 * (ticket 1), or null: when every free folder 1..slots has a record that names a waiting task, the
 * lowest one with that task; the answer then waits until a folder is free. A folder without a record counts as
 * free and not reserved; with no free folder the run waits anyway.
 */
export function answerFolderNote(facts: AnswerFolderFacts): { number: number; task: string } | null {
  const slots = Number.isFinite(facts.slots) ? Math.max(1, Math.floor(facts.slots)) : 1;
  const busy = new Set(facts.runs);
  if (facts.merging !== null) busy.add(facts.merging);
  let first: { number: number; task: string } | null = null;
  for (let number = 1; number <= slots; number++) {
    const user = facts.users[number - 1] ?? null;
    if (user !== null && busy.has(user)) continue;
    if (user === null || user === facts.task || !facts.waiting.includes(user)) return null;
    first ??= { number, task: user };
  }
  return first;
}

/** The facts of `folderUse`. */
export interface FolderUseFacts {
  workFolders: boolean;
  slots: number;
  /** The names of the tasks whose work runs edit now. */
  runs: readonly string[];
  /** The task whose merge runs, or null. */
  merging: string | null;
}

/**
 * The work folders in use and the share for the bar of a project (ticket
 * add-indicator-how-many-workfolder-have): the distinct running tasks plus a merge of another task,
 * capped at the slots; the slots are at least 1.
 */
export function folderUse(facts: FolderUseFacts): { used: number; slots: number; share: number } {
  const slots = Number.isFinite(facts.slots) ? Math.max(1, Math.floor(facts.slots)) : 1;
  const names = new Set(facts.runs);
  if (facts.merging !== null) names.add(facts.merging);
  const used = Math.min(names.size, slots);
  return { used, slots, share: used / slots };
}

/** The text before the bar of the work folders and its tooltip (ticket this-bar-needs-better-explanation). */
export function folderUseLabel(workFolders: boolean, use: { used: number; slots: number }): { label: string; title: string } {
  if (workFolders) {
    return {
      label: `Worktrees ${use.used}/${use.slots}`,
      title: `Worktrees: ${use.used} of ${use.slots} in use. Each running task works in its own work folder (worktree).`,
    };
  }
  return use.used > 0
    ? { label: "Folder busy", title: "The project folder is in use by a task." }
    : { label: "Folder free", title: "The project folder is free. No task works in it now." };
}

/**
 * The sign of a project that Dispatch cannot watch (ticket a-project-that-dispatch-cannot-watch): null without a reason.
 * `failed`: the last read of its task list failed, which goes first (ticket a-failed-read-of-the-task-list-drops-no).
 */
export function watchSignLabel(reason: string | null | undefined, failed = false): { text: string; title: string } | null {
  if (failed) return { text: "⚠ Read failed", title: "Dispatch could not read this project. The window shows the last list. Answers and approvals wait until the read works again." };
  const why = reason?.trim();
  if (!why) return null;
  return { text: "⚠", title: `${why}\nThe window still updates. This project costs the computer more work.` };
}

/** The sign of the files of `.dispatch/new-tickets` that Dispatch could not read (ticket the-ticket-list-survives-a-stop-during-a): null without a file. */
export function ticketFileSign(files: readonly string[]): { text: string; title: string } | null {
  if (files.length === 0) return null;
  const one = files.length === 1;
  return {
    text: one ? `⚠ Ticket file not read: ${files[0]}` : `⚠ ${files.length} ticket files not read`,
    title: `Dispatch could not read ${one ? "this ticket file" : "these ticket files"}:\n${files.map((name) => `.dispatch/new-tickets/${name}`).join("\n")}\nDispatch tries again by itself. Save ${one ? "the file" : "each file"} as UTF-8 text, then its tickets come in.`,
  };
}

/** The facts of the task whose work run refused a start, and the time of that refusal. */
export interface RunWaitFacts {
  /** The state of the holder task, or null when it is gone. */
  state: string | null;
  /** The time of the report of the holder task, or null without one. */
  reportModified: number | null;
  /** The work run of the holder ended for good without its report. */
  lost: boolean;
  /** The time of the refusal. */
  at: number;
}

/**
 * True while the work run of the holder still holds the start (ticket an-approval-waits-while-a-running-work):
 * the holder is approved or working, has no report newer than the refusal, and its run is not lost.
 */
export function runWaitHolds(holder: RunWaitFacts): boolean {
  if (holder.state !== "approved" && holder.state !== "working") return false;
  if (holder.reportModified !== null && holder.reportModified > holder.at) return false;
  return !holder.lost;
}

/**
 * The card text of a start that prepares a work folder (ticket approve-in-the-decisions-window-stays-on):
 * the title with the folder number, and the last line of the set-up log, or a plain line without one.
 */
export function startingText(folder: number, line: string): { title: string; line: string } {
  const last = line.trim();
  return { title: `Starting · preparing work folder ${folder}`, line: last ? `Set-up: ${last}` : "Set-up command runs" };
}

/** A task of the project as the choice of a start sees it. */
export interface StartCandidate {
  name: string;
  /** The plan run is done and its plan waits for the user. */
  ready: boolean;
  /** The plan has a HOLD decision. */
  hold: boolean;
  /** A click of the task runs now. */
  busy: boolean;
  /** The time of the plan file, or null without a plan. */
  planTime: number | null;
  /** The time of the plan file at the earlier automatic try, if one was made. */
  tried: number | undefined;
  /** A running action approves this plan by itself (ticket project-actions). */
  auto?: boolean;
  /** An uncommitted change touches a file of the task (ticket leftover-files-block-tasks), of a running task or a forgotten one: it does not start. */
  blocked?: boolean;
  /** The plan has no decisions (ticket simpler-process): it starts with the setting "Start plans without decisions". */
  plain?: boolean;
  /** A part of a chain whose parent did not tick the night box (ticket subtickets): night mode does not start it. */
  nightHold?: boolean;
  /** A decision takes a recommended option that the planner guessed (ticket a-recommended-option-shows-where-it): night mode does not start it. */
  guess?: boolean;
}

/** The facts of one project at one poll. */
export interface StartFacts extends BusyFacts {
  /** The first plan that the user approved while the project was not free and that can start now, or null. */
  queued: string | null;
  /** The setting "Approve plans automatically" of the project. */
  auto: boolean;
  /** Night mode of the host of the project. */
  night: boolean;
  /** The switch "Fully autonomous" of the project (ticket add-a-fully-autonomous-switch-right-to); absent = off. */
  autonomous?: boolean;
  /** The setting "Start plans without decisions" of the project (ticket simpler-process); absent = off. */
  plain?: boolean;
  /** The other task whose branch the main checkout is on, or null: no start until the switch back. */
  checkout?: string | null;
  /** The tasks in the order of the task list. */
  tasks: StartCandidate[];
  /** The limit of pipeline work runs (ticket pipeline-tickets-use-at-most-a-set); absent = no limit. */
  pipeline?: PipelineCap;
}

/**
 * How a start came: an approval of the user that waited, night mode, the setting "Approve plans
 * automatically", or a plan without decisions with the setting "Start plans without decisions".
 */
export type StartKind = "queued" | "night" | "auto" | "plain";

/**
 * The one task to start at this poll, or null. Nothing starts while the project is busy. An
 * approval of the user that waited comes first; then the first ready plan without HOLD, not busy,
 * and not tried before with the same plan file, with the setting or night mode on, or of a task
 * that a running action approves by itself (ticket project-actions), or a plan without decisions with
 * the setting "Start plans without decisions" (ticket simpler-process). A blocked task is skipped, and
 * the next one can start (ticket leftover-files-block-tasks). It needs no look at who made the change: a
 * running work run holds the project until its end. A plain plan with that setting gets the
 * kind "plain", also in night mode, so the window knows why it started. Tasks whose plans name
 * the same file start at the same time (ticket two-tasks-on-the-same-files-run-together). A pipeline
 * task over the limit of pipeline work runs waits, also as the queued approval, and the next task can
 * start (ticket pipeline-tickets-use-at-most-a-set). While a merge runs in the merge folder, only the
 * merging task is skipped (ticket new-tasks-and-answers-start-while-a). With "Fully autonomous" on, a
 * HOLD, a guess and a missing night box hold no plan (ticket add-a-fully-autonomous-switch-right-to, user
 * decision 1): the kind is then "night", because only that way writes the choices into the plan.
 */
export function chooseStart(facts: StartFacts): { task: string; kind: StartKind } | null {
  if (projectBusy(facts)) return null;
  // The checkout stays on the branch of another task until Dispatch switches it back; the script refuses a start then.
  const held = (name: string) => !!facts.checkout && facts.checkout !== name;
  const capped = (name: string) => pipelineHolders(facts.pipeline, facts.slots, facts.runs, name).length > 0;
  const merges = (name: string) => mergeHolder(facts, name) !== null;
  if (facts.queued && !merges(facts.queued) && !capped(facts.queued)) return held(facts.queued) ? null : { task: facts.queued, kind: "queued" };
  const plain = (task: StartCandidate) => !!facts.plain && !!task.plain;
  // A part without the night box does not start by night mode; the other ways start it as by day (ticket subtickets).
  // Nor a plan with a guessed recommended option; the other ways start it (ticket a-recommended-option-shows-where-it, user decision 2).
  const night = (task: StartCandidate) => !!facts.autonomous || (facts.night && !task.nightHold && !task.guess);
  const task = facts.tasks.find((task) => !held(task.name) && !merges(task.name) && task.ready && (!task.hold || !!facts.autonomous) && !task.busy && !task.blocked && !capped(task.name) && task.planTime !== null && task.tried !== task.planTime && (facts.auto || night(task) || !!task.auto || plain(task)));
  if (!task) return null;
  return { task: task.name, kind: plain(task) ? "plain" : night(task) ? "night" : "auto" };
}

/** Other tasks use every work folder. The own place of the task does not count (ticket a-waiting-answer-goes-out-in-any-free). */
export function foldersFull(facts: BusyFacts, task: string): boolean {
  return facts.runs.filter((run) => run.task !== task).length >= slotCount(facts);
}

/** A click of the user that waits in the queue of a project: the task and the time of the click. */
export interface QueuedClick {
  task: string;
  at: number;
  /**
   * For a reply with several work folders: the other task that uses the work folder of the session of
   * this task now, or null. The reply then goes to another free folder, and waits only while other
   * tasks use all of them (ticket a-waiting-answer-goes-out-in-any-free).
   */
  folder?: string | null;
}

/** The facts of one project for a reply that waits in the queue (ticket an-answer-waits-in-the-queue-while). */
export interface QueuedFacts extends BusyFacts {
  /** The other task whose branch the main checkout is on, or null. */
  checkout: string | null;
  /** The waiting replies of the project: answers, a Confirm or a Continue, in the order of the clicks. */
  replies: readonly QueuedClick[];
}

/**
 * The task whose waiting reply goes to its worker at this poll, or null. Nothing goes while the project
 * is busy (as `chooseStart`) or while the checkout is on the branch of another task. The oldest reply
 * that can go is the next one, and every approval waits for it (`answerWaits`, ticket
 * a-waiting-answer-gets-the-next-free-work). A place in the order of the user goes before the click times (`nextStep`).
 * With several work folders a reply goes to the folder of its session, or to another free folder while
 * another task uses that one (ticket a-waiting-answer-goes-out-in-any-free). So it waits only for a
 * merge, a start in flight, a free folder while other tasks use all of them (`foldersFull`), or the checkout.
 * With "Merge folder" on only the reply of the merging task waits for the merge, and the next one goes
 * (ticket new-tasks-and-answers-start-while-a).
 * The reply of a held task (`WorkRun.held`, ticket a-work-run-that-ends-on-an-api-error) goes before every
 * other reply, and its own place does not hold it, also with one work folder.
 */
export function chooseQueued(facts: QueuedFacts): string | null {
  const several = slotCount(facts) >= 2;
  if ((facts.merging !== null && !facts.mergeFolder) || facts.leased !== null) return null;
  const held = (name: string) => !!facts.checkout && facts.checkout !== name;
  const keeps = (name: string) => facts.runs.some((run) => run.held && run.task === name);
  // With one work folder a running work run holds every reply; held runs do not hold each other.
  const full = (name: string) => !several && (keeps(name) ? facts.runs.some((run) => !run.held) : projectBusy(facts));
  const reply = [...facts.replies].sort((a, b) => Number(keeps(b.task)) - Number(keeps(a.task)) || a.at - b.at).find((reply) => !held(reply.task) && mergeHolder(facts, reply.task) === null && !full(reply.task) && !(several && !!reply.folder && foldersFull(facts, reply.task)));
  return reply?.task ?? null;
}

/** The facts of one ready plan for the words of its status at night (ticket task-card-show-that-night-mode-will). */
export interface NightPlanFacts {
  /** Night mode of the host of the project. */
  night: boolean;
  /** The switch "Fully autonomous" of the project (`StartFacts.autonomous`). */
  autonomous?: boolean;
  /** The plan has a HOLD decision, or it changes a guarded file. */
  hold: boolean;
  /** Only a guarded file holds the plan: no choice is open (`TaskInfo.guarded`). */
  guarded?: boolean;
  /** The part has no night box (`StartCandidate.nightHold`). */
  nightHold: boolean;
  /** A decision takes a guessed recommended option (`StartCandidate.guess`). */
  guess: boolean;
  /** Another way than night mode starts this plan: a setting of the project or a running action (`chooseStart`). */
  auto?: boolean;
  /** An uncommitted change touches a file of the task (`StartCandidate.blocked`). */
  blocked: boolean;
  /**
   * The running task that made every such change (`changesOfRun`, ticket
   * night-mode-does-not-hold-a-plan-for-the), or null; absent or null: the changes are forgotten ones.
   */
  blockedBy?: string | null;
  /** An automatic try was made for the same plan file (`StartCandidate.tried`). */
  tried: boolean;
  /** The task whose branch Dispatch merges now, or null. */
  merging: string | null;
  /**
   * The tasks that use every work folder of the project now, with several work folders (ticket
   * the-page-lets-more-than-one-work-run); absent or empty while a folder is free.
   */
  folders?: readonly string[];
  /**
   * The running pipeline tasks that use the limit of pipeline work runs, and the limit (ticket
   * pipeline-tickets-use-at-most-a-set); absent or with no tasks while the plan is not held by it.
   */
  pipeline?: { tasks: readonly string[]; limit: number };
  /**
   * The other task that holds this plan, or null: the work run or the start lease with one work
   * folder.
   */
  running: string | null;
  /** The other task whose branch the main checkout is on, or null. */
  checkout: string | null;
}

/**
 * The running task that made all uncommitted changes in the files of a plan, or null (ticket
 * night-mode-does-not-hold-a-plan-for-the): the first run that started at or before the time of the
 * oldest change (`TaskInfo.leftoversSince`). An unknown time or start gives null, so the plan waits
 * for the user. The worker script has the same rule for an approval of the user (`Running-Holder`).
 */
export function changesOfRun(since: number | null | undefined, runs: readonly { task: string; started: number | null }[]): string | null {
  if (since == null) return null;
  return runs.find((run) => run.started !== null && run.started <= since)?.task ?? null;
}

/**
 * What night mode does with one ready plan: null with night mode off; `approves` with the words that
 * say what it waits for; or not `approves` with the reason that the plan waits for the user. It
 * mirrors `chooseStart`: a plan that `chooseStart` never starts at night does not get `approves`
 * (ticket task-card-show-that-night-mode-will). The reasons that never clear by themselves come first.
 * Changes of the running work run clear with its commit, so they do not hold the plan. Until then
 * `chooseStart` starts nothing, because that run holds the project; changes that it leaves behind
 * hold the plan again, for the run is gone then. A plan that only another automatic start takes (`auto`)
 * gets the words of Dispatch and `byDay` (ticket small-faults-of-the-start-and-merge), and so does each
 * plan with "Fully autonomous" on, which no HOLD, guess or missing night box holds.
 */
export function nightPlan(facts: NightPlanFacts): { approves: true; text: string; byDay?: true } | { approves: false; why: string } | null {
  const autonomous = !!facts.autonomous;
  if (!facts.night && !autonomous) return null;
  const auto = facts.auto || autonomous;
  if (facts.hold && !autonomous) return { approves: false, why: facts.guarded ? "a guarded file" : "a HOLD decision" };
  if (facts.guess && !auto) return { approves: false, why: "a recommended option that the planner guessed or left out" };
  if (facts.nightHold && !auto) return { approves: false, why: "night mode may not start this part" };
  if (facts.blocked && !facts.blockedBy) return { approves: false, why: "changed files of this task" };
  if (facts.tried) return { approves: false, why: "night mode does not try this plan again" };
  const byDay = autonomous || facts.guess || facts.nightHold;
  const approves = (when: string) => ({ approves: true as const, text: `${byDay ? "Dispatch approves it by itself" : "night mode approves it"} ${when}`, ...(byDay ? { byDay: true as const } : {}) });
  if (facts.merging) return approves(`after the merge of ${facts.merging}`);
  if (facts.folders && facts.folders.length > 0) return approves(`when a work folder is free (${facts.folders.join(", ")} ${facts.folders.length === 1 ? "uses one" : "use them"})`);
  if (facts.pipeline && facts.pipeline.tasks.length > 0) {
    const { tasks, limit } = facts.pipeline;
    return approves(`when a pipeline work run ends (${tasks.join(", ")} ${tasks.length === 1 ? "uses" : "use"} the limit of ${limit})`);
  }
  if (facts.running) return approves(`after the work run of ${facts.running}`);
  if (facts.checkout) return approves(`after the checkout leaves ${facts.checkout}'s branch`);
  return approves("now");
}

/**
 * The numbers of the decisions whose recommended option the planner guessed (ticket
 * a-recommended-option-shows-where-it): not HOLD, and the first option has the source `guess` or
 * none (`""`, user decision 1). An option without the field (an older host) does not count. A
 * decision that is not HOLD and has no option counts too: it has no answer to take.
 */
export function guessedDefaults(decisions: readonly { number: number; hold: boolean; options: readonly { source?: string }[] }[]): number[] {
  return decisions.filter((decision) => !decision.hold && (decision.options.length === 0 || decision.options[0]?.source === "guess" || decision.options[0]?.source === "")).map((decision) => decision.number);
}

/** A task of the project as the night merge sees it (ticket task-branches-blocked-work). */
export interface MergeCandidate {
  name: string;
  /** The branch of the task waits for the Merge click. */
  waits: boolean;
  /** The state line of the report (done, needs-decision, failed), or null. */
  state: string | null;
  /** A click of the task runs now. */
  busy: boolean;
  /** Night mode or auto-merge tried this merge already for the same report time. */
  tried: boolean;
  /** The task cannot merge yet: the checkout is on its branch, or its files have uncommitted changes. */
  held?: boolean;
  /** The time of the report file in milliseconds, or null: the tasks merge in the order of their done reports. */
  reportTime?: number | null;
}

/** The facts of one project for the night merge and for "Auto-merge finished tasks". */
export interface MergeFacts extends BusyFacts {
  /** Night mode of the host of the project. */
  night: boolean;
  /** The switch "Auto-merge finished tasks" of the project (ticket create-project-settings-option-to-auto). */
  auto?: boolean;
  /**
   * The switch "Fully autonomous" of the project (`StartFacts.autonomous`, ticket
   * fully-autonomous-merges-every-finished): it counts as `auto` and needs no gate command.
   */
  autonomous?: boolean;
  /** The project has a gate command: Dispatch merges by itself only behind a check that passes. */
  gate: boolean;
  /** The tasks in the order of the task list. */
  tasks: MergeCandidate[];
}

/**
 * The task whose branch Dispatch merges by itself at this poll, or null (ticket
 * task-branches-blocked-work): night mode or the switch "Auto-merge finished tasks" on, a gate command,
 * the project not busy and no click of any of its tasks running, and the task with the oldest done report
 * (with several work folders a merge runs while work runs run, as long as a folder is free, and one
 * merge at a time: ticket the-page-lets-more-than-one-work-run)
 * whose branch waits for Merge and that has no earlier try for that report. The report times count only for tasks
 * without a place in the order of the user (`nextStep`). With the switch on, a held task is
 * skipped and keeps its try. The merge runs the gate first, so a check that fails merges nothing and
 * the branch waits for the user. With "Merge folder" on (ticket a-work-folder-that-only-merges) the merge
 * takes no work folder, so the work runs do not hold it: only another merge or a start in flight does.
 * "Fully autonomous" merges as the switch "Auto-merge finished tasks", also without a gate command (ticket
 * fully-autonomous-merges-every-finished).
 */
export function chooseNightMerge(facts: MergeFacts): string | null {
  const busy = facts.mergeFolder ? facts.merging !== null || facts.leased !== null : projectBusy(facts);
  const auto = facts.auto || facts.autonomous;
  if ((!facts.night && !auto) || (!facts.gate && !facts.autonomous) || busy || facts.tasks.some((task) => task.busy)) return null;
  // The order of the done reports (ticket auto-merge-keep-finish-order-and-re-gate): the oldest report first,
  // a task without a report time last. A tried task was refused and waits for the user; a held task (with the
  // switch on) waits for the user too, and the next task merges meanwhile.
  const order = facts.tasks
    .filter((task) => task.waits && task.state === "done")
    .sort((a, b) => (a.reportTime ?? null) === (b.reportTime ?? null) ? 0 : a.reportTime == null ? 1 : b.reportTime == null ? -1 : a.reportTime - b.reportTime);
  for (const task of order) {
    if (task.tried) continue;
    if (auto && task.held) continue;
    return task.name;
  }
  return null;
}

/** One approval in the queue of a window: `queueKey`, the plan time that it approved, and the time of the click. */
export interface QueuedApproval {
  key: string;
  planTime: number;
  at: number;
}

/** One listed task for the markers of approvals (ticket work-run-starts-minutes-after-resume). */
export interface MarkTask {
  key: string;
  /** The plan waits for Approve (`planReady` of main.ts). */
  ready: boolean;
  planTime: number | null;
  /** The plan time of the host marker of a waiting approval; null or absent without one. */
  approved?: number | null;
  /** The time of the marker, the click; absent from an older host. */
  approvedAt?: number | null;
  /** The marker came from a Dispatch window, not from the phone; absent from an older host. */
  desktop?: boolean;
}

/** The facts of one task read of a window for the markers of approvals. */
export interface MarkFacts {
  /** The queue of the window, in its order. */
  queue: readonly QueuedApproval[];
  tasks: readonly MarkTask[];
  /** The keys that an earlier read showed with a marker. */
  seen: ReadonlySet<string>;
  /** The keys whose marker came from the phone. */
  phone: ReadonlySet<string>;
  /** The click time of a marker from an older host, which gives none. */
  now: number;
}

/**
 * The queue of a window after a task read (ticket work-run-starts-minutes-after-resume). A waiting
 * approval has a marker on the host, from the phone or from any Dispatch window, so the window that
 * drives the host starts it whichever window took the click. A marker of the plan that waits joins the
 * queue, new ones in the order of their clicks. A marker seen before that went while the plan still
 * waits leaves the queue: the user took the approval back elsewhere. A queued approval that no read
 * showed with a marker stays: its marker may not be written yet, or the host is older.
 */
export function adoptMarks(facts: MarkFacts): { queue: QueuedApproval[]; seen: Set<string>; phone: Set<string>; changed: boolean } {
  const seen = new Set(facts.seen);
  const phone = new Set(facts.phone);
  const queue = [...facts.queue];
  const added: QueuedApproval[] = [];
  let changed = false;
  for (const task of facts.tasks) {
    if (task.ready && task.planTime !== null && task.approved === task.planTime) {
      seen.add(task.key);
      if (task.desktop) phone.delete(task.key);
      else phone.add(task.key);
      if (!queue.some((entry) => entry.key === task.key)) added.push({ key: task.key, planTime: task.planTime, at: task.approvedAt ?? facts.now });
    } else if (task.ready && seen.has(task.key)) {
      seen.delete(task.key);
      phone.delete(task.key);
      const at = queue.findIndex((entry) => entry.key === task.key);
      if (at >= 0) {
        queue.splice(at, 1);
        changed = true;
      }
    }
  }
  added.sort((a, b) => a.at - b.at);
  return { queue: [...queue, ...added], seen, phone, changed: changed || added.length > 0 };
}

/**
 * An approval of the user that waits in the queue of a project (ticket a-queue-view-shows-the-order-of-all).
 * It has no click time: the order of the queue counts, and each reply that can go goes before it.
 */
export interface StepApproval {
  task: string;
  /** It cannot start, also in a free project: a file of the task has uncommitted changes, or its plan is not ready. */
  blocked: boolean;
  /** Something that ends by itself holds it: a click that runs, a refusal of the last 60 s, or the work run of another task. */
  waits: boolean;
  /** `waits` is only a refusal of the last 60 s for a work folder. */
  refused?: boolean;
}

/** A reply of the user that waits in the queue of a project. */
export interface StepReply extends QueuedClick {
  /** A click that runs or a refusal of the last 60 s holds it. */
  waits?: boolean;
  /** `waits` is only a refusal of the last 60 s for a work folder. */
  refused?: boolean;
}

/** A task that can merge by itself, with the part of `held` that a free work folder does not end. */
export interface StepMerge extends MergeCandidate {
  /** Uncommitted changes in its files, or the checkout on its branch. */
  stuck?: boolean;
  /** The branch that it merges into: a group has one (ticket dispatch-starts-the-groups-and-the-cards). */
  base?: string;
  /** It merges without a group, because its last group could not run. */
  alone?: boolean;
}

/** All facts of one project for the choice of its next step (ticket a-queue-view-shows-the-order-of-all). */
export interface StepFacts extends BusyFacts {
  /** Night mode of the host of the project. */
  night: boolean;
  /** The switch "Fully autonomous" of the project (`StartFacts.autonomous`). */
  autonomous?: boolean;
  /** The setting "Approve plans automatically". */
  auto: boolean;
  /** The setting "Start plans without decisions". */
  plain: boolean;
  /** The switch "Auto-merge finished tasks". */
  autoMerge: boolean;
  /** The project has a gate command. */
  gate: boolean;
  /**
   * The most tasks that merge together with one test run (ticket dispatch-starts-the-groups-and-the-cards), 2 to
   * 10; 0 or absent (an older host): no group can run, and each task merges alone.
   */
  groupSize?: number;
  /** The other task whose branch the main checkout is on, or null. */
  checkout: string | null;
  /** The limit of pipeline work runs. */
  pipeline?: PipelineCap;
  /**
   * The names of the tasks with a place in the order of the user, in that order (ticket
   * the-user-sets-the-order-of-the-queue-by); absent or empty: the user set none. A task that waits for
   * nothing now can have a place too.
   */
  order?: readonly string[];
  /**
   * The task with the mark "First" (ticket a-button-do-this-first-moves-a-task-to), which then stands on top
   * of `order`; null or absent: no task has it.
   */
  first?: string | null;
  /**
   * The names of the tasks that are the next part of a chain (ticket the-next-part-of-a-chain-starts-next-and):
   * the part before it is done. Absent or empty: there is none.
   */
  next?: readonly string[];
  /**
   * The task that checks again after a merge (`mergeHold` of recheck.ts, ticket
   * a-task-that-repeats-its-gate-holds-the): no other task merges by itself before it. Null or absent: there is none.
   */
  mergeHold?: string | null;
  /** The waiting approvals in the order of the queue, for the tasks without a place. */
  approvals: readonly StepApproval[];
  /** The waiting replies in the order of the clicks. */
  replies: readonly StepReply[];
  /** The tasks in the order of the task list, as `chooseStart` sees them. */
  starts: readonly StartCandidate[];
  /** The tasks in the order of the task list, as `chooseNightMerge` sees them. */
  merges: readonly StepMerge[];
}

/** One step that Dispatch does by itself in a project: a merge, the send of a reply, or the start of a work run. */
export type Step = { kind: "merge"; task: string } | { kind: "reply"; task: string } | { kind: "start"; task: string; start: StartKind };

/**
 * The names with the tasks that have a place in the order of the user first, in that order; then the others
 * in the order given (ticket the-user-sets-the-order-of-the-queue-by).
 */
export function userOrdered(names: readonly string[], order: readonly string[]): string[] {
  return [...order.filter((name) => names.includes(name)), ...names.filter((name) => !order.includes(name))];
}

/**
 * The one step of a project at this poll, or null. The poll (`approvePlans` of main.ts) does this step,
 * and the Queue view shows the steps that follow (`takeOrder`), so both have one rule (ticket
 * a-queue-view-shows-the-order-of-all). Without an order of the user `ruleStep` gives it. Else (ticket
 * the-user-sets-the-order-of-the-queue-by) the Continue of a stopped run that keeps its folder goes first,
 * because that run holds nobody else. Then the first task of the order that can go on now takes its step: its
 * merge, its reply or its start. A task that cannot go on yet lets the next one pass. The merge of a task
 * without a place goes before the starts and the replies of the order (user decision 2), and the other
 * tasks without a place come last, by `ruleStep`: there a next part of a chain starts first. While a reply
 * waits for a work folder (`answerWaits`), no start of the order goes, so a started task goes on before a new one starts (ticket a-waiting-answer-gets-the-next-free-work).
 * The task with the mark "First" (ticket a-button-do-this-first-moves-a-task-to) is the first of the order, with
 * two more rules: its start and its reply also go before the merge of a task without a place and before each
 * reply; and its start, its reply or its merge that waits only for a work folder holds the replies below it while
 * other tasks use all folders: the lists can show the folder of a session as free before they show that its run
 * ended, and the reply would take the folder first. Its start or its reply that the script refused for a work
 * folder holds them until its next try, also while a folder looks free (ticket small-faults-of-the-start-and-merge).
 * While a task checks again after a merge (`mergeHold`), no other task merges, whatever its report time, its place or
 * its mark; the replies and the starts go on (ticket a-task-that-repeats-its-gate-holds-the).
 */
export function nextStep(given: StepFacts): Step | null {
  // The held merges stay in the list too, for the same reason as below.
  const facts = given.mergeHold ? { ...given, merges: given.merges.map((one) => (one.name === given.mergeHold ? one : { ...one, waits: false })) } : given;
  const { merging, runs, slots, leased, mergeFolder, mergeGroup, night, autonomous, checkout, pipeline } = facts;
  const order = facts.order ?? [];
  const first = facts.first ?? null;
  if (order.length === 0) return ruleStep(facts);
  const busy: BusyFacts = { merging, runs, slots, leased, mergeFolder, mergeGroup };
  // The merges that may not go stay in the list: a click that runs on one of them stops every merge.
  const merge = (may: (name: string) => boolean, now: BusyFacts = busy, merges = facts.merges): Step | null => {
    const task = chooseNightMerge({ ...now, night, auto: facts.autoMerge, autonomous, gate: facts.gate, tasks: merges.map((one) => (may(one.name) ? one : { ...one, waits: false })) });
    return task === null ? null : { kind: "merge", task };
  };
  let startWaits = false;
  let refusedWaits = false;
  const passes = (name: string) => !refusedWaits && (!startWaits || !foldersFull(busy, name));
  const reply = (may: (name: string) => boolean, now: BusyFacts = busy, replies = facts.replies): Step | null => {
    const task = chooseQueued({ ...now, checkout, replies: replies.filter((one) => !one.waits && may(one.task) && passes(one.task)) });
    return task === null ? null : { kind: "reply", task };
  };
  const start = (name: string, busy: BusyFacts, approvals = facts.approvals): Step | null => {
    const approved = approvals.some((one) => one.task === name && !one.blocked && !one.waits);
    const one = chooseStart({ ...busy, checkout, queued: approved ? name : null, auto: facts.auto, night, autonomous, plain: facts.plain, pipeline, tasks: facts.starts.filter((task) => task.name === name) });
    return one ? { kind: "start", task: one.task, start: one.kind } : null;
  };
  // The reply or the merge of the first task that could go if no work run used a folder.
  const waitsForFolder = (own: (name: string) => boolean): boolean => {
    const free = { ...busy, runs: [] };
    if (reply(own, free, facts.replies.map((one) => ({ ...one, folder: null })))) return true;
    // With a merge folder a merge waits for no work folder.
    return !mergeFolder && merge(own, free, facts.merges.map((one) => ({ ...one, held: !!one.stuck }))) !== null;
  };
  // The refused start or the refused reply of the first task that could go if no work run used a folder.
  const refusedHolds = (name: string): boolean => {
    const free = { ...busy, runs: [] };
    const approvals = facts.approvals.filter((one) => one.task === name && one.refused).map((one) => ({ ...one, waits: false }));
    if (approvals.length > 0 && pipelineHolders(pipeline, slots, runs, name).length === 0 && start(name, free, approvals)) return true;
    const replies = facts.replies.filter((one) => one.refused).map((one) => ({ ...one, folder: null, waits: false }));
    return reply((task) => task === name, free, replies) !== null;
  };
  const stopped = reply((name) => runs.some((run) => run.held && run.task === name));
  if (stopped) return stopped;
  const placed = (name: string) => order.includes(name);
  const free = merge((name) => !placed(name));
  const answers = answerWaits(facts);
  for (const name of order) {
    const own = (task: string) => task === name;
    const merged = merge(own);
    if (merged) return merged;
    const step = reply(own) ?? (answers && name !== first ? null : start(name, busy));
    if (step) return name === first ? step : (free ?? step);
    if (name !== first) continue;
    startWaits = (pipelineHolders(pipeline, slots, runs, name).length === 0 && start(name, { ...busy, runs: [] }) !== null) || waitsForFolder(own);
    refusedWaits = refusedHolds(name);
  }
  const rest = {
    ...facts,
    approvals: facts.approvals.filter((one) => !placed(one.task)),
    replies: facts.replies.filter((one) => !placed(one.task) && passes(one.task)),
    starts: facts.starts.filter((one) => !placed(one.name)),
    merges: facts.merges.map((one) => (placed(one.name) ? { ...one, waits: false } : one)),
  };
  return ruleStep(rest, answers);
}

/**
 * A reply waits for its turn, so no new start may take a work folder (ticket a-waiting-answer-gets-the-next-free-work):
 * it can go now, or the script refused it for a work folder in the last 60 s and it could go if no work run used
 * one. A reply that waits for something else, such as the merge of its own task or the checkout, holds no start.
 */
function answerWaits(facts: StepFacts): boolean {
  const { merging, runs, slots, leased, mergeFolder, mergeGroup, checkout } = facts;
  const busy = { merging, slots, leased, mergeFolder, mergeGroup, checkout };
  if (chooseQueued({ ...busy, runs, replies: facts.replies.filter((one) => !one.waits) }) !== null) return true;
  return chooseQueued({ ...busy, runs: [], replies: facts.replies.filter((one) => one.refused).map((one) => ({ ...one, folder: null })) }) !== null;
}

/**
 * The step without an order of the user: a merge first, by the time of the done report, then the oldest waiting
 * reply, then a next part of a chain (`StepFacts.next`), then the other tasks. In both groups an approval in the
 * order of the queue goes before an automatic start. A next part that cannot start now lets the other tasks
 * start. No start goes while a reply of any task waits for a work folder (`answers`).
 */
function ruleStep(facts: StepFacts, answers = answerWaits(facts)): Step | null {
  const { merging, runs, slots, leased, mergeFolder, mergeGroup, night, autonomous, checkout, pipeline } = facts;
  const busy: BusyFacts = { merging, runs, slots, leased, mergeFolder, mergeGroup };
  const merge = chooseNightMerge({ ...busy, night, auto: facts.autoMerge, autonomous, gate: facts.gate, tasks: [...facts.merges] });
  if (merge !== null) return { kind: "merge", task: merge };
  const reply = chooseQueued({ ...busy, checkout, replies: facts.replies.filter((one) => !one.waits) });
  if (reply !== null) return { kind: "reply", task: reply };
  if (answers) return null;
  const startOf = (own: (name: string) => boolean) => {
    // The first approval with no hold.
    // The approval of a task whose merge runs in the merge folder waits for that merge and holds no other one.
    const approval = facts.approvals.find((one) => own(one.task) && !one.blocked && !one.waits && mergeHolder(busy, one.task) === null && pipelineHolders(pipeline, slots, runs, one.task).length === 0);
    return chooseStart({ ...busy, checkout, queued: approval?.task ?? null, auto: facts.auto, night, autonomous, plain: facts.plain, pipeline, tasks: facts.starts.filter((task) => own(task.name)) });
  };
  const next = (name: string) => !!facts.next?.includes(name);
  const start = startOf(next) ?? startOf((name) => !next(name));
  return start ? { kind: "start", task: start.task, start: start.kind } : null;
}

/** A task that goes on by itself when other tasks are merged, with the tasks that are not merged yet. */
export interface MergeWaiter {
  task: string;
  pending: readonly string[];
}

/** The facts without a task: a step took it. */
function without(facts: StepFacts, task: string): StepFacts {
  return {
    ...facts,
    approvals: facts.approvals.filter((one) => one.task !== task),
    replies: facts.replies.filter((one) => one.task !== task),
    starts: facts.starts.filter((one) => one.name !== task),
    merges: facts.merges.filter((one) => one.name !== task),
    mergeHold: facts.mergeHold === task ? null : facts.mergeHold,
  };
}

/** The facts as if every merge, start and work run of now had ended. What only the user can end stays. */
function freed(facts: StepFacts): StepFacts {
  // The hold stays only while a step of its task can still come; else the held merges would leave the list.
  const holds =
    facts.replies.some((one) => one.task === facts.mergeHold) ||
    facts.merges.some((one) => one.name === facts.mergeHold && one.waits && one.state === "done" && !one.tried && !((facts.autoMerge || facts.autonomous) && one.stuck));
  return {
    ...facts,
    merging: null,
    mergeGroup: [],
    leased: null,
    checkout: null,
    // A run that stopped at a connection error and whose Continue waits keeps its place before every other task.
    runs: facts.runs.filter((run) => run.held && facts.replies.some((reply) => reply.task === run.task)),
    approvals: facts.approvals.map((one) => ({ ...one, waits: false, refused: false })),
    replies: facts.replies.map((one) => ({ ...one, folder: null, waits: false, refused: false })),
    starts: facts.starts.map((one) => ({ ...one, busy: false })),
    merges: facts.merges.map((one) => ({ ...one, busy: false, held: !!one.stuck })),
    mergeHold: holds ? facts.mergeHold : null,
  };
}

/**
 * The steps of a project in the order in which Dispatch takes them, as far as the facts of now say it
 * (ticket a-queue-view-shows-the-order-of-all): first what `nextStep` gives now, then what it gives as if
 * the work folders were free (user decision 2). Each step takes its task out, so the list ends. A task
 * that waits for merges joins as a reply when its last merge is done or in the list. A task that no step
 * takes is not in the list: something other than the turn holds it.
 */
export function takeOrder(facts: StepFacts, waiters: readonly MergeWaiter[] = []): Step[] {
  const steps: Step[] = [];
  let now = facts;
  for (let step = nextStep(now); step; step = nextStep(now)) {
    steps.push(step);
    now = without(now, step.task);
    // A merge holds the project, or only its own task with "Merge folder" on; a work run holds its folder.
    now = step.kind === "merge" ? { ...now, merging: step.task } : { ...now, runs: [...now.runs.filter((run) => run.task !== step.task), { task: step.task }] };
  }
  const merged = new Set(steps.filter((step) => step.kind === "merge").map((step) => step.task));
  if (facts.merging) merged.add(facts.merging);
  for (const task of facts.mergeGroup ?? []) merged.add(task);
  let left = waiters.filter((one) => !steps.some((step) => step.task === one.task));
  now = freed({ ...now, runs: now.runs.filter((run) => !steps.some((step) => step.task === run.task)) });
  for (;;) {
    const ready = left.filter((one) => one.pending.every((task) => merged.has(task)));
    left = left.filter((one) => !ready.includes(one));
    // Its Continue comes at the end of the merge, after every click of now.
    if (ready.length > 0) now = { ...now, replies: [...now.replies.filter((reply) => !ready.some((one) => one.task === reply.task)), ...ready.map((one) => ({ task: one.task, at: Infinity }))] };
    const step = nextStep(now);
    if (!step) return steps;
    steps.push(step);
    if (step.kind === "merge") merged.add(step.task);
    now = without(now, step.task);
    now = { ...now, runs: now.runs.filter((run) => run.task !== step.task) };
  }
}

/**
 * The tasks that merge together with `lead`, the merge that `nextStep` gives now (ticket
 * dispatch-starts-the-groups-and-the-cards): `lead` first, then each other finished task that can merge now, in
 * the order of `takeOrder`, up to `groupSize`. Empty: `lead` merges alone, as without the setting. `takeOrder`
 * also lists merges that something holds now, so the own facts of each task decide. The task with the mark
 * "First" merges alone, and so does the task that the other merges wait for (`mergeHold`). A task for another base
 * branch waits: the worker script tests one base at a time.
 */
export function mergeGroupOf(facts: StepFacts, lead: string): string[] {
  const size = Math.floor(facts.groupSize ?? 0);
  const base = facts.merges.find((one) => one.name === lead)?.base;
  const free = new Set(
    facts.merges
      .filter((one) => one.waits && one.state === "done" && !one.tried && !one.held && !one.busy && !one.alone && one.name !== facts.first && one.base === base)
      .map((one) => one.name),
  );
  if (!(size >= 2) || !free.has(lead) || lead === facts.mergeHold) return [];
  const others = takeOrder(facts).filter((step) => step.kind === "merge" && step.task !== lead && free.has(step.task)).map((step) => step.task);
  const group = [lead, ...others].slice(0, size);
  return group.length > 1 ? group : [];
}
