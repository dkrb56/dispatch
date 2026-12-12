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

/**
 * The turns of the requests of one kind: `next` starts a request and gives its turn, and `current`
 * says whether a turn is still the newest one. The page drops the reply of an older request.
 */
export function requestTurns(): { next: () => number; current: (turn: number) => boolean } {
  let newest = 0;
  return { next: () => ++newest, current: (turn) => turn === newest };
}
