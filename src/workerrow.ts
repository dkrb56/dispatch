// The text after the state chip of a worker row in a task card. No imports, so a test can load
// this file without a browser (tests/workerrow.test.ts).

/** A token count in the short form of Claude Code: 950, 12.3k, 1M. */
export function tokenText(tokens: number): string {
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1000) return `${+(tokens / 1000).toFixed(1)}k`;
  return String(tokens);
}

/** The tokens of a run for one model, as the host sends them (ticket run-tokens). */
export interface RunModelUsage {
  model: string;
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

/** The total of one model: input, cache write, cache read and output. */
function totalOf(usage: RunModelUsage): number {
  return usage.input + usage.cacheWrite + usage.cacheRead + usage.output;
}

/**
 * The token part of a run row (ticket run-tokens): the sum of all four counts over all models of
 * the run, in the short form, then "tokens". A run without models (no transcript on this computer,
 * no line in the session file) gives the empty text, so the row shows no number.
 */
export function runTokensText(models: RunModelUsage[] | undefined): string {
  if (!models || models.length === 0) return "";
  return `${tokenText(models.reduce((sum, usage) => sum + totalOf(usage), 0))} tokens`;
}

/**
 * The model of a run in one word (ticket card-run-rows, user decision 1): the model with the largest
 * total of the run; for a name `claude-<family>-<rest>` the family word, another name as it is.
 * Empty without models. The full ids stand in the tooltip.
 */
export function runModelText(models: RunModelUsage[] | undefined): string {
  if (!models || models.length === 0) return "";
  const main = models.reduce((best, usage) => (totalOf(usage) > totalOf(best) ? usage : best));
  return /^claude-([^-]+)-/.exec(main.model)?.[1] ?? main.model;
}

/**
 * The token part of the second line of a run row (ticket card-run-rows), as "2.1M tokens". Empty
 * without models. The model of the run now stands first on the line (`runChoiceText`, ticket
 * i-need-more-prominent-placing-of), so this text names it no more.
 */
export function runCostText(models: RunModelUsage[] | undefined): string {
  return runTokensText(models);
}

/** A model and an effort, as the task line (`runModels`) or the options file of a run gives them; empty: no value. */
export interface RunChoice {
  model: string;
  effort: string;
}

/** Where a value of a run comes from, in the tooltip: the task line, the options file, or Claude Code. */
function choiceSource(own: string | undefined, project: string | undefined): string {
  if (own) return `${own} (this task)`;
  if (project) return `${project} (the lists above Workers)`;
  return "the default of Claude Code";
}

/**
 * The model and the effort of a run (ticket i-need-more-prominent-placing-of), as "opus · xhigh":
 * each value of the task line, else of the options file of the project, as the worker script takes
 * them; "default model" or "default effort" when both are empty.
 */
export function runChoiceText(own: RunChoice | null | undefined, project: RunChoice | null | undefined): string {
  const model = own?.model || project?.model || "default model";
  const effort = own?.effort || project?.effort || "default effort";
  return `${model} · ${effort}`;
}

/** The tooltip line of the model and the effort of a run: each value with where it comes from. */
export function runChoiceTitle(run: "plan" | "work", own: RunChoice | null | undefined, project: RunChoice | null | undefined): string {
  const name = run === "plan" ? "Plan run" : "Work run";
  return `${name}: model ${choiceSource(own?.model, project?.model)}, effort ${choiceSource(own?.effort, project?.effort)}`;
}

/**
 * The steps part of a run row (ticket cost-of-a-run-on-the-task-card): the steps of the run, the
 * steps that repeat an earlier command, and the context now, as "1,237 steps (697 repeated) ·
 * 137.5k context". Empty without steps (an older host sends none).
 */
export function runStepsText(steps: number | undefined, repeats: number | undefined, context: number | undefined): string {
  if (!steps) return "";
  const parts = [`${steps.toLocaleString("en-US")} ${steps === 1 ? "step" : "steps"} (${(repeats ?? 0).toLocaleString("en-US")} repeated)`];
  if (context) parts.push(`${tokenText(context)} context`);
  return parts.join(" · ");
}

/** The tooltip lines of a run row for its steps, repeats and context, with the exact numbers. Empty without steps. */
export function runStepsTitle(steps: number | undefined, repeats: number | undefined, context: number | undefined): string {
  if (!steps) return "";
  const exact = (count: number) => count.toLocaleString("en-US");
  return [
    `Steps: ${exact(steps)} replies in the conversation of this run, each counted once; its agents do not count.`,
    `Repeated: ${exact(repeats ?? 0)} steps ran a command that an earlier step of this run already ran.`,
    `Context now: ${exact(context ?? 0)} tokens in the last reply.`,
  ].join("\n");
}

/**
 * The tokens of one reply for the total of the Map: its context (input, cache write, cache read) plus
 * its output. A reply with an id counts once: `seen` holds the ids that came; a known id gives 0.
 * A reply without an id always counts.
 */
export function replyTokens(seen: Set<string>, id: string | undefined, context: number, output: number): number {
  if (id) {
    if (seen.has(id)) return 0;
    seen.add(id);
  }
  return context + output;
}

/** The tooltip lines of a run row for its tokens: one line per model with the exact numbers, then the rule. Empty without models. */
export function runTokensTitle(models: RunModelUsage[] | undefined): string {
  if (!models || models.length === 0) return "";
  const exact = (count: number) => count.toLocaleString("en-US");
  const lines = models.map(
    (usage) =>
      `${usage.model}: input ${exact(usage.input)}, cache write ${exact(usage.cacheWrite)}, cache read ${exact(usage.cacheRead)}, output ${exact(usage.output)}; total ${exact(totalOf(usage))}.`,
  );
  lines.push("The agents of this run count with it; a reply counts once, under the first run that has it.");
  lines.push("Each reply reads the whole conversation again, so the cache reads repeat. The Map shows the same total, the written tokens and the size of the last context.");
  return lines.join("\n");
}

/** The text for a number of agents, and for the ones that are active. No agents gives an empty text. */
export function agentsText(all: number, active: number): string {
  if (all === 0) return "";
  return `${all} ${all === 1 ? "agent" : "agents"}${active > 0 ? `, ${active} active` : ""}`;
}

/**
 * The parts of a worker row after its state chip, in their order: the cause of a wait, the time
 * (the duration, or the start time when the end is not known), the agents. Empty parts are left
 * out; the row joins the rest with " · ". The agents show only when the worker started one: a zero
 * read as "nothing works" next to a working worker. The tokens and the model of the run stand on
 * the second line of the row (runCostText, ticket card-run-rows).
 * The time goes through as it is, so the row can hand in the element that the ticker moves on.
 */
export function rowParts<T>(waitingFor: string | null, time: T | null, agents: number, active: number): (string | T)[] {
  const parts: (string | T | null)[] = [waitingFor, time, agentsText(agents, active)];
  return parts.filter((part): part is string | T => part !== null && part !== "");
}

/** The state chip of a run row: its text, its class and a tooltip line (empty for none). */
export interface RunChip {
  text: string;
  cls: string;
  title: string;
}

/** The tooltip line of a run whose idle session Dispatch ended after the run finished. */
const ENDED_TITLE =
  "The run finished and ended its turn; Dispatch ended its idle session later. The task, its files and its state did not change.";

/**
 * The state chip of a run row (ticket ended-session-label). A `stopped` session whose run left its
 * result (the plan or the report) and that the user did not stop shows "ended" with the neutral look:
 * Dispatch ended the idle session after the run finished (automatic end or End in Old sessions).
 * Every other case shows the state as it is, so a stop by the user and a session that ended before
 * its result stay `stopped`.
 */
export function runChip(state: string | null, finished: boolean, userStopped: boolean): RunChip {
  if (state === "stopped" && finished && !userStopped) return { text: "ended", cls: "ended", title: ENDED_TITLE };
  return { text: state ?? "unknown", cls: state ?? "", title: "" };
}

/**
 * Which runs of a task stay on its open card while "Details" is closed (ticket
 * the-open-task-card-shows-less-with-the, user decision 1): the newest run, and each run that works
 * or waits at a prompt. One answer per run, in the order of the list.
 */
export function shownRuns(runs: readonly { state: string | null; startedAt: number | null }[]): boolean[] {
  let newest = 0;
  runs.forEach((run, at) => {
    if ((run.startedAt ?? -Infinity) > (runs[newest].startedAt ?? -Infinity)) newest = at;
  });
  return runs.map((run, at) => at === newest || run.state === "working" || run.state === "blocked");
}

/** A step of a work run, as the host sends it (ticket under-work-run-i-want-to-see-bullets-of). */
export interface WorkStep {
  number: number;
  text: string;
  /** When the worker started the step, RFC 3339; null for a step that did not start. */
  startedAt: string | null;
}

/** A wait of a work run for a prompt of the user, as the host sends it, RFC 3339 (ticket title-step-timer-counts-the-wait-for-the). */
export interface WorkWait {
  from: string;
  to: string;
}

/** A line of the step list of a task card. */
export interface StepRow {
  number: number;
  text: string;
  state: "done" | "current" | "waiting";
  /** The start in milliseconds; null for a step that did not start. */
  since: number | null;
  /** How long a finished step took, without the waits; null when that is not known. */
  ms: number | null;
  /** How long the run waited for the user inside the step, in milliseconds. */
  waitMs: number;
}

/**
 * The lines of the step list. A step ends where the next started step begins, in the order of time.
 * The step that started last is the current one while the run goes on; after the run it ends with
 * the report, else with the end of the worker, else it has no duration. A step without a start stays
 * without a time, also when a later step has one; it counts as done when a step after it in the plan
 * started, because the worker did not announce every step (ticket title-task-card-shows-working-after-the).
 * A wait of the run for the user (from the end of a turn to the next prompt) inside a step is its
 * `waitMs` and does not count in its `ms`; the current step counts the waits up to now (ticket
 * title-step-timer-counts-the-wait-for-the). A bad or empty wait counts for nothing.
 */
export function stepRows(
  steps: WorkStep[],
  running: boolean,
  reportAt: number | null,
  endedAt: string | null,
  waits: WorkWait[] = [],
): StepRow[] {
  const spans = waits
    .map((wait) => ({ from: Date.parse(wait.from), to: Date.parse(wait.to) }))
    .filter((wait) => !Number.isNaN(wait.from) && !Number.isNaN(wait.to) && wait.to > wait.from)
    .sort((a, b) => a.from - b.from);
  const merged: { from: number; to: number }[] = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
    else merged.push({ ...span });
  }
  const waitIn = (from: number, to: number) =>
    merged.reduce((sum, wait) => sum + Math.max(0, Math.min(to, wait.to) - Math.max(from, wait.from)), 0);
  const rows: StepRow[] = steps.map((step) => ({ number: step.number, text: step.text, state: "waiting", since: null, ms: null, waitMs: 0 }));
  const started = steps
    .map((step, at) => ({ at, time: Date.parse(step.startedAt ?? "") }))
    .filter((step) => !Number.isNaN(step.time))
    .sort((a, b) => a.time - b.time || a.at - b.at);
  const end = Date.parse(endedAt ?? "");
  started.forEach(({ at, time }, place) => {
    const next = started[place + 1];
    const last = reportAt !== null && reportAt >= time ? reportAt : end >= time ? end : null;
    const until = next ? next.time : last;
    rows[at].since = time;
    rows[at].state = !next && running ? "current" : "done";
    rows[at].waitMs = waitIn(time, rows[at].state === "current" || until === null ? Infinity : until);
    rows[at].ms = rows[at].state === "done" && until !== null ? until - time - rows[at].waitMs : null;
  });
  const lastStarted = Math.max(-1, ...started.map(({ at }) => at));
  rows.forEach((row, at) => {
    if (row.since === null && at < lastStarted) row.state = "done";
  });
  return rows;
}

/**
 * The tooltip of a file row of a task card (ticket task-plan-row-chip). The plan row has no state
 * chip, so that it does not look like a run; the state of the task script stands here, on a
 * second line, and in the header of the card. Without a state the tooltip only says what a click does.
 */
export function fileRowTitle(label: string, path: string, state: string | null): string {
  const open = `Open ${path}`;
  if (!state) return open;
  return `${open}\nThe ${label.toLowerCase()} file. The task script says: ${state}`;
}

/**
 * The state chip of the report row (ticket report-answered-chip). A report that waits for the user
 * (needs a decision or a permission) and that the user answered in Dispatch shows "answered" with
 * the neutral look, until the worker writes its new report: a new report has a new time, so the
 * answer no longer matches it and the row shows its state again. `live` says that a worker of the
 * task runs; without it the tooltip says that the worker ended without a new report. Without a
 * state the row has no chip. `newerRun` says that a run of the task that started after the report
 * works now (ticket the-report-row-shows-an-old-needs): the old waiting state then shows as
 * "answered" too, also when no answer record matches (phone, chat, host, a report file that a
 * branch switch rewrote).
 */
export function reportChip(state: string | null, needs: string | null, answered: boolean, live: boolean, newerRun: boolean): RunChip | null {
  const waits = needs === "decision" || needs === "permission" || state === "needs-decision";
  if (answered && waits) {
    const title = live
      ? "You answered this report in Dispatch. The answer went to the worker; this row shows the new report when the worker writes it."
      : "You answered this report in Dispatch. The worker ended without a new report; the run row shows how the run ended.";
    return { text: "answered", cls: "answered", title };
  }
  if (newerRun && waits) {
    const title = "A new run of the worker works since this report. This row shows the new report when the worker writes it.";
    return { text: "answered", cls: "answered", title };
  }
  if (!state) return null;
  return { text: state, cls: state, title: "" };
}
