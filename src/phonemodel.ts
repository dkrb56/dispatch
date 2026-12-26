// What the phone page shows (ticket i-need-an-iphone-app-with-just-overview): the plain data of the
// project cards, from the replies of the host. No imports and no access to the page, so a test can
// load this file with Node; the rules of the other modules come in as arguments (`PhoneTools`).
//
// The status follows `taskStatus` and `taskPhase` of main.ts in their order, without the facts that
// live only in a desktop window: an approval in its queue, its answered questions and its merge
// clicks. So a plan queued on the computer shows here as waiting, and an answered question until its
// worker starts. An approval of the phone (ticket approve-or-reject-a-plan-from-the-phone) is a file
// of the host, so the phone shows it as queued.

export interface PhoneWorker {
  id: string;
  name: string | null;
  cwd: string | null;
  startedAt: number | null;
  /** `working`, `blocked`, `done`, `failed` or `stopped`. */
  state: string | null;
  /** For a `done` run of the pipeline: true when this run wrote its plan or report. Absent from an older host. */
  result?: boolean | null;
  /** For a `done` run without its result: true when the job has nothing left in flight. Absent from an older host. */
  finished?: boolean | null;
  /** For a run with `finished` true: why the job stopped in the words of Claude Code. Absent from an older host. */
  reason?: string | null;
  /**
   * For the newest run of its name that is done or stopped without its result: the message of Claude
   * Code when the run stopped at an error (ticket a-run-that-stopped-at-a-login-or-limit). Absent from an older host.
   */
  error?: string | null;
  /**
   * For the newest run of its name that is failed without its result: the time (ISO) at which the
   * daemon of Claude Code found the session dead (ticket a-failed-plan-run-or-work-run-gives-a). Absent from an older host.
   */
  reapedAt?: string | null;
  /** The kind of the error; `rate_limit` for a usage limit. This field and the next ones are absent from an older host. */
  errorKind?: string | null;
  /** When the run ended (ISO). */
  endedAt?: string | null;
  /** The turn of a `working` run ended without its result, with nothing in flight. */
  idle?: boolean | null;
  /** The background command on which the run waits: one that still works, and one that hangs. */
  quiet?: PhoneCommandWait | null;
  stuck?: PhoneCommandWait | null;
  /** The command on which the run waits after its turn, before the wait counts as quiet or hung. */
  waits?: PhoneCommandWait | null;
}

/** A background command (`StuckWait` of stuck.ts). */
export interface PhoneCommandWait {
  task: string;
  description?: string | null;
  command: string;
  output: string | null;
  since: number;
  /** The start of the command, and the time of its last run (null without one); both absent from an older host. */
  started?: number;
  last?: number | null;
}

export interface PhoneFile {
  modified: number;
}

/** The fields of a task of `task_list` that the page uses. */
export interface PhoneTaskInfo {
  name: string;
  state: string;
  plan: PhoneFile | null;
  summary: string[];
  report: PhoneFile | null;
  header: { state: string; needs: string } | null;
  questions: PhoneQuestion[];
  /** The lines under `## Check result` of the report; an older host does not send them. */
  checkResult?: string[];
  about: string;
  did: string;
  branch?: { exists: boolean; merge: string; base?: string } | null;
  unverified?: string[];
  taken?: unknown;
  elsewhere?: boolean;
  /** The decisions of the plan; an older host does not send them. */
  decisions?: PhoneDecision[];
  /** The guarded files that alone hold the plan (`TaskInfo.guarded`); absent from an older host. */
  guarded?: string[];
  /** The checks of the project for the task, with the advice of the plan. */
  checks?: PhoneCheck[];
  /** The plain-words lines of the plan. */
  tldr?: string[];
  /** The advice of the plan for the model and the effort of the work run. */
  workChoice?: PhoneWork | null;
  /** The plan time of an approval of the phone that waits for the computer; null else. */
  approved?: number | null;
  /** The time of that approval. This field and the next ones are absent from an older host. */
  approvedAt?: number | null;
  /** The computer starts the work run of this task now. */
  starting?: unknown;
  /** The tasks under `## Waits for` of a report with `needs: merge`. */
  waitsFor?: string[];
  /** The picked checks of the done report did not all pass yet, with their pick and their run. */
  checksOpen?: boolean;
  picked?: { report: number } | null;
  checked?: PhoneCheckRun | null;
}

/** The run of the picked checks (`CheckRunInfo` of checks.ts). */
export interface PhoneCheckRun {
  started: string;
  ended: string | null;
  results: { name: string; exit: number }[];
}

/** The status line in parts (`NowLine` of nowline.ts): the running time from `since` stands between `before` and `after`. */
export interface PhoneLine {
  before: string;
  since: number | null;
  after: string;
  action: string;
  last?: number | null;
}

type PhoneRun = "plan" | "work" | null;

/** The facts of the status line for the states that the phone can see (`NowFacts` of nowline.ts). */
export type PhoneFacts =
  | { state: "plan-starts" | "work-starts" | "answered" | "checks-pick" }
  | { state: "run"; run: PhoneRun; since: number | null }
  | { state: "plan-ready"; at: string; approve: string; hold: boolean; guard?: { files: readonly string[]; answered: boolean } | null }
  | { state: "approval-waits"; at: string; waits: string; files: false; step: null }
  | { state: "quiet" | "stuck"; name: string; bare?: boolean; since: number; last?: number | null }
  | { state: "prompt" | "limit"; run: PhoneRun }
  | { state: "question"; at: string; count: number }
  | { state: "check-result" | "permission" | "no-question" | "done"; at: string }
  | { state: "reply-waits"; at: string; reply: "answer"; waits: string }
  | { state: "merge-wait"; at: string; titles: readonly string[]; wait: "waits" | "ready" | "problem" }
  | { state: "ended"; run: PhoneRun; button: "Continue" | "Plan again" }
  | { state: "connection"; at: string; next: null }
  | { state: "merge"; at: string; base: string; step: "click" }
  | { state: "merge-runs"; base: string; since: null; check: { command: string; since: number | null } | null; together: readonly string[] }
  | { state: "checks-run"; since: number | null }
  | { state: "checks-picked"; button: true }
  | { state: "checks-failed"; names: readonly string[] }
  | { state: "away"; approve: null }
  | { state: "unverified"; reason: string }
  | { state: "stopped"; at: string; resume: boolean; merge: string | null }
  | { state: "failed"; at: string; report: boolean };

/** The name of a state of `phoneStatus`; `phoneNow` alone gives `check-result`, `reply-waits`, `connection` and the states of a check run. */
export type PhoneState = PhoneFacts["state"];

/** A task as the wait for a merge sees it (`WaitTask` of mergewait.ts). */
export interface PhoneWaitTask {
  name: string;
  title: string;
  exists: boolean;
  merged: boolean;
  closed: "failed" | "stopped" | "canceled" | null;
  live: boolean;
  done: boolean;
  planning: boolean;
  waitsFor: readonly string[];
}

/** The result of that wait (`MergeWait` of mergewait.ts). */
export type PhoneMergeWait = { kind: "ready" } | { kind: "waits"; pending: PhoneWaitTask[] } | { kind: "problem"; problems: { task: PhoneWaitTask }[] };

/** A decision of a plan, as `task_list` gives it (`Decision` in pipeline.rs). */
export interface PhoneDecision {
  number: number;
  title: string;
  /** The recommended option is HOLD: only the user takes it. */
  hold: boolean;
  /** `steps`: the plan holds the steps of this option. An older host does not send it. */
  options: { kind: string; choice: string; reason: string; steps?: boolean }[];
  /** The answer that the user gave before (`EarlierAnswer` in pipeline.rs); absent without one and from an older host. */
  answered?: { text: string; own: boolean; option: number | null };
}

/** A check of the project for a task (`CheckInfo` in checks.ts). */
export interface PhoneCheck {
  name: string;
  command: string;
  always: boolean;
  recommended: boolean;
  reason: string;
  chosen: boolean | null;
}

/** A model and an effort of the work run; empty: the lists of the computer apply. */
export interface PhoneWork {
  model: string;
  effort: string;
}

/** The models and the efforts of the pickers of the plan block (`MODELS` and `EFFORTS` of rulecheck.ts). */
export const PHONE_MODELS: readonly string[] = ["", "fable", "opus", "sonnet", "haiku"];
export const PHONE_EFFORTS: readonly string[] = ["", "low", "medium", "high", "xhigh", "max"];

/**
 * The plan block of a task whose plan waits for Approve: the summary, the plain-words lines, the
 * decisions, the checks with their first choice and the advice for the work run. `state` is `ready`
 * before a tap, `approved` while the approval of the phone waits for the computer, `sent` after a
 * Reject from this phone, until the plan changes.
 */
export interface PhonePlan {
  task: string;
  mark: string;
  /** The change time of the plan: Approve counts only for this plan. */
  time: number;
  summary: string[];
  tldr: string[];
  decisions: PhoneDecision[];
  checks: (PhoneCheck & { checked: boolean })[];
  work: PhoneWork | null;
  state: "ready" | "approved" | "sent";
}

/** What Approve on the phone sends with `task_approve_queue`. */
export interface PhoneApproval {
  time: number;
  decisions: { number: number; answer: string; own: boolean }[];
  checks: string[];
}

/** A question of a report, as `task_list` gives it. */
export interface PhoneQuestion {
  number: number;
  text: string;
  options: string[];
}

/** The fields of a ticket of `task_list` that a board card shows (`Ticket` in tickets.ts). */
export interface PhoneTicket {
  id: string;
  title: string;
  type: string;
  summary: string;
  status: string;
  order: number | null;
  /** The name of the task when it has another id than the ticket; empty: the id. */
  task: string;
  note: string;
  created: number;
  updated: number;
  level?: string;
  parent?: string;
  part?: number;
}

/** The fields of the reply of `task_list` that the page uses. */
export interface PhoneTaskList {
  tasks: PhoneTaskInfo[];
  tickets: PhoneTicket[];
  paused?: boolean;
  merging?: string | null;
  /** The check-again command that the merge of that task runs now (`mergeCheck` of main.ts); an older host sends none. */
  mergeCheck?: { command: string; started: string } | null;
  /** The tasks of the group that merges now with one test run, in their order; `merging` names the first one. Empty without a group; an older host sends none. */
  mergeGroup?: readonly string[];
}

/** The tasks whose branches merge now: one name, or each task of a group (ticket dispatch-starts-the-groups-and-the-cards). */
export type PhoneMerging = string | readonly string[] | null | undefined;

const mergingOf = (list: PhoneTaskList | null): PhoneMerging => (list?.mergeGroup?.length ? list.mergeGroup : list?.merging);
const merges = (name: string, merging: PhoneMerging): boolean => (typeof merging === "string" ? merging === name : !!merging?.includes(name));

/** A task: its files and its workers, joined by name. */
export interface PhoneTask {
  name: string;
  workers: PhoneWorker[];
  info: PhoneTaskInfo | null;
}

export type StatusKind = "waits" | "working" | "failed" | "done";

/** The phases of `TaskPhase` in tldr.ts that a phone can see. */
export type PhonePhase =
  | "planning"
  | "plan-ready"
  | "queued"
  | "starting"
  | "elsewhere"
  | "working"
  | "prompt"
  | "question"
  | "permission"
  | "done"
  | "unverified"
  | "failed"
  | "stopped"
  | "merge"
  | "none";

/** The board column of an In progress ticket (`InProgressView` of tickets.ts). */
export type PhoneInProgressView = "planning" | "waiting" | "in-progress";

/** The rules of the other modules, as the page and the tests pass them. */
export interface PhoneTools {
  listedTasks<T>(tasks: readonly T[], view: (task: T) => PhoneView): T[];
  doneTasks<T>(tasks: readonly T[], view: (task: T) => PhoneView, time: (task: T) => number): T[];
  runStarting(facts: { state: string; hasPlan: boolean; hasReport: boolean; workerStates: readonly (string | null)[] }): boolean;
  taskTldr(input: {
    phase: PhonePhase;
    about: string;
    summary: readonly string[];
    did: string;
    question: string;
    run?: "plan" | "work";
    hasPlan: boolean;
  }): { about: string; now: string };
  groupCount(state: { waits: number; working: number; paused?: boolean }): { text: string; kind: string };
  countText(tickets: readonly Pick<PhoneTicket, "status">[]): string;
  /** The seven columns of the board in their order (`COLUMNS` of tickets.ts). */
  columns: readonly { status: string; name: string }[];
  /**
   * The tickets of a column in their order (`boardTickets` of tickets.ts): `view` gives the column of an
   * In progress ticket: Planning, Waiting for answer or Working.
   */
  columnTickets(
    tickets: readonly PhoneTicket[],
    status: string,
    view: (ticket: PhoneTicket) => PhoneInProgressView,
    place?: (ticket: PhoneTicket) => { rank: number; time: number },
  ): PhoneTicket[];
  /** The cards of a column to draw and how many stay hidden (`columnCards` of tickets.ts, without a search). */
  columnCards(cards: readonly PhoneTicket[], status: string, showAll: boolean): { shown: PhoneTicket[]; hidden: number };
  /** The question of a check result that waits for a confirmation (`confirmQuestion` of confirm.ts). */
  confirmQuestion(checkResult: readonly string[], questions: readonly PhoneQuestion[]): PhoneQuestion | null;
  /** The reply for the chosen options (`replyText` of answers.ts). */
  replyText(questions: PhoneQuestion[], choices: ReadonlyMap<number, string>): string | null;
  /** The option of a confirm with the words of its box (`confirmChoice` of confirm.ts). */
  confirmChoice(question: PhoneQuestion, changes: string): string;
  /** The checks that start checked (`defaultChoice` of checks.ts). */
  defaultChoice(checks: readonly PhoneCheck[]): Set<string>;
  /** The status line with the action of the phone (`phoneLine` of nowline.ts); `continues`: the row has Continue. */
  phoneLine(facts: PhoneFacts, continues: boolean): PhoneLine;
  /** A time as the text of a clock. */
  clock(time: number): string;
  /** The name of a background command (`waitName` of stuck.ts). */
  waitName(wait: PhoneCommandWait): string;
  /** The wait for the merge of other tasks, and whether a task counts as merged (mergewait.ts). */
  mergeWait(self: string, ids: readonly string[], others: readonly PhoneWaitTask[]): PhoneMergeWait;
  countsMerged(facts: { branchMerge: string | null; reportState: string | null; live: boolean }): boolean;
  /** Where the picked checks of a report stand, and the names of the failed ones (checks.ts). */
  pickState(pick: { report: number } | null | undefined, run: PhoneCheckRun | null | undefined, reportTime: number): "picking" | "picked" | "running" | "failed" | "passed";
  failedChecks(run: PhoneCheckRun | null | undefined): string[];
  /** Whether the message at which a run stopped is a connection error (errorstop.ts). */
  isConnectionError(error: string | null | undefined, kind: string | null | undefined): boolean;
}

/** How the rules of overview.ts see a task. */
export interface PhoneView {
  kind: StatusKind;
  queued: boolean;
  starting: boolean;
}

/**
 * What the user can answer for a task whose report waits: its questions, or the confirm of a check
 * result. `mark` names the report (task and report time); `sent` is true after the phone sent an
 * answer to that report, until the report changes or a worker runs.
 */
export interface PhoneAnswer {
  task: string;
  mark: string;
  kind: "questions" | "confirm";
  questions: PhoneQuestion[];
  /** The lines of the check result; empty for questions. */
  result: string[];
  sent: boolean;
}

/** The place of a task in the merge order, as its card on the computer shows it (ticket the-phone-shows-the-merge-number-of-each). */
export interface PhonePlace {
  /** 1 goes into main next. */
  number: number;
  /** The mark "waits for you". */
  waits: boolean;
}

/** The merge numbers by task name from the reply of `merge_numbers`; an entry without a number drops out, any other reply gives none. */
export function phoneNumbers(reply: unknown): Map<string, PhonePlace> {
  const places = new Map<string, PhonePlace>();
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return places;
  for (const [name, entry] of Object.entries(reply)) {
    const { number, waits } = (entry ?? {}) as { number?: unknown; waits?: unknown };
    if (typeof number === "number") places.set(name, { number, waits: waits === true });
  }
  return places;
}

/** One line of a card. */
export interface PhoneRow {
  name: string;
  /** The title of the ticket of the task; empty without one. */
  title: string;
  kind: StatusKind;
  /** What happens now, since when, and what the user must do. */
  line: PhoneLine;
  about: string;
  now: string;
  /** The answer block of a task whose report waits; null else. */
  answer: PhoneAnswer | null;
  /** The plan block of a task whose plan waits for Approve; null else. */
  plan: PhonePlan | null;
  /**
   * The Continue of a run that ended without its result or stopped at an error (ticket
   * a-run-that-stopped-at-a-login-or-limit); null else. `message` is what Claude Code said, or empty.
   * `mark` names the task and its newest worker; `sent` is true after the phone sent Continue to it.
   */
  lost: PhoneLost | null;
  /** The merge number of the computer; null for a task without one and when the host gives none. */
  place: PhonePlace | null;
}

/** The Continue block of a row. */
export interface PhoneLost {
  run: "plan" | "work";
  message: string;
  /**
   * For a failed run without a message: "The session died while it worked, at <time>." (ticket
   * a-failed-plan-run-or-work-run-gives-a, user decision 3). Absent otherwise.
   */
  died?: string;
  mark: string;
  sent: boolean;
}

/** One project card. */
export interface PhoneCard {
  root: string;
  host: string;
  key: string;
  name: string;
  /** The folder name, with ` · <computer name>` after it when the page has more than one computer. */
  label: string;
  count: { text: string; kind: string };
  /** False until the first reply of `task_list` for this project. */
  loaded: boolean;
  /** Why the last read failed; empty after a good read. */
  error: string;
  inWork: PhoneRow[];
  done: PhoneRow[];
  /** `Tickets · N scheduled · M in backlog`; `Tickets` alone until the list is read. */
  tickets: string;
}

/** A project with its last reply, on one computer of the page (ticket the-phone-page-shows-the-projects-of). */
export interface PhoneProject {
  root: string;
  /** The id of its computer (`PhoneHost.id`). */
  host: string;
  /** The name of its computer, or its address when the host gives no name. */
  hostName: string;
  /** The project key (`phoneProjectKey`): the choices, the cards and the screens use it. */
  key: string;
  /** The workers of its computer; the card keeps those in its folder. */
  workers: readonly PhoneWorker[];
  list: PhoneTaskList | null;
  error: string;
  /** The merge numbers by task name (`phoneNumbers`); absent when the page could not read them. */
  numbers?: ReadonlyMap<string, PhonePlace>;
}

const KEY = /[0-9a-f]{64}/i;

/** The phone key in the address fragment `#key=<key>`, or null. */
export function keyFromHash(hash: string): string | null {
  const found = /^#?key=([0-9a-f]{64})$/i.exec(hash.trim());
  return found ? found[1].toLowerCase() : null;
}

/**
 * The phone key in the address of the page: the fragment of a scanned code first, else the `key`
 * value of the query, which is where a Home Screen icon keeps it. Null without a valid key.
 */
export function keyFromAddress(search: string, hash: string): string | null {
  const fromHash = keyFromHash(hash);
  if (fromHash) return fromHash;
  const found = /^[0-9a-f]{64}$/i.exec(new URLSearchParams(search).get("key")?.trim() ?? "");
  return found ? found[0].toLowerCase() : null;
}

/** Only Safari on an iPhone reports `false` here; other browsers report nothing and get no hint. */
export function homeScreenHint(standalone: boolean | undefined, dismissed: boolean): boolean {
  return standalone === false && !dismissed;
}

/** What the page says when the host refuses its key. An icon keeps its old address, so it must be replaced. */
export function oldKeyText(standalone: boolean | undefined): string {
  return standalone === true
    ? "This key does not work any more. On the computer open Options, tab Phone, and scan the new code. Add the page to the Home Screen again and delete this icon."
    : "This key does not work any more. On the computer open Options, tab Phone, and scan the new code.";
}

/** What the page says when an added computer refuses its key: the row of that computer shows it. */
export function addedKeyText(name: string): string {
  return `The key of ${name} does not work any more. On ${name} open Options, tab Phone, copy the link, then tap Projects, Add computer and paste it.`;
}

/** The errors of the PIN gate of the host (`src-tauri/src/host/phone.rs`), word for word. */
export const PIN_ERRORS = {
  needed: "the phone must enter the PIN",
  terminal: "the phone must enter the PIN before it types into a terminal",
  noPin: "no PIN is set: set one on the computer in Options, tab Phone",
  wrong: "the PIN is wrong",
  locked: "the phone is locked after 5 wrong PINs: unlock it on the computer in Options, tab Phone",
} as const;
/** The refusal of Approve for another plan than the one that the page showed (`src-tauri/src/core/pipeline.rs`), word for word. */
export const PLAN_CHANGED = "the plan changed after the phone showed it";
/** What the plan screen says when the plan changed after it opened. */
export const PLAN_NEW_TEXT = "The plan is new: it changed after you opened it. Nothing started. Read the new plan and choose your answers again.";
/** What the plan screen says when its plan waits no more and no new plan is ready. */
export const PLAN_GONE_TEXT = "This plan does not wait for Approve any more.";
/** The unlock token of the host in `sessionStorage`: it lives while the app lives. The page never stores the PIN. */
export const UNLOCK_STORE = "dispatch-phone-unlock";

/**
 * The PIN screen (ticket a-pin-unlocks-the-phone-page): the text for an error of the host, and
 * whether the PIN box shows. Without a PIN on the computer there is nothing to type.
 */
export function pinMessage(error: string, forTerminal: boolean): { text: string; form: boolean } {
  if (error === PIN_ERRORS.noPin) return { text: "Set a PIN on the computer first: Options, tab Phone, Set PIN.", form: false };
  if (error === PIN_ERRORS.locked) return { text: "The phone is locked after 5 wrong PINs. Unlock it on the computer in Options, tab Phone.", form: true };
  if (error.startsWith(PIN_ERRORS.wrong)) {
    const left = /(\d+) tries left/.exec(error)?.[1];
    return { text: left ? `Wrong PIN. ${left} ${left === "1" ? "try" : "tries"} left.` : "Wrong PIN.", form: true };
  }
  if (error === PIN_ERRORS.terminal || forTerminal) return { text: "Enter the PIN to type into the terminal.", form: true };
  return { text: "Enter the PIN of this phone.", form: true };
}

/** The phone key in a pasted text: the key alone or the whole link. */
export function keyFromText(text: string): string | null {
  return KEY.exec(text)?.[0].toLowerCase() ?? null;
}

/**
 * A computer of the phone page (ticket the-phone-page-shows-the-projects-of): the host the page came
 * from, or a host the user added in Projects. `id` is the address in lower case; `name` is what the
 * host said in its hello, empty before that and for an older host.
 */
export interface PhoneHost {
  id: string;
  /** `<address>:<port>`, as the socket uses it. */
  address: string;
  key: string;
  name: string;
}

/** The stored computers of the phone: the host the page came from and the added ones. */
export const HOSTS_STORE = "dispatch-phone-hosts";
/** The name in the part after `#` of the address (older: the query) that holds the added computers. */
const HOSTS_QUERY = "hosts";
const ADDRESS = /^[0-9a-z.\-[\]:]+:\d{1,5}$/i;

function phoneHost(address: string, key: string, name = ""): PhoneHost | null {
  const clean = address.trim();
  const valid = /^[0-9a-f]{64}$/i.test(key.trim());
  if (!ADDRESS.test(clean) || !valid) return null;
  return { id: clean.toLowerCase(), address: clean, key: key.trim().toLowerCase(), name };
}

/** The computers in a list, each id once: the first one wins. */
function oneEach(hosts: readonly PhoneHost[]): PhoneHost[] {
  const seen = new Set<string>();
  return hosts.filter((host) => !seen.has(host.id) && Boolean(seen.add(host.id)));
}

/**
 * The added computers in the address: `hosts=<address>:<port>|<key>,…` after `#`, which the browser
 * never sends. An older address holds them in the query; the part after `#` wins.
 */
export function hostsFromAddress(search: string, hash = ""): PhoneHost[] {
  const fragment = new URLSearchParams(hash.replace(/^#/, "")).get(HOSTS_QUERY);
  const value = fragment ?? new URLSearchParams(search).get(HOSTS_QUERY) ?? "";
  const hosts: PhoneHost[] = [];
  for (const item of value.split(",")) {
    const bar = item.lastIndexOf("|");
    const host = bar > 0 ? phoneHost(item.slice(0, bar), item.slice(bar + 1)) : null;
    if (host) hosts.push(host);
  }
  return oneEach(hosts);
}

/**
 * The address that holds the key after the first load; Add to Home Screen saves this one. With added
 * computers it holds them too, so an icon added later keeps them (user decision 1). The own key stays
 * in the query: it goes only to its own host. The keys of the others go after `#`, which the browser
 * never sends, so the first computer does not receive them.
 */
export function keyAddress(key: string | null, others: readonly PhoneHost[] = []): string {
  const query = new URLSearchParams();
  if (key) query.set("key", key);
  const text = query.toString();
  let address = text ? `/?${text}` : "/";
  if (others.length > 0) {
    const hosts = new URLSearchParams();
    hosts.set(HOSTS_QUERY, others.map((host) => `${host.address}|${host.key}`).join(","));
    address += `#${hosts.toString()}`;
  }
  return address;
}

/**
 * The computer in a pasted text (user decision 4): the link of the Phone tab gives its address and
 * key; a bare key belongs to the computer the page came from (`here`). Null without a valid key.
 */
export function hostFromText(text: string, here: string): PhoneHost | null {
  const key = keyFromText(text);
  if (!key) return null;
  const link = /^\s*https?:\/\/([^/?#\s]+)/i.exec(text)?.[1];
  return phoneHost(link ?? here, key);
}

/** The stored computers from a text; a broken text gives none. */
export function hostsFromText(text: string | null | undefined): PhoneHost[] {
  try {
    const value: unknown = JSON.parse(text ?? "");
    if (!Array.isArray(value)) return [];
    const hosts: PhoneHost[] = [];
    for (const one of value) {
      if (!one || typeof one !== "object") continue;
      const { address, key, name } = one as Record<string, unknown>;
      const host = typeof address === "string" && typeof key === "string" ? phoneHost(address, key, typeof name === "string" ? name : "") : null;
      if (host) hosts.push(host);
    }
    return oneEach(hosts);
  } catch {
    return [];
  }
}

/** The computers as the text to store. */
export function hostsToText(hosts: readonly PhoneHost[]): string {
  return JSON.stringify(oneEach(hosts).map(({ address, key, name }) => ({ address, key, name })));
}

/**
 * The computers of the page at its start: the host it came from (`here`) with the key of the address,
 * else its stored key, else the key of an older page (`oldKey`). The added computers come from the
 * storage once the page wrote it (`stored` is not null), as the user changed them after the address
 * was saved; with nothing stored yet (`null`) they come from the address.
 */
export function startHosts(here: string, addressKey: string | null, fromAddress: readonly PhoneHost[], stored: readonly PhoneHost[] | null, oldKey: string | null): { key: string | null; others: PhoneHost[] } {
  const id = here.toLowerCase();
  const list = stored ?? [];
  const key = addressKey ?? list.find((host) => host.id === id)?.key ?? oldKey;
  const names = new Map(list.map((host) => [host.id, host.name]));
  const others = oneEach(stored === null ? fromAddress : stored)
    .filter((host) => host.id !== id)
    .map((host) => ({ ...host, name: host.name || names.get(host.id) || "" }));
  return { key, others };
}
/** A folder as a key: lower case, without slashes at its end. */
export function pathKey(path: string | null | undefined): string {
  return (path ?? "").replace(/[\\/]+$/, "").toLowerCase();
}

export function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

/**
 * The key of a project on a computer: the path key on the computer the page came from (`here`), so
 * the choices of an older page still hold, else `<computer id>|<path key>`, as `projectKey` of
 * src/hosts.ts does for a desktop window.
 */
export function phoneProjectKey(host: string, root: string, here: string): string {
  const path = pathKey(root);
  return host.toLowerCase() === here.toLowerCase() ? path : `${host.toLowerCase()}|${path}`;
}

/** A stored project key in its normal form: a key without `|` is a folder of the computer the page came from. */
export function normalKey(key: string): string {
  const bar = key.indexOf("|");
  return bar > 0 ? `${key.slice(0, bar).toLowerCase()}|${pathKey(key.slice(bar + 1))}` : pathKey(key);
}

/** The computer of a project key; `here` for a key without one. */
export function keyHost(key: string, here: string): string {
  const bar = key.indexOf("|");
  return bar > 0 ? key.slice(0, bar) : here.toLowerCase();
}

/** The name of a project: the folder name, with ` · <computer name>` after it when the page has more than one computer (user decision 2). */
export function phoneLabel(root: string, hostName: string, many: boolean): string {
  return many && hostName ? `${folderName(root)} · ${hostName}` : folderName(root);
}

/** How the phone shows a project: the cards of today, or the seven columns of the tickets board. */
export type PhoneLayout = "cards" | "board";

/**
 * The columns of the board that are open before the user taps a column head (user decision 2; Waiting
 * for answer by user decision 5 of ticket add-another-column-between-planning-and).
 */
export const OPEN_FIRST: readonly string[] = ["waiting", "in-progress"];

/**
 * The choices of the phone: the projects with a folded card and the projects it hides, each as a
 * project key (`phoneProjectKey`: the computer and the folder); the layout; and the open columns of
 * the board, one choice for every project (user decision 3).
 */
export interface PhoneChoices {
  folded: string[];
  hidden: string[];
  layout: PhoneLayout;
  open: string[];
}

const keyList = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.filter((one): one is string => typeof one === "string" && one !== ""))] : []);

/** The stored choices of the phone from a text; a broken or empty text gives empty lists, Cards and only In progress open. */
export function viewFromText(text: string | null | undefined): PhoneChoices {
  try {
    const value: unknown = JSON.parse(text ?? "");
    if (value && typeof value === "object") {
      const { folded, hidden, layout, open } = value as Record<string, unknown>;
      return { folded: keyList(folded), hidden: keyList(hidden), layout: layout === "board" ? "board" : "cards", open: Array.isArray(open) ? keyList(open) : [...OPEN_FIRST] };
    }
  } catch {
    // A broken text counts as no choice.
  }
  return { folded: [], hidden: [], layout: "cards", open: [...OPEN_FIRST] };
}

/** The choices of the phone as the text to store. */
export function viewToText(view: PhoneChoices): string {
  return JSON.stringify({ folded: keyList(view.folded), hidden: keyList(view.hidden), layout: view.layout, open: keyList(view.open) });
}

/** A column of the board opened, or closed when it is open. The view itself stays as it is. */
export function toggleColumn(view: PhoneChoices, status: string): PhoneChoices {
  return { ...view, open: view.open.includes(status) ? view.open.filter((one) => one !== status) : [...view.open, status] };
}

/**
 * One project added to a list of the view, or taken out when it is in the list. `project` is a project
 * key (`phoneProjectKey`); a folder alone is a folder of the computer the page came from. The view itself stays as it is.
 */
export function toggleRoot(view: PhoneChoices, list: "folded" | "hidden", project: string): PhoneChoices {
  const key = normalKey(project);
  const now = view[list];
  return { ...view, [list]: now.some((one) => normalKey(one) === key) ? now.filter((one) => normalKey(one) !== key) : [...now, key] };
}

/** The projects that show on the phone: those that are not hidden, in their order. `key` gives the project key of each; a folder alone by default. */
export function shownRoots<T>(roots: readonly T[], view: Pick<PhoneChoices, "hidden">, key: (root: T) => string = (root) => pathKey(String(root))): T[] {
  const hidden = new Set(view.hidden.map(normalKey));
  return roots.filter((root) => !hidden.has(normalKey(key(root))));
}

/** The project is in a list of the view (`folded` or `hidden`). */
export function inChoice(view: PhoneChoices, list: "folded" | "hidden", project: string): boolean {
  const key = normalKey(project);
  return view[list].some((one) => normalKey(one) === key);
}

/** A worker belongs to a project when its folder is the project folder or lies below it. */
export function workerInProject(worker: Pick<PhoneWorker, "cwd">, root: string): boolean {
  const folder = pathKey(worker.cwd);
  const project = pathKey(root);
  return folder !== "" && project !== "" && (folder === project || folder.startsWith(`${project}\\`) || folder.startsWith(`${project}/`));
}

const RUN_NAME = /^(.*) \[(plan|work)\]$/;

const live = (task: PhoneTask) => task.workers.find((worker) => worker.state === "working" || worker.state === "blocked");

function planReady(task: PhoneTask): boolean {
  return task.info?.state === "planning" && task.info.plan !== null && !live(task);
}

/** The approval of the phone waits for the computer: its marker holds the time of this plan. */
export function approvalQueued(task: PhoneTask): boolean {
  const approved = task.info?.approved;
  return planReady(task) && typeof approved === "number" && approved === task.info?.plan?.modified;
}

function reportWaits(task: PhoneTask): boolean {
  const info = task.info;
  const needs = info?.header?.needs;
  if (!info?.report || (needs !== "decision" && needs !== "permission" && info.header?.state !== "needs-decision")) return false;
  return info.state !== "stopped" && !live(task) && !workLost(task);
}

function permissionWaits(task: PhoneTask): boolean {
  return reportWaits(task) && task.info?.header?.needs === "permission" && (task.info?.questions.length ?? 0) === 0;
}

function emptyDecisionWaits(task: PhoneTask): boolean {
  const needs = task.info?.header?.needs;
  return reportWaits(task) && needs !== "permission" && needs !== "merge" && (task.info?.questions.length ?? 0) === 0;
}

function awayRun(task: PhoneTask): boolean {
  const info = task.info;
  if (!info?.elsewhere || task.workers.length > 0) return false;
  if (info.state === "planning") return info.plan === null;
  return (info.state === "approved" || info.state === "working") && info.report === null;
}

function mergeWaits(task: PhoneTask): boolean {
  const info = task.info;
  if (!info || !info.branch?.exists || info.branch.merge) return false;
  if (!info.report && info.state !== "stopped") return false;
  return !planReady(task) && !reportWaits(task) && !live(task);
}

const reportUnverified = (task: PhoneTask) => Boolean(task.info?.report) && task.info?.header?.state === "working";

/** The run of a worker, from its name; a worker of an older script counts as in `workerRun` of main.ts. */
function workerRun(task: PhoneTask, worker: PhoneWorker): "plan" | "work" | undefined {
  if (!task.info) return undefined;
  const named = RUN_NAME.exec(worker.name ?? "")?.[2];
  if (named === "plan" || named === "work") return named;
  if (task.info.state === "planning") return "plan";
  const first = Math.min(...task.workers.map((other) => other.startedAt ?? Infinity));
  return (worker.startedAt ?? Infinity) > first ? "work" : "plan";
}

/** The newest worker of a task by its start, or null. */
function newestWorker(task: PhoneTask): PhoneWorker | null {
  return task.workers.reduce<PhoneWorker | null>((best, worker) => (!best || (worker.startedAt ?? -Infinity) > (best.startedAt ?? -Infinity) ? worker : best), null);
}

/** A run ended for good without its result, stopped at an error, or failed: `endedWithoutResult` of src/overview.ts. */
function endedWithoutResult(worker: PhoneWorker): boolean {
  if (worker.state === "failed") return true;
  if (worker.error && (worker.state === "done" || worker.state === "stopped")) return true;
  return worker.state === "done" && worker.result === false && worker.finished === true;
}

/**
 * The work run ended for good without its report, stopped at an error or failed: the rule `workLost`
 * of src/overview.ts, copied here because this file has no imports (tickets
 * a-work-run-that-ended-without-a-report, a-run-that-stopped-at-a-login-or-limit and
 * a-failed-plan-run-or-work-run-gives-a).
 */
function workLost(task: PhoneTask): boolean {
  const info = task.info;
  if (!info || (info.state !== "approved" && info.state !== "working")) return false;
  if (live(task)) return false;
  const newest = newestWorker(task);
  // An old report does not end the stop of a run that started after it.
  const modified = info.report?.modified;
  const older = modified != null && newest?.startedAt != null && newest.startedAt > modified;
  if (info.report && !older) return false;
  return !!newest && workerRun(task, newest) === "work" && endedWithoutResult(newest);
}

/** The plan run ended for good without its plan, failed, or stopped at an error: the rule `planLost` of src/overview.ts. */
function planLost(task: PhoneTask): boolean {
  const info = task.info;
  if (!info || info.state !== "planning" || info.plan) return false;
  if (live(task)) return false;
  const newest = newestWorker(task);
  return !!newest && workerRun(task, newest) === "plan" && endedWithoutResult(newest);
}

/** The error at which the lost run of a task stopped, or null. */
function lostError(task: PhoneTask): string | null {
  if (!planLost(task) && !workLost(task)) return null;
  return newestWorker(task)?.error ?? null;
}

/** `shortTime` of src/actions.ts: local `YYYY-MM-DD HH:MM`, copied because this file has no imports. */
function shortTime(millis: number): string {
  const date = new Date(millis);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * The Continue block of a task (ticket a-run-that-stopped-at-a-login-or-limit): a work run that ended
 * without its report, or a plan run that stopped at an error or failed (ticket
 * a-failed-plan-run-or-work-run-gives-a), as on the task card of the computer.
 */
export function phoneLost(task: PhoneTask, sent: ReadonlySet<string>): PhoneLost | null {
  const plan = planLost(task) && (lostError(task) !== null || newestWorker(task)?.state === "failed");
  if (!plan && !workLost(task)) return null;
  const newest = newestWorker(task);
  if (!newest) return null;
  const mark = `${task.name}:continue:${newest.id}`;
  const message = newest.error ?? newest.reason ?? "";
  const at = newest.reapedAt ? Date.parse(newest.reapedAt) : NaN;
  const died = !message && newest.state === "failed" && newest.reapedAt ? `The session died while it worked${Number.isNaN(at) ? "" : `, at ${shortTime(at)}`}.` : "";
  return { run: plan ? "plan" : "work", message, ...(died ? { died } : {}), mark, sent: sent.has(mark) };
}

function unverifiedStatus(missing: readonly string[]): string {
  if (missing.length === 0) return "the work run ran no command";
  return `${missing.length} chosen check${missing.length === 1 ? "" : "s"} did not run`;
}

/** The report waits for the merge of other tasks. */
const waitsForMerge = (task: PhoneTask) => Boolean(task.info?.report) && task.info?.header?.needs === "merge";

/** The worker whose turn ended without its result, or null: the rule `idleRun` of src/overview.ts. */
function idleWorker(task: PhoneTask): PhoneWorker | null {
  if (task.workers.some((worker) => (worker.state === "working" && !worker.idle) || worker.state === "blocked")) return null;
  return newestWorker({ ...task, workers: task.workers.filter((worker) => worker.state === "working" && worker.idle === true) });
}

/** The first working worker that waits on a background command: a hung one, one that still works, or one before its quiet time. */
const commandWait = (task: PhoneTask, kind: "stuck" | "quiet" | "waits") => task.workers.find((worker) => worker.state === "working" && worker[kind])?.[kind] ?? null;

/** The state of a task with a worker that works or waits at a prompt, in the order of `taskStatus` of main.ts. */
function liveState(task: PhoneTask, worker: PhoneWorker): PhoneState {
  const idle = idleWorker(task);
  if (idle) return idle.errorKind === "rate_limit" && task.info?.state !== "stopped" ? "limit" : "ended";
  if (commandWait(task, "stuck")) return "stuck";
  if (commandWait(task, "quiet")) return "quiet";
  if (worker.state === "blocked") return "prompt";
  return commandWait(task, "waits") ? "quiet" : "run";
}

/** The state of a branch that is not merged: only a done report without open work, or a stopped task, has a Merge. */
function branchState(task: PhoneTask, merging: PhoneMerging): PhoneState {
  if (merges(task.name, merging)) return "merge-runs";
  if (task.info?.state === "stopped") return "stopped";
  if (waitsForMerge(task)) return "merge-wait";
  if (reportUnverified(task)) return "unverified";
  const state = task.info?.header?.state ?? "done";
  if (state !== "done") return /fail|stop/.test(state) ? "failed" : "answered";
  return "merge";
}

/** The kind of a task, for its colour and its place, and the name of its state. `merging`: the tasks whose branches merge now. */
export function phoneStatus(task: PhoneTask, merging?: PhoneMerging): { kind: StatusKind; state: PhoneState } {
  if (approvalQueued(task)) return { kind: "done", state: "approval-waits" };
  if (planReady(task)) return { kind: "waits", state: "plan-ready" };
  if (reportWaits(task)) return { kind: "waits", state: permissionWaits(task) ? "permission" : emptyDecisionWaits(task) ? "no-question" : "question" };
  const worker = live(task);
  if (worker) return { kind: worker.state === "blocked" ? "waits" : "working", state: liveState(task, worker) };
  if (planLost(task) || workLost(task)) return { kind: "failed", state: newestWorker(task)?.errorKind === "rate_limit" ? "limit" : "ended" };
  if (mergeWaits(task)) return { kind: "waits", state: branchState(task, merging) };
  if (awayRun(task)) return { kind: "waits", state: "away" };
  const info = task.info;
  if (info?.state === "stopped") return { kind: "failed", state: "stopped" };
  if (!info?.report && task.workers.some((one) => one.state === "failed")) return { kind: "failed", state: "failed" };
  if (reportUnverified(task)) return { kind: "waits", state: "unverified" };
  if (info?.taken) return { kind: "done", state: "done" };
  const state = info?.header?.state ?? (info?.report ? "done" : info?.plan ? `plan ${info.state || "written"}` : (task.workers[0]?.state ?? ""));
  if (/fail|stop/.test(state)) return { kind: "failed", state: "failed" };
  if (waitsForMerge(task)) return { kind: "done", state: "merge-wait" };
  if (info?.report) return { kind: "done", state: state === "done" ? "done" : "answered" };
  return { kind: "done", state: info?.state === "planning" ? "plan-starts" : info?.state === "approved" || info?.state === "working" ? "work-starts" : "done" };
}

/** The wait of a task for the merge of others, with the task list of `mergeWaitOf` of main.ts. */
function mergeWaitFacts(task: PhoneTask, tasks: readonly PhoneTask[], tickets: readonly PhoneTicket[], tools: PhoneTools): { titles: string[]; wait: PhoneMergeWait["kind"] } {
  const others = new Map<string, PhoneWaitTask>();
  for (const ticket of tickets) {
    const name = ticket.task || ticket.id;
    // A done ticket without its task files here counts as merged.
    others.set(name, { name, title: ticket.title || name, exists: true, merged: ticket.status === "done", closed: ticket.status === "canceled" ? "canceled" : null, live: false, done: false, planning: false, waitsFor: [] });
  }
  for (const other of tasks) {
    const known = others.get(other.name);
    const own = other.info;
    const works = Boolean(live(other));
    const reportState = own?.report ? (own.header?.state ?? null) : null;
    const merged = tools.countsMerged({ branchMerge: own?.branch ? own.branch.merge : null, reportState, live: works });
    const failed = reportState === "failed" || (!own?.report && other.workers.some((worker) => worker.state === "failed"));
    const closed = own?.state === "stopped" ? "stopped" : failed ? "failed" : (known?.closed ?? null);
    others.set(other.name, {
      name: other.name,
      title: known?.title || own?.about || other.name,
      exists: true,
      merged,
      closed: merged ? null : closed,
      live: works,
      done: reportState === "done",
      planning: own?.state === "planning",
      waitsFor: own?.header?.needs === "merge" ? (own.waitsFor ?? []) : [],
    });
  }
  const wait = tools.mergeWait(task.name, task.info?.waitsFor ?? [], [...others.values()]);
  const named = wait.kind === "problem" ? wait.problems.map((problem) => problem.task) : wait.kind === "waits" ? wait.pending : [];
  // A task that does not exist has no title, only its id.
  return { titles: named.filter((one) => one.exists).map((one) => one.title), wait: wait.kind };
}

/**
 * The facts of the status line of a task (ticket the-phone-page-shows-the-same-status), as `taskNow` of
 * main.ts collects them for the card. A send from this phone wins over the state until the task changes.
 */
function phoneNow(
  task: PhoneTask,
  state: PhoneState,
  row: Pick<PhoneRow, "answer" | "plan" | "lost">,
  tasks: readonly PhoneTask[],
  tickets: readonly PhoneTicket[],
  tools: PhoneTools,
  check: PhoneTaskList["mergeCheck"],
  merging: PhoneMerging,
): PhoneFacts {
  if (row.plan?.state === "sent" || row.answer?.sent || row.lost?.sent) return { state: "reply-waits", at: "", reply: "answer", waits: "the computer" };
  const info = task.info;
  const newest = newestWorker(task);
  const clock = (time: number | null | undefined): string => (time ? tools.clock(time) : "");
  const report = clock(info?.report?.modified);
  const ended = clock(Date.parse(newest?.reapedAt ?? newest?.endedAt ?? ""));
  const base = info?.branch?.base ?? "";
  const worker = live(task);
  const run = worker ? (workerRun(task, worker) ?? null) : null;
  const working: PhoneFacts = { state: "run", run, since: worker?.startedAt ?? null };
  switch (state) {
    case "approval-waits":
      return info?.starting ? { state: "work-starts" } : { state, at: clock(info?.approvedAt), waits: "the computer", files: false, step: null };
    case "plan-ready": {
      if (info?.starting) return { state: "work-starts" };
      const decisions = info?.decisions ?? [];
      const files = info?.guarded ?? [];
      const guard = files.length > 0 ? { files, answered: decisions.length > 0 } : null;
      return { state, at: clock(info?.plan?.modified), approve: "Approve", hold: decisions.some((decision) => decision.hold), guard };
    }
    case "question":
      if (row.answer?.kind === "confirm") return { state: "check-result", at: report };
      return { state, at: report, count: (info?.questions ?? []).filter((question) => question.options.length > 0).length };
    case "stuck": {
      const wait = commandWait(task, state);
      return wait ? { state, name: tools.waitName(wait), bare: !wait.description?.trim(), since: wait.since } : working;
    }
    case "quiet": {
      const wait = commandWait(task, state) ?? commandWait(task, "waits");
      return wait ? { state, name: tools.waitName(wait), bare: !wait.description?.trim(), since: wait.started ?? wait.since, last: wait.last } : working;
    }
    case "run":
      return working;
    case "prompt":
      return { state, run };
    case "limit": {
      const stopped = idleWorker(task) ?? newest;
      return { state, run: stopped && workerRun(task, stopped) === "plan" ? "plan" : "work" };
    }
    case "ended": {
      const idle = idleWorker(task);
      if (idle) return { state, run: workerRun(task, idle) ?? null, button: "Continue" };
      if (workLost(task) && tools.isConnectionError(newest?.error, newest?.errorKind)) return { state: "connection", at: ended, next: null };
      if (!planLost(task)) return { state, run: "work", button: "Continue" };
      return { state, run: "plan", button: row.lost ? "Continue" : "Plan again" };
    }
    case "merge-wait":
      return { state, at: report, ...mergeWaitFacts(task, tasks, tickets, tools) };
    case "merge":
    case "done": {
      const merge: PhoneFacts = state === "merge" ? { state, at: report, base, step: "click" } : { state, at: report || ended };
      if (!info?.report || !info.checksOpen || info.taken) return merge;
      const picks = tools.pickState(info.picked, info.checked, info.report.modified);
      if (picks === "picking") return { state: "checks-pick" };
      // The Merge of a branch runs the picked checks.
      if (state === "merge" || picks === "passed") return merge;
      if (picks === "running") return { state: "checks-run", since: Date.parse(info.checked?.started ?? "") || null };
      return picks === "picked" ? { state: "checks-picked", button: true } : { state: "checks-failed", names: tools.failedChecks(info.checked) };
    }
    case "merge-runs": {
      const together = (typeof merging === "string" ? [] : (merging ?? [])).filter((name) => name !== task.name).map((name) => rowTitle(name, tickets) || name);
      return { state, base: base || "the main branch", since: null, check: check ? { command: check.command, since: Date.parse(check.started) || null } : null, together };
    }
    case "away":
      return { state, approve: null };
    case "unverified":
      return { state, reason: unverifiedStatus(info?.unverified ?? []) };
    case "stopped":
      return { state, at: ended, resume: task.workers.length > 0, merge: mergeWaits(task) ? base || "the main branch" : null };
    case "failed":
      return { state, at: report || ended, report: Boolean(info?.report) };
    case "permission":
    case "no-question":
      return { state, at: report };
    case "plan-starts":
    case "work-starts":
    case "answered":
      return { state };
    default:
      // `phoneStatus` gives no other state.
      return working;
  }
}

/** Where a task stands, for its two short lines. */
export function phonePhase(task: PhoneTask): PhonePhase {
  const info = task.info;
  if (!info) return "none";
  if (approvalQueued(task)) return "queued";
  if (planReady(task)) return "plan-ready";
  if (reportWaits(task)) return permissionWaits(task) ? "permission" : "question";
  const worker = live(task);
  if (worker) {
    if (worker.state === "blocked") return "prompt";
    return (workerRun(task, worker) ?? (info.state === "planning" ? "plan" : "work")) === "plan" ? "planning" : "working";
  }
  if (planLost(task)) return "failed";
  if (workLost(task)) return "failed";
  if (mergeWaits(task)) return "merge";
  if (info.state === "stopped") return "stopped";
  if (!info.report && task.workers.some((one) => one.state === "failed")) return "failed";
  if (info.header?.state === "failed") return "failed";
  if (reportUnverified(task)) return "unverified";
  if (info.report) return "done";
  if (awayRun(task)) return "elsewhere";
  if (info.state === "approved" || info.state === "working") return "starting";
  if (info.state === "planning") return "planning";
  return "none";
}

function taskTime(task: PhoneTask): number {
  return Math.max(task.info?.report?.modified ?? 0, task.info?.plan?.modified ?? 0, ...task.workers.map((worker) => worker.startedAt ?? 0));
}

const workerOrder = (worker: PhoneWorker) => (worker.state === "blocked" ? 0 : worker.state === "working" ? 1 : 2);

/** The tasks of a project: the workers and the files joined by name, what waits for the user first. */
export function phoneTasks(workers: readonly PhoneWorker[], infos: readonly PhoneTaskInfo[]): PhoneTask[] {
  const tasks = new Map<string, PhoneTask>();
  const task = (name: string): PhoneTask => {
    let found = tasks.get(name);
    if (!found) {
      found = { name, workers: [], info: null };
      tasks.set(name, found);
    }
    return found;
  };
  for (const worker of workers) {
    const name = worker.name ?? worker.id;
    task(RUN_NAME.exec(name)?.[1] ?? name).workers.push(worker);
  }
  for (const info of infos) task(info.name).info ??= info;
  const order = (one: PhoneTask) => ((planReady(one) && !approvalQueued(one)) || reportWaits(one) ? 0 : Math.min(2, ...one.workers.map(workerOrder)));
  return [...tasks.values()].sort((a, b) => order(a) - order(b) || taskTime(b) - taskTime(a));
}

/** The mark of the report of a task: an answer sent to it holds until the report changes. */
export function reportMark(task: Pick<PhoneTask, "name" | "info">): string {
  return `${task.name}:${task.info?.report?.modified ?? 0}`;
}

/**
 * The answer block of a task: the confirm of a check result, else its questions. Null while its
 * report does not wait, while a worker runs, and for a report that waits only for a permission.
 * `sent` holds the marks of the reports that the phone answered.
 */
export function phoneAnswer(task: PhoneTask, tools: Pick<PhoneTools, "confirmQuestion">, sent: ReadonlySet<string>): PhoneAnswer | null {
  const info = task.info;
  if (!info || !reportWaits(task) || permissionWaits(task)) return null;
  const mark = reportMark(task);
  const result = (info.checkResult ?? []).filter((line) => line.trim() !== "");
  const confirm = tools.confirmQuestion(result, info.questions);
  return {
    task: task.name,
    mark,
    kind: confirm ? "confirm" : "questions",
    questions: confirm ? [confirm] : info.questions,
    result: confirm ? result : [],
    sent: sent.has(mark),
  };
}

/**
 * The text that goes to the worker (user decision 4: any text, as the computer sends). A confirm: the
 * first option for an empty box, else the second option with the words, with the number of its question
 * as the computer sends it. Questions: the words as written when the box has words, else one
 * `Answer to question N: <option>` per question with options.
 * Null when nothing would go.
 */
export function phoneReply(answer: PhoneAnswer, choices: ReadonlyMap<number, string>, words: string, tools: Pick<PhoneTools, "replyText" | "confirmChoice">): string | null {
  const text = words.replace(/\s*[\r\n]+\s*/g, " ").trim();
  if (answer.kind === "confirm") {
    const question = answer.questions[0];
    return question ? tools.replyText([question], new Map([[question.number, tools.confirmChoice(question, text)]])) : null;
  }
  if (text !== "") return text;
  return tools.replyText(answer.questions, choices);
}

/** The mark of the plan of a task: a Reject sent for it holds until the plan changes. */
export function planMark(task: Pick<PhoneTask, "name" | "info">): string {
  return `${task.name}:plan:${task.info?.plan?.modified ?? 0}`;
}

/**
 * The plan block of a task: null unless its plan waits for Approve. `sent` holds the marks of the
 * plans that this phone sent back with Reject.
 */
export function phonePlan(task: PhoneTask, tools: Pick<PhoneTools, "defaultChoice">, sent: ReadonlySet<string>): PhonePlan | null {
  const info = task.info;
  if (!info || !planReady(task)) return null;
  const mark = planMark(task);
  const checks = info.checks ?? [];
  const first = tools.defaultChoice(checks);
  return {
    task: task.name,
    mark,
    time: info.plan?.modified ?? 0,
    summary: info.summary,
    tldr: info.tldr ?? [],
    decisions: info.decisions ?? [],
    checks: checks.map((check) => ({ ...check, checked: first.has(check.name) })),
    work: info.workChoice ?? null,
    state: approvalQueued(task) ? "approved" : sent.has(mark) ? "sent" : "ready",
  };
}

/**
 * The first choices of a plan block (ticket the-decisions-window-and-the-card-mark): the earlier answer
 * of a decision, else its first option. Own words that no option has stand in the box again.
 */
export function phoneFirstPicks(decisions: readonly PhoneDecision[]): { picks: Map<number, string>; own: Map<number, string> } {
  const picks = new Map<number, string>();
  const own = new Map<number, string>();
  for (const { number, options, answered } of decisions) {
    const first = options[answered?.option ?? 0];
    if (first) picks.set(number, first.choice);
    if (answered?.own && answered.option === null) own.set(number, answered.text);
  }
  return { picks, own };
}

/**
 * What Approve sends: per decision the user's own words when its box has words, else the tapped
 * option; the checked checks in the order of the list. Null when a decision has neither. Earlier own
 * words that are an option now go out with their text and mark; the host takes any other choice only in
 * the exact words of its option.
 */
export function phoneApproval(plan: PhonePlan, picks: ReadonlyMap<number, string>, own: ReadonlyMap<number, string>, checked: ReadonlySet<string>): PhoneApproval | null {
  const decisions: PhoneApproval["decisions"] = [];
  for (const decision of plan.decisions) {
    const words = (own.get(decision.number) ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();
    const pick = picks.get(decision.number);
    const before = decision.answered;
    if (words !== "") decisions.push({ number: decision.number, answer: words, own: true });
    else if (before?.own && before.option !== null && pick !== undefined && decision.options[before.option]?.choice === pick) decisions.push({ number: decision.number, answer: before.text, own: true });
    else if (pick !== undefined && decision.options.some((option) => option.choice === pick)) decisions.push({ number: decision.number, answer: pick, own: false });
    else return null;
  }
  return { time: plan.time, decisions, checks: plan.checks.filter((check) => checked.has(check.name)).map((check) => check.name) };
}

/**
 * The plan has no steps for this answer, so Approve sends it back to planning: the rule of
 * `needsPlanSteps` in main.ts for one decision. The first option is always ready.
 */
export function phoneNeedsSteps(decision: PhoneDecision, answer: string): boolean {
  if (!decision.options.some((option) => option.steps !== undefined)) return false;
  const plain = (text: string) => text.replace(/\s+/g, " ").trim().replace(/\.+$/, "").trimEnd();
  return !decision.options.some((option, at) => (at === 0 || option.steps) && plain(option.choice) === plain(answer));
}

/** The numbers of the decisions whose answer needs planning first. Own words win over the tapped option, as in `phoneApproval`. */
export function phoneReplan(plan: Pick<PhonePlan, "decisions">, picks: ReadonlyMap<number, string>, own: ReadonlyMap<number, string>): number[] {
  return plan.decisions
    .filter((decision) => {
      const answer = (own.get(decision.number) ?? "").trim() || picks.get(decision.number);
      return answer !== undefined && phoneNeedsSteps(decision, answer);
    })
    .map((decision) => decision.number);
}

/** The title of the ticket of a task, by `task` or by id; empty when unknown (`ticketTitle` of alerts.ts, copied here because this file has no imports). */
function rowTitle(name: string, tickets: readonly PhoneTicket[]): string {
  return tickets.find((ticket) => ticket.id === name || ticket.task === name)?.title?.trim() ?? "";
}

/** The title, the status line, the two short lines and the merge number of a task. `tasks`, `tickets` and `numbers` are those of its project. */
function taskRow(
  task: PhoneTask,
  tasks: readonly PhoneTask[],
  tickets: readonly PhoneTicket[],
  merging: PhoneMerging,
  tools: PhoneTools,
  sent: ReadonlySet<string>,
  numbers: PhoneProject["numbers"],
  check: PhoneTaskList["mergeCheck"],
): PhoneRow {
  const { kind, state } = phoneStatus(task, merging);
  const worker = live(task);
  const { about, now } = tools.taskTldr({
    phase: phonePhase(task),
    about: task.info?.about ?? "",
    summary: task.info?.summary ?? [],
    did: task.info?.did ?? "",
    question: reportWaits(task) ? (task.info?.questions[0]?.text ?? "") : "",
    run: worker ? (workerRun(task, worker) ?? (task.info?.state === "planning" ? "plan" : "work")) : undefined,
    hasPlan: Boolean(task.info?.plan),
  });
  const blocks = { answer: phoneAnswer(task, tools, sent), plan: phonePlan(task, tools, sent), lost: phoneLost(task, sent) };
  const line = tools.phoneLine(phoneNow(task, state, blocks, tasks, tickets, tools, check, merging), blocks.lost !== null);
  return { name: task.name, title: rowTitle(task.name, tickets), kind, line, about, now, ...blocks, place: numbers?.get(task.name) ?? null };
}

/** The count of the head of a project: what waits for the user, what works, or paused. */
function projectCount(tasks: readonly PhoneTask[], mine: readonly PhoneWorker[], list: PhoneTaskList | null, tools: PhoneTools): { text: string; kind: string } {
  return tools.groupCount({
    waits: tasks.filter((task) => (planReady(task) && !approvalQueued(task)) || reportWaits(task)).length,
    working: mine.filter((worker) => worker.state === "working").length,
    paused: list?.paused ?? false,
  });
}

/**
 * The plain data of each card, in the order of `projects`. Each project takes the workers of its own
 * computer; `many` is true when the page has more than one computer, and the label then names it.
 */
export function phoneCards(projects: readonly PhoneProject[], tools: PhoneTools, sent: ReadonlySet<string> = new Set(), many = false): PhoneCard[] {
  return projects.map(({ root, host, hostName, key, workers, list, error, numbers }) => {
    const mine = workers.filter((worker) => workerInProject(worker, root));
    const tasks = phoneTasks(mine, list?.tasks ?? []);
    const merging = mergingOf(list);
    const view = (task: PhoneTask): PhoneView => ({
      kind: phoneStatus(task, merging).kind,
      queued: approvalQueued(task),
      starting: tools.runStarting({
        state: task.info?.state ?? "",
        hasPlan: Boolean(task.info?.plan),
        hasReport: Boolean(task.info?.report),
        workerStates: task.workers.map((worker) => worker.state),
      }),
    });
    const row = (task: PhoneTask): PhoneRow => taskRow(task, tasks, list?.tickets ?? [], merging, tools, sent, numbers, list?.mergeCheck);
    return {
      root,
      host,
      key,
      name: folderName(root),
      label: phoneLabel(root, hostName, many),
      count: projectCount(tasks, mine, list, tools),
      loaded: list !== null,
      error,
      inWork: tools.listedTasks(tasks, view).map(row),
      done: tools.doneTasks(tasks, view, taskTime).map(row),
      tickets: list ? ticketsLine(list.tickets) : "Tickets",
    };
  });
}

/** The tickets line of a card: `Tickets · N scheduled · M in backlog`. */
export function ticketsLine(tickets: readonly Pick<PhoneTicket, "status">[]): string {
  const scheduled = tickets.filter((ticket) => ticket.status === "new").length;
  const backlog = tickets.filter((ticket) => ticket.status === "backlog").length;
  return `Tickets · ${scheduled} scheduled · ${backlog} in backlog`;
}

/** A ticket of the board with the task of an In progress ticket. */
export interface PhoneBoardTicket {
  ticket: PhoneTicket;
  /** The status, the two short lines and the answer block of its task; null without a task. */
  row: PhoneRow | null;
}

/** One column of the board of a project. */
export interface PhoneColumn {
  status: string;
  name: string;
  /** All tickets of the column. */
  count: number;
  open: boolean;
  /** The tickets to draw: Done and Canceled show their newest until Show all. */
  tickets: PhoneBoardTicket[];
  /** How many tickets Show all adds. */
  hidden: number;
}

/** The board of one project. */
export interface PhoneBoard {
  root: string;
  host: string;
  key: string;
  name: string;
  /** As `PhoneCard.label`. */
  label: string;
  count: { text: string; kind: string };
  loaded: boolean;
  error: string;
  columns: PhoneColumn[];
  /** All tickets of the project, for the part line of a card. */
  all: PhoneTicket[];
}

/** The task of a ticket: the task with the name `ticket.task`, else with the id of the ticket. */
export function ticketTask<T extends Pick<PhoneTask, "name">>(ticket: Pick<PhoneTicket, "id" | "task">, tasks: readonly T[]): T | null {
  const name = ticket.task || ticket.id;
  return tasks.find((task) => task.name === name) ?? null;
}

/** The place of an In progress ticket: what waits for the user first, then what works, then the newest. */
export function inProgressPlace(task: PhoneTask | null, ticket: Pick<PhoneTicket, "updated">, merging?: PhoneMerging): { rank: number; time: number } {
  if (!task) return { rank: 3, time: ticket.updated };
  const kind = phoneStatus(task, merging).kind;
  return { rank: kind === "waits" ? 0 : kind === "working" ? 1 : 2, time: taskTime(task) };
}

/**
 * The board of each project, in the order of `projects`: the seven columns with their tickets in the
 * board order. `open` lists the open columns; `showAll` the keys `<project key>\n<status>` of the columns
 * whose Show all the user tapped. `many` as in `phoneCards`.
 */
export function phoneBoards(
  projects: readonly PhoneProject[],
  tools: PhoneTools,
  open: readonly string[],
  showAll: ReadonlySet<string> = new Set(),
  sent: ReadonlySet<string> = new Set(),
  many = false,
): PhoneBoard[] {
  return projects.map(({ root, host, hostName, key, workers, list, error, numbers }) => {
    const mine = workers.filter((worker) => workerInProject(worker, root));
    const tasks = phoneTasks(mine, list?.tasks ?? []);
    const merging = mergingOf(list);
    const tickets = list?.tickets ?? [];
    const place = (ticket: PhoneTicket) => inProgressPlace(ticketTask(ticket, tasks), ticket, merging);
    // Planning: an In progress ticket whose plan run still writes the plan (ticket ticket-board-update-update-to-columns).
    // Waiting for answer: its task waits for a reply of the user, or its plan waits for Approve (tickets add-another-column-between-planning-and, put-a-ticket-whose-plan-waits-for).
    const view = (ticket: PhoneTicket): PhoneInProgressView => {
      const task = ticketTask(ticket, tasks);
      if (!task) return "in-progress";
      // An approval that waits for the project stands in Working, as on the computer.
      if (approvalQueued(task)) return "in-progress";
      const phase = phonePhase(task);
      if (phase === "question" || phase === "permission" || phase === "prompt" || phase === "plan-ready") return "waiting";
      // A working worker decides before the task state, which can be older (ticket when-i-approve-decision-ticket-jumps).
      const running = task.workers.find((worker) => worker.state === "working");
      if (running) return workerRun(task, running) === "plan" ? "planning" : "in-progress";
      return task.info?.state === "planning" ? "planning" : "in-progress";
    };
    const columns = tools.columns.map(({ status, name }): PhoneColumn => {
      const all = tools.columnTickets(tickets, status, view, status === "in-progress" || status === "planning" || status === "waiting" ? place : undefined);
      const { shown, hidden } = tools.columnCards(all, status, showAll.has(showAllKey(key, status)));
      return {
        status,
        name,
        count: all.length,
        open: open.includes(status),
        tickets: shown.map((ticket) => {
          const task = ticket.status === "in-progress" ? ticketTask(ticket, tasks) : null;
          return { ticket, row: task ? taskRow(task, tasks, tickets, merging, tools, sent, numbers, list?.mergeCheck) : null };
        }),
        hidden,
      };
    });
    return { root, host, key, name: folderName(root), label: phoneLabel(root, hostName, many), count: projectCount(tasks, mine, list, tools), loaded: list !== null, error, columns, all: tickets };
  });
}

/** The key of a column whose Show all the user tapped; `project` is a project key, a folder alone on the computer of the page. */
export function showAllKey(project: string, status: string): string {
  return `${normalKey(project)}\n${status}`;
}

/**
 * What a task row shows under its two lines (ticket the-phone-page-follows-the-new-mobile): a button
 * that opens the Plan or the Question screen, Cancel approval of a queued approval, or Continue. Null
 * for a row without them and after a send: the status line says it.
 */
export type PhoneRowAction =
  | { kind: "plan"; label: string }
  | { kind: "answer"; label: string }
  | { kind: "cancel"; label: string }
  | { kind: "continue"; label: "Continue" };

export function rowAction(row: Pick<PhoneRow, "answer" | "plan" | "lost">): PhoneRowAction | null {
  if (row.plan) {
    if (row.plan.state === "ready") return { kind: "plan", label: "Review plan" };
    return row.plan.state === "approved" ? { kind: "cancel", label: "Cancel approval" } : null;
  }
  if (row.answer) return row.answer.sent ? null : { kind: "answer", label: row.answer.kind === "confirm" ? "Confirm" : "Answer" };
  // A run that ended without its result or stopped at an error (ticket a-run-that-stopped-at-a-login-or-limit).
  return row.lost && !row.lost.sent ? { kind: "continue", label: "Continue" } : null;
}

/**
 * The tile of a task in the In work list of the Cards view (ticket phone-page-a-task-row-is-one-coloured):
 * its colour from the kind of the row, its status line, and the screen that a tap opens (a ready plan
 * or an unsent answer; null else).
 */
export interface PhoneTile {
  tone: "wait" | "work" | "fail" | "plain";
  line: PhoneLine;
  opens: { kind: "plan" | "answer"; mark: string } | null;
}

const TILE_TONES: Record<StatusKind, PhoneTile["tone"]> = { waits: "wait", working: "work", failed: "fail", done: "plain" };

export function rowTile(row: Pick<PhoneRow, "kind" | "line" | "answer" | "plan" | "lost">): PhoneTile {
  const tile = { tone: TILE_TONES[row.kind], line: row.line };
  if (row.plan) return { ...tile, opens: row.plan.state === "ready" ? { kind: "plan", mark: row.plan.mark } : null };
  return { ...tile, opens: row.answer && !row.answer.sent ? { kind: "answer", mark: row.answer.mark } : null };
}

/** Every task row of the cards or of the boards: the rows in work and done, or the row of each ticket. */
export function allRows(shown: readonly (PhoneCard | PhoneBoard)[]): PhoneRow[] {
  return shown.flatMap((one) =>
    "columns" in one ? one.columns.flatMap((column) => column.tickets.flatMap((item) => (item.row ? [item.row] : []))) : [...one.inWork, ...one.done],
  );
}

/** The row whose plan or answer has the mark of an open screen; null when it is gone. */
export function screenRow(rows: readonly PhoneRow[], mark: string): PhoneRow | null {
  return rows.find((row) => row.plan?.mark === mark || row.answer?.mark === mark) ?? null;
}

/** The row of the same task whose new plan waits for Approve, for the plan mark of an open screen; null without one. */
export function newPlanRow(rows: readonly PhoneRow[], mark: string): PhoneRow | null {
  return rows.find(({ plan }) => plan?.state === "ready" && plan.mark !== mark && mark.startsWith(`${plan.task}:plan:`)) ?? null;
}

/**
 * The projects of the New ticket screen (user decision 2): the shown roots, and the one that is picked
 * at first: the project of the last ticket when it still shows, else the first one, else null. `last`
 * and `key` give project keys; a folder alone by default.
 */
export function ticketProjects<T>(shown: readonly T[], last: string | null, key: (root: T) => string = (root) => pathKey(String(root))): { roots: T[]; picked: T | null } {
  const kept = last !== null ? shown.find((root) => normalKey(key(root)) === normalKey(last)) : undefined;
  return { roots: [...shown], picked: kept ?? shown[0] ?? null };
}

/**
 * The key buttons of the Terminal view (ticket i-need-a-terminal-access-on-mobile, user decision 5):
 * a phone keyboard has no Esc, Tab or arrows. Each name gives the bytes that the key sends.
 */
export const PHONE_KEYS = ["Enter", "Esc", "Tab", "Up", "Down", "Left", "Right", "Ctrl+C"] as const;
export type PhoneKey = (typeof PHONE_KEYS)[number];

const ARROWS: Record<string, string> = { Up: "A", Down: "B", Right: "C", Left: "D" };

/** The bytes of a key button. In application cursor mode an arrow is `ESC O x`, else `ESC [ x`. */
export function keyBytes(name: PhoneKey, appCursor: boolean): string {
  const arrow = ARROWS[name];
  if (arrow) return `\x1b${appCursor ? "O" : "["}${arrow}`;
  return { Enter: "\r", Esc: "\x1b", Tab: "\t", "Ctrl+C": "\x03" }[name as string] ?? "";
}

/**
 * The bytes of the text of the text box, as the computer pastes it: each line end as `\r`, and
 * wrapped in `ESC[200~` … `ESC[201~` when the program turned bracketed paste on.
 */
export function pasteBytes(text: string, bracketed: boolean): string {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n/g, "\r");
  return bracketed ? `\x1b[200~${lines}\x1b[201~` : lines;
}

/** The name of the Terminal of a project on the host: the same text as the window gives it. */
export function terminalLabel(root: string): string {
  return `project-terminal:${pathKey(root)}`;
}
