// The Queue view of a project (ticket a-queue-view-shows-the-order-of-all): the work folders with the task
// that uses each one now, the waiting tasks in the order in which Dispatch takes them, the tasks that wait
// for the user, and the tasks whose plan is being written. Each line has the ticket title, one wait text and a time (queuetimes.ts).
// The order is not made here: it comes from `takeOrder` in workstart.ts, the rule of the poll.
// No access to the page, so a test can load this file with Node (tests/queueview.test.ts). main.ts gives the
// facts, because only it knows the workers, the reports and the queues.
import type { AttentionKind } from "./attention.ts";
import type { MergePlace } from "./mergeorder.ts";
import { type CommandFacts, NOT_KNOWN, type RunFacts, runningTime, startTimes, type UsualTimes, WAITS_FOR_YOU } from "./queuetimes.ts";
import { answerWait, type FolderWork, folderWorkText, mergesWait, mergeTurnWait, turnWait, type WaitFacts, waitReason, type WaitReason } from "./waitreason.ts";
import type { Step } from "./workstart.ts";

/** A started task of the project as the view sees it. */
export interface QueueTask {
  name: string;
  /** The ticket title. */
  title: string;
  /** What the task does in a work folder now, with the number of the folder when it is known; else null. */
  use: { folder: number | null; work: FolderWork } | null;
  /** What holds the task back, with the ticket titles in place of the ids (`namedFacts`). */
  facts: WaitFacts;
  /** The user approved its plan, and the approval waits in the queue. */
  approved: boolean;
  /** A reply waits in the queue: an answer of the user, a Continue, or the request for a new check after a merge. */
  reply: boolean;
  /** The titles of the tasks whose merge its work run waits for, or an empty list. */
  merges: readonly string[];
  /** What the task waits for from the user, as the signal of its card says it, or null. */
  attention: AttentionKind | null;
  /** Its run failed or was lost: it goes on only after a click. */
  failed: boolean;
  /** Its plan run writes the plan. */
  planning: boolean;
  /** The status of its card: its text, and whether it works, waits for the user or is at its end. */
  status: { kind: "waits" | "working" | "failed" | "done"; text: string };
  /** The line of a finished task that checks again after a merge (`recheckText`), or null or absent. */
  recheck?: string | null;
  /** The times of its live run, or of its last run while none is live; null: not known. */
  run: RunFacts | null;
  /** The background command that its run waits on, or null. */
  command: CommandFacts | null;
}

/** All facts of the view of one project. */
export interface QueueFacts {
  /** The number of work folders; 0 with Work folder off: the work runs in the project folder. */
  folders: number;
  /** The scheduled full run of every check works now and holds the project. */
  fullRun: boolean;
  /** The steps that Dispatch takes, from `takeOrder`. */
  order: readonly Step[];
  /** The names of the tasks with a place in the order of the user, in that order (ticket the-user-sets-the-order-of-the-queue-by). */
  userOrder: readonly string[];
  /** The task with the mark "First", which then stands on top of `userOrder`; null: none (ticket a-button-do-this-first-moves-a-task-to). */
  first: string | null;
  /** The merge number of each started task by its name, from `mergePlaces` (ticket a-big-number-on-each-ticket-card-shows). */
  numbers: ReadonlyMap<string, MergePlace>;
  /** The tasks of the project in the order of the task list. */
  tasks: readonly QueueTask[];
  /** The time of the clock now, in milliseconds since 1970. */
  now: number;
  /** The usual time of a plan run and of a work run of this project (ticket each-line-of-the-queue-shows-about-when). */
  usual: UsualTimes;
  /** The time of the last merge of the project that went through, in ms, or null (ticket the-queue-also-shows-about-when-a-merge). */
  lastMerge: number | null;
  /** "Merge folder" is on: a merge holds no work run. */
  mergeFolder: boolean;
  /** Writes a time of the clock, with its date when `date` is true. */
  clock: (millis: number, date: boolean) => string;
}

/** One line: a task, or a free folder (`task` null). */
export interface QueueLine {
  /** The folder; empty for a task without one. */
  place: string;
  /** The merge number of the task, as on its card; null for a free folder and for a task without a number. */
  number: number | null;
  task: string | null;
  title: string;
  /** What the task waits for or does, in one line. */
  wait: string;
  /** About when its run ends or starts, "waits for you" or "time not known"; empty only for a free folder. */
  time: string;
  /** The full text for the tooltip. */
  full: string;
  /** The task has the mark "First". */
  first: boolean;
  /** The user can drag the line to another place in the order; not the line of the first task, which stays on top. */
  drag: boolean;
}

export interface QueueGroup {
  id: "folders" | "order" | "waits" | "plans";
  title: string;
  /** A short line under the title, or empty. */
  note: string;
  lines: QueueLine[];
}

export interface QueueView {
  /** What holds the whole project, or empty. */
  notice: string;
  groups: QueueGroup[];
  /** The number of tasks that wait for their turn: the count on the tab. */
  count: number;
}

/** What each wait for the user asks of the user. */
const USER_WAITS: Record<AttentionKind, string> = {
  plan: "Its plan waits for your Approve.",
  hold: "Its plan has a choice that only you can make.",
  question: "It has a question for you.",
  repeat: "Its report still shows a question that you answered.",
  permission: "It needs a permission from you.",
  prompt: "Its run waits at a prompt for you.",
  stuck: "Its run hangs on a background command. Stop the command or the run.",
  merge: "Its work is done and waits for your Merge.",
  checks: "Its checks are picked and wait for your click.",
};

/** A status text of a card as a sentence. */
function sentence(text: string): string {
  if (text === "") return "";
  return `${text[0].toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;
}

function line(facts: QueueFacts, place: string, task: QueueTask, reason: WaitReason, time: string, drag = false): QueueLine {
  const first = task.name === facts.first;
  return { place, number: facts.numbers.get(task.name)?.number ?? null, task: task.name, title: task.title, wait: reason.short, time, full: reason.full, first, drag: drag && !first };
}

const plain = (text: string): WaitReason => ({ short: text, full: text });

/** The number of the merge folder (ticket a-work-folder-that-only-merges): the page numbers the work folders 1 to 4. */
const MERGE_FOLDER = 5;

/**
 * The lines of the work folders: one per folder, free ones too; the merge folder only while a merge runs there,
 * with one line for each task that merges in it (ticket dispatch-starts-the-groups-and-the-cards).
 */
function folderLines(facts: QueueFacts): QueueLine[] {
  const users = facts.tasks.filter((task) => task.use !== null);
  const text = (task: QueueTask) => plain(task.use!.work === "regate" && task.recheck ? task.recheck : folderWorkText(task.use!.work));
  if (facts.folders < 1) {
    if (users.length === 0) return [{ place: "Project folder", number: null, task: null, title: "Free", wait: "", time: "", full: "", first: false, drag: false }];
    return users.map((task) => line(facts, "Project folder", task, text(task), runningTime(facts, task).text));
  }
  const slots: (QueueTask | null)[] = Array.from({ length: facts.folders }, () => null);
  const rest: QueueTask[] = [];
  for (const task of users) {
    if (task.use!.folder === MERGE_FOLDER) continue;
    const at = (task.use!.folder ?? 0) - 1;
    if (at < 0 || slots[at]) rest.push(task);
    else slots[at] = task; // Also a folder above the number: it still serves the task whose session runs there.
  }
  // A task without a known folder does not take the name of a folder that it may not use.
  const lines = Array.from(slots, (task, at): QueueLine | null => {
    if (task) return line(facts, `Folder ${at + 1}`, task, text(task), runningTime(facts, task).text);
    return at < facts.folders ? { place: `Folder ${at + 1}`, number: null, task: null, title: "Free", wait: "", time: "", full: "", first: false, drag: false } : null;
  }).filter((one) => one !== null);
  // The tasks of a group stand in the order in which they merge.
  const place = (task: QueueTask) => facts.numbers.get(task.name)?.number ?? Infinity;
  const merging = users.filter((task) => task.use!.folder === MERGE_FOLDER).sort((a, b) => (place(a) === place(b) ? 0 : place(a) - place(b)));
  for (const task of merging) lines.push(line(facts, "Merge folder", task, text(task), runningTime(facts, task).text));
  // Its record is not read yet: it takes one free folder, but nobody knows which one.
  for (const task of rest) {
    const free = lines.findIndex((one) => one.task === null);
    if (free >= 0) lines.splice(free, 1);
    lines.push(line(facts, "A folder", task, text(task), runningTime(facts, task).text));
  }
  return lines;
}

/** The wait of a request for a new check after a merge, with the reason for that check before it. */
function withRecheck(task: QueueTask, reason: WaitReason): WaitReason {
  return task.recheck && task.facts.regate ? { short: `${task.recheck} ${reason.short}`, full: `${task.recheck} ${reason.full}` } : reason;
}

/** What holds a step now apart from its turn, or null. */
function stepHold(step: Step, task: QueueTask): WaitReason | null {
  if (step.kind === "merge") return mergeTurnWait(task.facts);
  if (step.kind === "start") return waitReason(task.facts);
  return task.merges.length > 0 ? mergesWait(task.merges) : answerWait(task.facts);
}

/**
 * The wait of a task in the order: what holds it now, else its turn after the task before it. The time of the line
 * says after which task it starts, so a line that only waits for its turn has that sentence in the tooltip only.
 */
function stepWait(step: Step, task: QueueTask, before: string | null): WaitReason {
  const hold = stepHold(step, task);
  const turn = turnWait(before);
  return withRecheck(task, hold ?? (before === null ? turn : { ...turn, short: "" }));
}

/** The view of one project. */
export function queueView(facts: QueueFacts): QueueView {
  const byName = new Map(facts.tasks.map((task) => [task.name, task]));
  const order: QueueLine[] = [];
  let before: string | null = null;
  // A task at work has its line already; only a stopped run that keeps its folder waits for its next step too.
  const steps = facts.order.filter((step) => {
    const task = byName.get(step.task);
    return task !== undefined && (task.use === null || task.use.work === "held");
  });
  const times = startTimes(facts, facts.tasks, steps, (step, task) => stepHold(step, byName.get(task.name)!) === null);
  for (const step of steps) {
    const task = byName.get(step.task)!;
    // The Continue of a stopped run goes before every place, so a drag of its line would do nothing.
    order.push(line(facts, "", task, stepWait(step, task, before), times.get(task.name) ?? NOT_KNOWN, task.use === null));
    before = task.title;
  }
  const taken = new Set(order.map((one) => one.task));
  const waits: QueueLine[] = [];
  const plans: QueueLine[] = [];
  const later: QueueLine[] = [];
  for (const task of facts.tasks) {
    if (taken.has(task.name)) continue;
    // A run that waits at a prompt uses its folder and waits for the user: it stands in both groups.
    if (task.attention !== null) waits.push(line(facts, "", task, plain(USER_WAITS[task.attention]), WAITS_FOR_YOU));
    else if (task.use !== null) continue;
    // No free folder helps these: changed files, an old plan time, or a merge that is not in sight.
    else if (task.approved) later.push(line(facts, "", task, waitReason({ editing: null, dirty: task.facts.dirty }) ?? waitReason(task.facts) ?? plain(sentence(task.status.text)), NOT_KNOWN, true));
    else if (task.reply) later.push(line(facts, "", task, withRecheck(task, answerWait(task.facts) ?? plain(sentence(task.status.text))), NOT_KNOWN, true));
    else if (task.merges.length > 0) later.push(line(facts, "", task, mergesWait(task.merges), NOT_KNOWN, true));
    else if (task.failed) waits.push(line(facts, "", task, plain("Its run failed. It goes on only after your click."), WAITS_FOR_YOU));
    else if (task.status.kind === "waits") waits.push(line(facts, "", task, plain(sentence(task.status.text)), WAITS_FOR_YOU));
    else if (task.planning) plans.push(line(facts, "", task, plain("Its plan run works now."), runningTime(facts, task).text));
    else if (task.status.kind === "working") later.push(line(facts, "", task, plain(sentence(task.status.text)), NOT_KNOWN));
  }
  // A line outside the steps whose task has a place stands where the user put it: before the first line with a
  // larger place, else after the steps. The first task of the project stands before every line.
  const placeOf = (one: QueueLine): number => facts.userOrder.indexOf(one.task ?? "");
  const lines = [...order];
  for (const one of later.filter((one) => placeOf(one) >= 0).sort((a, b) => placeOf(a) - placeOf(b))) {
    const next = one.first ? 0 : lines.findIndex((other) => placeOf(other) > placeOf(one));
    lines.splice(next < 0 ? lines.length : next, 0, one);
  }
  lines.push(...later.filter((one) => placeOf(one) < 0));
  const note = [order.length > 1 ? "The order as if the work folders were free now. It can change." : "", lines.length > 1 && lines.some((one) => one.drag) ? "Drag a line to change the order." : ""];
  const groups: QueueGroup[] = [
    { id: "folders", title: facts.folders < 1 ? "Works now" : "Work folders", note: "", lines: folderLines(facts) },
    { id: "order", title: "Next, in this order", note: note.filter(Boolean).join(" "), lines },
  ];
  if (waits.length > 0) groups.push({ id: "waits", title: "Waits for you", note: "", lines: waits });
  if (plans.length > 0) groups.push({ id: "plans", title: "Plan is being written", note: "", lines: plans });
  return {
    notice: facts.fullRun ? "The scheduled run of all checks works now. No merge and no work run starts before it ends." : "",
    groups,
    count: lines.length,
  };
}
