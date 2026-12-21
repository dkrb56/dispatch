// The tickets of a project (ticket tickets): `task_list` gives them from `.dispatch/tickets.jsonl`.
// Each message of the user becomes a ticket in New, unless it is a command of Claude Code. New is the
// queue (ticket auto-todo): Dispatch sends the first New ticket of a project to triage when triage
// is free, one at a time, unless the project is paused. Backlog holds the tickets that Dispatch never
// sends (ticket tickets-backlog): the user moves them to New. No imports and no access to the page, so a
// test can load this file with Node (tests/tickets.test.ts).

/** The statuses of a ticket, as the field `status`; the board shows `new` in the column Scheduled. */
export type TicketStatus = "backlog" | "new" | "in-progress" | "done" | "canceled";

/**
 * The columns of the board: the statuses plus `planning`, a view of the `in-progress` tickets whose
 * task is in its plan phase (ticket ticket-board-update-update-to-columns), and `waiting`, a view of the
 * `in-progress` tickets whose task waits for an answer (ticket add-another-column-between-planning-and).
 * No ticket stores `planning` or `waiting`.
 */
export type BoardColumn = TicketStatus | "planning" | "waiting";

/** The view column of an `in-progress` ticket: Planning, Waiting for answer or Working. */
export type InProgressView = "planning" | "waiting" | "in-progress";

/** One ticket, as `task_list` gives it (`tickets::Ticket` in Rust). */
export interface Ticket {
  id: string;
  title: string;
  /** `fix`, `feature`, `refactor` or `content`; the backend maps the types of other tools to them. */
  type: string;
  /** The words of the user, as the box sent them: the paths of pasted images first. */
  summary: string;
  status: TicketStatus;
  /** The place in the queue of New, 1 first; null for a ticket without a place and outside New. */
  order: number | null;
  /** The name of the task when triage gave it another id; empty: the id. */
  task: string;
  /** The end word in Done and Canceled. */
  note: string;
  created: number;
  updated: number;
  /** The time of the last move into the column; an older host does not send it. */
  moved?: number;
  /** The user gave the title. */
  renamed: boolean;
  /** `simple`, `medium` or `hard`: the model of the plan run. An older host does not send it: Medium. */
  level?: string;
  /** The optional fields of the new ticket form; an older host does not send them. */
  fields?: TicketFields;
  /** The ticket whose plan listed this ticket as a part (ticket subtickets); empty or absent: no parent. */
  parent?: string;
  /** The place of a part in the chain of its parent, 1 first; 0 or absent for a ticket that is no part. */
  part?: number;
  /** On a parent: its parts may start their work by night mode (the night box of the plan card). */
  night?: boolean;
  /** The ids of the tickets that this ticket comes after: the arrows of the Plan view (ticket
   *  feature-plan-view-a-tree-of-the-project). An older host does not send it: no arrows. */
  after?: string[];
}

/** The optional fields of a new ticket (ticket ticket-form-optional-fields-on-a-new); empty: not filled. */
export interface TicketFields {
  why: string;
  done: string;
  keep: string;
  context: string;
  see: string;
  expect: string;
  /** The line Outcome (ticket ticket-line-for-what-the-user-of-the): what a user of the product can do when the ticket is done; an older host does not send it. */
  outcome: string;
  /** The line Cost removed of a pipeline ticket (ticket pipeline-tickets-a-mark-a-cap-and-the); an older host does not send it. */
  cost: string;
  /** The mark pipeline: work on the tools, rules and tests of the project, not on its product. Absent: no mark. */
  pipeline?: boolean;
}

/** The keys of the text fields of a ticket: all but the mark. */
export type TicketTextField = Exclude<keyof TicketFields, "pipeline">;

/** The levels of a ticket with the model and the effort of its plan run (`LEVELS` in tickets.rs). Medium is the default. */
export const LEVELS: readonly { level: string; name: string; model: string; effort: string }[] = [
  { level: "simple", name: "Simple", model: "opus", effort: "medium" },
  { level: "medium", name: "Medium", model: "opus", effort: "high" },
  { level: "hard", name: "Hard", model: "fable", effort: "high" },
];

/** The level of a ticket: Medium for an old ticket and an unknown level. */
export function levelOf(ticket: Pick<Ticket, "level">): string {
  const level = (ticket.level ?? "").trim().toLowerCase();
  return LEVELS.some((one) => one.level === level) ? level : "medium";
}

/** The saved plan choice of one level in a project; an empty value means the plan choice of the Workers bar. */
export interface LevelChoice {
  level: string;
  model: string;
  effort: string;
}

/** The level with the saved model and effort of the project, else with the built-in ones. */
function levelEntry(level: string, choices?: readonly LevelChoice[]) {
  const entry = LEVELS.find((one) => one.level === level) ?? LEVELS[1];
  const saved = choices?.find((one) => one.level === entry.level);
  return saved ? { ...entry, model: saved.model, effort: saved.effort } : entry;
}

function capital(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** The label of a level with its model and effort, for example `Medium (plan: Opus, effort high)`. */
export function levelLabel(level: string, choices?: readonly LevelChoice[]): string {
  const entry = levelEntry(level, choices);
  // A full model name such as `claude-opus-5-5` stays as it is.
  const model = entry.model === "" ? "the Workers bar choice" : entry.model.includes("-") ? entry.model : capital(entry.model);
  return `${entry.name} (plan: ${model}${entry.effort === "" ? "" : `, effort ${entry.effort}`})`;
}

/** The level after this one on a click of the level tag: Simple, Medium, Hard, then Simple again. */
export function nextLevel(level: string): string {
  const at = LEVELS.findIndex((one) => one.level === level);
  return LEVELS[(at + 1) % LEVELS.length].level;
}

/** The hint at the Goal box: it follows the model of the level. */
export function goalHint(level: string, choices?: readonly LevelChoice[]): string {
  return levelEntry(level, choices).model.includes("fable") ? "Say the result, do not list steps." : "Name the screen or the button.";
}

/**
 * The optional fields of the form in the order of the user; `fix`: only on a ticket of the type fix;
 * `pipeline`: only on a ticket with the mark pipeline.
 */
export const FIELDS: readonly { key: TicketTextField; label: string; fix: boolean; pipeline?: boolean }[] = [
  { key: "why", label: "Why", fix: false },
  { key: "done", label: "Done when", fix: false },
  { key: "keep", label: "Do not change", fix: false },
  { key: "context", label: "Context", fix: false },
  { key: "see", label: "What I see", fix: true },
  { key: "expect", label: "What I expect", fix: true },
  { key: "outcome", label: "Outcome", fix: false },
  { key: "cost", label: "Cost removed", fix: false, pipeline: true },
];

/** The Pipeline tag of a card: its label, its tooltip and `missing` when the cost line measures nothing. */
export interface PipelineMark {
  label: string;
  title: string;
  missing: boolean;
}

/**
 * The Pipeline tag of a ticket (ticket pipeline-tickets-a-mark-a-cap-and-the): null without the mark.
 * The tag is flagged (`missing`) when the line Cost removed is empty or has no number in it (user
 * decision 2): a measured cost names tokens, hours or failed gates.
 */
export function pipelineMark(ticket: Pick<Ticket, "fields">): PipelineMark | null {
  if (ticket.fields?.pipeline !== true) return null;
  const cost = (ticket.fields.cost ?? "").trim();
  const missing = !/[0-9]/.test(cost);
  const title = missing
    ? `A pipeline ticket: work on the tools, rules and tests, not on the product. ${cost === "" ? "The line Cost removed is missing" : `The line Cost removed has no number: ${cost}`}; give the measured tokens, hours or failed gates.`
    : `A pipeline ticket: work on the tools, rules and tests, not on the product. Cost removed: ${cost}`;
  return { label: "Pipeline", title, missing };
}

/**
 * The seven columns of the board, in their order: Backlog first (ticket tickets-backlog, user decision 6),
 * then Scheduled (status `new`, the queue), then Planning (ticket ticket-board-update-update-to-columns),
 * then Waiting for answer and Working (ticket add-another-column-between-planning-and).
 */
export const COLUMNS: readonly { status: BoardColumn; name: string }[] = [
  { status: "backlog", name: "Backlog" },
  { status: "new", name: "Scheduled" },
  { status: "planning", name: "Planning" },
  { status: "waiting", name: "Waiting for answer" },
  { status: "in-progress", name: "Working" },
  { status: "done", name: "Done" },
  { status: "canceled", name: "Canceled" },
];

/** The width of a board column (ticket each-column-in-ticket-board-should-have): its mode and the saved custom width in px. */
export interface ColumnWidth {
  mode: "min" | "regular" | "custom";
  custom?: number;
}

/** The old shared localStorage key of the board column widths (the start value of a project without its own entry) and the prefix of the key per project. */
export const COLUMN_WIDTHS_KEY = "board-column-widths";

/** The localStorage key of the column widths of one project. */
export function columnWidthsKey(project: string): string {
  return `${COLUMN_WIDTHS_KEY}:${project}`;
}

/** The width of a minimized column, and the limits of a custom width, in px. */
export const COLUMN_MIN_WIDTH = 40;
export const COLUMN_CUSTOM_MIN = 120;
export const COLUMN_CUSTOM_MAX = 900;

/** A dragged width within the custom limits, in whole px. */
export function clampColumnWidth(width: number): number {
  if (!Number.isFinite(width)) return COLUMN_CUSTOM_MIN;
  return Math.round(Math.min(COLUMN_CUSTOM_MAX, Math.max(COLUMN_CUSTOM_MIN, width)));
}

/** The width of each column from its localStorage text; a bad or missing entry gives Regular. */
export function parseColumnWidths(text: string | null): Record<BoardColumn, ColumnWidth> {
  const widths = {} as Record<BoardColumn, ColumnWidth>;
  let saved: Record<string, unknown> = {};
  try {
    const value = text ? (JSON.parse(text) as unknown) : null;
    if (value && typeof value === "object" && !Array.isArray(value)) saved = value as Record<string, unknown>;
  } catch {
    saved = {};
  }
  for (const { status } of COLUMNS) {
    const entry = saved[status] as { mode?: unknown; custom?: unknown } | null | undefined;
    const custom = entry && typeof entry.custom === "number" && Number.isFinite(entry.custom) ? clampColumnWidth(entry.custom) : undefined;
    let mode: ColumnWidth["mode"] = entry && (entry.mode === "min" || entry.mode === "custom") ? entry.mode : "regular";
    if (mode === "custom" && custom === undefined) mode = "regular";
    widths[status] = custom === undefined ? { mode } : { mode, custom };
  }
  return widths;
}

/** The CSS `grid-template-columns` of the board; all Regular gives the same text as the CSS fallback. */
export function columnTemplate(widths: Partial<Record<BoardColumn, ColumnWidth>>, live?: { status: BoardColumn; width: number }): string {
  const parts = COLUMNS.map(({ status }) => {
    if (live && live.status === status) return `${clampColumnWidth(live.width)}px`;
    const width = widths[status];
    if (width?.mode === "min") return `${COLUMN_MIN_WIDTH}px`;
    if (width?.mode === "custom" && width.custom !== undefined) return `${clampColumnWidth(width.custom)}px`;
    return "minmax(180px, 1fr)";
  });
  return parts.every((part) => part === "minmax(180px, 1fr)") ? `repeat(${COLUMNS.length}, minmax(180px, 1fr))` : parts.join(" ");
}

/**
 * The folded cards of a board (ticket i-need-an-option-to-minimize-tasks-cards): the columns whose
 * cards fold, and the choice of one card in one column (key `<column>\n<ticket id>`), which wins over
 * the column. A card that moves takes the choice of its new column (user decision 3).
 */
export interface BoardFolds {
  columns: Partial<Record<BoardColumn, true>>;
  cards: Record<string, boolean>;
}

/** The prefix of the localStorage key of the card folds of one project. */
export const BOARD_FOLDS_KEY = "board-card-folds";

/** The localStorage key of the card folds of one project. */
export function boardFoldsKey(project: string): string {
  return `${BOARD_FOLDS_KEY}:${project}`;
}

const foldCardKey = (status: BoardColumn, ticketId: string): string => `${status}\n${ticketId}`;

/** The folds from their localStorage text; bad text gives no folds, an unknown column or a non-boolean card choice drops out. */
export function parseBoardFolds(text: string | null): BoardFolds {
  const folds: BoardFolds = { columns: {}, cards: {} };
  let saved: { columns?: unknown; cards?: unknown } = {};
  try {
    const value = text ? (JSON.parse(text) as unknown) : null;
    if (value && typeof value === "object" && !Array.isArray(value)) saved = value as typeof saved;
  } catch {
    saved = {};
  }
  const columns = saved.columns && typeof saved.columns === "object" && !Array.isArray(saved.columns) ? (saved.columns as Record<string, unknown>) : {};
  for (const { status } of COLUMNS) if (columns[status] === true) folds.columns[status] = true;
  const cards = saved.cards && typeof saved.cards === "object" && !Array.isArray(saved.cards) ? (saved.cards as Record<string, unknown>) : {};
  for (const [key, value] of Object.entries(cards)) if (typeof value === "boolean") folds.cards[key] = value;
  return folds;
}

/** Whether a card is folded in a column: its own choice, else the choice of the column, else open. */
export function isCardFoldedIn(folds: BoardFolds, status: BoardColumn, ticketId: string): boolean {
  return folds.cards[foldCardKey(status, ticketId)] ?? folds.columns[status] === true;
}

/** The folds after a click on the fold button of one card; a choice equal to the column choice is not kept. */
export function toggledCard(folds: BoardFolds, status: BoardColumn, ticketId: string): BoardFolds {
  const folded = !isCardFoldedIn(folds, status, ticketId);
  const cards = { ...folds.cards };
  const key = foldCardKey(status, ticketId);
  if (folded === (folds.columns[status] === true)) delete cards[key];
  else cards[key] = folded;
  return { columns: { ...folds.columns }, cards };
}

/** The folds after a click on the fold button of a column: all its cards fold or open, and its card choices go. */
export function toggledColumn(folds: BoardFolds, status: BoardColumn): BoardFolds {
  const columns = { ...folds.columns };
  if (columns[status]) delete columns[status];
  else columns[status] = true;
  const prefix = foldCardKey(status, "");
  const cards = Object.fromEntries(Object.entries(folds.cards).filter(([key]) => !key.startsWith(prefix)));
  return { columns, cards };
}

/** The columns that take a ticket by a drag or a button: Working follows the task. */
export const DROP_COLUMNS: readonly TicketStatus[] = ["backlog", "new", "done", "canceled"];

/** The end word of a ticket that the user dropped on Done; the task read leaves it there (`USER_DONE` in tickets.rs). */
export const USER_DONE = "done by hand";

/**
 * A card drags: a New ticket that did not go to triage, a Backlog one, a Canceled one, and one that
 * the user put on Done. A ticket of a running task, or a Done one of a task, does not: the task moves it.
 * An In progress ticket without a task (`hasTask` false) drags: no task moves it, so it would stay.
 * A waiting approved card of Working (`queued` true) drags inside Working: the drop changes the start
 * order of the approval queue (ticket change-the-start-order-of-the-waiting).
 */
export function canDrag(ticket: Pick<Ticket, "status" | "note">, inFlight: boolean, hasTask = true, queued = false): boolean {
  if (ticket.status === "new") return !inFlight;
  if (ticket.status === "in-progress") return !inFlight && (!hasTask || queued);
  if (ticket.status === "backlog") return true;
  if (ticket.status === "canceled") return true;
  return ticket.status === "done" && ticket.note === USER_DONE;
}

/**
 * A card can be deleted (ticket add-option-to-delete-ticket) when it does not run: a Backlog, Done or
 * Canceled ticket, and a New one that did not go to triage. A ticket in progress follows its task;
 * one without a task (`hasTask` false) can be deleted, as no task moves it.
 */
export function canDelete(ticket: Pick<Ticket, "status">, inFlight: boolean, hasTask = true): boolean {
  if (ticket.status === "new") return !inFlight;
  if (ticket.status === "in-progress") return !inFlight && !hasTask;
  return ticket.status === "backlog" || ticket.status === "done" || ticket.status === "canceled";
}

/**
 * A move into New from another column (ticket i-cant-dragged-canceled-ticket-back-to): the ticket
 * loses its send marks, so Dispatch can start it again.
 */
export function reentersNew(from: TicketStatus, to: TicketStatus): boolean {
  return to === "new" && from !== "new";
}

/**
 * The queue of New after a drop of the ticket `id` at `index` among the shown cards of New (`shownIds`,
 * in their order; the index counts the card itself too): the shown cards in their new order, then
 * the New tickets that a search hides.
 */
export function dropIds(queue: readonly string[], shownIds: readonly string[], id: string, index: number): string[] {
  const rest = queue.filter((one) => one !== id);
  const from = shownIds.indexOf(id);
  const to = from >= 0 && index > from ? index - 1 : index;
  const order = movedIds(shownIds, id, to);
  return [...order, ...rest.filter((one) => !order.includes(one))];
}

/**
 * The queue of New after a drop of the ticket `id` at `index` among the shown cards of New while a family
 * filter hides the other cards (ticket click-to-show-only-one-family-on-the): `id` goes just before the
 * first shown card at or after `index`, else just after the last shown card; every hidden card keeps its
 * place. A drop on its own place changes nothing.
 */
export function familyDropIds(queue: readonly string[], shownIds: readonly string[], id: string, index: number): string[] {
  const from = shownIds.indexOf(id);
  if (from >= 0 && queue.includes(id) && (index === from || index === from + 1)) return [...queue];
  const rest = queue.filter((one) => one !== id);
  const before = shownIds.slice(index).find((one) => one !== id && rest.includes(one));
  if (before !== undefined) {
    const at = rest.indexOf(before);
    return [...rest.slice(0, at), id, ...rest.slice(at)];
  }
  const after = [...shownIds].reverse().find((one) => one !== id && rest.includes(one));
  if (after !== undefined) {
    const at = rest.indexOf(after) + 1;
    return [...rest.slice(0, at), id, ...rest.slice(at)];
  }
  return queue.includes(id) ? [...queue] : [...rest, id];
}

/**
 * The keys of the approval queue (`<project key>\n<task>`, in start order) after a drop of the waiting
 * approved card `name` of `project` at `index` among the shown queued cards of Working (ticket
 * change-the-start-order-of-the-waiting). The names of `project` take their new order as `familyDropIds`
 * gives it, so a hidden card keeps its place and a drop on its own place changes nothing; each key of
 * another project keeps its index. A `name` that is not in the queue of `project` changes nothing.
 */
export function queuedDropKeys(keys: readonly string[], project: string, shownNames: readonly string[], name: string, index: number): string[] {
  const prefix = `${project}\n`;
  const names = keys.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
  if (!names.includes(name)) return [...keys];
  const order = familyDropIds(names, shownNames, name, index);
  let at = 0;
  return keys.map((key) => (key.startsWith(prefix) ? `${prefix}${order[at++]}` : key));
}

/** A drop changes something: the column of the ticket, or the order of the queue of New (`before`). */
export function dropChanges(ticket: Pick<Ticket, "status">, status: TicketStatus, ids: readonly string[], before: readonly string[]): boolean {
  return status !== ticket.status || (status === "new" && ids.join("\n") !== before.join("\n"));
}

/**
 * The tickets after a move, as the board shows them before the host answers (ticket
 * moving-ticket-from-cancelled-to-done): the rule of `ticket_move` in tickets.rs. The ticket `id` gets
 * the column `status` and its end word (Done: `note` or `USER_DONE`; Canceled: `note` or `canceled`;
 * else none); the queue of New is the tickets of `ids` in their order, then the other New tickets by
 * their order, and each gets its place 1..n.
 */
export function movedTickets<T extends Pick<Ticket, "id" | "status" | "order" | "created" | "updated" | "note">>(
  tickets: readonly T[],
  id: string,
  status: TicketStatus,
  ids: readonly string[],
  note?: string,
  now = Date.now(),
): T[] {
  const moved = tickets.find((ticket) => ticket.id === id);
  if (!moved) return [...tickets];
  const queue: T[] = [];
  for (const named of ids) {
    const one = tickets.find((ticket) => ticket.id === named && (ticket.status === "new" || ticket.id === id));
    if (one && !queue.includes(one)) queue.push(one);
  }
  queue.push(...queueOrder(tickets.filter((ticket) => ticket.status === "new" && !queue.includes(ticket))));
  if (status === "new" && !queue.includes(moved)) queue.push(moved);
  const places = queue.filter((ticket) => status === "new" || ticket.id !== id);
  const given = note?.trim() ?? "";
  const word = status === "done" ? given || USER_DONE : status === "canceled" ? given || "canceled" : "";
  return tickets.map((ticket) => {
    const at = places.indexOf(ticket);
    const order = at >= 0 ? at + 1 : ticket.order;
    if (ticket.id !== id) return order === ticket.order ? ticket : { ...ticket, order };
    return { ...ticket, status, note: word, order: at >= 0 ? at + 1 : null, updated: now };
  });
}

/**
 * A task read keeps the tickets that the board has (ticket moving-ticket-from-cancelled-to-done): a
 * move of the board still saves, or the read began before the last ticket change (`changedAt`) and so
 * holds the tickets of before it.
 */
export function keepTickets(readAt: number, changedAt: number | undefined, pending: boolean): boolean {
  return pending || (changedAt !== undefined && readAt < changedAt);
}

/**
 * The board tickets after a save that replied with one ticket (ticket
 * sometimes-it-takes-really-long-to-save): the ticket of the same id is replaced in place, a new id
 * goes at the end. The input list stays as it is.
 */
export function withTicket<T extends Pick<Ticket, "id">>(tickets: readonly T[], ticket: T): T[] {
  const at = tickets.findIndex((item) => item.id === ticket.id);
  if (at < 0) return [...tickets, ticket];
  return tickets.map((item, index) => (index === at ? ticket : item));
}

/**
 * The ids that a head button of a column moves at once (ticket tickets-backlog): the shown cards of
 * the column (`shown`, after the search) in their order, without the tickets in flight.
 */
export function bulkIds<T extends Pick<Ticket, "id" | "status" | "order" | "created" | "updated">>(
  shown: readonly T[],
  status: TicketStatus,
  inFlight: readonly string[],
): string[] {
  return columnTickets(shown, status)
    .map((ticket) => ticket.id)
    .filter((id) => !inFlight.includes(id));
}

/** The localStorage key of the size of the tickets window. */
export const TICKETS_SIZE_KEY = "tickets-size";

/** The size of the tickets window from its localStorage text; a broken or missing one gives null. */
export function parseBoardSize(text: string | null): { width: number; height: number } | null {
  if (!text) return null;
  try {
    const size = JSON.parse(text) as { width?: unknown; height?: unknown } | null;
    const { width, height } = size ?? {};
    if (typeof width !== "number" || typeof height !== "number" || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
  } catch {
    return null;
  }
}

/** The smallest size of the tickets window, and its room to the edges of the app window, in px. */
const BOARD_MIN = { width: 520, height: 320 };
const BOARD_MARGIN = 40;

/** A size of the tickets window that fits: at least 520 × 320 px, at most the app window less 40 px. */
export function fitBoardSize(size: { width: number; height: number }, view: { width: number; height: number }): { width: number; height: number } {
  const fit = (value: number, min: number, room: number) => Math.round(Math.max(0, Math.min(room - BOARD_MARGIN, Math.max(min, value))));
  return { width: fit(size.width, BOARD_MIN.width, view.width), height: fit(size.height, BOARD_MIN.height, view.height) };
}

/** The localStorage key of the place of the New ticket window. */
export const TICKET_ADD_PLACE_KEY = "ticket-add-place";

/** The place of a window from its localStorage text; a broken or missing one gives null. */
export function parseWindowPlace(text: string | null): { left: number; top: number } | null {
  if (!text) return null;
  try {
    const place = JSON.parse(text) as { left?: unknown; top?: unknown } | null;
    const { left, top } = place ?? {};
    if (typeof left !== "number" || typeof top !== "number" || !Number.isFinite(left) || !Number.isFinite(top)) return null;
    return { left, top };
  } catch {
    return null;
  }
}

/** A place in whole px that keeps the whole window inside the app window; a larger window starts at 0. */
export function fitWindowPlace(place: { left: number; top: number }, size: { width: number; height: number }, view: { width: number; height: number }): { left: number; top: number } {
  const fit = (value: number, length: number, room: number) => Math.max(0, Math.min(Math.round(value), Math.floor(room - length)));
  return { left: fit(place.left, size.width, view.width), top: fit(place.top, size.height, view.height) };
}

/** The status of a status word; an unknown one, the old `todo` and the view columns `planning` and `waiting` are `new`. */
export function columnOf(status: string): TicketStatus {
  return status !== "planning" && status !== "waiting" && COLUMNS.some((column) => column.status === status) ? (status as TicketStatus) : "new";
}

/** The types of a ticket in their order, with the word of the tag. */
export const TYPES: readonly { type: string; name: string }[] = [
  { type: "fix", name: "Fix" },
  { type: "feature", name: "Feature" },
  { type: "refactor", name: "Refactor" },
  { type: "content", name: "Content" },
];

/** The word of the tag of a type. */
export function typeName(type: string): string {
  return TYPES.find((one) => one.type === type)?.name ?? "Feature";
}

/** The next type after a click on the tag. */
export function nextType(type: string): string {
  const at = TYPES.findIndex((one) => one.type === type);
  return TYPES[(at + 1) % TYPES.length].type;
}

/** A path of a pasted image at the start of a message, with or without quotes (as in pending.ts). */
const IMAGE_PATH = /^\s*(?:"([^"]*\.(?:png|jpe?g|gif|webp|bmp))"|(\S+\.(?:png|jpe?g|gif|webp|bmp)))(?=\s|$)/i;

/** The paths of the pasted images at the start of a message, and the words after them. */
export function splitImages(message: string): { paths: string[]; words: string } {
  const paths: string[] = [];
  let rest = message;
  for (let match = IMAGE_PATH.exec(rest); match; match = IMAGE_PATH.exec(rest)) {
    paths.push(match[1] ?? match[2]);
    rest = rest.slice(match[0].length);
  }
  return { paths, words: rest.trim() };
}

/**
 * A message that goes to triage at once and is no ticket: a command of Claude Code (`/clear`,
 * `/model`). Every other message is a ticket, a question too (ticket auto-todo).
 */
export function goesStraight(text: string): boolean {
  return /^\s*\//.test(text);
}

/** The New tickets in the order of the queue: by `order`, then by creation time, then by id; one without `order` last. */
export function queueOrder<T extends Pick<Ticket, "id" | "status" | "order" | "created">>(tickets: readonly T[]): T[] {
  return tickets
    .filter((ticket) => ticket.status === "new")
    .sort((a, b) => {
      if ((a.order === null) !== (b.order === null)) return a.order === null ? 1 : -1;
      return (a.order ?? 0) - (b.order ?? 0) || a.created - b.created || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
}

/**
 * The ids of the tickets in `ticket.after` that still hold it, in list order (ticket
 * there-should-be-a-way-to-schedule-ticket): a ticket before it holds it while it is open (Backlog,
 * Scheduled, In progress) and while it is Done with the note `failed` (user decision 2). Done in any
 * other way and Canceled free it. An id that names no ticket of `tickets` does not hold.
 */
export function heldBy(
  ticket: { after?: readonly string[] },
  tickets: readonly (Pick<Ticket, "id" | "status"> & { note?: string })[],
): string[] {
  const held: string[] = [];
  for (const id of ticket.after ?? []) {
    const before = tickets.find((one) => one.id === id);
    if (before === undefined || held.includes(id)) continue;
    const free = before.status === "canceled" || (before.status === "done" && before.note !== "failed");
    if (!free) held.push(id);
  }
  return held;
}

/**
 * The two order lines of the card of this ticket (ticket i-need-a-more-prominent-display-of):
 * `waitsFor` names the tickets that still hold it (`heldBy`; a failed one with " (failed)"), and
 * `waitedBy` names the Scheduled and Backlog tickets that this ticket still holds. Each name is the
 * title, else the id, in list order.
 */
export function orderLines(
  ticket: Pick<Ticket, "id"> & { after?: readonly string[] },
  tickets: readonly (Pick<Ticket, "id" | "status" | "title"> & { after?: readonly string[]; note?: string })[],
): { waitsFor: string[]; waitedBy: string[] } {
  const waitsFor = heldBy(ticket, tickets).map((id) => {
    const before = tickets.find((one) => one.id === id);
    const title = before?.title || id;
    return before && endFailed({ status: before.status, note: before.note ?? "" }) ? `${title} (failed)` : title;
  });
  const waitedBy = tickets
    .filter((one) => (one.status === "new" || one.status === "backlog") && heldBy(one, tickets).includes(ticket.id))
    .map((one) => one.title || one.id);
  return { waitsFor, waitedBy };
}

/**
 * The ticket to send to triage next: the first New ticket that did not go yet and that no ticket
 * before it holds (`heldBy`, resolved in `all`, by default `tickets`). While a ticket of the project
 * is in flight, none: triage takes one ticket at a time. A paused project sends none (ticket
 * pause-tasks); at Resume the first ticket that did not go comes next.
 */
export function nextTicket<T extends Pick<Ticket, "id" | "status" | "order" | "created"> & Partial<Pick<Ticket, "note" | "after">>>(
  tickets: readonly T[],
  inFlight: readonly string[],
  sent: (id: string) => boolean = () => false,
  paused = false,
  all: readonly (Pick<Ticket, "id" | "status"> & { note?: string })[] = tickets,
): T | null {
  if (paused || inFlight.length > 0) return null;
  return queueOrder(tickets).find((ticket) => !sent(ticket.id) && heldBy(ticket, all).length === 0) ?? null;
}

/** The most workers of a project that run while Dispatch starts a plan from a ticket (ticket simpler-process-tickets, user decision 3). */
export const PLAN_WORKERS_MAX = 3;

/**
 * Where a New ticket goes with the switch "Tickets start their plan" on (ticket
 * simpler-process-tickets, user decision 1): a ticket without words (only images) or whose words end
 * with a question mark goes to triage; every other ticket starts its plan run without triage.
 * `all`: the switch "No triage" is on, and every ticket starts its plan run (ticket
 * no-triage-a-project-switch-no-triage-in).
 */
export function ticketRoute(ticket: Pick<Ticket, "summary">, all = false): "plan" | "triage" {
  if (all) return "plan";
  const { words } = splitImages(ticket.summary);
  const text = words.trim();
  return text === "" || text.endsWith("?") ? "triage" : "plan";
}

/**
 * The ticket whose plan Dispatch starts next with the switch on: the first New ticket in the order
 * of the queue whose route is plan and that did not go yet. None while the project is paused, while a
 * start of the project is in flight (`starting`), or while `live` workers of the project run and
 * that is 3 or more (user decision 3). It does not wait for triage. `all`: the switch "No triage"
 * is on, so a question and a ticket with only images start their plan too. A ticket that a ticket
 * before it holds (`heldBy`) waits; the tickets after it in the queue still go.
 */
export function nextPlanTicket<T extends Pick<Ticket, "id" | "status" | "order" | "created" | "summary"> & Partial<Pick<Ticket, "note" | "after">>>(
  tickets: readonly T[],
  sent: (id: string) => boolean,
  paused: boolean,
  live: number,
  starting: boolean,
  all = false,
): T | null {
  if (paused || starting || live >= PLAN_WORKERS_MAX) return null;
  return (
    queueOrder(tickets).find((ticket) => ticketRoute(ticket, all) === "plan" && !sent(ticket.id) && heldBy(ticket, tickets).length === 0) ??
    null
  );
}

/**
 * Why "Plan now" or a drop on Planning cannot start the plan of this ticket now, or null (ticket
 * start-the-plan-of-a-scheduled-ticket-by). A Scheduled or Backlog ticket starts (user decision 3),
 * also while the project is paused or 3 workers run (user decision 1). It waits for the tickets that
 * `heldBy` names, and for another plan start of the project (`starting`).
 */
export function handPlanRefusal(
  ticket: Pick<Ticket, "id" | "status"> & Partial<Pick<Ticket, "after">>,
  tickets: readonly (Pick<Ticket, "id" | "status" | "title"> & { note?: string })[],
  starting: boolean,
): string | null {
  if (ticket.status !== "new" && ticket.status !== "backlog") return "the ticket is not in Scheduled or Backlog";
  const held = heldBy(ticket, tickets).map((id) => {
    const before = tickets.find((one) => one.id === id);
    const title = before?.title || id;
    return before && endFailed({ status: before.status, note: before.note ?? "" }) ? `${title} (failed)` : title;
  });
  if (held.length > 0) return `it waits for ${held.join(", ")}`;
  if (starting) return "another plan of this project starts now; try again in a moment";
  return null;
}

/**
 * The message that triage gets for a ticket: the image paths first, then the line with the id and the
 * title, then the words, then one block `<label>: <text>` per filled optional field in the order of
 * `FIELDS`. A ticket with only the Goal gives the message of before.
 */
export function ticketMessage(ticket: Pick<Ticket, "id" | "title" | "summary" | "fields">, chain: readonly string[] = []): string {
  const { paths, words } = splitImages(ticket.summary);
  const quoted = paths.map((path) => (path.includes(" ") ? `"${path}"` : path));
  const blocks = [`Ticket ${ticket.id}: ${ticket.title}`];
  if (words !== "") blocks.push(words);
  if (ticket.fields?.pipeline === true) blocks.push("Mark: pipeline");
  for (const field of FIELDS) {
    const text = (ticket.fields?.[field.key] ?? "").trim();
    if (text !== "") blocks.push(`${field.label}: ${text}`);
  }
  // A part of a chain (ticket subtickets): the block `Part N of M of ticket <id>` with the lines of
  // `ticket_chain`; triage copies it into the brief.
  if (chain.length > 0) blocks.push(chain.join("\n"));
  return [...quoted, blocks.join("\n\n")].join(" ");
}

/** The ids after a move of one ticket to a new index; the index is clamped to the list. */
export function movedIds(ids: readonly string[], id: string, to: number): string[] {
  const rest = ids.filter((one) => one !== id);
  const at = Math.max(0, Math.min(rest.length, Math.round(to)));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** The end word of a ticket in Done or Canceled, else an empty text. */
export function endWord(ticket: Pick<Ticket, "status" | "note">): string {
  if (ticket.status === "done") return ticket.note || "done";
  if (ticket.status === "canceled") return ticket.note || "canceled";
  return "";
}

/** The end word is bad news: the card shows it in the colour of a failure. */
export function endFailed(ticket: Pick<Ticket, "status" | "note">): boolean {
  return ticket.status === "done" && ticket.note === "failed";
}

/** The time when a ticket went to Done or Canceled, else null; an older host sends no `moved`: `updated`. */
export function endTime(ticket: Pick<Ticket, "status" | "updated" | "moved">): number | null {
  if (ticket.status !== "done" && ticket.status !== "canceled") return null;
  return ticket.moved || ticket.updated;
}

/**
 * What the state line of the chat says right after the box made a ticket; a paused project holds it.
 * `plan`: the ticket starts its own plan (switch "Tickets start their plan", ticket simpler-process-tickets).
 */
export function addedText(ticket: Pick<Ticket, "title">, paused = false, plan = false): string {
  if (paused) return `Ticket "${ticket.title}" is in Scheduled: the project is paused, it waits for Resume.`;
  return plan ? `Ticket "${ticket.title}" is in Scheduled: Dispatch starts its plan.` : `Ticket "${ticket.title}" is in Scheduled: Dispatch sends it when triage is free.`;
}

/**
 * What the triage chat says above its message box while New tickets wait: how many, and when they
 * go. No ticket gives an empty text. A paused project says that they wait for Resume (ticket pause-tasks).
 */
export function waitingText(count: number, paused = false): string {
  if (count <= 0) return "";
  if (paused) return count === 1 ? "1 ticket waits: paused, Dispatch sends it when you resume the project." : `${count} tickets wait: paused, Dispatch sends them when you resume the project.`;
  return count === 1
    ? "1 ticket waits: Dispatch sends it when triage is free."
    : `${count} tickets wait: Dispatch sends them one at a time when triage is free.`;
}

/** The number of the tickets in New (the queue), for the Tickets button and the Overview. */
export function ticketCounts(tickets: readonly Pick<Ticket, "status">[]): { waiting: number } {
  return { waiting: tickets.filter((ticket) => ticket.status === "new").length };
}

/** The line of the Overview card and the text of the Tickets button. */
export function countText(tickets: readonly Pick<Ticket, "status">[]): string {
  const { waiting } = ticketCounts(tickets);
  if (waiting > 0) return `${waiting} waiting`;
  return tickets.length > 0 ? `${tickets.length} ${tickets.length === 1 ? "ticket" : "tickets"}` : "No tickets";
}

/** A ticket agrees with the search: each word is in its title, its words, its id or its type. */
export function ticketMatches(ticket: Pick<Ticket, "id" | "title" | "summary" | "type">, search: string): boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const text = `${ticket.title}\n${ticket.summary}\n${ticket.id}\n${ticket.type}`.toLowerCase();
  return words.every((word) => text.includes(word));
}

/**
 * The place of one Working card in the order of its work (ticket working-column-tickets-should-be-listed):
 * 0 a run works now, 1 its work run starts, 2 its approval waits in the queue (place 0 first), 3 night
 * mode will approve it (in the order of the task list), 4 the rest with the task time, newest first.
 * A merge that runs stands at rank 4, where its merge wait stood. A queue place is a negative time,
 * because `columnTickets` puts the higher time first.
 */
export function workPlace(facts: {
  merging: boolean;
  running: boolean;
  starting: boolean;
  queued: number | null;
  night: number | null;
  time: number;
}): { rank: number; time: number } {
  if (facts.merging) return { rank: 4, time: facts.time };
  if (facts.running) return { rank: 0, time: facts.time };
  if (facts.starting) return { rank: 1, time: facts.time };
  if (facts.queued !== null) return { rank: 2, time: -facts.queued };
  if (facts.night !== null) return { rank: 3, time: -facts.night };
  return { rank: 4, time: facts.time };
}

/**
 * The cards of a column in their order: New by the queue, the other columns newest first (by their
 * last change). With `place`, In progress goes by the rank of its task (low first), then its time
 * (newest first), then the last change (ticket order-is-messed-up-in-the-tasks-list-and). Working
 * takes `workPlace`: the order of its work (ticket working-column-tickets-should-be-listed).
 */
export function columnTickets<T extends Pick<Ticket, "id" | "status" | "order" | "created" | "updated"> & Partial<Pick<Ticket, "parent" | "part">>>(
  tickets: readonly T[],
  status: TicketStatus,
  place?: (ticket: T) => { rank: number; time: number },
): T[] {
  if (status === "new") return queueOrder(tickets);
  const sorted = tickets.filter((ticket) => ticket.status === status).sort((a, b) => b.updated - a.updated || b.created - a.created);
  if (status === "in-progress" && place) {
    const places = new Map(sorted.map((ticket) => [ticket, place(ticket)]));
    const at = (ticket: T) => places.get(ticket) ?? { rank: 0, time: 0 };
    sorted.sort((a, b) => at(a).rank - at(b).rank || at(b).time - at(a).time || b.updated - a.updated || b.created - a.created);
  }
  // A parent and its parts stand together, the parent first and the parts in their chain order, at the
  // place of the first card of the family (ticket show-a-parent-ticket-and-its-parts-as, user decision 2).
  const parents = new Set(tickets.map((ticket) => ticket.parent).filter((parent): parent is string => !!parent));
  const family = (ticket: T) => ticket.parent || (parents.has(ticket.id) ? ticket.id : "");
  const shown: T[] = [];
  const placed = new Set<string>();
  for (const ticket of sorted) {
    const key = family(ticket);
    if (!key) {
      shown.push(ticket);
      continue;
    }
    if (placed.has(key)) continue;
    placed.add(key);
    const members = sorted.filter((one) => family(one) === key);
    shown.push(...members.filter((one) => one.id === key), ...partsOf(key, members));
  }
  return shown;
}

/**
 * The cards of one board column (ticket ticket-board-update-update-to-columns). Planning, Waiting for
 * answer and Working hold the `in-progress` tickets whose view column `view` gives (Planning: the task is
 * in its plan phase, from the plan start until Approve; Waiting for answer: the task waits for an answer
 * of the user, ticket add-another-column-between-planning-and), in the order of the stored `in-progress`
 * tickets. Every other column is `columnTickets` of its status. Display only: the stored status stays `in-progress`.
 * The board gives Working its own `place` (`workPlace`, ticket working-column-tickets-should-be-listed).
 */
export function boardTickets<T extends Pick<Ticket, "id" | "status" | "order" | "created" | "updated"> & Partial<Pick<Ticket, "parent" | "part">>>(
  tickets: readonly T[],
  column: BoardColumn,
  view: (ticket: T) => InProgressView,
  place?: (ticket: T) => { rank: number; time: number },
): T[] {
  if (column !== "planning" && column !== "waiting" && column !== "in-progress") return columnTickets(tickets, column);
  const all = columnTickets(tickets, "in-progress", place);
  return all.filter((ticket) => view(ticket) === column);
}

/**
 * The column of an In progress ticket from the facts of its task (ticket when-i-approve-decision-ticket-jumps).
 * The live worker comes before the task state: the state file is older than the worker list while Approve runs.
 */
export function inProgressView(facts: { queued: boolean; waits: boolean; run: "plan" | "work" | null; state: string }): InProgressView {
  if (facts.queued) return "in-progress";
  if (facts.waits) return "waiting";
  if (facts.run) return facts.run === "plan" ? "planning" : "in-progress";
  return facts.state === "planning" ? "planning" : "in-progress";
}

/** Done and Canceled show only this many cards until the user clicks Show all (ticket done-and-canceled-show-only-the-newest). */
export const CLOSED_COLUMN_LIMIT = 10;

/**
 * The cards of a column to draw, and how many stay hidden. Only Done and Canceled are cut, to their
 * newest `CLOSED_COLUMN_LIMIT` cards; a search or Show all shows every card.
 */
export function columnCards<T>(cards: readonly T[], status: BoardColumn, searching: boolean, showAll: boolean): { shown: T[]; hidden: number } {
  const cut = (status === "done" || status === "canceled") && !searching && !showAll && cards.length > CLOSED_COLUMN_LIMIT;
  return cut ? { shown: cards.slice(0, CLOSED_COLUMN_LIMIT), hidden: cards.length - CLOSED_COLUMN_LIMIT } : { shown: [...cards], hidden: 0 };
}

/** The box of a card in a scrolled list: its top and bottom in px from the visible top of the list. */
export interface CardBox {
  id: string;
  top: number;
  bottom: number;
}

/**
 * The card that a redraw keeps in place (ticket theres-still-big-issue-with-scrolling): the first card
 * whose bottom is below the visible top of the list, also one that the top cuts, with its distance
 * from that top. Null at `scrollTop` 0, so a list at its top stays at its top, and with no card.
 */
export function scrollAnchor(scrollTop: number, boxes: readonly CardBox[]): { id: string; offset: number } | null {
  if (scrollTop <= 0) return null;
  const card = boxes.find((box) => box.bottom > 0);
  return card ? { id: card.id, offset: card.top } : null;
}

/**
 * The scrollTop that puts the anchor card back at its old distance from the visible top of the list
 * (ticket theres-still-big-issue-with-scrolling): `scrollTop` is the place at which the card was
 * measured after the redraw, `offset` its old distance, `now` its new distance.
 */
export function anchoredScroll(scrollTop: number, offset: number, now: number): number {
  return scrollTop + now - offset;
}

/** The end words of the user's own cancel: such a part leaves the chain and its count (`USER_CANCELS` in tickets.rs). */
const USER_CANCELS = ["canceled", "asked triage"];

/** The line Outcome of a ticket, trimmed; empty without it (an older host sends no such field). */
export function outcomeOf(ticket: Pick<Ticket, "fields">): string {
  return (ticket.fields?.outcome ?? "").trim();
}

/** An outcome of a done ticket for the week list of an Overview card: `at` is the last change of the ticket. */
export interface DoneOutcome {
  id: string;
  title: string;
  outcome: string;
  at: number;
}

/** The outcomes of the really done tickets (not stopped or failed), each with the time of its last change. */
export function doneOutcomes(tickets: readonly Pick<Ticket, "id" | "title" | "status" | "note" | "updated" | "fields">[]): DoneOutcome[] {
  return tickets.flatMap((ticket) => {
    const outcome = outcomeOf(ticket);
    if (outcome === "" || partEnd(ticket) !== "done") return [];
    return [{ id: ticket.id, title: ticket.title, outcome, at: ticket.updated }];
  });
}

/** How a part stands: open, done, skipped (the user canceled it) or stopped (failed, stopped, or canceled by Dispatch). */
export function partEnd(ticket: Pick<Ticket, "status" | "note">): "open" | "done" | "skipped" | "stopped" {
  if (ticket.status === "done") return ticket.note === "done" || ticket.note === USER_DONE ? "done" : "stopped";
  if (ticket.status === "canceled") return USER_CANCELS.includes(ticket.note) ? "skipped" : "stopped";
  return "open";
}

/** The parts of a parent in the order of the chain, with the parts that the user canceled. */
export function partsOf<T extends Pick<Ticket, "parent" | "part" | "created">>(parent: string, tickets: readonly T[]): T[] {
  return tickets.filter((ticket) => !!parent && ticket.parent === parent).sort((a, b) => (a.part ?? 0) - (b.part ?? 0) || a.created - b.created);
}

/**
 * The families of the board (ticket show-a-parent-ticket-and-its-parts-as): for each parent with parts
 * and each of its parts, the parent id and the colour of the family. Only a family with at least one open
 * card counts (user decision 1). Families go by the creation of the parent; family N gets the hue
 * 210 + N × 137.508 (the golden angle), so every family has its own colour and neighbours stand far apart.
 */
export function ticketGroups(
  tickets: readonly Pick<Ticket, "id" | "parent" | "part" | "created" | "status">[],
): Map<string, { parent: string; colour: string }> {
  const open = (ticket: Pick<Ticket, "status">) => ticket.status !== "done" && ticket.status !== "canceled";
  const families = tickets
    .map((parent) => ({ parent, parts: partsOf(parent.id, tickets) }))
    .filter(({ parent, parts }) => parts.length > 0 && (open(parent) || parts.some(open)))
    .sort((a, b) => a.parent.created - b.parent.created || a.parent.id.localeCompare(b.parent.id));
  const groups = new Map<string, { parent: string; colour: string }>();
  families.forEach(({ parent, parts }, n) => {
    const hue = Math.round(((210 + n * 137.508) % 360) * 10) / 10;
    const group = { parent: parent.id, colour: `hsl(${hue} 55% 66%)` };
    for (const ticket of [parent, ...parts]) groups.set(ticket.id, group);
  });
  return groups;
}

/** The ids of the family of a ticket as `ticketGroups` gives it: the parent and its parts; empty without a family. */
export function linkedTickets(
  id: string,
  tickets: readonly Pick<Ticket, "id" | "parent" | "part" | "created" | "status">[],
): Set<string> {
  const groups = ticketGroups(tickets);
  const family = groups.get(id)?.parent;
  const ids = new Set<string>();
  if (family === undefined) return ids;
  for (const [member, group] of groups) if (group.parent === family) ids.add(member);
  return ids;
}

/**
 * The count of the parts of a parent (ticket subtickets): the done parts, all parts without those that
 * the user canceled, and the place of the first part that failed or stopped (0: none).
 */
export function partProgress(
  ticket: Pick<Ticket, "id">,
  tickets: readonly Pick<Ticket, "parent" | "part" | "created" | "status" | "note">[],
): { done: number; total: number; stopped: number } {
  const parts = partsOf(ticket.id, tickets).filter((part) => partEnd(part) !== "skipped");
  const stopped = parts.findIndex((part) => partEnd(part) === "stopped") + 1;
  return { done: parts.filter((part) => partEnd(part) === "done").length, total: parts.length, stopped };
}

/** The progress line of a parent: `2 of 4 parts done`, or `stopped at part 2`; empty without parts. */
export function partText(ticket: Pick<Ticket, "id">, tickets: readonly Pick<Ticket, "parent" | "part" | "created" | "status" | "note">[]): string {
  const { done, total, stopped } = partProgress(ticket, tickets);
  if (total === 0) return "";
  if (stopped > 0) return `stopped at part ${stopped}`;
  return `${done} of ${total} ${total === 1 ? "part" : "parts"} done`;
}

/** The place of a part among the counted parts of its parent and their number, for `Part N of M`; null for no part. */
export function partPlace(
  ticket: Pick<Ticket, "id" | "parent">,
  tickets: readonly Pick<Ticket, "id" | "parent" | "part" | "created" | "status" | "note">[],
): { at: number; of: number } | null {
  if (!ticket.parent) return null;
  const parts = partsOf(ticket.parent, tickets).filter((part) => part.id === ticket.id || partEnd(part) !== "skipped");
  const at = parts.findIndex((part) => part.id === ticket.id) + 1;
  return at > 0 ? { at, of: parts.length } : null;
}

/**
 * The tasks that run without a ticket (ticket board-in-progress, user decision 2): the names of the
 * `live` tasks (a worker runs, or the plan run starts) that no ticket has as its id or as its task.
 * Dispatch opens a ticket in In progress for each.
 */
export function orphanTasks(tasks: readonly { name: string; live: boolean }[], tickets: readonly Pick<Ticket, "id" | "task">[]): string[] {
  const held = new Set(tickets.flatMap((ticket) => [ticket.id, ticket.task || ticket.id]));
  return tasks.filter((task) => task.live && !held.has(task.name)).map((task) => task.name);
}

/** The text that the copy button of a task card copies: the id of the ticket of the task, else the task name. */
export function taskCopyText(taskName: string, tickets: readonly Pick<Ticket, "id" | "task">[]): string {
  const found = tickets.find((ticket) => (ticket.task || ticket.id) === taskName);
  return found ? found.id : taskName;
}

/** The line for the triage chat after Dispatch repaired task files with git conflict markers (ticket board-in-progress, user decision 4). */
export function repairLine(notes: readonly string[]): string {
  const files = notes.length === 1 ? "1 task file" : `${notes.length} task files`;
  return `Dispatch removed broken merge text (git conflict markers) from ${files}; no ticket was reopened. ${notes.join("; ")}.`;
}
