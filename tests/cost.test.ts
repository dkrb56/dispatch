// Tests of the cost of a task and of a week (src/cost.ts, ticket cost-of-a-task-in-its-report-and-per):
// the task line under the report, the week of a task, and the week totals of a project, each the sum
// of the tasks of its week. The anchors check that src/main.ts draws them.
// Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cardTokens, costText, costTitle, EARLIER_WEEKS, outcomesTitle, outcomeWeeks, type RunCost, taskCost, weekOf, weekText, weeksTitle, weekTotals } from "../src/cost.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = read("../src/main.ts");
const CSS = read("../src/styles.css");

/** A run with the given counts that ended at a local time. */
function run(kind: string, steps: number, repeats: number, peak: number, tokens: number, ended: Date | null): RunCost {
  return { run: kind, session: `s-${kind}-${steps}`, steps, repeats, peak, tokens, models: ["claude-opus-5-5"], ended: ended ? ended.toISOString() : null };
}

/** A local time: the month counts from 1. */
function at(year: number, month: number, day: number, hour = 12, minute = 0): Date {
  return new Date(year, month - 1, day, hour, minute);
}

test("a finished card shows the tokens of the runs of its task", () => {
  const runs = [run("plan", 80, 20, 60_200, 2_300_000, null), run("work", 10, 2, 90_000, 1_600_000, null)];
  const tokens = cardTokens(runs);
  assert.equal(tokens?.text, "3.9M tokens");
  assert.equal(tokens?.title, costTitle(runs));
  assert.equal(tokens?.title.split("\n").length, 2);
  assert.equal(cardTokens(undefined), null);
  assert.equal(cardTokens([]), null);
  assert.equal(MAIN.match(/cardTokens\(ticketCost/g)?.length, 1);
  assert.match(MAIN, /"ticket-tokens"/);
});

test("the task line sums the runs and keeps the largest context", () => {
  const runs = [run("plan", 80, 20, 60_200, 2_300_000, at(2026, 12, 7, 9)), run("work", 1160, 677, 160_200, 10_000_000, at(2026, 12, 7, 11))];
  const total = taskCost(runs);
  assert.deepEqual(total, { runs: 2, steps: 1240, repeats: 697, peak: 160_200, tokens: 12_300_000, ended: at(2026, 12, 7, 11).getTime() });
  assert.equal(costText(total!), "Cost: 2 runs · 1,240 steps (697 repeated) · largest context 160.2k · 12.3M tokens");
  assert.equal(costText(taskCost([run("plan", 1, 0, 950, 1000, null)])!), "Cost: 1 run · 1 step (0 repeated) · largest context 950 · 1k tokens");
  // No cost file, or an older host: no line.
  assert.equal(taskCost(undefined), null);
  assert.equal(taskCost([]), null);
  // The tooltip has one line per run with the exact numbers.
  const title = costTitle(runs).split("\n");
  assert.equal(title.length, 2);
  assert.equal(title[0], "Plan run: 80 steps (20 repeated) · largest context 60,200 · 2,300,000 tokens · opus · ended 7 Dec 09:00");
  assert.match(title[1], /^Work run: 1,160 steps \(677 repeated\)/);
});

test("the end of a task is its newest run, compared as a time", () => {
  const runs = [run("work", 5, 0, 10, 10, at(2026, 12, 9, 8)), run("plan", 3, 0, 10, 10, at(2026, 12, 2, 8)), run("work", 1, 0, 10, 10, null)];
  assert.equal(taskCost(runs)!.ended, at(2026, 12, 9, 8).getTime());
  // A broken time counts as none.
  assert.equal(taskCost([{ ...run("plan", 1, 0, 1, 1, null), ended: "not a time" }])!.ended, null);
});

test("the week of a task starts on the local Monday at 00:00", () => {
  const monday = at(2026, 12, 7, 0, 0).getTime();
  assert.equal(weekOf(at(2026, 12, 7, 0, 0).getTime()), monday);
  assert.equal(weekOf(at(2026, 12, 9, 15, 30).getTime()), monday);
  assert.equal(weekOf(at(2026, 12, 13, 23, 59).getTime()), monday);
  // Sunday ends a week; the next Monday starts the next one.
  assert.equal(weekOf(at(2026, 12, 6, 23, 59).getTime()), at(2026, 11, 30, 0, 0).getTime());
  assert.equal(weekOf(at(2026, 12, 14, 0, 0).getTime()), at(2026, 12, 14, 0, 0).getTime());
});

test("each week total equals the sum of its tasks", () => {
  const tasks = [
    { cost: [run("plan", 10, 2, 50_000, 1_000_000, at(2026, 12, 7, 9)), run("work", 100, 30, 120_000, 5_000_000, at(2026, 12, 8, 10))] },
    // The plan run ended in the week before; the task counts in the week of its last run.
    { cost: [run("plan", 20, 4, 40_000, 2_000_000, at(2026, 12, 4, 9)), run("work", 300, 90, 160_000, 9_000_000, at(2026, 12, 9, 10))] },
    { cost: [run("plan", 7, 1, 30_000, 700_000, at(2026, 12, 2, 9))] },
    { cost: [run("plan", 9, 0, 20_000, 900_000, at(2026, 11, 30, 0, 1))] },
    // No cost, and no time: in no week.
    {},
    { cost: [run("plan", 1000, 900, 900_000, 90_000_000, null)] },
  ];
  const weeks = weekTotals(tasks);
  assert.deepEqual(weeks.map((week) => week.week), [at(2026, 12, 7, 0, 0).getTime(), at(2026, 11, 30, 0, 0).getTime()]);
  for (const week of weeks) {
    const own = tasks.map((task) => taskCost(task.cost)).filter((total) => total && total.ended !== null && weekOf(total.ended) === week.week);
    assert.equal(week.tasks, own.length);
    for (const field of ["runs", "steps", "repeats", "tokens"] as const) {
      assert.equal(week[field], own.reduce((sum, total) => sum + total![field], 0), field);
    }
    assert.equal(week.peak, Math.max(...own.map((total) => total!.peak)));
  }
  assert.deepEqual(weeks[0], { week: at(2026, 12, 7, 0, 0).getTime(), tasks: 2, runs: 4, steps: 430, repeats: 126, peak: 160_000, tokens: 17_000_000 });
  assert.deepEqual(weeks[1], { week: at(2026, 11, 30, 0, 0).getTime(), tasks: 2, runs: 2, steps: 16, repeats: 1, peak: 30_000, tokens: 1_600_000 });
  assert.deepEqual(weekTotals([{}, { cost: [] }]), []);
});

test("the week line shows this week, the tooltip the earlier weeks", () => {
  const now = at(2026, 12, 10, 14).getTime();
  const tasks = [{ cost: [run("work", 1240, 697, 160_200, 12_300_000, at(2026, 12, 8))] }];
  for (let back = 1; back <= 10; back += 1) {
    tasks.push({ cost: [run("work", back, 0, 1000, 1000, new Date(at(2026, 12, 8).getTime() - back * 7 * 86_400_000))] });
  }
  const weeks = weekTotals(tasks);
  assert.equal(weekText(weeks, now), "This week: 1 task · 1,240 steps (697 repeated) · largest context 160.2k · 12.3M tokens");
  const title = weeksTitle(weeks, now).split("\n");
  assert.equal(title[0], "A task counts in the week in which its last run ended.");
  // The last 8 earlier weeks, newest first (user decision 4).
  assert.equal(title.length, 1 + EARLIER_WEEKS);
  assert.equal(title[1], "Week of 30 Nov: 1 task · 1 step (0 repeated) · largest context 1k · 1k tokens");
  assert.match(title[8], /^Week of 12 Oct: 1 task · 8 steps/);
  // A week without a task of its own still shows the line and the earlier weeks.
  const later = at(2026, 12, 15, 9).getTime();
  assert.equal(weekText(weeks, later), "This week: no task with a cost yet");
  assert.match(weeksTitle(weeks, later).split("\n")[1], /^Week of 7 Dec: 1 task · 1,240 steps/);
  assert.equal(weeksTitle([], now), "A task counts in the week in which its last run ended.\nNo earlier week with a task.");
});

test("the task card shows the cost under the report, the Overview card the week line", () => {
  assert.match(MAIN, /cost\?: RunCost\[\];/);
  // The cost row comes under the commands row, both under the line "Details" (ticket the-open-task-card-shows-less-with-the).
  assert.match(MAIN, /body\.append\(report\);\n\s+const commands = commandsRow\(key, task, info\);\n\s+if \(commands\) details\.push\(commands\);\n\s+\/\/ The cost of the task \(ticket cost-of-a-task-in-its-report-and-per\)[^\n]*\n[^\n]*\n\s+const cost = taskCost\(info\.cost\);\n\s+if \(cost\) details\.push\(costRow\(info\.cost \?\? \[\], cost\)\);/);
  assert.match(MAIN, /row\.textContent = costText\(cost\);\n\s+row\.title = costTitle\(runs\);/);
  // The week line follows the tickets line, and only when a task has a cost.
  assert.match(MAIN, /\.\.\.part\("Tickets", \[ticketsLine\(card\.host, card\.root, record\.tickets\)\], "No tickets"\),\n\s+\.\.\.weekLine\(record\.infos\),/);
  assert.match(MAIN, /const weeks = weekTotals\(infos\);\n\s+if \(weeks\.length === 0\) return \[\];/);
  assert.match(MAIN, /line\.title = weeksTitle\(weeks, now\);/);
  assert.match(CSS, /\.task \.task-cost,\n\.overview-week \{/);
});

test("the outcomes of done tickets go into the week of their last change, newest first, earlier weeks in the tooltip", () => {
  const item = (outcome: string, when: Date) => ({ outcome, at: when.getTime() });
  // Monday 7 Dec 2026 starts a week; Sunday 13 Dec is in it; Sunday 6 Dec is in the week before.
  const items = [
    item("A user reads the map at night.", at(2026, 12, 7, 0, 1)),
    item("A user exports the list.", at(2026, 12, 13, 23, 59)),
    item("A user sees the right hour.", at(2026, 12, 6, 23, 59)),
    item("A user prints the board.", at(2026, 11, 25)),
  ];
  const weeks = outcomeWeeks(items);
  assert.deepEqual(
    weeks.map((week) => [week.week, week.items.map((one) => one.outcome)]),
    [
      [at(2026, 12, 7, 0).getTime(), ["A user exports the list.", "A user reads the map at night."]],
      [at(2026, 11, 30, 0).getTime(), ["A user sees the right hour."]],
      [at(2026, 11, 23, 0).getTime(), ["A user prints the board."]],
    ],
  );
  assert.deepEqual(outcomeWeeks([]), []);
  const title = outcomesTitle(weeks, at(2026, 12, 10).getTime()).split("\n");
  assert.match(title[0], /^What a user of the product can do/);
  assert.deepEqual(title.slice(1), ["Week of 30 Nov:", "- A user sees the right hour.", "Week of 23 Nov:", "- A user prints the board."]);
  // The tooltip has no line of this week, and at most 8 earlier weeks.
  assert.match(outcomesTitle(weeks.slice(0, 1), at(2026, 12, 10).getTime()), /\nNo earlier week with an outcome\.$/);
  const many = outcomeWeeks(Array.from({ length: 12 }, (_, week) => item(`Outcome ${week}`, at(2026, 12, 9 - 7 * week))));
  assert.equal(outcomesTitle(many, at(2026, 12, 10).getTime()).split("\n").filter((line) => line.startsWith("Week of")).length, EARLIER_WEEKS);
  // The Overview card draws the part after the week line.
  assert.match(MAIN, /\.\.\.weekLine\(record\.infos\),\n\s+\.\.\.outcomeLines\(record\.tickets\),/);
  assert.match(MAIN, /heading\.title = outcomesTitle\(weeks, now\);/);
});
