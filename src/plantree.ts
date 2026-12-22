// The Plan view (ticket feature-plan-view-a-tree-of-the-project): the tickets of one project as a
// tree. An arrow A → B means "B starts when A is done"; the field `after` of B holds A. This file has
// the pure rules: the arrows, the tickets in the flow and the ones out of it, the rows, the places of
// the cards, the root lines and the badges. No imports and no access to the page, so a test can load
// this file with Node (`node --test`).

/** A ticket as the Plan view sees it. `status` is the column of the board. */
export interface PlanTicket {
  id: string;
  status: string;
  title?: string;
  /** The ids of the tickets that this ticket comes after; an older host sends none. */
  after?: readonly string[];
  /** The end word of a Done or Canceled ticket; `failed` holds the tickets after it. A group node has none. */
  note?: string;
}

/** One arrow: `to` starts when `from` is done. */
export interface PlanArrow {
  from: string;
  to: string;
}

/** The size of a card and the steps between the cards; the 50 px grid of the dots of the Overview. */
export const PLAN_CARD_WIDTH = 200;
export const PLAN_CARD_HEIGHT = 84;
export const PLAN_COLUMN_STEP = 250;
export const PLAN_ROW_STEP = 150;
export const PLAN_GRID = 50;
/** The free space around the tree, one slot of the grid. */
export const PLAN_PAD = 50;

// Card size (ticket resize-the-ticket-cards-of-the-plan-view): the user drags the corner of a card and
// every card of the project takes that size; the layout functions take the size as their last argument.

/** The size of every card of a project in px. */
export interface PlanCardSize {
  width: number;
  height: number;
}

/** The normal size of a card, and the smallest and the largest size that a drag gives. */
export const PLAN_CARD_DEFAULT: PlanCardSize = { width: PLAN_CARD_WIDTH, height: PLAN_CARD_HEIGHT };
export const PLAN_CARD_MIN: PlanCardSize = { width: 120, height: 60 };
export const PLAN_CARD_MAX: PlanCardSize = { width: 600, height: 400 };

/** The size rounded to whole px and kept between the limits; the normal size for a value that is not two finite numbers. */
export function clampCardSize(size: { width: number; height: number }): PlanCardSize {
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height)) return { ...PLAN_CARD_DEFAULT };
  const keep = (value: number, low: number, high: number) => Math.min(high, Math.max(low, Math.round(value)));
  return { width: keep(size.width, PLAN_CARD_MIN.width, PLAN_CARD_MAX.width), height: keep(size.height, PLAN_CARD_MIN.height, PLAN_CARD_MAX.height) };
}

/** The size from a saved value (the parsed JSON); null when it is not an object with two numbers. */
export function parseCardSize(value: unknown): PlanCardSize | null {
  if (typeof value !== "object" || value === null) return null;
  const { width, height } = value as { width?: unknown; height?: unknown };
  if (typeof width !== "number" || typeof height !== "number" || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  return clampCardSize({ width, height });
}

/**
 * The steps between the cards for a card size, each a whole number of grid slots: `column` the card
 * width and one slot, `shelfRow` the card height and 16 px, `row` (a row of the tree) one slot more.
 */
export function planSteps(size: PlanCardSize): { column: number; row: number; shelfRow: number } {
  const up = (value: number) => Math.ceil(value / PLAN_GRID) * PLAN_GRID;
  const shelfRow = up(size.height + 16);
  return { column: up(size.width + PLAN_GRID), row: shelfRow + PLAN_GRID, shelfRow };
}

/** The columns of a ticket that is not finished. */
const OPEN = ["backlog", "new", "in-progress"];

/** The ticket is out of the way of the tickets after it: Done, or Canceled (user decision 4). */
export function planDone(status: string): boolean {
  return status === "done" || status === "canceled";
}

/** The ticket waits to start: Scheduled or Backlog. */
function waiting(status: string): boolean {
  return status === "new" || status === "backlog";
}

/**
 * The arrows of a list, in the order of the tickets and of their lists `after`. An id that names
 * no ticket of the list, the own id and a double give no arrow.
 */
export function planArrows(tickets: readonly PlanTicket[]): PlanArrow[] {
  const ids = new Set(tickets.map((ticket) => ticket.id));
  const arrows: PlanArrow[] = [];
  const seen = new Set<string>();
  for (const ticket of tickets) {
    for (const from of ticket.after ?? []) {
      const key = `${from}\n${ticket.id}`;
      if (from === ticket.id || !ids.has(from) || seen.has(key)) continue;
      seen.add(key);
      arrows.push({ from, to: ticket.id });
    }
  }
  return arrows;
}

/** The tickets with at least one arrow in or out, in the order of the list. */
export function flowTickets<T extends PlanTicket>(tickets: readonly T[]): T[] {
  const linked = new Set(planArrows(tickets).flatMap((arrow) => [arrow.from, arrow.to]));
  return tickets.filter((ticket) => linked.has(ticket.id));
}

/** "Not in the flow": the open tickets (Backlog, Scheduled, Planning, In progress) without an arrow (user decision 6). */
export function notInFlow<T extends PlanTicket>(tickets: readonly T[]): T[] {
  const linked = new Set(planArrows(tickets).flatMap((arrow) => [arrow.from, arrow.to]));
  return tickets.filter((ticket) => !linked.has(ticket.id) && OPEN.includes(ticket.status));
}

/** The ids that a ticket comes after, by the arrows of the list. */
function before(arrows: readonly PlanArrow[], id: string): string[] {
  return arrows.filter((arrow) => arrow.to === id).map((arrow) => arrow.from);
}

/**
 * The row of each ticket of the flow: 1 plus the length of the longest chain of arrows above it.
 * Row 0 is the root card. An arrow that closes a loop (a hand-edited file) does not lift a row.
 */
export function planRows(tickets: readonly PlanTicket[]): Map<string, number> {
  const arrows = planArrows(tickets);
  const rows = new Map<string, number>();
  const visiting = new Set<string>();
  const rowOf = (id: string): number => {
    const known = rows.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let row = 1;
    for (const from of before(arrows, id)) row = Math.max(row, rowOf(from) + 1);
    visiting.delete(id);
    rows.set(id, row);
    return row;
  };
  for (const ticket of flowTickets(tickets)) rowOf(ticket.id);
  return rows;
}

/** The place of a card: its top left corner on the canvas, and its row. */
export interface PlanPlace {
  id: string;
  row: number;
  x: number;
  y: number;
}

/** The layout of the tree: the root card, the ticket cards, the root lines and the size of the canvas. */
export interface PlanLayout {
  root: { x: number; y: number };
  cards: PlanPlace[];
  /** The tickets of the flow that come after no ticket: a dashed line goes from the root to each. */
  rootLines: string[];
  arrows: PlanArrow[];
  width: number;
  height: number;
}

/**
 * The layout of the tree, top to bottom. Inside a row the cards go by the mean x of the tickets they
 * come after (the root for none), ties by the order of the list (the board order); then each row is
 * centred under the root. Every corner stands on the 50 px grid.
 */
export function planLayout(tickets: readonly PlanTicket[], size: PlanCardSize = PLAN_CARD_DEFAULT): PlanLayout {
  const steps = planSteps(size);
  const arrows = planArrows(tickets);
  const flow = flowTickets(tickets);
  const rows = planRows(tickets);
  const index = new Map(flow.map((ticket, at) => [ticket.id, at]));
  const last = Math.max(0, ...rows.values());
  // The centres first, around the axis x = 0 of the root.
  const centre = new Map<string, number>();
  const rootLeft = snap(-size.width / 2);
  for (let row = 1; row <= last; row += 1) {
    const mean = (id: string) => {
      const xs = before(arrows, id).flatMap((from) => {
        const x = centre.get(from);
        return x === undefined ? [] : [x];
      });
      return xs.length === 0 ? 0 : xs.reduce((sum, x) => sum + x, 0) / xs.length;
    };
    const inRow = flow
      .filter((ticket) => rows.get(ticket.id) === row)
      .map((ticket) => ({ id: ticket.id, key: mean(ticket.id) }))
      .sort((a, b) => a.key - b.key || (index.get(a.id) ?? 0) - (index.get(b.id) ?? 0));
    inRow.forEach((card, at) => {
      const left = (at - (inRow.length - 1) / 2) * steps.column - size.width / 2;
      // All the cards of a row move by the same amount: the step is a whole number of slots.
      centre.set(card.id, snap(left) + size.width / 2);
    });
  }
  const lefts = [rootLeft, ...[...centre.values()].map((x) => x - size.width / 2)];
  const shift = PLAN_PAD - Math.min(...lefts);
  const cards: PlanPlace[] = flow.map((ticket) => {
    const row = rows.get(ticket.id) ?? 1;
    return { id: ticket.id, row, x: (centre.get(ticket.id) ?? 0) - size.width / 2 + shift, y: PLAN_PAD + row * steps.row };
  });
  const root = { x: rootLeft + shift, y: PLAN_PAD };
  const right = Math.max(root.x, ...cards.map((card) => card.x)) + size.width;
  return {
    root,
    cards,
    rootLines: flow.filter((ticket) => before(arrows, ticket.id).length === 0).map((ticket) => ticket.id),
    arrows,
    width: right + PLAN_PAD,
    height: PLAN_PAD + last * steps.row + size.height + PLAN_PAD,
  };
}

/** A value on the 50 px grid. */
function snap(value: number): number {
  return Math.round(value / PLAN_GRID) * PLAN_GRID;
}

// Wide screen (ticket plan-mode-is-unusable-on-wide-screen): the open tickets without an arrow stand
// as cards on a shelf under the tree, the tree starts in the middle of the board, and a drag moves
// the canvas on the board.

/** The step between two rows of the shelf: a card and a gap, two slots of the grid. */
export const PLAN_SHELF_ROW_STEP = 2 * PLAN_GRID;
/** The part of the canvas, in px, that a pan keeps inside the board on each side. */
export const PLAN_PAN_KEEP = 100;

/** The shelf of "Not in the flow" under the tree. */
export interface PlanShelf {
  /** The layout of the tree, moved to the right when the shelf is wider than the free space at its left; with the new canvas size. */
  layout: PlanLayout;
  /** The places of the shelf cards, in the order of the ids; `row` is the row of the shelf. */
  cards: PlanPlace[];
  /** The top left corner of the heading; null without a shelf card. */
  title: { x: number; y: number } | null;
}

/**
 * The shelf: the cards of `ids` in rows of at most `perRow` cards below the tree, each row centred
 * under the root, every corner on the 50 px grid. The heading stands one slot above the first row.
 * When a row would start left of the free space, the tree and the shelf move right together.
 */
export function planShelf(ids: readonly string[], layout: PlanLayout, perRow = 4, size: PlanCardSize = PLAN_CARD_DEFAULT): PlanShelf {
  if (ids.length === 0) return { layout, cards: [], title: null };
  const across = Math.max(1, Math.floor(perRow));
  const treeBottom = layout.height - PLAN_PAD;
  const titleY = Math.ceil((treeBottom + PLAN_GRID) / PLAN_GRID) * PLAN_GRID;
  const firstY = titleY + PLAN_GRID;
  const steps = planSteps(size);
  const cards: PlanPlace[] = ids.map((id, at) => {
    const row = Math.floor(at / across);
    const inRow = Math.min(across, ids.length - row * across);
    const left = snap(layout.root.x - ((inRow - 1) / 2) * steps.column);
    return { id, row, x: left + (at % across) * steps.column, y: firstY + row * steps.shelfRow };
  });
  const shift = Math.max(0, PLAN_PAD - Math.min(...cards.map((card) => card.x)));
  const moved = cards.map((card) => ({ ...card, x: card.x + shift }));
  const right = Math.max(...moved.map((card) => card.x)) + size.width + PLAN_PAD;
  const bottom = Math.max(...moved.map((card) => card.y)) + size.height + PLAN_PAD;
  return {
    layout: {
      ...layout,
      root: { x: layout.root.x + shift, y: layout.root.y },
      cards: layout.cards.map((card) => ({ ...card, x: card.x + shift })),
      width: Math.max(layout.width + shift, right),
      height: Math.max(layout.height, bottom),
    },
    cards: moved,
    title: { x: Math.min(...moved.map((card) => card.x)), y: titleY },
  };
}

/** A size in px: of the board or of the canvas. */
export interface PlanSize {
  width: number;
  height: number;
}

/** The place of the canvas on the board: the left and top of the canvas in px. */
export interface PlanOffset {
  x: number;
  y: number;
}

/** The offset that puts the centre of the root card at the middle of the board, the top of the canvas at the top of the board. */
export function planCentre(board: PlanSize, layout: Pick<PlanLayout, "root">, size: PlanCardSize = PLAN_CARD_DEFAULT): PlanOffset {
  return { x: Math.round(board.width / 2 - (layout.root.x + size.width / 2)), y: 0 };
}

/** The offset kept so that at least `PLAN_PAN_KEEP` px of the canvas (all of a smaller canvas) stays inside the board on each axis. */
export function clampOffset(offset: PlanOffset, board: PlanSize, canvas: PlanSize): PlanOffset {
  const axis = (value: number, boardSize: number, canvasSize: number) => {
    const keep = Math.min(PLAN_PAN_KEEP, canvasSize);
    const low = keep - canvasSize;
    const high = Math.max(low, boardSize - keep);
    return Math.min(high, Math.max(low, value));
  };
  return { x: axis(offset.x, board.width, canvas.width), y: axis(offset.y, board.height, canvas.height) };
}

/** The smallest and the largest zoom of the board (1 = the cards at their own size). */
export const PLAN_ZOOM_MIN = 0.3;
export const PLAN_ZOOM_MAX = 2;

/** The zoom kept between `PLAN_ZOOM_MIN` and `PLAN_ZOOM_MAX`; 1 for a value that is not a number. */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(PLAN_ZOOM_MAX, Math.max(PLAN_ZOOM_MIN, zoom));
}

/**
 * The new canvas offset after a zoom change from `from` to `to`, so that the canvas point under `point`
 * (board px) stays under it.
 */
export function zoomAround(offset: PlanOffset, point: { x: number; y: number }, from: number, to: number): PlanOffset {
  const ratio = to / from;
  return { x: point.x - (point.x - offset.x) * ratio, y: point.y - (point.y - offset.y) * ratio };
}

/**
 * The badge of a card. `next`: Scheduled or Backlog, and every ticket before it is done. `early`: in work
 * (In progress) while a ticket before it is not done. `waits`: Scheduled or Backlog while a ticket before
 * it is not done. Null for the other cards.
 */
export type PlanBadge = "next" | "early" | "waits" | null;

/**
 * The ids before a ticket that still hold it, in the order of its list: not Done or Canceled, or Done
 * with the note `failed` (the rule of `heldBy` in tickets.ts, ticket there-should-be-a-way-to-schedule-ticket).
 */
export function openBefore(tickets: readonly PlanTicket[], id: string): string[] {
  const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  return before(planArrows(tickets), id).filter((from) => {
    const ticket = byId.get(from);
    return !planDone(ticket?.status ?? "") || (ticket?.status === "done" && ticket.note === "failed");
  });
}

/** The badge of each ticket of the flow. */
export function planBadges(tickets: readonly PlanTicket[]): Map<string, PlanBadge> {
  const badges = new Map<string, PlanBadge>();
  for (const ticket of flowTickets(tickets)) {
    const open = openBefore(tickets, ticket.id).length > 0;
    badges.set(ticket.id, waiting(ticket.status) ? (open ? "waits" : "next") : ticket.status === "in-progress" && open ? "early" : null);
  }
  return badges;
}

/**
 * The state word of a card from its column and, for In progress, the phase of its task (`taskPhase`
 * in main.ts; null: no task). The plan run is "Plan run", a plan that waits for Approve or for a free
 * project is "Plan ready", every other phase of a task in work is "Work run".
 */
export function planStateWord(status: string, phase: string | null): string {
  if (status === "backlog") return "Backlog";
  if (status === "new") return "Scheduled";
  if (status === "done") return "Done";
  if (status === "canceled") return "Canceled";
  if (phase === null) return "Working";
  if (phase === "planning") return "Plan run";
  if (phase === "plan-ready" || phase === "queued") return "Plan ready";
  return "Work run";
}

// Comments and groups (ticket plan-view-selection-comments-and-groups). A comment is an open box
// around some cards; a group is the same set collapsed into one stacked card that stands for its
// tickets in the tree. Dispatch keeps them in `plan-groups.json` of the task folder of the project.

/** One comment (open) or group (collapsed), as the host keeps it. `color` is 0 to 3. */
export interface PlanGroup {
  id: string;
  title: string;
  color: number;
  collapsed: boolean;
  tickets: string[];
  /** A topic group of Auto group: it stands as its own block under the tree, not as a box or a group card. */
  auto: boolean;
  /** What a topic group does and what it is for; empty for a comment or a manual group. */
  description: string;
  /**
   * A topic group whose count badge the user clicked open (ticket count-pill-opens-subgroups-inside-a):
   * its counted tickets show as cards in subgroups inside its box. False when the file has none.
   */
  unfolded: boolean;
  /**
   * The top left of the box of a topic block that the user dragged, in canvas px (ticket
   * drag-topic-groups-on-the-plan-board); no key: the automatic place.
   */
  place?: { x: number; y: number };
  /**
   * The size of the box of a topic block that the user resized by its corner, in canvas px (ticket
   * issue-ticket-panel-is-only-resizable); no key: the automatic size.
   */
  size?: { width: number; height: number };
  /**
   * A section (ticket i-need-an-option-to-create-group-of): the ids of its topic groups, sections,
   * comments and stacked groups, which stand together in one box with its title; `collapsed` folds it
   * to that title. No key: not a section. The `tickets` of a section are the cards of the tree and of
   * "Not in the flow" that it holds (ticket tickets-and-comments-join-a-section-on).
   */
  groups?: string[];
  /**
   * The place of each card that a section moves, by card id (a ticket id or `group:<id>` of a stacked
   * group card), top left in canvas px (ticket tickets-and-comments-join-a-section-on). A card without
   * a spot stands at its usual place; no key: no spot.
   */
  spots?: Record<string, { x: number; y: number }>;
}

/** A section has a list of groups; it may also hold tickets (ticket i-need-an-option-to-create-group-of). */
export function isSection(group: PlanGroup): boolean {
  return (group.groups?.length ?? 0) > 0;
}

/**
 * The groups after a topic group moved into the section `sectionId`, or out of every section with
 * null. A topic group stands in one section at most; a section that loses its last topic group goes.
 */
export function withGroupInSection(groups: readonly PlanGroup[], groupId: string, sectionId: string | null): PlanGroup[] {
  return groups.flatMap((group) => {
    if (!isSection(group)) return [group];
    const kept = (group.groups ?? []).filter((id) => id !== groupId);
    const members = group.id === sectionId ? [...kept, groupId] : kept;
    return members.length > 0 ? [{ ...group, groups: members }] : [];
  });
}

/** One live section of the board (ticket group-everything-inside-a-selection-box). */
export interface PlanSection {
  group: PlanGroup;
  /** Its direct live members: topic group ids and section ids, in its order. */
  members: string[];
  /** The ids of all topic groups inside it at any depth, in order. */
  topics: string[];
  /** The ids of the sections that hold it, the outermost first; empty for a section of the board. */
  path: string[];
  /** Its direct members that are comments or stacked groups of the board (the `boxes` of the input), in its order. */
  boxes: string[];
  /** Its tickets that have a card on the board (the `cards` of the input), in its order; a card in the first section only. */
  cards: string[];
}

/**
 * The live sections of the list with the rules of the save of the host: list order, a member in the
 * first section only, never the section itself and never a section that holds this section at any
 * depth. A member is a topic id of `present`, a comment or stacked group id of `extra.boxes`, or a
 * live section; a card is a ticket of the section in `extra.cards` (ticket
 * tickets-and-comments-join-a-section-on). A section lives while it holds a live member or a card.
 * The outer sections come first; `holder` maps each member and each card to the id of its section.
 */
export function planSections(
  groups: readonly PlanGroup[],
  present: ReadonlySet<string>,
  extra: { boxes?: ReadonlySet<string>; cards?: ReadonlySet<string> } = {},
): { sections: PlanSection[]; holder: Map<string, string> } {
  const boxIds = extra.boxes ?? new Set<string>();
  const cardIds = extra.cards ?? new Set<string>();
  const sectionIds = new Set(groups.filter(isSection).map((group) => group.id));
  const links = new Map<string, string[]>();
  const held = new Set<string>();
  const reaches = (from: string, to: string): boolean => {
    const stack = [from];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(links.get(id) ?? []));
    }
    return false;
  };
  const byId = new Map<string, PlanGroup>();
  const cardsOf = new Map<string, string[]>();
  const carded = new Set<string>();
  for (const group of groups) {
    if (!isSection(group) || links.has(group.id)) continue;
    byId.set(group.id, group);
    const members: string[] = [];
    for (const id of group.groups ?? []) {
      const fits = present.has(id) || boxIds.has(id) || (sectionIds.has(id) && id !== group.id && !reaches(id, group.id));
      if (fits && !held.has(id)) {
        held.add(id);
        members.push(id);
      }
    }
    links.set(group.id, members);
    const cards: string[] = [];
    for (const id of group.tickets) {
      if (cardIds.has(id) && !carded.has(id)) {
        carded.add(id);
        cards.push(id);
      }
    }
    cardsOf.set(group.id, cards);
  }
  // A section without a live member and without a card goes, and leaves its holder; again until nothing changes.
  for (;;) {
    const dead = [...links].filter(([id, members]) => members.length === 0 && (cardsOf.get(id) ?? []).length === 0).map(([id]) => id);
    if (dead.length === 0) break;
    for (const id of dead) links.delete(id);
    for (const [id, members] of links) links.set(id, members.filter((one) => !dead.includes(one)));
  }
  const holder = new Map<string, string>();
  for (const [id, members] of links) for (const one of members) holder.set(one, id);
  for (const id of links.keys()) for (const card of cardsOf.get(id) ?? []) holder.set(card, id);
  const pathOf = (id: string): string[] => {
    const path: string[] = [];
    for (let up = holder.get(id); up !== undefined; up = holder.get(up)) path.unshift(up);
    return path;
  };
  const topicsOf = (id: string): string[] => (links.get(id) ?? []).flatMap((one) => (links.has(one) ? topicsOf(one) : present.has(one) ? [one] : []));
  const sections = [...links].map(([id, members]) => ({
    group: byId.get(id)!,
    members,
    topics: topicsOf(id),
    path: pathOf(id),
    boxes: members.filter((one) => !links.has(one) && !present.has(one) && boxIds.has(one)),
    cards: cardsOf.get(id) ?? [],
  }));
  sections.sort((a, b) => a.path.length - b.path.length);
  return { sections, holder };
}

/**
 * The list after "Make a section" (ticket group-everything-inside-a-selection-box). When every member
 * and every ticket of `section.tickets` has the same holder, the new section takes the slot of the
 * first member in that holder and the members leave it; else each member leaves its holder. A member
 * section opens; a topic group without a place gets its place of `places`, so nothing moves (user
 * decisions 3 and 4). The caller fills `section.tickets` and `section.spots` (ticket
 * tickets-and-comments-join-a-section-on); each of its tickets leaves the tickets and the spots of
 * every other section. The new section stands first.
 */
export function withNewSection(
  groups: readonly PlanGroup[],
  members: readonly string[],
  section: PlanGroup,
  places: ReadonlyMap<string, { x: number; y: number }>,
): PlanGroup[] {
  const chosen = new Set(members);
  const own = new Set(section.tickets);
  const holderOf = (id: string) => groups.find((group) => isSection(group) && (group.groups ?? []).includes(id))?.id ?? null;
  const ticketHolderOf = (id: string) => groups.find((group) => isSection(group) && group.tickets.includes(id))?.id ?? null;
  const holders = new Set([...members.map(holderOf), ...section.tickets.map(ticketHolderOf)]);
  const shared = holders.size === 1 ? [...holders][0] : null;
  let list: PlanGroup[];
  if (shared !== null) {
    list = groups.map((group) => {
      if (group.id !== shared) return group;
      const own = group.groups ?? [];
      const first = own.findIndex((id) => chosen.has(id));
      return { ...group, groups: own.flatMap((id, at) => (at === first ? [section.id] : chosen.has(id) ? [] : [id])) };
    });
  } else list = members.reduce<PlanGroup[]>((now, id) => withGroupInSection(now, id, null), [...groups]);
  list = list.map((group) => {
    if (isSection(group)) {
      const left = own.size === 0 ? group : withoutTickets(group, own);
      return chosen.has(group.id) ? { ...left, collapsed: false } : left;
    }
    const place = places.get(group.id);
    return group.auto && !group.place && place ? { ...group, place: { x: place.x, y: place.y } } : group;
  });
  return [{ ...section, groups: [...members] }, ...list];
}

/**
 * The list without the section `id`; when another section held it, its members take its slot there,
 * so Remove keeps the groups, and its tickets and spots join that section (its own spots win; ticket
 * tickets-and-comments-join-a-section-on). Without a holder its tickets go back to their usual place.
 */
export function withoutSection(groups: readonly PlanGroup[], id: string): PlanGroup[] {
  const gone = groups.find((group) => group.id === id);
  const inner = gone?.groups ?? [];
  let moved = false;
  return groups.flatMap((group) => {
    if (group.id === id) return [];
    if (moved || !isSection(group) || !(group.groups ?? []).includes(id)) return [group];
    moved = true;
    const next: PlanGroup = { ...group, groups: (group.groups ?? []).flatMap((one) => (one === id ? inner.filter((member) => member !== group.id) : [one])) };
    const tickets = [...new Set([...group.tickets, ...(gone?.tickets ?? [])])];
    if (tickets.length > group.tickets.length) next.tickets = tickets;
    const spots = { ...(gone?.spots ?? {}), ...(group.spots ?? {}) };
    if (Object.keys(spots).length > 0) next.spots = spots;
    return [next];
  });
}

/** The section without the tickets of `ids` in its tickets and its spots; no spot left: no key. */
function withoutTickets(group: PlanGroup, ids: ReadonlySet<string>): PlanGroup {
  const next: PlanGroup = { ...group, tickets: group.tickets.filter((one) => !ids.has(one)) };
  delete next.spots;
  const spots = Object.entries(group.spots ?? {}).filter(([key]) => !ids.has(key));
  if (spots.length > 0) next.spots = Object.fromEntries(spots);
  return next;
}

/**
 * The groups after the ticket left every section (ticket tickets-and-comments-join-a-section-on): it
 * leaves their tickets and their spots, so its card stands at its usual place again. A section with no
 * group and no ticket left goes, as in `withGroupInSection`.
 */
export function withTicketOutOfSections(groups: readonly PlanGroup[], ticketId: string): PlanGroup[] {
  const ids = new Set([ticketId]);
  return groups.flatMap((group) => {
    if (!isSection(group)) return [group];
    const next = withoutTickets(group, ids);
    return (next.groups ?? []).length > 0 || next.tickets.length > 0 ? [next] : [];
  });
}

/** The node id of a collapsed group in the tree; the prefix keeps it apart from every ticket id. */
export const GROUP_PREFIX = "group:";

export function groupNodeId(id: string): string {
  return GROUP_PREFIX + id;
}

/** The padding of an open box around its cards, and the height of its title bar. */
export const PLAN_BOX_PAD = 12;
export const PLAN_BOX_TITLE = 22;
/** The height of one row of the description of a topic block, under its title bar: one grid step, 3 lines of text; a longer text takes more rows. */
export const PLAN_ABOUT_HEIGHT = PLAN_GRID;

/** A safe read of the reply of `plan_groups_load` or `plan_groups_save`: an unknown shape gives no groups. */
export function parsePlanGroups(value: unknown): PlanGroup[] {
  const list = Array.isArray(value) ? value : value && typeof value === "object" ? (value as { groups?: unknown }).groups : undefined;
  if (!Array.isArray(list)) return [];
  const groups: PlanGroup[] = [];
  const ids = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (id === "" || ids.has(id)) continue;
    ids.add(id);
    const color = typeof raw.color === "number" && Number.isFinite(raw.color) ? Math.min(3, Math.max(0, Math.round(raw.color))) : 0;
    const tickets = Array.isArray(raw.tickets) ? [...new Set(raw.tickets.filter((one): one is string => typeof one === "string" && one !== ""))] : [];
    const group: PlanGroup = {
      id,
      title: typeof raw.title === "string" ? raw.title : "",
      color,
      collapsed: raw.collapsed === true,
      tickets,
      auto: raw.auto === true,
      description: typeof raw.description === "string" ? raw.description : "",
      unfolded: raw.unfolded === true,
    };
    // The key only for a place with two finite numbers, so a group without one has no key.
    const place = raw.place && typeof raw.place === "object" ? (raw.place as Record<string, unknown>) : null;
    if (place && typeof place.x === "number" && Number.isFinite(place.x) && typeof place.y === "number" && Number.isFinite(place.y)) group.place = { x: place.x, y: place.y };
    // The key only for a size with two finite numbers above 0, as the host keeps it.
    const box = raw.size && typeof raw.size === "object" ? (raw.size as Record<string, unknown>) : null;
    const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
    if (box && positive(box.width) && positive(box.height)) group.size = { width: box.width, height: box.height };
    // The key only for a list of ids, as a section has it.
    const members = Array.isArray(raw.groups) ? [...new Set(raw.groups.filter((one): one is string => typeof one === "string" && one !== ""))] : [];
    if (members.length > 0) group.groups = members;
    // The key only when at least one spot has two finite numbers (ticket tickets-and-comments-join-a-section-on).
    const rawSpots = raw.spots && typeof raw.spots === "object" && !Array.isArray(raw.spots) ? (raw.spots as Record<string, unknown>) : null;
    const spots: Record<string, { x: number; y: number }> = {};
    for (const [key, one] of Object.entries(rawSpots ?? {})) {
      const spot = one && typeof one === "object" ? (one as Record<string, unknown>) : null;
      if (spot && typeof spot.x === "number" && Number.isFinite(spot.x) && typeof spot.y === "number" && Number.isFinite(spot.y)) spots[key] = { x: spot.x, y: spot.y };
    }
    if (Object.keys(spots).length > 0) group.spots = spots;
    groups.push(group);
  }
  return groups;
}

/** The short line of a ticket that Describe wrote, and the title of the ticket at that time (ticket show-a-short-description-on-each-ticket). */
export interface PlanDescription {
  text: string;
  title: string;
}

/** A safe read of the reply of `plan_descriptions_load` or `plan_describe`: an unknown shape gives no lines; an item without a text is skipped. */
export function parsePlanDescriptions(value: unknown): Map<string, PlanDescription> {
  const lines = new Map<string, PlanDescription>();
  if (!value || typeof value !== "object" || Array.isArray(value)) return lines;
  for (const [id, item] of Object.entries(value as Record<string, unknown>)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.text !== "string" || raw.text.trim() === "") continue;
    lines.set(id, { text: raw.text.trim(), title: typeof raw.title === "string" ? raw.title : "" });
  }
  return lines;
}

/** An arrow of the collapsed tree; `count` is the number of arrows of the tickets that it stands for. */
export interface PlanNodeArrow extends PlanArrow {
  count: number;
}

/** The tree when the collapsed groups stand for their tickets. */
export interface CollapsedTree {
  /** The tickets that show and one node per collapsed group, with their arrows in `after`; `planLayout` takes them. */
  nodes: PlanTicket[];
  /** A hidden ticket → the node id of the group card that stands for it. */
  hidden: Map<string, string>;
  /** The arrows between the nodes; two or more arrows of one pair of nodes are one, with their count. */
  arrows: PlanNodeArrow[];
}

/**
 * The nodes of the tree with the collapsed groups. A ticket in two collapsed groups goes into the
 * first of the list. The node of a group stands where its first ticket stands in the list; it takes
 * the arrows of its tickets, and an arrow between two of its tickets goes. An open group (a comment)
 * changes nothing. A topic group (`auto`) changes nothing either: it has its own block.
 */
export function collapsedTree(tickets: readonly PlanTicket[], groups: readonly PlanGroup[]): CollapsedTree {
  const known = new Set(tickets.map((ticket) => ticket.id));
  const hidden = new Map<string, string>();
  for (const group of groups) {
    if (!group.collapsed || group.auto) continue;
    for (const id of group.tickets) if (known.has(id) && !hidden.has(id)) hidden.set(id, groupNodeId(group.id));
  }
  const node = (id: string) => hidden.get(id) ?? id;
  const counts = new Map<string, PlanNodeArrow>();
  for (const arrow of planArrows(tickets)) {
    const from = node(arrow.from);
    const to = node(arrow.to);
    if (from === to) continue;
    const key = `${from}\n${to}`;
    const seen = counts.get(key);
    if (seen) seen.count += 1;
    else counts.set(key, { from, to, count: 1 });
  }
  const arrows = [...counts.values()];
  const after = (id: string) => arrows.filter((arrow) => arrow.to === id).map((arrow) => arrow.from);
  const states = new Map<string, string[]>();
  for (const ticket of tickets) {
    const group = hidden.get(ticket.id);
    if (group) states.set(group, [...(states.get(group) ?? []), ticket.status]);
  }
  const nodes: PlanTicket[] = [];
  const placed = new Set<string>();
  for (const ticket of tickets) {
    const id = node(ticket.id);
    if (placed.has(id)) continue;
    placed.add(id);
    if (id === ticket.id) {
      nodes.push({ ...ticket, after: after(id) });
      continue;
    }
    // A group node is done when all its tickets are; in work when one is; else it waits.
    const list = states.get(id) ?? [];
    const status = list.every(planDone) ? "done" : list.includes("in-progress") ? "in-progress" : "new";
    nodes.push({ id, status, after: after(id) });
  }
  return { nodes, hidden, arrows };
}

/** A rectangle on the canvas. */
export interface PlanRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The shortest line between two rectangles, each end on the border of its own rectangle. On an axis
 * where the rectangles overlap, both ends take the middle of the overlap; else the facing edges.
 */
export function planJoin(a: PlanRect, b: PlanRect): { x1: number; y1: number; x2: number; y2: number } {
  const axis = (a0: number, a1: number, b0: number, b1: number): [number, number] => {
    if (a1 <= b0) return [a1, b0];
    if (b1 <= a0) return [a0, b1];
    const middle = (Math.max(a0, b0) + Math.min(a1, b1)) / 2;
    return [middle, middle];
  };
  const [x1, x2] = axis(a.x, a.x + a.width, b.x, b.x + b.width);
  const [y1, y2] = axis(a.y, a.y + a.height, b.y, b.y + b.height);
  return { x1, y1, x2, y2 };
}

/**
 * The box of an open group around the cards of its tickets: the padding on each side and the title
 * bar above, the top `PLAN_BOX_TITLE` px of the box. A hidden ticket counts at the place of its group
 * card. No card of the group on the canvas gives no box.
 */
export function groupBox(
  places: readonly { id: string; x: number; y: number }[],
  ids: readonly string[],
  hidden: ReadonlyMap<string, string> = new Map(),
  size: PlanCardSize = PLAN_CARD_DEFAULT,
): PlanRect | null {
  const at = new Map(places.map((place) => [place.id, place]));
  const cards = [...new Set(ids.map((id) => hidden.get(id) ?? id))].flatMap((id) => {
    const place = at.get(id);
    return place ? [place] : [];
  });
  if (cards.length === 0) return null;
  const left = Math.min(...cards.map((card) => card.x)) - PLAN_BOX_PAD;
  const top = Math.min(...cards.map((card) => card.y)) - PLAN_BOX_PAD - PLAN_BOX_TITLE;
  const right = Math.max(...cards.map((card) => card.x)) + size.width + PLAN_BOX_PAD;
  const bottom = Math.max(...cards.map((card) => card.y)) + size.height + PLAN_BOX_PAD;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The counts of a group for its card and the side panel. Only the tickets of the list count. */
export interface GroupCounts {
  tickets: number;
  /** Done or Canceled: out of the way. */
  done: number;
  inWork: number;
  nextUp: number;
  waiting: number;
  early: number;
  arrowsIn: number;
  arrowsOut: number;
}

/** The tickets of a group that the list has, in the order of the group. */
export function groupMembers<T extends PlanTicket>(tickets: readonly T[], group: PlanGroup): T[] {
  const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  return group.tickets.flatMap((id) => {
    const ticket = byId.get(id);
    return ticket ? [ticket] : [];
  });
}

/** The groups with a ticket added at the end of one group, once; an unknown group or a member already in it gives the list unchanged. */
export function withTicketInGroup(groups: readonly PlanGroup[], groupId: string, ticketId: string): PlanGroup[] {
  const target = groups.find((group) => group.id === groupId);
  if (!target || target.tickets.includes(ticketId)) return [...groups];
  return groups.map((group) => (group === target ? { ...group, tickets: [...group.tickets, ticketId] } : group));
}

export function groupCounts(tickets: readonly PlanTicket[], group: PlanGroup): GroupCounts {
  const inside = groupMembers(tickets, group);
  const ids = new Set(inside.map((ticket) => ticket.id));
  const badges = planBadges(tickets);
  const arrows = planArrows(tickets);
  const badged = (badge: PlanBadge) => inside.filter((ticket) => badges.get(ticket.id) === badge).length;
  return {
    tickets: inside.length,
    done: inside.filter((ticket) => planDone(ticket.status)).length,
    inWork: inside.filter((ticket) => ticket.status === "in-progress").length,
    nextUp: badged("next"),
    waiting: badged("waits"),
    early: badged("early"),
    arrowsIn: arrows.filter((arrow) => ids.has(arrow.to) && !ids.has(arrow.from)).length,
    arrowsOut: arrows.filter((arrow) => ids.has(arrow.from) && !ids.has(arrow.to)).length,
  };
}

/** The badge of a group card (next up before started early) and the numbers of its progress bar. */
export function groupBadge(tickets: readonly PlanTicket[], group: PlanGroup): { badge: "next" | "early" | null; done: number; inWork: number; total: number } {
  const counts = groupCounts(tickets, group);
  const badge = counts.nextUp > 0 ? "next" : counts.early > 0 ? "early" : null;
  return { badge, done: counts.done, inWork: counts.inWork, total: counts.tickets };
}

/** The whole percentage (rounded down) of the ids whose ticket is finished (Done or Canceled); null when no id names a ticket. */
export function groupDonePercent(tickets: readonly PlanTicket[], ids: readonly string[]): number | null {
  const wanted = new Set(ids);
  const inside = tickets.filter((ticket) => wanted.has(ticket.id));
  if (inside.length === 0) return null;
  return Math.floor((inside.filter((ticket) => planDone(ticket.status)).length * 100) / inside.length);
}

// Topic groups (ticket i-need-an-autogrouping-function-in-the): Auto group sorts the tickets of the
// project into groups by topic. Most tickets have no arrow, so a topic group is not a box around
// cards of the tree: it is its own block under the tree and above the shelf. A block shows as cards
// its Scheduled and Working tickets; the other tickets fold into one count badge.

/** The tickets of a topic block that show as no card of the block. */
export interface TopicFold {
  /** Scheduled and Working: they fold only when the block is collapsed. */
  scheduled: number;
  working: number;
  done: number;
  canceled: number;
  backlog: number;
  /** The tickets with a card in the tree: they keep that card, so the arrows stay. */
  inTree: number;
}

/** One topic block: the ids of its cards in the board order, and the counts of its badge. */
export interface TopicBlock {
  id: string;
  shown: string[];
  fold: TopicFold;
  /** The ids that `fold` counts, per kind, in the board order (ticket count-pill-opens-subgroups-inside-a). */
  folded: Record<keyof TopicFold, string[]>;
  /** The tickets of the group that the board has. */
  members: string[];
}

/**
 * The blocks of the topic groups, in the order of the groups. A ticket in two topic groups counts in
 * the first only. A group without a ticket on the board gives no block. A collapsed block shows no
 * card: its Scheduled and Working tickets fold into the badge too.
 */
export function topicBlocks(tickets: readonly PlanTicket[], groups: readonly PlanGroup[], inTree: ReadonlySet<string>): TopicBlock[] {
  const byId = new Map(tickets.map((ticket, at) => [ticket.id, { ticket, at }]));
  const taken = new Set<string>();
  const blocks: TopicBlock[] = [];
  for (const group of groups) {
    if (!group.auto) continue;
    const kinds: Record<keyof TopicFold, { id: string; at: number }[]> = { scheduled: [], working: [], done: [], canceled: [], backlog: [], inTree: [] };
    const shown: { id: string; at: number }[] = [];
    const members: string[] = [];
    for (const id of group.tickets) {
      const found = byId.get(id);
      if (!found || taken.has(id)) continue;
      taken.add(id);
      members.push(id);
      const status = found.ticket.status;
      const one = { id, at: found.at };
      if (inTree.has(id)) kinds.inTree.push(one);
      else if (status === "done") kinds.done.push(one);
      else if (status === "canceled") kinds.canceled.push(one);
      else if (status === "backlog") kinds.backlog.push(one);
      else if (!group.collapsed) shown.push(one);
      else if (status === "new") kinds.scheduled.push(one);
      else kinds.working.push(one);
    }
    if (members.length === 0) continue;
    const ordered = (list: { id: string; at: number }[]) => list.sort((a, b) => a.at - b.at).map((one) => one.id);
    const folded: Record<keyof TopicFold, string[]> = {
      scheduled: ordered(kinds.scheduled),
      working: ordered(kinds.working),
      done: ordered(kinds.done),
      canceled: ordered(kinds.canceled),
      backlog: ordered(kinds.backlog),
      inTree: ordered(kinds.inTree),
    };
    const fold: TopicFold = {
      scheduled: folded.scheduled.length,
      working: folded.working.length,
      done: folded.done.length,
      canceled: folded.canceled.length,
      backlog: folded.backlog.length,
      inTree: folded.inTree.length,
    };
    blocks.push({ id: group.id, shown: ordered(shown), fold, folded, members });
  }
  return blocks;
}

/** The text of the count badge of a block, for example "12 done · 3 in Backlog"; a zero part is left out. Empty: no badge. */
export function topicFoldText(fold: TopicFold): string {
  const parts: [number, string][] = [
    [fold.scheduled, "scheduled"],
    [fold.working, "in work"],
    [fold.done, "done"],
    [fold.canceled, "canceled"],
    [fold.backlog, "in Backlog"],
    [fold.inTree, "in the tree"],
  ];
  return parts
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${count} ${word}`)
    .join(" · ");
}

/** One subgroup of an open topic block: its kind, its title and the ids of its cards in the board order. */
export interface TopicSubgroup {
  kind: "done" | "canceled" | "backlog" | "inTree";
  title: string;
  ids: string[];
}

/**
 * The subgroups of a topic block whose count badge is open (ticket count-pill-opens-subgroups-inside-a):
 * one per kind that has tickets, in the order Done, Canceled, Backlog, In the tree. Scheduled and Working
 * tickets are cards of the block, so they get no subgroup. A group that is not open, or is collapsed, has none.
 */
export function topicSubgroups(block: TopicBlock, group: PlanGroup): TopicSubgroup[] {
  if (!group.unfolded || group.collapsed) return [];
  const kinds: [TopicSubgroup["kind"], string][] = [
    ["done", "Done"],
    ["canceled", "Canceled"],
    ["backlog", "Backlog"],
    ["inTree", "In the tree"],
  ];
  return kinds.flatMap(([kind, title]) => (block.folded[kind].length > 0 ? [{ kind, title, ids: [...block.folded[kind]] }] : []));
}

/** The note of the toolbar after Auto group. */
export function autoGroupNote(made: number, left: number): string {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  if (made === 0 && left === 0) return "Auto group: every ticket has a topic group.";
  const head = `Auto group made ${plural(made, "new group")}`;
  return left > 0 ? `${head}, ${plural(left, "ticket")} left without a group` : head;
}

/** The note of the toolbar after Describe: the lines that are new or changed, and the tickets of `ids` still without a line. */
export function describeNote(before: ReadonlyMap<string, PlanDescription>, after: ReadonlyMap<string, PlanDescription>, ids: readonly string[]): string {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const written = [...after].filter(([id, line]) => before.get(id)?.text !== line.text || before.get(id)?.title !== line.title).length;
  const left = ids.filter((id) => !after.has(id)).length;
  if (written === 0 && left === 0) return "Describe: every ticket has a short line.";
  const head = `Describe wrote ${plural(written, "short line")}`;
  return left > 0 ? `${head}, ${plural(left, "ticket")} still without one` : head;
}

/** The height of the count badge of a block. */
export const PLAN_FOLD_HEIGHT = 28;
/** The padding of a subgroup box around its cards, under its title bar (ticket count-pill-opens-subgroups-inside-a). */
export const PLAN_SUB_PAD = 6;

/** The place of one subgroup of an open block: its box with its title bar, the top `PLAN_BOX_TITLE` px, and its cards. */
export interface PlanSubPlace {
  title: string;
  box: PlanRect;
  /** The places of its cards; `row` is the row inside the subgroup. */
  cards: PlanPlace[];
}

/** The place of one block on the canvas. */
export interface PlanBlockPlace {
  id: string;
  /** The box with its title bar, the top `PLAN_BOX_TITLE` px. */
  box: PlanRect;
  /** The description under the title bar, inside the box and above the first card row. */
  about: PlanRect;
  /** The places of its cards; `row` is the row inside the block. */
  cards: PlanPlace[];
  /** The top left corner of the count badge; null without a badge. */
  badge: { x: number; y: number } | null;
  /** The subgroups under the badge, inside the box; empty when the badge is not open. */
  subs: PlanSubPlace[];
}

/** The blocks under the tree. */
export interface PlanBlocks {
  /** The layout of the tree, moved right when a block would start left of the free space; with the new canvas size. */
  layout: PlanLayout;
  blocks: PlanBlockPlace[];
}

/**
 * The places of the topic blocks under the tree. The blocks go left to right in lines of at most
 * `perRow` card columns, each line centred under the root; a block is at least one card wide and as
 * wide as its cards in rows of the line width. Every card corner and every line top stands on the
 * 50 px grid. Give the result layout to `planShelf`, so the shelf stands under the blocks.
 *
 * Ticket issue-ticket-panel-is-only-resizable: a block with a saved `size` (the corner of its box) has
 * a box at least that wide and that tall; its cards stay where they are (user decision 2), and the line
 * counts the card columns that the wider box covers, so no two boxes overlap. `aboutHeight` gives the
 * height in px of the description of a block at a width; the description row is then as many grid
 * rows as the text needs at the automatic width (at least 1), and the cards move down by the extra
 * rows. The description is as wide as the box. Without them each box has its automatic size and the
 * description one grid row.
 *
 * Ticket count-pill-opens-subgroups-inside-a: a block with `subs` (an open count badge) has under its
 * badge one sub box per subgroup, with its title bar and its cards in rows of the block columns, every
 * card corner on the grid. The block columns count the largest subgroup too, so the box grows to hold
 * them; the description keeps the rows that it needs without the subgroups, so the other cards stay.
 *
 * Ticket groups-are-too-narrow-i-cant-read-the: `titleWidth` gives the px width that the whole title
 * bar of a block needs; the automatic box width is at least that, at most the line width, and the
 * line counts the card columns that it covers. A `free` block (it has a saved place) keeps a slot of
 * its automatic size in its line: its saved size moves no other block and not the bounds of the
 * layout (user decision 1); its own box still gets the saved size.
 *
 * Ticket i-need-an-option-to-create-group-of: the blocks with the same `set` (the topic groups of one
 * section) stand next to each other at the place of the first of them. A set starts a new line, the
 * block after it starts a new line too, and the first line of a set is one grid row lower, so the
 * title bar of the section box (`setBoxes`) overlaps no other box.
 *
 * Ticket group-everything-inside-a-selection-box: `sets` is the chain of sections of a block, the
 * outermost first (`set` means `[set]`). The blocks with the same first set stand together, and inside
 * them the blocks with the same next set, at any depth. A line holds the blocks of one chain only, and
 * a line whose chain starts k sets that the line above has not stands k grid rows lower, one for each
 * title bar of a new section box.
 */
export function planBlocks(
  blocks: readonly {
    id: string;
    shown: readonly string[];
    badge: boolean;
    size?: { width: number; height: number };
    subs?: readonly { title: string; ids: readonly string[] }[];
    free?: boolean;
    set?: string;
    sets?: readonly string[];
  }[],
  layout: PlanLayout,
  perRow = 4,
  size: PlanCardSize = PLAN_CARD_DEFAULT,
  aboutHeight?: (id: string, width: number) => number,
  titleWidth?: (id: string) => number,
): PlanBlocks {
  if (blocks.length === 0) return { layout, blocks: [] };
  const steps = planSteps(size);
  const across = Math.max(1, Math.floor(perRow));
  // The blocks of one set follow the first of them, at each depth of the chain.
  const chainOf = (block: (typeof blocks)[number]): readonly string[] => block.sets ?? (block.set !== undefined ? [block.set] : []);
  const together = (list: readonly (typeof blocks)[number][], depth: number): (typeof blocks)[number][] => {
    const done = new Set<string>();
    return list.flatMap((block) => {
      const set = chainOf(block)[depth];
      if (set === undefined) return [block];
      if (done.has(set)) return [];
      done.add(set);
      return together(
        list.filter((one) => chainOf(one)[depth] === set),
        depth + 1,
      );
    });
  };
  const ordered = together(blocks, 0);
  const sized = ordered.map((block) => {
    const subs = (block.subs ?? []).filter((sub) => sub.ids.length > 0);
    const columns = Math.max(1, Math.min(across, Math.max(block.shown.length, ...subs.map((sub) => sub.ids.length))));
    const rows = Math.ceil(block.shown.length / columns);
    // The width that the whole title bar needs, at most the line width.
    const lineWidth = (across - 1) * steps.column + size.width + 2 * PLAN_BOX_PAD;
    const wanted = titleWidth ? titleWidth(block.id) : 0;
    const title = Math.min(lineWidth, Number.isFinite(wanted) ? wanted : 0);
    const autoWidth = Math.max((columns - 1) * steps.column + size.width + 2 * PLAN_BOX_PAD, title);
    // The automatic width without the subgroups: the description takes its rows at this width.
    const aboutAuto = Math.max((Math.max(1, Math.min(across, block.shown.length)) - 1) * steps.column + size.width, title - 2 * PLAN_BOX_PAD);
    const boxWidth = Math.max(autoWidth, block.size?.width ?? 0);
    // The card columns that the box covers: the next block of the line starts after them. A free
    // block (with a saved place) keeps a slot of its automatic size, so its saved size moves no block.
    const slotWidth = block.free ? autoWidth : boxWidth;
    const span = Math.max(columns, Math.ceil((slotWidth - 2 * PLAN_BOX_PAD - size.width) / steps.column) + 1);
    return { ...block, subs, columns, rows, autoWidth, aboutAuto, boxWidth, slotWidth, span, chain: chainOf(block) };
  });
  // The lines: as many blocks as fit side by side; a line holds the blocks of one chain of sets.
  const lines: (typeof sized)[] = [];
  // The grid rows that each line stands lower: one per set that its chain starts.
  const setStarts = new Map<number, number>();
  const sameChain = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, at) => b[at] === id);
  for (const block of sized) {
    const line = lines[lines.length - 1];
    const used = line ? line.reduce((sum, one) => sum + one.span, 0) : across;
    if (line && used + block.span <= across && sameChain(line[0].chain, block.chain)) line.push(block);
    else {
      const above = line ? line[0].chain : [];
      let shared = 0;
      while (shared < above.length && shared < block.chain.length && above[shared] === block.chain[shared]) shared += 1;
      if (block.chain.length > shared) setStarts.set(lines.length, block.chain.length - shared);
      lines.push([block]);
    }
  }
  const placed: PlanBlockPlace[] = [];
  // The slot of each placed block: its box, at the automatic size for a free block.
  const slots: PlanRect[] = [];
  let top = Math.ceil((layout.height - PLAN_PAD + PLAN_GRID) / PLAN_GRID) * PLAN_GRID;
  for (const [index, line] of lines.entries()) {
    top += (setStarts.get(index) ?? 0) * PLAN_GRID;
    const width = line.reduce((sum, one) => sum + one.span, 0);
    let left = snap(layout.root.x - ((width - 1) / 2) * steps.column);
    let bottom = top;
    for (const block of line) {
      const aboutWidth = block.boxWidth - 2 * PLAN_BOX_PAD;
      // The rows of the description at the automatic width: a wider box keeps them, so its cards stay
      // where they are (user decision 2); the text at the wider width needs no more rows.
      const text = aboutHeight ? aboutHeight(block.id, block.aboutAuto) : 0;
      const aboutRow = Math.max(1, Math.ceil((Number.isFinite(text) ? text : 0) / PLAN_GRID)) * PLAN_ABOUT_HEIGHT;
      const firstY = top + PLAN_GRID + aboutRow;
      const cards: PlanPlace[] = block.shown.map((id, at) => ({
        id,
        row: Math.floor(at / block.columns),
        x: left + (at % block.columns) * steps.column,
        y: firstY + Math.floor(at / block.columns) * steps.shelfRow,
      }));
      const badge = block.badge ? { x: left, y: firstY + block.rows * steps.shelfRow } : null;
      let content = Math.max(cards.length > 0 ? firstY + (block.rows - 1) * steps.shelfRow + size.height : firstY, badge ? badge.y + PLAN_FOLD_HEIGHT : firstY);
      // The subgroups under the badge: each first card row is the first grid row with room for the
      // title bar and the padding of its sub box under the part above.
      const subs: PlanSubPlace[] = [];
      let below = badge ? badge.y + PLAN_FOLD_HEIGHT : firstY + block.rows * steps.shelfRow;
      for (const sub of block.subs) {
        const cardY = Math.ceil((below + PLAN_BOX_TITLE + 2 * PLAN_SUB_PAD) / PLAN_GRID) * PLAN_GRID;
        const covered = Math.min(block.columns, sub.ids.length);
        const subRows = Math.ceil(sub.ids.length / block.columns);
        const subTop = cardY - PLAN_BOX_TITLE - PLAN_SUB_PAD;
        const subBottom = cardY + (subRows - 1) * steps.shelfRow + size.height + PLAN_SUB_PAD;
        subs.push({
          title: sub.title,
          box: { x: left - PLAN_SUB_PAD, y: subTop, width: (covered - 1) * steps.column + size.width + 2 * PLAN_SUB_PAD, height: subBottom - subTop },
          cards: sub.ids.map((id, at) => ({
            id,
            row: Math.floor(at / block.columns),
            x: left + (at % block.columns) * steps.column,
            y: cardY + Math.floor(at / block.columns) * steps.shelfRow,
          })),
        });
        below = subBottom;
        content = Math.max(content, subBottom);
      }
      const boxTop = firstY - aboutRow - PLAN_BOX_PAD - PLAN_BOX_TITLE;
      const autoBottom = content + PLAN_BOX_PAD;
      const boxBottom = Math.max(autoBottom, boxTop + (block.size?.height ?? 0));
      const slotBottom = block.free ? autoBottom : boxBottom;
      const aboutY = boxTop + PLAN_BOX_TITLE + 4;
      placed.push({
        id: block.id,
        box: { x: left - PLAN_BOX_PAD, y: boxTop, width: block.boxWidth, height: boxBottom - boxTop },
        about: { x: left, y: aboutY, width: aboutWidth, height: Math.min(aboutRow, firstY - 6 - aboutY) },
        cards,
        badge,
        subs,
      });
      slots.push({ x: left - PLAN_BOX_PAD, y: boxTop, width: block.slotWidth, height: slotBottom - boxTop });
      bottom = Math.max(bottom, slotBottom);
      left += block.span * steps.column;
    }
    top = Math.ceil((bottom + PLAN_GRID) / PLAN_GRID) * PLAN_GRID;
  }
  const shift = Math.max(0, PLAN_PAD - Math.min(...placed.map((block) => block.box.x + PLAN_BOX_PAD)));
  const moved = placed.map((block) => ({
    ...block,
    box: { ...block.box, x: block.box.x + shift },
    about: { ...block.about, x: block.about.x + shift },
    cards: block.cards.map((card) => ({ ...card, x: card.x + shift })),
    badge: block.badge ? { x: block.badge.x + shift, y: block.badge.y } : null,
    subs: block.subs.map((sub) => ({ ...sub, box: { ...sub.box, x: sub.box.x + shift }, cards: sub.cards.map((card) => ({ ...card, x: card.x + shift })) })),
  }));
  const right = Math.max(...slots.map((slot) => slot.x + shift + slot.width)) + PLAN_PAD;
  const bottom = Math.max(...slots.map((slot) => slot.y + slot.height)) + PLAN_PAD;
  return {
    layout: {
      ...layout,
      root: { x: layout.root.x + shift, y: layout.root.y },
      cards: layout.cards.map((card) => ({ ...card, x: card.x + shift })),
      width: Math.max(layout.width + shift, right),
      height: Math.max(layout.height, bottom),
    },
    blocks: moved,
  };
}

/**
 * The top left of a dropped topic block box, moved so that its cards stand on the 50 px grid as in
 * `planBlocks` (ticket drag-topic-groups-on-the-plan-board, user decision 1); never left of or above 0.
 */
export function snapBlockPlace(at: { x: number; y: number }): { x: number; y: number } {
  const inX = PLAN_BOX_PAD;
  const inY = PLAN_BOX_PAD + PLAN_BOX_TITLE + PLAN_ABOUT_HEIGHT;
  let cardX = Math.round((at.x + inX) / PLAN_GRID) * PLAN_GRID;
  let cardY = Math.round((at.y + inY) / PLAN_GRID) * PLAN_GRID;
  while (cardX - inX < 0) cardX += PLAN_GRID;
  while (cardY - inY < 0) cardY += PLAN_GRID;
  return { x: cardX - inX, y: cardY - inY };
}

/**
 * The topic blocks at their places on the canvas (ticket drag-topic-groups-on-the-plan-board). A
 * block without a saved place moves right by `shift`, as the tree does under a wide shelf; a block
 * with a saved place moves as a whole (box, description, cards, badge and subgroups) so that its box
 * starts at the place, without `shift`. The canvas grows to hold every block.
 */
export function placeTopicBlocks(
  blocks: readonly PlanBlockPlace[],
  saved: ReadonlyMap<string, { x: number; y: number }>,
  shift: number,
  layout: PlanLayout,
): { layout: PlanLayout; blocks: PlanBlockPlace[] } {
  const moved = blocks.map((block) => {
    const place = saved.get(block.id);
    const dx = place ? place.x - block.box.x : shift;
    const dy = place ? place.y - block.box.y : 0;
    return {
      ...block,
      box: { ...block.box, x: block.box.x + dx, y: block.box.y + dy },
      about: { ...block.about, x: block.about.x + dx, y: block.about.y + dy },
      cards: block.cards.map((card) => ({ ...card, x: card.x + dx, y: card.y + dy })),
      badge: block.badge ? { x: block.badge.x + dx, y: block.badge.y + dy } : null,
      subs: block.subs.map((sub) => ({
        ...sub,
        box: { ...sub.box, x: sub.box.x + dx, y: sub.box.y + dy },
        cards: sub.cards.map((card) => ({ ...card, x: card.x + dx, y: card.y + dy })),
      })),
    };
  });
  if (moved.length === 0) return { layout, blocks: moved };
  const right = Math.max(...moved.map((block) => block.box.x + block.box.width)) + PLAN_PAD;
  const bottom = Math.max(...moved.map((block) => block.box.y + block.box.height)) + PLAN_PAD;
  return { layout: { ...layout, width: Math.max(layout.width, right), height: Math.max(layout.height, bottom) }, blocks: moved };
}

/**
 * The cards of the tree and of the shelf at the spots of their sections (ticket
 * tickets-and-comments-join-a-section-on): a card whose id has a spot takes it as its top left; the
 * others, the root and the arrows of the layout stay. The canvas grows to hold every moved card.
 */
export function placeCards(
  layout: PlanLayout,
  shelf: readonly PlanPlace[],
  spots: ReadonlyMap<string, { x: number; y: number }>,
  size: PlanCardSize,
): { layout: PlanLayout; shelf: PlanPlace[] } {
  const moved: PlanPlace[] = [];
  const place = (card: PlanPlace): PlanPlace => {
    const spot = spots.get(card.id);
    if (!spot) return card;
    const next = { ...card, x: spot.x, y: spot.y };
    moved.push(next);
    return next;
  };
  const cards = layout.cards.map(place);
  const shelfCards = shelf.map(place);
  if (moved.length === 0) return { layout, shelf: shelfCards };
  const right = Math.max(...moved.map((card) => card.x)) + size.width + PLAN_PAD;
  const bottom = Math.max(...moved.map((card) => card.y)) + size.height + PLAN_PAD;
  return { layout: { ...layout, cards, width: Math.max(layout.width, right), height: Math.max(layout.height, bottom) }, shelf: shelfCards };
}

/**
 * The boxes of the sections (ticket i-need-an-option-to-create-group-of): around the placed boxes of
 * their members (topic groups, sections, comments and cards; ticket
 * tickets-and-comments-join-a-section-on), also a dragged one, with the padding of a box and a title
 * bar above. A section without a placed member has no box.
 */
export function setBoxes(blocks: readonly { id: string; box: PlanRect }[], sets: readonly { id: string; members: readonly string[] }[]): { id: string; box: PlanRect }[] {
  // Ticket group-everything-inside-a-selection-box: a member may be another set of the list; its box counts.
  const setOf = new Map(sets.map((set) => [set.id, set]));
  const boxOf = new Map<string, PlanRect | null>();
  const busy = new Set<string>();
  const compute = (id: string): PlanRect | null => {
    if (boxOf.has(id)) return boxOf.get(id)!;
    const set = setOf.get(id);
    if (!set || busy.has(id)) return null;
    busy.add(id);
    const boxes = set.members.flatMap((member) => {
      if (setOf.has(member)) {
        const inner = compute(member);
        return inner ? [inner] : [];
      }
      return blocks.filter((block) => block.id === member).map((block) => block.box);
    });
    busy.delete(id);
    let box: PlanRect | null = null;
    if (boxes.length > 0) {
      const x1 = Math.min(...boxes.map((one) => one.x));
      const y1 = Math.min(...boxes.map((one) => one.y));
      const x2 = Math.max(...boxes.map((one) => one.x + one.width));
      const y2 = Math.max(...boxes.map((one) => one.y + one.height));
      box = { x: x1 - PLAN_BOX_PAD, y: y1 - PLAN_BOX_PAD - PLAN_BOX_TITLE, width: x2 - x1 + 2 * PLAN_BOX_PAD, height: y2 - y1 + 2 * PLAN_BOX_PAD + PLAN_BOX_TITLE };
    }
    boxOf.set(id, box);
    return box;
  };
  // The outer boxes first, so an inner box draws on top of its holder.
  const holder = new Map<string, string>();
  for (const set of sets) for (const member of set.members) if (setOf.has(member) && !holder.has(member) && member !== set.id) holder.set(member, set.id);
  const depth = (id: string) => {
    let count = 0;
    const seen = new Set([id]);
    for (let up = holder.get(id); up !== undefined && !seen.has(up); up = holder.get(up)) {
      seen.add(up);
      count += 1;
    }
    return count;
  };
  return sets
    .map((set, at) => ({ id: set.id, box: compute(set.id), depth: depth(set.id), at }))
    .sort((a, b) => a.depth - b.depth || a.at - b.at)
    .flatMap(({ id, box }) => (box ? [{ id, box }] : []));
}

/** The ids that a ticket comes after, by the arrows of the list. */
export function comesAfter(tickets: readonly PlanTicket[], id: string): string[] {
  return before(planArrows(tickets), id);
}

/** The ids that come after a ticket, by the arrows of the list. */
export function comesBefore(tickets: readonly PlanTicket[], id: string): string[] {
  return planArrows(tickets)
    .filter((arrow) => arrow.from === id)
    .map((arrow) => arrow.to);
}

/** The name of a ticket in the texts of the Plan view: its title, or its id without a title. */
export function planTicketName(ticket: PlanTicket): string {
  return ticket.title?.trim() || ticket.id;
}

/** The name of the ticket `id` of the list; the id itself for an unknown id. */
function nameOf(tickets: readonly PlanTicket[], id: string): string {
  const ticket = tickets.find((one) => one.id === id);
  return ticket ? planTicketName(ticket) : id;
}

/** The host text "the arrows make a loop: a → b → a" with names in place of the ids; every other text stays. */
export function namedLoop(text: string, tickets: readonly PlanTicket[]): string {
  return text.replace(/(the arrows make a loop: )(.+)$/, (_all, start: string, ids: string) => start + ids.split(" → ").map((id) => nameOf(tickets, id)).join(" → "));
}

/** Where a ticket stands, in one line for the side panel. */
export function standLine(tickets: readonly PlanTicket[], id: string): string {
  const ticket = tickets.find((one) => one.id === id);
  if (!ticket) return "";
  if (ticket.status === "done") return "Done";
  if (ticket.status === "canceled") return "Canceled";
  const open = openBefore(tickets, id).map((one) => nameOf(tickets, one));
  if (ticket.status === "in-progress") {
    if (open.length === 0) return "In work";
    return `Started before ${open.join(", ")} ${open.length === 1 ? "was" : "were"} done`;
  }
  if (open.length > 0) return `Waits for ${open.join(", ")}`;
  return flowTickets(tickets).some((one) => one.id === id) ? "Next up" : "Not in the flow";
}

/** A plain click selects one card; with Shift or Ctrl (`extend`) it adds the card or takes it out. */
export function toggleSelection(selected: ReadonlySet<string>, id: string, extend: boolean): Set<string> {
  if (!extend) return new Set([id]);
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/**
 * The ids whose whole box stands inside the selection box (ticket group-everything-inside-a-selection-box,
 * user decision 1); the selection box may be drawn in any direction. An id goes when its holder at any
 * depth (`holder`) is also in the result: the holder brings it.
 */
export function boxesInside(boxes: readonly { id: string; box: PlanRect }[], rect: PlanRect, holder: ReadonlyMap<string, string>): string[] {
  const left = Math.min(rect.x, rect.x + rect.width);
  const right = Math.max(rect.x, rect.x + rect.width);
  const top = Math.min(rect.y, rect.y + rect.height);
  const bottom = Math.max(rect.y, rect.y + rect.height);
  const inside = boxes
    .filter(({ box }) => box.x >= left && box.x + box.width <= right && box.y >= top && box.y + box.height <= bottom)
    .map(({ id }) => id);
  const caught = new Set(inside);
  const heldInside = (id: string) => {
    for (let up = holder.get(id); up !== undefined; up = holder.get(up)) if (caught.has(up)) return true;
    return false;
  };
  return [...new Set(inside)].filter((id) => !heldInside(id));
}

/** The ids whose card touches the selection box; the box may be drawn in any direction. */
export function boxHits(places: readonly { id: string; x: number; y: number }[], rect: PlanRect, size: PlanCardSize = PLAN_CARD_DEFAULT): string[] {
  const left = Math.min(rect.x, rect.x + rect.width);
  const right = Math.max(rect.x, rect.x + rect.width);
  const top = Math.min(rect.y, rect.y + rect.height);
  const bottom = Math.max(rect.y, rect.y + rect.height);
  return places
    .filter((place) => place.x <= right && place.x + size.width >= left && place.y <= bottom && place.y + size.height >= top)
    .map((place) => place.id);
}

// Plan the flow (ticket plan-view-plan-the-flow-and-confirm): the arrows change in a draft, and
// Confirm writes them and sorts the queue of Scheduled by them. These are the pure rules of the draft.

/** A ticket added while planning: `key` is its id in the draft (no real ticket has it); its list `after` is in the draft. */
export interface PlanAddedTicket {
  key: string;
  text: string;
}

/**
 * The draft of the arrows. `after` holds the list of each ticket of the draft by its id (an added
 * ticket by its key); a ticket that it does not hold keeps the list of the board. `out` holds the ids
 * taken out of the flow, `next` the number of the next key.
 */
export interface PlanDraft {
  after: Record<string, string[]>;
  added: PlanAddedTicket[];
  out: string[];
  next: number;
}

/** The prefix of the key of an added ticket. */
export const ADDED_PREFIX = "new-";

/** A draft with the arrows of the board. */
export function makeDraft(tickets: readonly PlanTicket[]): PlanDraft {
  const after: Record<string, string[]> = {};
  for (const ticket of tickets) after[ticket.id] = comesAfter(tickets, ticket.id);
  return { after, added: [], out: [], next: 1 };
}

/** The tickets of the draft: the board tickets with the lists of the draft, then one Backlog ticket per added entry. */
export function draftTickets(tickets: readonly PlanTicket[], draft: PlanDraft): PlanTicket[] {
  return [
    ...tickets.map((ticket) => ({ ...ticket, after: draft.after[ticket.id] ?? ticket.after ?? [] })),
    ...draft.added.map((one) => ({ id: one.key, status: "backlog", title: one.text, after: draft.after[one.key] ?? [] })),
  ];
}

/** The added and the removed arrows of the draft against the board. */
export function arrowDiff(base: readonly PlanTicket[], draftList: readonly PlanTicket[]): { added: PlanArrow[]; removed: PlanArrow[] } {
  const key = (arrow: PlanArrow) => `${arrow.from}\n${arrow.to}`;
  const old = planArrows(base);
  const now = planArrows(draftList);
  const oldKeys = new Set(old.map(key));
  const nowKeys = new Set(now.map(key));
  return { added: now.filter((arrow) => !oldKeys.has(key(arrow))), removed: old.filter((arrow) => !nowKeys.has(key(arrow))) };
}

/** The tickets of the draft for the layout: the removed arrows count too, so a card keeps its place and the faded arrow has two ends. */
export function layoutTickets(tickets: readonly PlanTicket[], draft: PlanDraft): PlanTicket[] {
  const list = draftTickets(tickets, draft);
  const { removed } = arrowDiff(tickets, list);
  return list.map((ticket) => {
    const back = removed.filter((arrow) => arrow.to === ticket.id).map((arrow) => arrow.from);
    return back.length === 0 ? ticket : { ...ticket, after: [...(ticket.after ?? []), ...back] };
  });
}

/** True when `id` comes after `ancestor` through one or more arrows. */
function comesAfterDeep(tickets: readonly PlanTicket[], id: string, ancestor: string): boolean {
  const lists = new Map(tickets.map((ticket) => [ticket.id, ticket.after ?? []]));
  const seen = new Set<string>();
  const stack = [...(lists.get(id) ?? [])];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (next === ancestor) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(lists.get(next) ?? []));
  }
  return false;
}

/** Why the arrow `from` → `to` cannot go into the tickets (the draft list), or null when it can. */
export function arrowRefusal(tickets: readonly PlanTicket[], from: string, to: string): string | null {
  if (from === to) return "An arrow cannot point from a ticket to itself.";
  const target = tickets.find((ticket) => ticket.id === to);
  if (target?.after?.includes(from)) return "That arrow exists already.";
  if (comesAfterDeep(tickets, from, to)) return `That arrow would make a loop: ${nameOf(tickets, from)} already comes after ${nameOf(tickets, to)}.`;
  return null;
}

/** True when the arrow `from` → `to` points to a ticket in work and `from` still holds it (the rule of the badge "Started early"). */
export function startsEarly(tickets: readonly PlanTicket[], from: string, to: string): boolean {
  if (tickets.find((ticket) => ticket.id === to)?.status !== "in-progress") return false;
  const source = tickets.find((ticket) => ticket.id === from);
  return !planDone(source?.status ?? "") || (source?.status === "done" && source.note === "failed");
}

/** The ids after `id` that are in work. */
export function runningAfter(tickets: readonly PlanTicket[], id: string): string[] {
  return comesBefore(tickets, id).filter((one) => tickets.find((ticket) => ticket.id === one)?.status === "in-progress");
}

/** The warning for the running tickets `running` that start without the changes of `from`. */
export function earlyText(from: string, running: readonly string[]): string {
  if (running.length === 1) return `${running[0]} is already running. It will not get the changes of ${from}.`;
  return `${running.join(", ")} are already running. They will not get the changes of ${from}.`;
}

/** The warning of a move of `id` to `status`, or null: a Done (not failed) or Canceled ticket goes back to Scheduled or Backlog while a ticket after it is in work. */
export function moveWarning(tickets: readonly PlanTicket[], id: string, status: string): string | null {
  const ticket = tickets.find((one) => one.id === id);
  if (!ticket || (status !== "new" && status !== "backlog")) return null;
  if (!(ticket.status === "canceled" || (ticket.status === "done" && ticket.note !== "failed"))) return null;
  const running = runningAfter(tickets, id);
  return running.length > 0 ? earlyText(id, running) : null;
}

/** The result of a change of the draft: the new draft, or the old one and the reason of the refusal. */
export interface DraftChange {
  draft: PlanDraft;
  refusal: string | null;
  /** The new arrow when it points to a ticket in work that `from` still holds. */
  early?: PlanArrow | null;
}

/** The list of a ticket in the draft. */
function listOf(tickets: readonly PlanTicket[], draft: PlanDraft, id: string): string[] {
  return draft.after[id] ?? [...(tickets.find((ticket) => ticket.id === id)?.after ?? [])];
}

/** The draft with the arrow `from` → `to`, unless it is refused. */
export function withArrow(tickets: readonly PlanTicket[], draft: PlanDraft, arrow: PlanArrow): DraftChange {
  const list = draftTickets(tickets, draft);
  const refusal = arrowRefusal(list, arrow.from, arrow.to);
  if (refusal) return { draft, refusal };
  return {
    draft: { ...draft, after: { ...draft.after, [arrow.to]: [...listOf(tickets, draft, arrow.to), arrow.from] } },
    refusal: null,
    early: startsEarly(list, arrow.from, arrow.to) ? arrow : null,
  };
}

/** The draft without the arrow. */
export function withoutArrow(tickets: readonly PlanTicket[], draft: PlanDraft, arrow: PlanArrow): PlanDraft {
  return { ...draft, after: { ...draft.after, [arrow.to]: listOf(tickets, draft, arrow.to).filter((id) => id !== arrow.from) } };
}

/** The draft with the arrow moved to `from` → `to`; a refusal of the new arrow leaves the draft as it is. */
export function movedArrow(tickets: readonly PlanTicket[], draft: PlanDraft, arrow: PlanArrow, from: string, to: string): DraftChange {
  if (from === arrow.from && to === arrow.to) return { draft, refusal: null };
  const changed = withArrow(tickets, withoutArrow(tickets, draft, arrow), { from, to });
  return changed.refusal ? { draft, refusal: changed.refusal } : changed;
}

/** The draft with the arrow turned around. */
export function turnedArrow(tickets: readonly PlanTicket[], draft: PlanDraft, arrow: PlanArrow): DraftChange {
  return movedArrow(tickets, draft, arrow, arrow.to, arrow.from);
}

/** The draft with a new ticket after `after` (an id or a key); its key is the last added one. */
export function withTicketAfter(draft: PlanDraft, text: string, after: string): PlanDraft {
  const key = `${ADDED_PREFIX}${draft.next}`;
  return { ...draft, added: [...draft.added, { key, text: text.trim() }], after: { ...draft.after, [key]: [after] }, next: draft.next + 1 };
}

/** The draft with a ticket out of the flow: its arrows go, and each ticket before it now comes before each ticket after it. */
export function takenOut(tickets: readonly PlanTicket[], draft: PlanDraft, id: string): PlanDraft {
  const list = draftTickets(tickets, draft);
  const before = listOf(tickets, draft, id);
  const after: Record<string, string[]> = { ...draft.after, [id]: [] };
  for (const ticket of list) {
    const own = ticket.after ?? [];
    if (!own.includes(id)) continue;
    const next = own.filter((one) => one !== id);
    for (const one of before) if (one !== ticket.id && !next.includes(one)) next.push(one);
    after[ticket.id] = next;
  }
  return { ...draft, after, out: draft.out.includes(id) ? draft.out : [...draft.out, id] };
}

/**
 * The stable sort of the queue by the arrows: again and again the first id of the queue whose
 * tickets before it (that stand in the queue) are placed already. A ticket before it that is not in
 * the queue does not hold it. The ids of a loop go at the end, in the order of the queue.
 */
export function planSort(queue: readonly string[], arrows: readonly PlanArrow[]): string[] {
  const inQueue = new Set(queue);
  const left = [...inQueue];
  const placed = new Set<string>();
  const sorted: string[] = [];
  const free = (id: string) => arrows.every((arrow) => arrow.to !== id || arrow.from === id || !inQueue.has(arrow.from) || placed.has(arrow.from));
  for (;;) {
    const at = left.findIndex(free);
    if (at < 0) break;
    const [id] = left.splice(at, 1);
    sorted.push(id);
    placed.add(id);
  }
  return [...sorted, ...left];
}

/** The mark of each id of the new queue against the old one: "up N", "down N", "new" (an added ticket or one not there before) or "". */
export function queueMarks(before: readonly string[], after: readonly string[], addedKeys: readonly string[] = []): { id: string; mark: string }[] {
  return after.map((id, at) => {
    const was = before.indexOf(id);
    if (addedKeys.includes(id) || was < 0) return { id, mark: "new" };
    if (was > at) return { id, mark: `up ${was - at}` };
    if (was < at) return { id, mark: `down ${at - was}` };
    return { id, mark: "" };
  });
}

/** The lines of the change list of the draft and their count: the new tickets, the tickets taken out, the added and the removed arrows. */
export function draftChanges(tickets: readonly PlanTicket[], draft: PlanDraft): { lines: string[]; count: number } {
  const list = draftTickets(tickets, draft);
  const name = (id: string) => {
    const added = draft.added.find((one) => one.key === id);
    return added ? `"${added.text}"` : nameOf(tickets, id);
  };
  const diff = arrowDiff(tickets, list);
  const lines = [
    ...draft.added.map((one) => `New ticket: ${one.text}`),
    ...draft.out.filter((id) => comesAfter(list, id).length === 0 && comesBefore(list, id).length === 0).map((id) => `Taken out: ${name(id)}`),
    ...diff.added.map((arrow) => `Arrow added: ${name(arrow.from)} → ${name(arrow.to)}`),
    ...diff.removed.map((arrow) => `Arrow removed: ${name(arrow.from)} → ${name(arrow.to)}`),
  ];
  return { lines, count: lines.length };
}
