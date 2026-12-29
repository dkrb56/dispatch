// The state that every window shares (ticket remote-shared-state): night mode of each project
// (ticket i-need-per-project-nightmode-option) and the board: the facts that decide the column, the
// order and the blocks of a card (ticket every-window-shows-the-same-cards). It lives in `shared.json` of the program that does the work (the
// app in the mode "This PC does the work", the host in the mode "Use a host"), read with
// `shared_load` and changed with `shared_set`. In the mode "Use a host" one window at a time drives
// the automatic actions; it reports with `driver_state`. No DOM, no imports but types:
// tests/shared.test.ts imports it in Node.
import type { AnsweredQuestion, AnsweredReport } from "./repeat";

/** An answered report on the board; `at`: the time of the write. */
export interface SharedAnswer extends AnsweredReport {
  at: number;
}

/** A reply of the user that waits for its project, as `QueuedReply` of src/repeat.ts without its key. */
export interface SharedReply {
  record: AnsweredReport;
  text: string;
  line: string;
  at: number;
}

/** A reply that went out: the report time, the time of the send, and the words of a message from the Merge card. */
export interface SharedSent {
  modified: number;
  at: number;
  auto: boolean;
  message?: string;
}

/**
 * An approval that waits for its project: the time of the approved plan file, the time of the click, and
 * its place in the start order of the project (a smaller place starts first; a drag can give a fraction).
 */
export interface SharedApproval {
  planTime: number;
  at: number;
  place: number;
}

/**
 * The request for a new gate run of a finished task, because its base changed after the gate (ticket
 * the-host-keeps-the-re-gate-the-old-gate). `head`: the base commit of the request, one request per commit.
 * `at`: the time of the reply to the work run. `old`: the refusal before the request, which the card shows
 * as old until the next merge try; `logTime`: the time of its gate log; `choice`: the report named a check
 * result then, so the card says that the earlier choice holds.
 */
export interface SharedRegate {
  head: string;
  at: number;
  old?: { error: string; logTime: number; choice: boolean };
}

/** The place group (`taskRank`) of a task when its merge started; its card keeps it while the merge runs. `at`: the start. */
export interface SharedRank {
  rank: number;
  at: number;
}

/**
 * A conflict follow-up that went out: the base and branch commits of the refusal, the report time and the
 * time of the send. One per pair of commits.
 */
export interface SharedConflict {
  base: string;
  branch: string;
  modified: number;
  at: number;
}

/**
 * The place of a task in the order that the user set by a drag (ticket the-user-sets-the-order-of-the-queue-by):
 * one order per project for its start, its replies and its merge, until the task is done. `at`: the time of the write.
 */
export interface SharedPlace {
  place: number;
  at: number;
}

/**
 * The mark "First" of a task (ticket a-button-do-this-first-moves-a-task-to): it goes before every other task of
 * its project, until the task is done or until a second click. It is no place, so the old place stays.
 * `at`: the time of the click; the newest mark of a project counts (`firstTask`).
 */
export interface SharedFirst {
  at: number;
}

/**
 * A new check run of a finished task after a merge (ticket a-task-that-checks-again-after-a-merge).
 * `report`: the time of the report whose check was too old. `count`: the number of the check run, so the
 * first new one has 2. `after`: the names of the tasks merged since the last check. `at`: the time of the write.
 */
export interface SharedRecheck {
  report: number;
  at: number;
  count: number;
  after: string[];
}

/**
 * The merge number of a task for the phone page (ticket the-phone-shows-the-merge-number-of-each), which has not
 * the facts to work it out: the window that drives the host writes it (`numberChanges`). `waits`: the mark
 * "waits for you". `at`: the time of the write.
 */
export interface SharedNumber {
  number: number;
  waits: boolean;
  at: number;
}

/**
 * The last words of the user for the run of a task that works (ticket the-card-of-a-working-task-has-a-box). `at`: the
 * time of the send. `job` and `run`: the run that gets them. `mark`: how the host finds them in the run, empty when they never went out.
 * `takenAt`: the time at which the run read them. `back`: why they came back into the box.
 */
export interface SharedMessage {
  text: string;
  at: number;
  job: string;
  run: "plan" | "work";
  mark: string;
  takenAt?: number;
  back?: string;
}

/** The board of one project: for each kind the entries by task name. */
export interface ProjectBoard {
  answered: Record<string, SharedAnswer>;
  replies: Record<string, SharedReply>;
  sent: Record<string, SharedSent>;
  approvals: Record<string, SharedApproval>;
  places: Record<string, SharedPlace>;
  first: Record<string, SharedFirst>;
  rechecks: Record<string, SharedRecheck>;
  numbers: Record<string, SharedNumber>;
  regates: Record<string, SharedRegate>;
  ranks: Record<string, SharedRank>;
  conflicts: Record<string, SharedConflict>;
  messages: Record<string, SharedMessage>;
}

/** The boards of the projects of a backend, by path key (no host). */
export type SharedBoard = Record<string, ProjectBoard>;

/** A change of the board for `shared_set`: each entry replaces the stored one, `null` removes it. */
export type BoardPatch = Record<string, { [Kind in keyof ProjectBoard]?: Record<string, ProjectBoard[Kind][string] | null> }>;

/** The reply of `shared_load` and `shared_set`. */
export interface SharedState {
  /** The projects with night mode on, by path key (no host); a project that is missing is off. */
  nights: Record<string, true>;
  /** The projects with "Fully autonomous" on, as `nights`; empty from an older host (ticket add-a-fully-autonomous-switch-right-to). */
  autonomous: Record<string, true>;
  /** By project key. Null from an older host, which keeps no board: the window then keeps these facts itself. */
  board: SharedBoard | null;
}

/** The shortest time between two claims of the lease after a key or a click. */
export const DRIVER_CLAIM_MS = 2000;
/** How often a window in the mode "Use a host" reads the shared state and reports for the lease (the worker poll). */
export const SHARED_POLL_MS = 5000;

/** The fields of a value that is an object, else none. A list is no object here. */
function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** The record of an answered report, or null when it is broken: the rule of `parseAnswered` of src/repeat.ts. */
function readRecord(value: unknown): AnsweredReport | null {
  const { modified, questions, reply, workers, given, alone } = fields(value);
  if (typeof modified !== "number" || !Array.isArray(questions)) return null;
  const good = questions.filter((question): question is AnsweredQuestion => {
    const { number, text, answer, options } = fields(question);
    return typeof number === "number" && typeof text === "string" && typeof answer === "string" && Array.isArray(options) && options.every((option) => typeof option === "string");
  });
  const record: AnsweredReport = { modified, questions: good, reply: typeof reply === "string" ? reply : "" };
  if (Array.isArray(workers) && workers.every((id) => typeof id === "string")) record.workers = [...workers];
  if (Array.isArray(given) && given.every((id) => typeof id === "string")) record.given = [...given];
  if (typeof alone === "number") record.alone = alone;
  return record;
}

/** An entry of the kind `answered`, or null when it is broken or has no time `at`. */
export function readAnswer(value: unknown): SharedAnswer | null {
  const { at } = fields(value);
  const record = readRecord(value);
  return record && typeof at === "number" ? { ...record, at } : null;
}

/** An entry of the kind `replies`, or null when it is broken or has no time `at`. */
export function readReply(value: unknown): SharedReply | null {
  const { record: saved, text, line, at } = fields(value);
  const record = readRecord(saved);
  return record && typeof text === "string" && typeof line === "string" && typeof at === "number" ? { record, text, line, at } : null;
}

/** An entry of the kind `sent`, or null when it is broken or has no time `at`. */
export function readSent(value: unknown): SharedSent | null {
  const { modified, at, auto, message } = fields(value);
  if (typeof modified !== "number" || typeof at !== "number") return null;
  const sent: SharedSent = { modified, at, auto: auto === true };
  if (typeof message === "string") sent.message = message;
  return sent;
}

/** An entry of the kind `approvals`, or null when one of its three numbers is missing. */
export function readApproval(value: unknown): SharedApproval | null {
  const { planTime, at, place } = fields(value);
  return typeof planTime === "number" && typeof at === "number" && typeof place === "number" ? { planTime, at, place } : null;
}

/** An entry of the kind `regates`, or null without its commit or its time; a broken `old` goes, so the commit still counts. */
export function readRegate(value: unknown): SharedRegate | null {
  const { head, at, old } = fields(value);
  if (typeof head !== "string" || typeof at !== "number") return null;
  const { error, logTime, choice } = fields(old);
  return typeof error === "string" && typeof logTime === "number" ? { head, at, old: { error, logTime, choice: choice === true } } : { head, at };
}

/** An entry of the kind `ranks`, or null when one of its two numbers is missing. */
export function readRank(value: unknown): SharedRank | null {
  const { rank, at } = fields(value);
  return typeof rank === "number" && typeof at === "number" ? { rank, at } : null;
}

/** An entry of the kind `conflicts`, or null when one of its two commits or two times is missing. */
export function readConflict(value: unknown): SharedConflict | null {
  const { base, branch, modified, at } = fields(value);
  return typeof base === "string" && typeof branch === "string" && typeof modified === "number" && typeof at === "number" ? { base, branch, modified, at } : null;
}

/** An entry of the kind `messages`, or null when a field that every message has is missing. */
export function readMessage(value: unknown): SharedMessage | null {
  const { text, at, job, run, mark, takenAt, back } = fields(value);
  if (typeof text !== "string" || typeof at !== "number" || typeof job !== "string" || (run !== "plan" && run !== "work") || typeof mark !== "string") return null;
  const message: SharedMessage = { text, at, job, run, mark };
  if (typeof takenAt === "number") message.takenAt = takenAt;
  if (typeof back === "string") message.back = back;
  return message;
}

/** An entry of the kind `places`, or null when one of its two numbers is missing. */
export function readPlace(value: unknown): SharedPlace | null {
  const { place, at } = fields(value);
  return typeof place === "number" && typeof at === "number" ? { place, at } : null;
}

/** An entry of the kind `numbers`, or null when its number or its time is missing; only `waits: true` is the mark. */
export function readNumber(value: unknown): SharedNumber | null {
  const { number, waits, at } = fields(value);
  return typeof number === "number" && typeof at === "number" ? { number, waits: waits === true, at } : null;
}

/** An entry of the kind `first`, or null when it has no time `at`. */
export function readFirst(value: unknown): SharedFirst | null {
  const { at } = fields(value);
  return typeof at === "number" ? { at } : null;
}

/** An entry of the kind `rechecks`, or null when one of its three numbers is missing; a broken task name goes. */
export function readRecheck(value: unknown): SharedRecheck | null {
  const { report, at, count, after } = fields(value);
  if (typeof report !== "number" || typeof at !== "number" || typeof count !== "number") return null;
  return { report, at, count, after: Array.isArray(after) ? after.filter((name): name is string => typeof name === "string") : [] };
}

/** Approvals, or places of the user, by key in their order: by place, then by time, then by key, so every window gets the same order. */
export function approvalOrder<Entry extends SharedPlace>(approvals: Iterable<readonly [string, Entry]>): [string, Entry][] {
  return [...approvals]
    .map(([key, approval]): [string, Entry] => [key, approval])
    .sort(([a, one], [b, two]) => one.place - two.place || one.at - two.at || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The first task of a project from its marks by task name, or null. Two windows can click at the same time:
 * the newest mark counts, then the name, so every window has the same first task.
 */
export function firstTask(marks: Iterable<readonly [string, SharedFirst]>): string | null {
  return [...marks].sort(([a, one], [b, two]) => two.at - one.at || (a < b ? -1 : a > b ? 1 : 0))[0]?.[0] ?? null;
}

/**
 * The marks of a project that change when the user clicks "Do this first" on a task at the time `now`: the task
 * gets the mark and every other mark goes; a click on the first task takes every mark away. The new mark
 * stands first in the result, so the board never has a moment without one.
 */
export function firstPatch(marks: Iterable<readonly [string, SharedFirst]>, name: string, now: number): Record<string, SharedFirst | null> {
  const all = [...marks];
  if (firstTask(all) === name) return Object.fromEntries(all.map(([one]) => [one, null]));
  return { [name]: { at: now }, ...Object.fromEntries(all.filter(([one]) => one !== name).map(([one]) => [one, null])) };
}

/**
 * The entries of the kind `numbers` to write at the time `now`, by task name: each task of `places` whose number or
 * mark differs from `stored`, and null for a stored task without a number. Equal numbers give no entry, so a
 * poll without a change writes nothing.
 */
export function numberChanges(stored: Iterable<readonly [string, SharedNumber]>, places: ReadonlyMap<string, { number: number; waitsForUser: boolean }>, now: number): Record<string, SharedNumber | null> {
  const old = new Map(stored);
  const changes: Record<string, SharedNumber | null> = {};
  for (const [name, { number, waitsForUser }] of places) {
    const one = old.get(name);
    if (one?.number !== number || one.waits !== waitsForUser) changes[name] = { number, waits: waitsForUser, at: now };
  }
  for (const name of old.keys()) if (!places.has(name)) changes[name] = null;
  return changes;
}

/** The place of a new approval: after every one of `approvals`, the approvals of its project. */
export function nextPlace(approvals: Iterable<SharedApproval>): number {
  let last = 0;
  for (const { place } of approvals) last = Math.max(last, place);
  return last + 1;
}

/**
 * The places that change when the approval `dropped` moves to its place in `order`, the keys of its
 * project in their new start order. Only the dropped one changes, so the write of a drop cannot bring back
 * an approval that another window just removed. When no number fits between its neighbours (equal
 * places), the project gets the places 1..n, and each place that differs is in the result.
 */
export function droppedPlaces(places: ReadonlyMap<string, number>, order: readonly string[], dropped: string): Map<string, number> {
  const at = order.indexOf(dropped);
  if (at < 0) return new Map();
  const before = places.get(order[at - 1]) ?? -Infinity;
  const after = places.get(order[at + 1]) ?? Infinity;
  const place = before === -Infinity ? (after === Infinity ? 1 : after - 1) : after === Infinity ? before + 1 : (before + after) / 2;
  if (before < place && place < after) return new Map([[dropped, place]]);
  return new Map(order.map((key, index): [string, number] => [key, index + 1]).filter(([key, one]) => places.get(key) !== one));
}

/**
 * The whole order of a project for a drop: the shown names in their order, with each hidden task that has a
 * place before the first shown task with a larger place, else at the end. So a drop keeps the places of the
 * tasks that work or that wait for the user.
 */
export function fullOrder(shown: readonly string[], places: ReadonlyMap<string, number>): string[] {
  const hidden = [...places].filter(([name]) => !shown.includes(name)).sort(([a, one], [b, two]) => one - two || (a < b ? -1 : 1));
  const order = [...shown];
  for (const [name, place] of hidden) {
    const next = shown.find((one) => (places.get(one) ?? -Infinity) > place);
    order.splice(next === undefined ? order.length : order.indexOf(next), 0, name);
  }
  return order;
}

/**
 * The places that change when the user drops the task `dropped` at its place in `order`, all names of its
 * project in their new order. While a task of the order has no place, the whole order gets the places 1..n:
 * the drop then fixes the order that the user saw. Else `droppedPlaces` gives the changes.
 */
export function queuePlaces(places: ReadonlyMap<string, number>, order: readonly string[], dropped: string): Map<string, number> {
  if (!order.includes(dropped)) return new Map();
  if (order.every((name) => places.has(name))) return droppedPlaces(places, order, dropped);
  return new Map(order.map((name, index): [string, number] => [name, index + 1]).filter(([name, place]) => places.get(name) !== place));
}

/** The entries of one kind that `read` takes. */
function readKind<Entry>(value: unknown, read: (entry: unknown) => Entry | null): Record<string, Entry> {
  const entries: Record<string, Entry> = {};
  for (const [key, saved] of Object.entries(fields(value))) {
    const entry = read(saved);
    if (entry) entries[key] = entry;
  }
  return entries;
}

function readBoard(value: unknown): SharedBoard {
  const board: SharedBoard = {};
  for (const [project, kinds] of Object.entries(fields(value))) {
    const { answered, replies, sent, approvals, places, first, rechecks, numbers, regates, ranks, conflicts, messages } = fields(kinds);
    board[project] = { answered: readKind(answered, readAnswer), replies: readKind(replies, readReply), sent: readKind(sent, readSent), approvals: readKind(approvals, readApproval), places: readKind(places, readPlace), first: readKind(first, readFirst), rechecks: readKind(rechecks, readRecheck), numbers: readKind(numbers, readNumber), regates: readKind(regates, readRegate), ranks: readKind(ranks, readRank), conflicts: readKind(conflicts, readConflict), messages: readKind(messages, readMessage) };
  }
  return board;
}

/**
 * The shared state from a reply: a missing or broken field takes no project, a night entry that is
 * not the boolean true is off. The old field `night` of the whole PC no longer counts, and the old
 * field `triage`, which an older host sends, is not read.
 */
export function parseShared(value: unknown): SharedState {
  const saved = (value && typeof value === "object" ? value : {}) as { nights?: unknown; autonomous?: unknown; board?: unknown };
  const switches = (field: unknown): Record<string, true> => {
    const on: Record<string, true> = {};
    if (field && typeof field === "object" && !Array.isArray(field)) {
      for (const [key, value] of Object.entries(field as Record<string, unknown>)) if (value === true) on[key] = true;
    }
    return on;
  };
  return { nights: switches(saved.nights), autonomous: switches(saved.autonomous), board: saved.board === undefined || saved.board === null ? null : readBoard(saved.board) };
}

/** The kinds of the board. */
const KINDS = ["answered", "replies", "sent", "approvals", "places", "first", "rechecks", "numbers", "regates", "ranks", "conflicts", "messages"] as const;
/** A patch without the types of its kinds, for the functions that treat every kind the same way. */
type Loose = Record<string, Record<string, Record<string, unknown>>>;

/** One patch from two: an entry of `newer` replaces the entry of `older` with the same project, kind and key. */
export function mergePatch(older: BoardPatch, newer: BoardPatch): BoardPatch {
  const merged: Loose = { ...(older as Loose) };
  for (const [project, kinds] of Object.entries(newer as Loose)) {
    const into = { ...merged[project] };
    for (const [kind, entries] of Object.entries(kinds)) into[kind] = { ...into[kind], ...entries };
    merged[project] = into;
  }
  return merged as BoardPatch;
}

/** The entries of `patch` that changed after the host took `saved`, or null when it took them all. */
export function unsavedPatch(patch: BoardPatch, saved: BoardPatch): BoardPatch | null {
  const rest: Loose = {};
  for (const [project, kinds] of Object.entries(patch as Loose)) {
    for (const [kind, entries] of Object.entries(kinds)) {
      for (const [key, entry] of Object.entries(entries)) {
        const sent = (saved as Loose)[project]?.[kind];
        if (sent && key in sent && sent[key] === entry) continue;
        ((rest[project] ??= {})[kind] ??= {})[key] = entry;
      }
    }
  }
  return Object.keys(rest).length > 0 ? (rest as BoardPatch) : null;
}

/** The board as it stands after a patch: the host does the same with `shared_set`. */
export function patchedBoard(board: SharedBoard, patch: BoardPatch): SharedBoard {
  const merged = mergePatch(board, patch) as Loose;
  const patched: Loose = {};
  for (const [project, kinds] of Object.entries(merged)) {
    patched[project] = Object.fromEntries(KINDS.map((kind) => [kind, Object.fromEntries(Object.entries(kinds[kind] ?? {}).filter(([, entry]) => entry !== null))]));
  }
  return patched as unknown as SharedBoard;
}
