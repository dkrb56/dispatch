// The rules of the window Archive without the page (ticket the-archive-list-in-the-window): the
// replies of the four calls of the host, the name and the order of the months, which months the
// page asks the host for, when a board shows the button, the split of the proof files, and the rule
// of a reply that comes too late. `docs/archive.md` describes the calls. No import apart from
// types, so Node loads this file for the tests.

import type { FileInfo } from "./files";
import type { Ticket } from "./tickets";

/** One month of the archive: `2026-11` and the number of its archived tickets. */
export interface ArchiveMonth {
  month: string;
  count: number;
}

/** The reply of `archive_months`: the months that hold an archived ticket, and the archived tasks without a ticket. */
export interface ArchiveMonths {
  months: ArchiveMonth[];
  tasks: string[];
}

/** The reply of `archive_tickets`: the tickets of one month or of a search, and how many more the limit left out. */
export interface ArchiveTickets {
  tickets: Ticket[];
  more: number;
}

/** The reply of `archive_task`: one archived task with its ticket, its family and its files in the archive. */
export interface ArchiveTask {
  task: string;
  /** Null for a task without a ticket. */
  ticket: Ticket | null;
  /** The ticket, its parent and the parts of both, live or archived: the part line counts from them. */
  family: Ticket[];
  brief: FileInfo | null;
  plan: FileInfo | null;
  report: FileInfo | null;
  log: FileInfo | null;
  /** The proof folder of the task in the archive. */
  proofDir: string;
  proof: FileInfo[];
  /** How many more proof files the limit of the host left out. */
  proofMore: number;
}

/** The key and the name of the group of the archived tasks that no archived ticket names. */
export const TASKS_GROUP = "tasks";
export const TASKS_GROUP_NAME = "Tasks without a ticket";

/** The key of the size of the window in localStorage, as `TICKETS_SIZE_KEY` of the tickets window. */
export const ARCHIVE_SIZE_KEY = "archive-size";

/** The page sends a search to the host this long after the last key. */
export const SEARCH_WAIT_MS = 200;

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The name of a month `2026-11`: `November 2026`. A text of another form stays as it is. */
export function monthName(month: string): string {
  const parts = /^(\d{4})-(\d{2})$/.exec(month);
  const name = parts ? MONTH_NAMES[Number(parts[2]) - 1] : undefined;
  return parts && name ? `${name} ${parts[1]}` : month;
}

/** The month of an opening time, as the host names its month files: the year and the month in UTC. */
export function monthOf(created: number): string {
  const time = new Date(created);
  return Number.isNaN(time.getTime()) ? "1970-01" : time.toISOString().slice(0, 7);
}

/** The months in the order of the list: newest first. */
export function monthOrder(months: readonly ArchiveMonth[]): ArchiveMonth[] {
  return [...months].sort((one, two) => (one.month < two.month ? 1 : one.month > two.month ? -1 : 0));
}

/**
 * The months that the page asks the host for: each open month of the list whose tickets are not
 * loaded and not asked for. A closed month costs no call.
 */
export function monthsToAsk(months: readonly ArchiveMonth[], open: ReadonlySet<string>, known: ReadonlySet<string>): string[] {
  return months.map((one) => one.month).filter((month) => open.has(month) && !known.has(month));
}

/**
 * The board of a project shows the button Archive: its host sent the field `archive` of the task
 * list as true. A host of an older version sends no such field and does not know the calls: no button.
 */
export function archiveButton(reply: { archive?: boolean } | undefined): boolean {
  return reply?.archive === true;
}

/** The number of the tickets and tasks of the archive, for the head of the window. */
export function archiveCount(reply: ArchiveMonths): string {
  const tickets = reply.months.reduce((sum, one) => sum + one.count, 0);
  const parts = [`${tickets} ${tickets === 1 ? "ticket" : "tickets"}`];
  if (reply.tasks.length > 0) parts.push(`${reply.tasks.length} ${reply.tasks.length === 1 ? "task" : "tasks"} without a ticket`);
  return parts.join(" · ");
}

/** The short name of a proof file: its path below the proof folder, with `/`; its file name for a path elsewhere. */
export function proofName(path: string, proofDir: string): string {
  const file = path.replace(/\\/g, "/");
  const dir = proofDir.replace(/\\/g, "/").replace(/\/+$/, "");
  if (dir !== "" && file.toLowerCase().startsWith(`${dir.toLowerCase()}/`)) return file.slice(dir.length + 1);
  return file.slice(file.lastIndexOf("/") + 1);
}

/**
 * The proof files of a task in two groups, each in the order of the host and with its short name
 * (user decision 3): the pictures, which the window shows as small previews, and the other files,
 * which it shows as a list of names.
 */
export function splitProof<F extends Pick<FileInfo, "path" | "kind">>(files: readonly F[], proofDir: string): { pictures: { file: F; name: string }[]; others: { file: F; name: string }[] } {
  const named = files.map((file) => ({ file, name: proofName(file.path, proofDir) }));
  return { pictures: named.filter((one) => one.file.kind === "image"), others: named.filter((one) => one.file.kind !== "image") };
}

// The section Pictures of Ticket details (ticket i-need-to-see-images-or-videos-ticket).

/** A picture that the host found: the name of the text (or the path below the proof folder), where it came from, and its file. */
export interface TaskPicture<F> {
  name: string;
  from: string;
  file: F;
}

/** The pictures of one run: found, not found, and Git LFS pictures that this PC does not have. */
export interface RunPictures<F> {
  found: TaskPicture<F>[];
  missing: string[];
  unavailable?: string[];
}

/** The reply of `task_pictures`: the pictures of the plan run and those of the work run. */
export interface TaskPicturesReply<F = FileInfo> {
  plan: RunPictures<F>;
  work: RunPictures<F>;
}

export const PLAN_RUN = "Plan run";
export const WORK_RUN = "Work run";

/** One group of the section Pictures: its title, its pictures with their run, and the names that did not show. */
export interface PictureGroup<F> {
  title: string;
  pictures: (TaskPicture<F> & { run: string })[];
  missing: string[];
  unavailable: string[];
}

/** A path for a compare: `/` between the parts, lower case. */
function pathKey(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

/**
 * The groups of the section Pictures: "Plan run" and "Work run" of the ticket, then one group
 * "Part N · <title>" per part with both runs together (user decision 1). A picture whose path the
 * Goal images already show stays out, each path shows once (the first group keeps it), and a
 * group without pictures and without names that did not show stays out. A null reply has no group.
 */
export function pictureGroups<F extends Pick<FileInfo, "path">>(
  own: TaskPicturesReply<F> | null,
  parts: readonly { title: string; reply: TaskPicturesReply<F> | null }[],
  goalPaths: readonly string[],
): PictureGroup<F>[] {
  const seen = new Set(goalPaths.map(pathKey));
  const group = (title: string, runs: [string, RunPictures<F>][]): PictureGroup<F> => {
    const one: PictureGroup<F> = { title, pictures: [], missing: [], unavailable: [] };
    for (const [run, pictures] of runs) {
      for (const picture of pictures.found) {
        const key = pathKey(picture.file.path);
        if (seen.has(key)) continue;
        seen.add(key);
        one.pictures.push({ ...picture, run });
      }
      for (const name of pictures.missing) if (!one.missing.includes(name)) one.missing.push(name);
      for (const name of pictures.unavailable ?? []) if (!one.unavailable.includes(name)) one.unavailable.push(name);
    }
    return one;
  };
  const groups: PictureGroup<F>[] = [];
  if (own) groups.push(group(PLAN_RUN, [[PLAN_RUN, own.plan]]), group(WORK_RUN, [[WORK_RUN, own.work]]));
  parts.forEach((part, at) => {
    if (part.reply) groups.push(group(`Part ${at + 1} · ${part.title}`, [[PLAN_RUN, part.reply.plan], [WORK_RUN, part.reply.work]]));
  });
  return groups.filter((one) => one.pictures.length + one.missing.length + one.unavailable.length > 0);
}

/**
 * The turns of the requests of one kind: `next` starts a request and gives its turn, and `current`
 * says whether a turn is still the newest one. The page drops the reply of an older request.
 */
export function requestTurns(): { next: () => number; current: (turn: number) => boolean } {
  let newest = 0;
  return { next: () => ++newest, current: (turn) => turn === newest };
}

// The daily run of the archive (ticket the-archive-runs-by-itself-with-the; `docs/archive.md`,
// section "The daily run").

/** The age of the archive in days at the start, and the highest age that the host keeps. */
export const ARCHIVE_AGE_DEFAULT = 14;
export const ARCHIVE_AGE_MAX = 365;

/** The window asks the host for the daily move of a project at most this often. */
export const DAILY_CALL_EVERY_MS = 60_000;

/** The last daily run of the archive of a project, as the plan of Setup pipeline gives it. */
export interface ArchiveRun {
  /** When the run started, in milliseconds since the Unix epoch. */
  at: number;
  /** The run came to its end; without it Dispatch closed during the run, or the run goes on. */
  ended: boolean;
  /** The count of the tickets and of the tasks without a ticket that moved. */
  moved: number;
  /** The count of the run files of the actions that moved. */
  runs: number;
  /** The bytes of the browser data of the test copies that the run deleted. */
  wasteBytes: number;
  /** The count of the moves that failed. */
  failed: number;
  /** The error of the run, or of its first failed move; else empty. */
  error: string;
  /** The ended workers of archived tasks that left the list of Claude Code after the move; an older stamp has none. */
  workers?: number;
}

/** The reply of `archive_daily`: `off` (the age is 0), `not due` or `ran` with the reply of the move. */
export interface ArchiveDaily {
  state: string;
  run: { moved: string[] } | null;
}

/** The facts of `dailyCallNow` for one project. */
export interface DailyCallFacts {
  /** The task list of the project says that the move is due. An older host sends no such field. */
  due: boolean;
  /** A merge of the project runs. */
  merging: boolean;
  /** A start of a work run of the project is in flight. */
  starting: boolean;
  /** The full run of every check of the project is in flight. */
  fullRun: boolean;
  /** A daily call of the project is in flight. */
  inFlight: boolean;
  /** The time of the last daily call of the project in milliseconds; 0 before the first. */
  lastCall: number;
  now: number;
}

/**
 * The window may call `archive_daily` for a project now: the move is due, no merge and no start of
 * a run goes on (user decision 2: a running worker does not hold it), no full run and no other
 * daily call is in flight, and the last call is a minute old. The host decides "due" again.
 */
export function dailyCallNow(facts: DailyCallFacts): boolean {
  if (!facts.due || facts.merging || facts.starting || facts.fullRun || facts.inFlight) return false;
  return facts.now - facts.lastCall >= DAILY_CALL_EVERY_MS;
}

/** A daily call took a ticket or a task off the board: the page reads the tasks again. */
export function dailyMoved(reply: ArchiveDaily | null | undefined): boolean {
  return reply?.state === "ran" && (reply.run?.moved.length ?? 0) > 0;
}

/** The age that the box of Setup pipeline saves: a whole number from 0 to 365; `fallback` for a text that is no number. */
export function archiveAge(text: string, fallback: number): number {
  const days = Math.floor(Number(text));
  if (text.trim() === "" || !Number.isFinite(days)) return fallback;
  return Math.min(ARCHIVE_AGE_MAX, Math.max(0, days));
}

/** A size in bytes in plain words: `0.5 MB`, `1.2 GB`. */
function sizeText(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} kB`;
}

/**
 * The line about the last move under the box of the age in Setup pipeline (user decision 3): when
 * it ran, what it moved, and a failure. `days` is the saved age; 0 means that the archive is off.
 */
export function lastRunLine(run: ArchiveRun | null | undefined, days: number, when: (millis: number) => string = (millis) => new Date(millis).toLocaleString()): string {
  const off = days === 0 ? "The archive is off for this project: nothing moves. " : "";
  if (!run) return `${off}No move ran yet.`;
  if (!run.ended) return `${off}Last move: ${when(run.at)} · it did not come to its end`;
  const parts: string[] = [];
  if (run.moved > 0) parts.push(`${run.moved} ${run.moved === 1 ? "task" : "tasks"} moved`);
  if (run.runs > 0) parts.push(`${run.runs} old ${run.runs === 1 ? "run" : "runs"} of the actions moved`);
  if (run.wasteBytes > 0) parts.push(`${sizeText(run.wasteBytes)} of browser data deleted`);
  if ((run.workers ?? 0) > 0) parts.push(`${run.workers} old ${run.workers === 1 ? "worker" : "workers"} left the list of Claude Code`);
  if (run.failed > 0) parts.push(`${run.failed} ${run.failed === 1 ? "move" : "moves"} failed (${run.error})`);
  else if (run.error !== "") parts.push(`failed: ${run.error}`);
  if (parts.length === 0) parts.push("nothing was old enough");
  return `${off}Last move: ${when(run.at)} · ${parts.join(" · ")}`;
}
