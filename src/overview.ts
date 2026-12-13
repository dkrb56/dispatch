// The Overview (overview-mode): one card per project with three parts (ticket overview-backlog):
// the tasks in work, the 5 newest finished tasks, and the tickets (ticket tickets); then the message box of
// its triage chat, without the chat history. No imports and no access to the page, so a test can
// load this file with Node (`node --test`).
//
// The box is not built a second time: it is the Chat view of the project's triage pane. While the
// Overview shows, that element stands in the card of its project; afterwards it goes back into its
// pane. The pane and its terminal stay in their tab, so triage keeps running and keeps its size.

/** A task as the Overview sees it. `kind` is the kind of `taskStatus` in main.ts. */
export interface OverviewTask {
  kind: "waits" | "working" | "failed" | "done";
  /** The user approved the plan while the project was not free: the work run waits for it. */
  queued: boolean;
  /** A run of the task is on its way and did not end yet: `runStarting` gives it. */
  starting: boolean;
}

/** The facts of a task that say whether one of its runs is on its way. */
export interface RunFacts {
  /** The content of the state file of the script: `planning`, `approved`, `working`, `stopped` or empty. */
  state: string;
  hasPlan: boolean;
  hasReport: boolean;
  /** The states of the workers of the task. */
  workerStates: readonly (string | null)[];
}

/**
 * A run of a task is on its way (ticket map-fold-done): the plan run started and wrote no plan yet,
 * or the plan is approved and the work run wrote no report yet. A failed or stopped worker ends it.
 * The state file is not the end of a task: the script writes `working` at Approve and nothing after
 * the work run, so a task with a report is finished whatever its state file says.
 */
export function runStarting(facts: RunFacts): boolean {
  if (facts.workerStates.some((state) => state === "failed" || state === "stopped")) return false;
  if (facts.state === "planning") return !facts.hasPlan;
  if (facts.state === "approved" || facts.state === "working") return !facts.hasReport;
  return false;
}

/** A worker of a task, as `workLost` needs it. */
export interface LostWorker {
  /** The run of the worker: from its name, or for an older script from the order of the workers. */
  run: "plan" | "work" | undefined;
  /** The state after `settle` in chats.rs: `working`, `blocked`, `done`, `failed` or `stopped`. */
  state: string | null;
  /** For a `done` run of the pipeline: true when this run wrote its result. */
  result?: boolean | null;
  /** For a `done` run without its result: true when the job has nothing left in flight. */
  finished?: boolean | null;
  /** Milliseconds since the Unix epoch. */
  startedAt: number | null;
  /**
   * For the newest run of its name that is `done` or `stopped` without its result: the message of
   * Claude Code when the run stopped at an error, for example a login or a limit (ticket
   * a-run-that-stopped-at-a-login-or-limit). Null or absent without one.
   */
  error?: string | null;
  /**
   * For a worker with `error`: the kind of the stop as Claude Code wrote it, `rate_limit` for the
   * 5-hour or weekly usage limit, `authentication_failed` for a login (ticket
   * if-claude-hourly-or-weekly-limits-are). Null or absent without one, and from an older host.
   */
  errorKind?: string | null;
  /**
   * For the newest run of its name that is `failed` without its result: the time (ISO) at which the
   * daemon of Claude Code found the session dead while it worked (ticket
   * a-failed-plan-run-or-work-run-gives-a). Null or absent without one.
   */
  reapedAt?: string | null;
  /**
   * For a run of the pipeline that Claude Code keeps at `working` with `status: idle`, without its
   * result and with nothing in flight: true (ticket a-worker-that-waits-with-no-turn-does). Its turn
   * ended; a follow-up continues it. Absent from an older host.
   */
  idle?: boolean | null;
}

/** The facts of a task that say whether its work run ended without a report. */
export interface LostFacts {
  /** The content of the state file of the script. */
  state: string;
  hasReport: boolean;
  /**
   * The time of the report in milliseconds. A report older than the start of the newest work run is
   * the report from before that run (ticket a-run-that-stops-at-a-usage-limit-after). Null or absent
   * without a time.
   */
  reportModified?: number | null;
  workers: readonly LostWorker[];
}

/** The status of a task whose work run ended without a report. */
export const WORK_LOST_TEXT = "failed · the work run ended without a report";

/** The status of a task whose work run stopped at an error of Claude Code (ticket a-run-that-stopped-at-a-login-or-limit). */
export const WORK_ERROR_TEXT = "failed · the work run stopped at an error";

/** The status of a task whose plan run stopped at an error of Claude Code. */
export const PLAN_ERROR_TEXT = "failed · the plan run stopped at an error";

/** The status of a task whose work run stopped at a usage limit of Claude (ticket if-claude-hourly-or-weekly-limits-are). */
export const WORK_LIMIT_TEXT = "failed · the work run stopped at a usage limit";

/** The status of a task whose plan run stopped at a usage limit of Claude. */
export const PLAN_LIMIT_TEXT = "failed · the plan run stopped at a usage limit";

/** The newest worker of a list by its start, or null. */
export function newestWorker<T extends { startedAt: number | null }>(workers: readonly T[]): T | null {
  return workers.reduce<T | null>((best, worker) => (!best || (worker.startedAt ?? -Infinity) > (best.startedAt ?? -Infinity) ? worker : best), null);
}

/**
 * The newest worker of a run ended for good without its result: done with nothing left in flight,
 * done or stopped at an error of Claude Code (ticket a-run-that-stopped-at-a-login-or-limit), or
 * failed (ticket a-failed-plan-run-or-work-run-gives-a). The session of a run that stopped at an
 * error can be ended later; its error stays in its transcript.
 */
function endedWithoutResult(worker: LostWorker): boolean {
  if (worker.state === "failed") return true;
  if (worker.error && (worker.state === "done" || worker.state === "stopped")) return true;
  return worker.state === "done" && worker.result === false && worker.finished === true;
}

/**
 * The work run of a task ended for good without its report (ticket a-work-run-that-ended-without-a-report):
 * the task is approved or works, has no report and no worker that works or waits, and its newest worker
 * is a work run that is done without its report with nothing left in flight. A newest worker that is
 * still the plan run (the seconds after Approve), no worker, or a run with background work left is no end.
 * A work run that stopped at an error of Claude Code is lost too, also after its session was ended
 * (ticket a-run-that-stopped-at-a-login-or-limit). A failed work run is lost too (ticket
 * a-failed-plan-run-or-work-run-gives-a). `runStarting`
 * still counts the task as on its way while its session stays.
 */
export function workLost(facts: LostFacts): boolean {
  if (facts.state !== "approved" && facts.state !== "working") return false;
  if (facts.workers.some((worker) => worker.state === "working" || worker.state === "blocked")) return false;
  const newest = newestWorker(facts.workers);
  // An old report does not end the stop of a run that started after it (ticket a-run-that-stops-at-a-usage-limit-after, user decision 1).
  const older = facts.reportModified != null && newest?.startedAt != null && newest.startedAt > facts.reportModified;
  if (facts.hasReport && !older) return false;
  return !!newest && newest.run === "work" && endedWithoutResult(newest);
}

/** The facts of a task that say whether its plan run ended without a plan. */
export interface PlanLostFacts {
  /** The content of the state file of the script. */
  state: string;
  hasPlan: boolean;
  workers: readonly LostWorker[];
}

/**
 * The plan run of a task ended for good without its plan (ticket a-plan-run-that-ends-without-a-plan):
 * the task plans, has no plan file and no worker that runs, and its newest worker is a plan run that
 * failed, that is done without its plan with nothing left in flight, or that stopped at an error of
 * Claude Code (ticket a-run-that-stopped-at-a-login-or-limit).
 */
export function planLost(facts: PlanLostFacts): boolean {
  if (facts.state !== "planning" || facts.hasPlan) return false;
  if (facts.workers.some((worker) => worker.state === "working" || worker.state === "blocked")) return false;
  const newest = newestWorker(facts.workers);
  return !!newest && newest.run === "plan" && endedWithoutResult(newest);
}

/**
 * The worker of a task that is idle with no turn (ticket a-worker-that-waits-with-no-turn-does): the
 * newest worker that is `working` with `idle`, while no other worker of the task works without
 * `idle` or waits at a prompt. An older idle job of the same name can stay listed after Continue
 * started a new job; the new job wins. Null else.
 */
export function idleRun<T extends LostWorker>(workers: readonly T[]): T | null {
  if (workers.some((worker) => (worker.state === "working" && !worker.idle) || worker.state === "blocked")) return null;
  return newestWorker(workers.filter((worker) => worker.state === "working" && worker.idle === true));
}

/**
 * The run of a task that stopped at a usage limit of Claude, the 5-hour or the weekly one, with the
 * message of Claude Code, or null (ticket if-claude-hourly-or-weekly-limits-are). The run is lost
 * (`planLost` or `workLost`) or idle with no turn (`idleRun`), and the worker at which it stopped
 * has the error kind `rate_limit`. A task that the user stopped never counts.
 */
export function limitStop(facts: LostFacts & { hasPlan: boolean }): { run: "plan" | "work"; message: string } | null {
  if (facts.state === "stopped") return null;
  const stop = (worker: LostWorker | null, run: "plan" | "work") => (worker?.errorKind === "rate_limit" ? { run, message: worker.error ?? "" } : null);
  if (planLost(facts)) return stop(newestWorker(facts.workers), "plan");
  if (workLost(facts)) return stop(newestWorker(facts.workers), "work");
  const idle = idleRun(facts.workers);
  return idle ? stop(idle, idle.run === "plan" ? "plan" : "work") : null;
}

/**
 * A task is in work: a worker runs, it waits for the user, or one of its runs is on its way.
 * The Overview lists these tasks; the Map shows them always and folds the other ones.
 */
export function inWork(task: OverviewTask): boolean {
  return task.kind === "working" || task.kind === "waits" || task.queued || task.starting;
}

/** The tasks that a card lists, in their order. `view` says how the Overview sees each one. */
export function listedTasks<T>(tasks: readonly T[], view: (task: T) => OverviewTask): T[] {
  return tasks.filter((task) => inWork(view(task)));
}

/** The "Done" part of a card shows this many finished tasks (ticket overview-backlog), as the Map. */
export const OVERVIEW_DONE_SHOWN = 5;

/**
 * The tasks of the "Done" part: the ones that ended, in any end state (done, failed, stopped),
 * newest first by `time`, at most `limit`. A task in work is never among them.
 */
export function doneTasks<T>(tasks: readonly T[], view: (task: T) => OverviewTask, time: (task: T) => number, limit = OVERVIEW_DONE_SHOWN): T[] {
  return tasks
    .filter((task) => !inWork(view(task)))
    .sort((a, b) => time(b) - time(a))
    .slice(0, limit);
}

/** An element that the Overview moves: the Chat view of a triage pane. */
export interface ChatNode {
  readonly parentElement: unknown;
  remove(): void;
}

/** A place that takes an element: the chat place of a card, or the terminal place of a pane. */
export interface ChatPlace<N> {
  append(node: N): void;
}

/** A card of the Overview: the key of its project and its place for the chat. */
export interface ChatCard<N> {
  key: string;
  slot: ChatPlace<N>;
}

/** The Chat view of a triage pane: its project, its place in the pane, and whether it shows. */
export interface TriageChat<N> {
  key: string;
  home: ChatPlace<N>;
  el: N;
  visible(): boolean;
  setVisible(visible: boolean): void;
}

export interface ChatPlacer<N> {
  /**
   * Puts the Chat view of each project into the card of that project; an element that stands in
   * its card already is not touched, so its box keeps the text and the keyboard. A Chat view without
   * a card goes back into its pane; one whose pane closed leaves its card. Gives the keys of the
   * cards without a triage pane.
   */
  place(cards: readonly ChatCard<N>[], chats: readonly TriageChat<N>[]): string[];
  /** Puts every moved Chat view back into its pane, shown or hidden as it was before. */
  restore(): void;
}

export function chatPlacer<N extends ChatNode>(): ChatPlacer<N> {
  /** The moved elements: their place in the pane, and whether they showed before the Overview. */
  const moved = new Map<N, { home: ChatPlace<N>; shown: boolean; setVisible: (visible: boolean) => void }>();
  const back = (el: N) => {
    const entry = moved.get(el);
    if (!entry) return;
    moved.delete(el);
    entry.home.append(el);
    entry.setVisible(entry.shown);
  };
  return {
    place(cards, chats) {
      const without: string[] = [];
      const used = new Set<N>();
      for (const card of cards) {
        const chat = chats.find((one) => one.key === card.key);
        if (!chat) {
          without.push(card.key);
          continue;
        }
        used.add(chat.el);
        if (chat.el.parentElement === card.slot) continue;
        if (!moved.has(chat.el)) moved.set(chat.el, { home: chat.home, shown: chat.visible(), setVisible: chat.setVisible });
        // A pane that shows its terminal has its Chat view hidden; the card needs the box.
        if (!chat.visible()) chat.setVisible(true);
        card.slot.append(chat.el);
      }
      for (const el of [...moved.keys()]) {
        if (used.has(el)) continue;
        if (chats.some((chat) => chat.el === el)) back(el);
        else {
          el.remove();
          moved.delete(el);
        }
      }
      return without;
    },
    restore() {
      for (const el of [...moved.keys()]) back(el);
    },
  };
}

/** The four views of Dispatch. */
export type ViewMode = "focus" | "map" | "overview" | "plan";

/** The view of the next start, from the saved text: an unknown text (also the saved text of the old Details view) gives Focus. */
export function savedView(text: string | null | undefined): ViewMode {
  return text === "overview" || text === "map" || text === "plan" ? text : "focus";
}

// ---- The places of the cards (ticket overview-drag-cards) ---------------------------------------
// The Overview is a free canvas: the user drags a card by its head, and the drop snaps it to a grid.
// Dispatch keeps the places in localStorage `overview-places`. The order of the keys is the z-order:
// the last key lies on top, so the last moved card is on top.

/** The size of a slot of the grid, in px. */
export const OVERVIEW_GRID = 50;

/** The place of a card on the canvas, in px from its left and top edge. */
export interface OverviewPlace {
  x: number;
  y: number;
}

/** A card on the canvas: its place and its size. */
export interface OverviewRect extends OverviewPlace {
  width: number;
  height: number;
}

/** The places by project key; the last key lies on top. */
export type OverviewPlaces = Record<string, OverviewPlace>;

/** A place on the nearest slot of the grid; a place left of or above the canvas becomes 0. */
export function snapPlace(place: OverviewPlace, grid = OVERVIEW_GRID): OverviewPlace {
  const snap = (value: number) => Math.max(0, Math.round(value / grid) * grid);
  return { x: snap(place.x), y: snap(place.y) };
}

/**
 * The places from the saved text. Null, broken JSON or a text that is no object give no place; an
 * entry without a finite x and y of at least 0 is dropped. Each kept place snaps to the grid, so an
 * edited value still lands on a slot.
 */
export function parsePlaces(text: string | null | undefined, grid = OVERVIEW_GRID): OverviewPlaces {
  if (!text) return {};
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return {};
  const places: OverviewPlaces = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const { x, y } = value as Record<string, unknown>;
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) continue;
    places[key] = snapPlace({ x, y }, grid);
  }
  return places;
}

/**
 * The first free slot for a new card of `size`: row by row from the top, in each row slot by slot
 * from the left while the card fits into `width` (the first slot of a row always counts). A taken
 * card counts one slot larger on each side, so the new card keeps one slot of space to it.
 */
export function freePlace(taken: readonly OverviewRect[], size: { width: number; height: number }, width: number, grid = OVERVIEW_GRID): OverviewPlace {
  const zones = taken.map((one) => ({ x: one.x - grid, y: one.y - grid, width: one.width + 2 * grid, height: one.height + 2 * grid }));
  const free = (x: number, y: number) =>
    zones.every((zone) => x >= zone.x + zone.width || x + size.width <= zone.x || y >= zone.y + zone.height || y + size.height <= zone.y);
  const bottom = zones.reduce((low, zone) => Math.max(low, zone.y + zone.height), 0);
  for (let y = 0; y <= bottom; y += grid) {
    for (let x = 0; x === 0 || x + size.width <= width; x += grid) {
      if (free(x, y)) return { x, y };
    }
  }
  return { x: 0, y: Math.ceil(bottom / grid) * grid };
}

/** The places after a drop: the moved card gets its new place and goes last, so it lies on top. */
export function movedPlaces(places: OverviewPlaces, key: string, place: OverviewPlace): OverviewPlaces {
  const moved: OverviewPlaces = {};
  for (const [one, value] of Object.entries(places)) if (one !== key) moved[one] = value;
  moved[key] = place;
  return moved;
}

// ---- The size of a card (ticket overview-card-expand) -------------------------------------------
// A card has two sizes: the usual one and the extended one, which is twice as wide, lists more
// finished tasks and shows the two lines of each task in full. Dispatch keeps the extended cards in
// localStorage `overview-sizes`, a record by project key like the places; a usual card has no entry.

/** The two sizes of a card. */
export type CardSize = "normal" | "extended";

/** The width of a usual card in px: 8 slots of the grid (the value of `.overview-card` in styles.css). */
export const OVERVIEW_CARD_WIDTH = 400;
/** The width of an extended card in px: 16 slots of the grid, twice the usual card. */
export const OVERVIEW_EXTENDED_WIDTH = 800;
/** The "Done" part of an extended card shows this many finished tasks. */
export const OVERVIEW_EXTENDED_DONE = 15;

/** What a card of a size shows: its width, the number of finished tasks, and whether the lines show in full. */
export interface CardLayout {
  width: number;
  done: number;
  fullLines: boolean;
}

export function cardLayout(size: CardSize): CardLayout {
  return size === "extended"
    ? { width: OVERVIEW_EXTENDED_WIDTH, done: OVERVIEW_EXTENDED_DONE, fullLines: true }
    : { width: OVERVIEW_CARD_WIDTH, done: OVERVIEW_DONE_SHOWN, fullLines: false };
}

/** The extended cards by project key. */
export type CardSizes = Record<string, "extended">;

/**
 * The sizes from the saved text. Null, broken JSON or a text that is no object give no size; an
 * entry whose value is not the extended size is dropped.
 */
export function parseSizes(text: string | null | undefined): CardSizes {
  if (!text) return {};
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return {};
  const sizes: CardSizes = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) if (value === "extended") sizes[key] = "extended";
  return sizes;
}

/** The size of the card of a project. */
export function sizeOf(sizes: CardSizes, key: string): CardSize {
  return sizes[key] === "extended" ? "extended" : "normal";
}

/** The sizes after a click on the button of a card: a usual card becomes extended, an extended one usual. */
export function toggledSize(sizes: CardSizes, key: string): CardSizes {
  const next: CardSizes = {};
  for (const [one, value] of Object.entries(sizes)) if (one !== key) next[one] = value;
  if (sizes[key] !== "extended") next[key] = "extended";
  return next;
}

// ---- The fold of a card ----

/** The folded cards by project key. */
export type CardFolds = Record<string, true>;

/** The folds from the saved text. Null, broken JSON or a text that is no object give none; an entry whose value is not true is dropped. */
export function parseCardFolds(text: string | null | undefined): CardFolds {
  if (!text) return {};
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return {};
  const folds: CardFolds = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) if (value === true) folds[key] = true;
  return folds;
}

/** True when the card of a project is folded to its head bar. */
export function isCardFolded(folds: CardFolds, key: string): boolean {
  return folds[key] === true;
}

/** The folds after a click on the fold button: a folded card opens, an open one folds. */
export function toggledCardFold(folds: CardFolds, key: string): CardFolds {
  const next: CardFolds = {};
  for (const [one, value] of Object.entries(folds)) if (one !== key) next[one] = value;
  if (folds[key] !== true) next[key] = true;
  return next;
}

/** The answers of the user to the decisions of the plans of a project (ticket count-how-often-the-user-changes-a); the reply of `decision_counts`. */
export interface DecisionCounts {
  plans: number;
  answeredPlans: number;
  decisions: number;
  recommended: number;
  other: number;
  own: number;
  unclear: number;
  perPlan: { ticket: string; decisions: number; recommended: number; other: number; own: number; unclear: number }[];
}

/** The line of an Overview card: "Decisions: 120 in 45 plans · 80 recommended · 30 other · 10 own words". Empty when no decision has an answer. */
export function decisionCountText(counts: DecisionCounts | null | undefined): string {
  if (!counts || counts.decisions <= 0) return "";
  const plans = counts.answeredPlans === 1 ? "1 plan" : `${counts.answeredPlans} plans`;
  return `Decisions: ${counts.decisions} in ${plans} · ${counts.recommended} recommended · ${counts.other} other · ${counts.own} own words`;
}

/** The tooltip of that line: the totals, the plans without an answer, the unclear lines when above 0, and the note on night mode (user decision 2). */
export function decisionCountTitle(counts: DecisionCounts | null | undefined): string {
  if (!counts || counts.decisions <= 0) return "";
  const lines = [
    `${counts.plans} plans, ${counts.answeredPlans} with answers (live and archived).`,
    `${counts.decisions} answered decisions: ${counts.recommended} recommended option (a decision that waits for you counts here too), ${counts.other} other option, ${counts.own} own words.`,
  ];
  if (counts.unclear > 0) lines.push(`${counts.unclear} answers match no option of their plan; they count in the total only.`);
  lines.push("Night mode answers with the recommended option; they are in the recommended count, as the plan cannot tell them from your clicks.");
  return lines.join("\n");
}
