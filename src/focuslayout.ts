// The size of each column in Focus mode (ticket focus-column-size): a column is normal, minimized to
// a narrow strip, or maximized to the full width. No imports and no access to the page, so a test can
// load this file with Node (tests/focuslayout.test.ts). main.ts keeps the choice of each project in
// the record `focus-sizes` and draws the states that this file gives.

/**
 * The stored choice of a project: minimized, maximized, or shown alone (ticket
 * currently-i-can-minimize-and-maximise: `only` is `max` and the other columns hide fully). A project
 * without a choice is normal.
 */
export type ColumnChoice = "min" | "max" | "only";

/** The state that a column shows. */
export type ColumnState = "normal" | "min" | "max";

/** A click on a control of a column: its minimize button, its maximize button, or its strip. */
export type ColumnAction = "minimize" | "maximize" | "restore" | "only";

/** The choices of the projects, by project key. A key without a value is normal. */
export type ColumnChoices = Readonly<Record<string, ColumnChoice | undefined>>;

/** The choice in a stored value: `min`, `max`, `only`, or none for every other value. */
export function parseChoice(value: unknown): ColumnChoice | undefined {
  return value === "min" || value === "max" || value === "only" ? value : undefined;
}

/** How Focus mode arranges its projects: side by side, or as full-width rows one above the other. */
export type FocusSplit = "columns" | "rows";

/** The layout in a stored value: only `rows` stacks; every other value is side by side. */
export function parseSplit(value: unknown): FocusSplit {
  return value === "rows" ? "rows" : "columns";
}

/** The other layout: what a click on the button of the bar gives. */
export function toggleSplit(split: FocusSplit): FocusSplit {
  return split === "rows" ? "columns" : "rows";
}

/**
 * Where the terminal of the Open terminal panel stands in a column (ticket
 * i-need-an-option-to-split-terinal-and): beside the board, or below it with the full width.
 */
export type TermSplit = "beside" | "below";

/** The terminal place in a stored value: only `below` stacks; every other value is beside. */
export function parseTermSplit(value: unknown): TermSplit {
  return value === "below" ? "below" : "beside";
}

/** The other terminal place: what a click on the button of the terminal panel gives. */
export function toggleTermSplit(split: TermSplit): TermSplit {
  return split === "below" ? "beside" : "below";
}

/**
 * A tab of the work area of a column (ticket title-project-rail-focus-as-the-only): the triage chat,
 * the tickets board, or the agent view with the workers of the project.
 */
export type ColumnTab = "triage" | "tickets" | "queue" | "workers";

/** The tabs of a column, in their order: Triage only for a project with a triage chat. */
export function columnTabs(hasTriage: boolean): ColumnTab[] {
  return hasTriage ? ["triage", "tickets", "queue", "workers"] : ["tickets", "queue", "workers"];
}

/** The tab that a column shows for a stored value: a value that is not in `tabs` gives the first tab. */
export function parseTab(value: unknown, tabs: readonly ColumnTab[]): ColumnTab {
  return tabs.find((tab) => tab === value) ?? tabs[0];
}

/** The field of `focus-sizes` with the share of a project: widths and heights stay apart. */
export function shareField(split: FocusSplit): "grow" | "rowGrow" {
  return split === "rows" ? "rowGrow" : "grow";
}

/**
 * The flex-grow of a column (ticket only-product-scanner-app-doesnt-fill): a strip takes none, a
 * maximized column takes 1 so that it fills the row also when its stored share is below 1.
 */
export function columnGrow(state: ColumnState, share: number): string {
  return state === "min" ? "0" : state === "max" ? "1" : String(share);
}

/**
 * Scales the shares so that the smallest is at least 1; their proportions stay. Flex items whose
 * shares add up to less than 1 leave the rest of the room empty, so a row that stays alone beside
 * bars would not fill the view with a share such as 0.8.
 */
export function liftShares(shares: Readonly<Record<string, number>>): Record<string, number> {
  const least = Math.min(...Object.values(shares));
  const factor = least > 0 && least < 1 ? 1 / least : 1;
  const lifted: Record<string, number> = {};
  for (const [key, share] of Object.entries(shares)) lifted[key] = Number((share * factor).toFixed(4));
  return lifted;
}

/**
 * The share of each open terminal of the terminal panel (ticket i-need-an-option-to-resize-terminals-in):
 * the saved share, 1 for a terminal without one or with a value that is not a positive number,
 * lifted with `liftShares` so that the panel stays full.
 */
export function paneShares(saved: Readonly<Record<string, unknown>> | undefined, ids: readonly string[]): Record<string, number> {
  const shares: Record<string, number> = {};
  for (const id of ids) {
    const share = saved?.[id];
    shares[id] = typeof share === "number" && Number.isFinite(share) && share > 0 ? share : 1;
  }
  return ids.length ? liftShares(shares) : shares;
}

/**
 * The two new shares of two neighbour terminals after a drag of the line between them by `delta` px:
 * their sum stays `total`, and each keeps at least its smallest size in px (the math of the column drag).
 */
export function dragShares(sizes: readonly [number, number], mins: readonly [number, number], total: number, delta: number): [number, number] {
  const sum = sizes[0] + sizes[1];
  if (!(sum > 0)) return [total / 2, total / 2];
  const first = Math.min(sum - mins[1], Math.max(mins[0], sizes[0] + delta));
  const grow = Math.min(total, Math.max(0, (total * first) / sum));
  return [Number(grow.toFixed(4)), Number((total - grow).toFixed(4))];
}

/** The states without the rule that one column always shows its contents. */
function rawStates(keys: readonly string[], choices: ColumnChoices): Record<string, ColumnState> {
  const maximized = keys.find((key) => choices[key] === "max" || choices[key] === "only");
  const states: Record<string, ColumnState> = {};
  for (const key of keys) {
    if (maximized !== undefined) states[key] = key === maximized ? "max" : "min";
    else states[key] = choices[key] === "min" ? "min" : "normal";
  }
  return states;
}

/**
 * The state of each column, in the order of `keys`. With a maximized column (the first one, if the
 * store has more) every other column is a strip. Without one, a column with the choice `min` is a
 * strip and the others are normal. When every column would be a strip, the first one shows anyway.
 */
export function columnStates(keys: readonly string[], choices: ColumnChoices): Record<string, ColumnState> {
  const states = rawStates(keys, choices);
  if (keys.length > 0 && keys.every((key) => states[key] === "min")) states[keys[0]] = "normal";
  return states;
}

/**
 * Applies a click on a column. Minimize gives the key the choice `min`. Maximize gives it `max` and
 * takes `max` and `only` from every other key; on the maximized key it restores. Only does the same
 * with `only`; on the key that shows alone it restores. Restore takes the choice of the key away, and
 * also the `max` or `only` of another key, so the strip comes back with the layout. The result
 * names the keys whose choice changed, so main.ts saves each of them.
 */
export function applyAction(
  keys: readonly string[],
  choices: ColumnChoices,
  key: string,
  action: ColumnAction,
): { choices: Record<string, ColumnChoice | undefined>; changed: string[] } {
  const next: Record<string, ColumnChoice | undefined> = {};
  for (const known of keys) next[known] = parseChoice(choices[known]);
  const wide = (known: string): boolean => next[known] === "max" || next[known] === "only";
  if ((action === "maximize" || action === "only") && wide(key) && (action === "only" ? next[key] === "only" : true)) action = "restore";
  if (action === "minimize") next[key] = "min";
  else if (action === "maximize" || action === "only") {
    for (const known of keys) if (wide(known)) next[known] = undefined;
    next[key] = action === "only" ? "only" : "max";
  } else {
    next[key] = undefined;
    for (const known of keys) if (wide(known)) next[known] = undefined;
  }
  const changed = keys.filter((known) => parseChoice(choices[known]) !== next[known]);
  return { choices: next, changed };
}

/**
 * The keys that hide fully (ticket currently-i-can-minimize-and-maximise): every other key when the
 * wide column has the choice `only`, else none. They keep the state `min`, so each restore path works.
 */
export function hiddenKeys(keys: readonly string[], choices: ColumnChoices): string[] {
  const alone = keys.find((key) => choices[key] === "max" || choices[key] === "only");
  if (alone === undefined || choices[alone] !== "only") return [];
  return keys.filter((key) => key !== alone);
}

/** A column may be minimized only when another column still shows its contents after the click. */
export function mayMinimize(keys: readonly string[], choices: ColumnChoices, key: string): boolean {
  if (!keys.includes(key)) return false;
  const states = rawStates(keys, applyAction(keys, choices, key, "minimize").choices);
  return keys.some((known) => states[known] !== "min");
}

/** What a click on the project name in the head of a column does: null when nothing may change. */
export function titleAction(state: ColumnState, mayMin: boolean): ColumnAction | null {
  if (state === "min" || state === "max") return "restore";
  return mayMin ? "minimize" : null;
}

/**
 * What a click on a strip does (ticket when-project-is-maximized-in-the): while another column has the
 * whole width the click moves it to the clicked key (`maximize`, or `only` when that mode is on); else restore.
 */
export function openAction(keys: readonly string[], choices: ColumnChoices, key: string): ColumnAction {
  const other = keys.find((known) => known !== key && (choices[known] === "max" || choices[known] === "only"));
  if (other === undefined) return "restore";
  return choices[other] === "only" ? "only" : "maximize";
}

/**
 * The column that a drag of the right edge of `key` resizes with it: the next column in order that
 * shows normal. None when `key` is not normal itself. A strip is never a partner.
 */
export function dragPartner(keys: readonly string[], states: Readonly<Record<string, ColumnState>>, key: string): string | null {
  if (states[key] !== "normal") return null;
  const at = keys.indexOf(key);
  return keys.slice(at + 1).find((known) => states[known] === "normal") ?? null;
}
