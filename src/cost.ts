// The cost of a task and of a week (ticket cost-of-a-task-in-its-report-and-per): the task total of
// the runs in `<ticket>.cost`, the line under the report of the task card, the week of a task, and
// the totals per week of a project for its Overview card, the token text of a finished ticket card. No DOM; a test loads this file with Node
// (tests/cost.test.ts). `src/main.ts` draws what these functions give.
import { tokenText } from "./workerrow.ts";

/** One run of a task as the host keeps it in `<ticket>.cost`. */
export interface RunCost {
  run: string;
  session: string;
  steps: number;
  repeats: number;
  /** The largest context of a main reply of the run. */
  peak: number;
  /** Input, cache write, cache read and output tokens of all models, agents included. */
  tokens: number;
  models: string[];
  /** The time of the newest main reply, RFC 3339; null for a run without a time. */
  ended: string | null;
}

/** The total of the runs of a task, or of the tasks of a week. */
export interface CostTotal {
  runs: number;
  steps: number;
  repeats: number;
  /** The largest context of all runs. */
  peak: number;
  tokens: number;
}

/** The total of a task, with the end of its newest run in milliseconds (null without a time). */
export interface TaskCost extends CostTotal {
  ended: number | null;
}

/** The total of the tasks of one week: its start (local Monday 00:00) and the count of its tasks. */
export interface WeekTotal extends CostTotal {
  week: number;
  tasks: number;
}

/** How many earlier weeks the tooltip of the week line shows (user decision 4). */
export const EARLIER_WEEKS = 8;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A count with thousands separators: 1,240. */
function count(value: number): string {
  return value.toLocaleString("en-US");
}

/** A count and its noun, singular for one: "1 run", "2 runs". */
function counted(value: number, noun: string): string {
  return `${count(value)} ${noun}${value === 1 ? "" : "s"}`;
}

/** The time of an RFC 3339 text in milliseconds, or null for a missing or broken time. */
function timeOf(text: string | null | undefined): number | null {
  if (!text) return null;
  const time = Date.parse(text);
  return Number.isFinite(time) ? time : null;
}

/** The task total of its runs: the sums, the largest context, the newest end. Null without a run. */
export function taskCost(runs: readonly RunCost[] | undefined): TaskCost | null {
  if (!runs || runs.length === 0) return null;
  let ended: number | null = null;
  for (const run of runs) {
    const time = timeOf(run.ended);
    if (time !== null && (ended === null || time > ended)) ended = time;
  }
  return {
    runs: runs.length,
    steps: runs.reduce((sum, run) => sum + run.steps, 0),
    repeats: runs.reduce((sum, run) => sum + run.repeats, 0),
    peak: runs.reduce((max, run) => Math.max(max, run.peak), 0),
    tokens: runs.reduce((sum, run) => sum + run.tokens, 0),
    ended,
  };
}

/** The parts of a total after its first part: steps with repeats, the largest context, the tokens. */
function totalParts(total: CostTotal): string[] {
  return [`${counted(total.steps, "step")} (${count(total.repeats)} repeated)`, `largest context ${tokenText(total.peak)}`, `${tokenText(total.tokens)} tokens`];
}

/** The line under the report: "Cost: 2 runs · 1,240 steps (697 repeated) · largest context 160.2k · 12.3M tokens". */
export function costText(total: CostTotal): string {
  return `Cost: ${[counted(total.runs, "run"), ...totalParts(total)].join(" · ")}`;
}

/** A local time as "7 Dec 10:30". */
function stamp(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The model of a run in one word: the family of `claude-<family>-<rest>`, another name as it is. */
function modelWord(model: string): string {
  return /^claude-([^-]+)-/.exec(model)?.[1] ?? model;
}

/** The tooltip of the cost line: one line per run with its exact numbers and its end. */
export function costTitle(runs: readonly RunCost[]): string {
  return runs
    .map((run) => {
      const parts = [`${run.run === "plan" ? "Plan run" : run.run === "work" ? "Work run" : run.run}: ${counted(run.steps, "step")} (${count(run.repeats)} repeated)`, `largest context ${count(run.peak)}`, `${count(run.tokens)} tokens`];
      if (run.models.length > 0) parts.push(run.models.map(modelWord).join(", "));
      const ended = timeOf(run.ended);
      if (ended !== null) parts.push(`ended ${stamp(ended)}`);
      return parts.join(" · ");
    })
    .join("\n");
}

/** The token text of a finished ticket card: "3.9M tokens" with the tooltip of the cost line; null without runs. */
export function cardTokens(runs: readonly RunCost[] | undefined): { text: string; title: string } | null {
  const total = taskCost(runs);
  if (!total || !runs) return null;
  return { text: `${tokenText(total.tokens)} tokens`, title: costTitle(runs) };
}

/** The start of the week of a time: the local Monday 00:00, in milliseconds. */
export function weekOf(time: number): number {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date.getTime();
}

/**
 * The totals per week of the tasks of a project, newest week first (user decision 2): a task counts
 * once, in the week of the end of its newest run; a task without a cost or without a time counts in
 * no week. Each total is the sum of the task totals of its week.
 */
export function weekTotals(tasks: readonly { cost?: readonly RunCost[] }[]): WeekTotal[] {
  const weeks = new Map<number, WeekTotal>();
  for (const task of tasks) {
    const total = taskCost(task.cost);
    if (!total || total.ended === null) continue;
    const week = weekOf(total.ended);
    const sum = weeks.get(week) ?? { week, tasks: 0, runs: 0, steps: 0, repeats: 0, peak: 0, tokens: 0 };
    sum.tasks += 1;
    sum.runs += total.runs;
    sum.steps += total.steps;
    sum.repeats += total.repeats;
    sum.peak = Math.max(sum.peak, total.peak);
    sum.tokens += total.tokens;
    weeks.set(week, sum);
  }
  return [...weeks.values()].sort((a, b) => b.week - a.week);
}

/** A week total after its name: "3 tasks · 2,100 steps (800 repeated) · largest context 160.2k · 40.1M tokens". */
function weekParts(total: WeekTotal): string {
  return [counted(total.tasks, "task"), ...totalParts(total)].join(" · ");
}

/** The name of a week: "Week of 30 Nov". */
function weekName(week: number): string {
  const date = new Date(week);
  return `Week of ${date.getDate()} ${MONTHS[date.getMonth()]}`;
}

/** The week line of an Overview card: the total of the week of `now`, or a note when it has no task yet. */
export function weekText(weeks: readonly WeekTotal[], now: number): string {
  const current = weeks.find((total) => total.week === weekOf(now));
  return current ? `This week: ${weekParts(current)}` : "This week: no task with a cost yet";
}

/** The outcomes of one week (ticket ticket-line-for-what-the-user-of-the): the week start and its items, newest first. */
export interface OutcomeWeek<T extends { at: number }> {
  week: number;
  items: T[];
}

/** The outcomes of done tickets grouped by the week of `at`: newest week first, newest item first in each week. */
export function outcomeWeeks<T extends { at: number }>(items: readonly T[]): OutcomeWeek<T>[] {
  const weeks = new Map<number, T[]>();
  for (const item of items) {
    const week = weekOf(item.at);
    weeks.set(week, [...(weeks.get(week) ?? []), item]);
  }
  return [...weeks.entries()]
    .map(([week, list]) => ({ week, items: list.sort((a, b) => b.at - a.at) }))
    .sort((a, b) => b.week - a.week);
}

/** The tooltip of the outcome heading: the earlier weeks before the week of `now`, at most 8, one line per outcome. */
export function outcomesTitle(weeks: readonly OutcomeWeek<{ at: number; outcome: string }>[], now: number): string {
  const earlier = weeks.filter((week) => week.week < weekOf(now)).slice(0, EARLIER_WEEKS);
  const head = "What a user of the product can do after the done tickets; a ticket counts in the week of its last change.";
  if (earlier.length === 0) return `${head}\nNo earlier week with an outcome.`;
  return [head, ...earlier.flatMap((week) => [`${weekName(week.week)}:`, ...week.items.map((item) => `- ${item.outcome}`)])].join("\n");
}

/** The tooltip of the week line: the earlier weeks before the week of `now`, newest first, at most 8. */
export function weeksTitle(weeks: readonly WeekTotal[], now: number): string {
  const earlier = weeks.filter((total) => total.week < weekOf(now)).slice(0, EARLIER_WEEKS);
  const head = "A task counts in the week in which its last run ended.";
  if (earlier.length === 0) return `${head}\nNo earlier week with a task.`;
  return [head, ...earlier.map((total) => `${weekName(total.week)}: ${weekParts(total)}`)].join("\n");
}
