// The state that every window shares (ticket remote-shared-state): night mode of each project
// (ticket i-need-per-project-nightmode-option), the triage chat of each project and the board: the
// facts that decide the column, the order and the blocks of a card (ticket
// every-window-shows-the-same-cards). It lives in `shared.json` of the program that does the work (the
// app in the mode "This PC does the work", the host in the mode "Use a host"), read with
// `shared_load` and changed with `shared_set`. In the mode "Use a host" one window at a time drives
// the automatic actions; it reports with `driver_state`. No DOM, no imports but types:
// tests/shared.test.ts imports it in Node.
import type { AnsweredQuestion, AnsweredReport } from "./repeat";

/** The triage chat that the app continues for a project, and the mark of the role file with which it started. */
export interface SharedTriage {
  chat: string;
  role: string | null;
}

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

/** The board of one project: for each kind the entries by task name. */
export interface ProjectBoard {
  answered: Record<string, SharedAnswer>;
  replies: Record<string, SharedReply>;
  sent: Record<string, SharedSent>;
}

/** The boards of the projects of a backend, by path key (no host). */
export type SharedBoard = Record<string, ProjectBoard>;

/** A change of the board for `shared_set`: each entry replaces the stored one, `null` removes it. */
export type BoardPatch = Record<string, { [Kind in keyof ProjectBoard]?: Record<string, ProjectBoard[Kind][string] | null> }>;

/** The reply of `shared_load` and `shared_set`. */
export interface SharedState {
  /** The projects with night mode on, by path key (no host); a project that is missing is off. */
  nights: Record<string, true>;
  /** By project key. */
  triage: Record<string, SharedTriage>;
  /** Null from an older host, which keeps no board: the window then keeps these facts itself. */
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
  const { modified, questions, reply, workers } = fields(value);
  if (typeof modified !== "number" || !Array.isArray(questions)) return null;
  const good = questions.filter((question): question is AnsweredQuestion => {
    const { number, text, answer, options } = fields(question);
    return typeof number === "number" && typeof text === "string" && typeof answer === "string" && Array.isArray(options) && options.every((option) => typeof option === "string");
  });
  const record: AnsweredReport = { modified, questions: good, reply: typeof reply === "string" ? reply : "" };
  if (Array.isArray(workers) && workers.every((id) => typeof id === "string")) record.workers = [...workers];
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
    const { answered, replies, sent } = fields(kinds);
    board[project] = { answered: readKind(answered, readAnswer), replies: readKind(replies, readReply), sent: readKind(sent, readSent) };
  }
  return board;
}

/**
 * The shared state from a reply: a missing or broken field takes no project and no chat, a night
 * entry that is not the boolean true is off, a record without a chat is dropped. The old field
 * `night` of the whole PC no longer counts.
 */
export function parseShared(value: unknown): SharedState {
  const saved = (value && typeof value === "object" ? value : {}) as { nights?: unknown; triage?: unknown; board?: unknown };
  const nights: Record<string, true> = {};
  if (saved.nights && typeof saved.nights === "object" && !Array.isArray(saved.nights)) {
    for (const [key, on] of Object.entries(saved.nights as Record<string, unknown>)) if (on === true) nights[key] = true;
  }
  const triage: Record<string, SharedTriage> = {};
  if (saved.triage && typeof saved.triage === "object") {
    for (const [key, record] of Object.entries(saved.triage as Record<string, unknown>)) {
      const { chat, role } = (record && typeof record === "object" ? record : {}) as { chat?: unknown; role?: unknown };
      if (typeof chat !== "string") continue;
      triage[key] = { chat, role: typeof role === "string" ? role : null };
    }
  }
  return { nights, triage, board: saved.board === undefined || saved.board === null ? null : readBoard(saved.board) };
}

/** The kinds of the board. */
const KINDS = ["answered", "replies", "sent"] as const;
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
