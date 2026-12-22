// Tests of the rules of the window Archive (src/archive.ts, ticket the-archive-list-in-the-window):
// the name and the order of the months, the months that the page asks the host for, the button
// rule, the split of the proof files with their short names, and the reply of an older request.
// The page checks read index.html and src/main.ts as text. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ARCHIVE_AGE_DEFAULT, ARCHIVE_AGE_MAX, archiveAge, archiveButton, archiveCount, DAILY_CALL_EVERY_MS, dailyCallNow, dailyMoved, lastRunLine, monthName, monthOf, monthOrder, monthsToAsk, pictureGroups, proofName, requestTurns, splitProof, TASKS_GROUP_NAME } from "../src/archive.ts";

test("the name of a month is its English name and the year", () => {
  assert.equal(monthName("2026-11"), "November 2026");
  assert.equal(monthName("2026-01"), "January 2026");
  assert.equal(monthName("1970-12"), "December 1970");
  // A text of another form stays as it is.
  for (const other of ["2026-13", "2026-00", "2026-1", "tasks", ""]) assert.equal(monthName(other), other);
});

test("the month of an opening time is the month of the host, in UTC", () => {
  assert.equal(monthOf(Date.UTC(2026, 10, 3, 10)), "2026-11");
  assert.equal(monthOf(Date.UTC(2026, 9, 31, 23, 59, 59)), "2026-10");
  assert.equal(monthOf(Date.UTC(2026, 10, 1)), "2026-11");
  assert.equal(monthOf(0), "1970-01");
  assert.equal(monthOf(Number.NaN), "1970-01");
});

test("the months stand newest first", () => {
  const months = [
    { month: "2026-10", count: 2 },
    { month: "2025-12", count: 1 },
    { month: "2026-11", count: 3 },
  ];
  assert.deepEqual(monthOrder(months).map((one) => one.month), ["2026-11", "2026-10", "2025-12"]);
  // The list of the caller stays as it is.
  assert.equal(months[0].month, "2026-10");
  assert.deepEqual(monthOrder([]), []);
});

test("the page asks the host only for an open month that is not loaded", () => {
  const months = [
    { month: "2026-11", count: 3 },
    { month: "2026-10", count: 2 },
    { month: "2026-09", count: 1 },
  ];
  // At the start each month is closed: no call.
  assert.deepEqual(monthsToAsk(months, new Set(), new Set()), []);
  // The user opens one month: one call, for that month.
  assert.deepEqual(monthsToAsk(months, new Set(["2026-10"]), new Set()), ["2026-10"]);
  // A loaded month costs no second call, open or closed.
  assert.deepEqual(monthsToAsk(months, new Set(["2026-10", "2026-11"]), new Set(["2026-10"])), ["2026-11"]);
  assert.deepEqual(monthsToAsk(months, new Set(["2026-10"]), new Set(["2026-10", "2026-09"])), []);
  // A month that left the list is not asked for.
  assert.deepEqual(monthsToAsk(months, new Set(["2026-08"]), new Set()), []);
});

test("a board shows the button only when the host sends the field as true", () => {
  assert.equal(archiveButton({ archive: true }), true);
  assert.equal(archiveButton({ archive: false }), false);
  // A host of an older version sends no field.
  assert.equal(archiveButton({}), false);
  assert.equal(archiveButton(undefined), false);
});

test("the head of the window counts the tickets and the tasks without a ticket", () => {
  const months = [
    { month: "2026-11", count: 3 },
    { month: "2026-10", count: 2 },
  ];
  assert.equal(archiveCount({ months, tasks: [] }), "5 tickets");
  assert.equal(archiveCount({ months: [{ month: "2026-11", count: 1 }], tasks: ["loose"] }), "1 ticket · 1 task without a ticket");
  assert.equal(archiveCount({ months: [], tasks: ["a", "b"] }), "0 tickets · 2 tasks without a ticket");
  assert.equal(TASKS_GROUP_NAME, "Tasks without a ticket");
});

test("the proof files split into pictures and other files, with their short names", () => {
  const dir = "D:\\proj\\.dispatch\\archive\\tasks\\t-1\\proof\\t-1";
  const files = [
    { path: `${dir}\\a\\run.mjs`, kind: "other" },
    { path: `${dir}\\after.txt`, kind: "text" },
    { path: `${dir}\\shots\\after-window.png`, kind: "image" },
    { path: `${dir}\\notes.md`, kind: "markdown" },
    { path: `${dir}\\shot.png`, kind: "image" },
  ] as const;
  const { pictures, others } = splitProof(files, dir);
  assert.deepEqual(pictures.map((one) => one.name), ["shots/after-window.png", "shot.png"]);
  assert.deepEqual(others.map((one) => one.name), ["a/run.mjs", "after.txt", "notes.md"]);
  // Each entry keeps its file.
  assert.equal(pictures[1].file, files[4]);
  assert.equal(others[0].file, files[0]);
  assert.deepEqual(splitProof([], dir), { pictures: [], others: [] });
});

test("the pictures of Ticket details stand in groups by run and by part", () => {
  const found = (path: string, from = "project") => ({ name: path.slice(path.lastIndexOf("\\") + 1), from, file: { path } });
  const own = {
    plan: { found: [found("D:\\p\\.dispatch\\proof\\t\\plan.png")], missing: ["gone.png"] },
    work: { found: [found("D:\\p\\.dispatch\\proof\\t\\b.png"), found("D:\\p\\goal.png"), found("D:\\p\\.dispatch\\proof\\t\\c.png", "proof folder")], missing: [], unavailable: ["lfs.png"] },
  };
  const parts = [
    { title: "First part", reply: { plan: { found: [], missing: [] }, work: { found: [found("D:\\p\\.dispatch\\proof\\t1\\x.png")], missing: [] } } },
    { title: "Archived part", reply: null },
    { title: "Empty part", reply: { plan: { found: [], missing: [] }, work: { found: [], missing: [] } } },
    { title: "Same file", reply: { plan: { found: [found("d:/p/.dispatch/proof/t/B.png")], missing: [] }, work: { found: [found("D:\\p\\.dispatch\\proof\\t4\\y.png")], missing: ["no.png"] } } },
  ];
  const groups = pictureGroups(own, parts, ["d:/P/goal.png"]);
  assert.deepEqual(groups.map((one) => one.title), ["Plan run", "Work run", "Part 1 · First part", "Part 4 · Same file"]);
  assert.deepEqual(groups.map((one) => one.pictures.map((picture) => `${picture.run}:${picture.name}`)), [
    ["Plan run:plan.png"],
    // The Goal image stays out.
    ["Work run:b.png", "Work run:c.png"],
    ["Work run:x.png"],
    // b.png showed already under Work run, with another case and other slashes.
    ["Work run:y.png"],
  ]);
  assert.deepEqual(groups[0].missing, ["gone.png"]);
  assert.deepEqual(groups[1].unavailable, ["lfs.png"]);
  assert.deepEqual(groups[3].missing, ["no.png"]);
  assert.equal(groups[1].pictures[1].from, "proof folder");
  // No reply and no parts: no group.
  assert.deepEqual(pictureGroups(null, [], []), []);
  assert.deepEqual(pictureGroups({ plan: { found: [], missing: [] }, work: { found: [], missing: [] } }, [], []), []);
});

test("the short name of a proof file is its path below the proof folder", () => {
  // The host of a Mac or of Linux gives `/`; the case of a Windows path plays no part.
  assert.equal(proofName("/home/u/p/.dispatch/archive/tasks/t/proof/t/a/b.txt", "/home/u/p/.dispatch/archive/tasks/t/proof/t"), "a/b.txt");
  assert.equal(proofName("d:\\P\\proof\\t\\x.png", "D:\\p\\proof\\t\\"), "x.png");
  // A folder with the same start is not the proof folder: the file name.
  assert.equal(proofName("D:\\p\\proof\\t-other\\x.png", "D:\\p\\proof\\t"), "x.png");
  assert.equal(proofName("D:\\elsewhere\\deep\\x.png", ""), "x.png");
});

test("a reply of an older request is dropped", () => {
  const turns = requestTurns();
  const first = turns.next();
  assert.equal(turns.current(first), true);
  // The user types on: the second request starts before the reply of the first one comes.
  const second = turns.next();
  assert.equal(turns.current(first), false);
  assert.equal(turns.current(second), true);
  // Two kinds of requests do not disturb each other.
  const other = requestTurns();
  other.next();
  assert.equal(turns.current(second), true);
});

// ---- The page ------------------------------------------------------------------------------------

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");

test("the head of the Tickets window has the button Archive after the search box, hidden at the start", () => {
  const head = html.slice(html.indexOf('<dialog id="tickets"'), html.indexOf('id="tickets-columns"'));
  const search = head.indexOf('id="tickets-search"');
  const button = head.indexOf('id="tickets-archive"');
  assert.ok(search > 0 && button > search, "the button stands after the search box");
  const tag = head.slice(head.lastIndexOf("<", button), head.indexOf(">", button));
  assert.match(tag, /\shidden(\s|$)/);
  assert.match(tag, /title="[^"]+"/);
});

test("the page has the window Archive with its search box, its list and its details", () => {
  const dialog = html.slice(html.indexOf('<dialog id="archive"'));
  assert.ok(html.includes('<dialog id="archive"'));
  for (const id of ["archive-title", "archive-count", "archive-search", "archive-close", "archive-error", "archive-list", "archive-details"]) {
    assert.ok(dialog.slice(0, dialog.indexOf("</dialog>")).includes(`id="${id}"`), id);
  }
});

test("the Help names the button Archive in the section of the tickets", () => {
  const from = html.indexOf("<h3>Tickets</h3>");
  const section = html.slice(from, html.indexOf("<h3>", from + 1));
  assert.match(section, /<b>Archive<\/b>/);
  assert.match(section, /Bring back/);
});

// Ticket a-worker-finds-the-files-of-an-archived: the Help says where a worker finds the files of an archived task.
test("the Help names the archive path of an old task in the section of the tickets", () => {
  const from = html.indexOf("<h3>Tickets</h3>");
  const section = html.slice(from, html.indexOf("<h3>", from + 1));
  assert.match(section, /\.dispatch\/archive\/tasks\//);
});

test("the page calls the four calls of the archive, and a month only at its opening", () => {
  for (const command of ["archive_months", "archive_tickets", "archive_task", "archive_back"]) {
    assert.ok(main.includes(`"${command}"`), command);
  }
  // The months to ask come from the rule, and the button from the field of the task list.
  assert.match(main, /monthsToAsk\(/);
  assert.match(main, /archive: archiveButton\(reply\)/);
});

// The daily run of the archive (ticket the-archive-runs-by-itself-with-the): the rule of the call
// of the window, the line of the last move, the box of the age in Setup pipeline, and the Help.

test("the window calls the daily move only when it is due and nothing holds it, once a minute", () => {
  const free = { due: true, merging: false, starting: false, fullRun: false, inFlight: false, lastCall: 0, now: 5_000_000 };
  assert.equal(dailyCallNow(free), true);
  // An older host sends no field: not due, no call.
  assert.equal(dailyCallNow({ ...free, due: false }), false);
  // A merge, a start of a run, a full run and a call in flight hold it (user decision 2: a running worker does not).
  for (const hold of ["merging", "starting", "fullRun", "inFlight"] as const) assert.equal(dailyCallNow({ ...free, [hold]: true }), false, hold);
  // One call a minute.
  assert.equal(DAILY_CALL_EVERY_MS, 60_000);
  assert.equal(dailyCallNow({ ...free, lastCall: free.now - DAILY_CALL_EVERY_MS + 1 }), false);
  assert.equal(dailyCallNow({ ...free, lastCall: free.now - DAILY_CALL_EVERY_MS }), true);
});

test("the page reads the tasks again only after a daily call that moved a ticket or a task", () => {
  assert.equal(dailyMoved({ state: "ran", run: { moved: ["t-1"] } }), true);
  assert.equal(dailyMoved({ state: "ran", run: { moved: [] } }), false);
  assert.equal(dailyMoved({ state: "not due", run: null }), false);
  assert.equal(dailyMoved({ state: "off", run: null }), false);
  assert.equal(dailyMoved(null), false);
});

test("the age of the box is a whole number from 0 to 365", () => {
  assert.equal(ARCHIVE_AGE_DEFAULT, 14);
  assert.equal(archiveAge("7", 14), 7);
  assert.equal(archiveAge("0", 14), 0, "0 turns the archive off");
  assert.equal(archiveAge("7.9", 14), 7);
  assert.equal(archiveAge("-3", 14), 0);
  assert.equal(archiveAge("9999", 14), ARCHIVE_AGE_MAX);
  assert.equal(ARCHIVE_AGE_MAX, 365);
  // A text that is no number keeps the saved age.
  for (const text of ["", "  ", "soon"]) assert.equal(archiveAge(text, 21), 21, text);
});

test("the line of the last move says when it ran, what it moved and what failed", () => {
  const when = (millis: number) => `T${millis}`;
  const run = { at: 5, ended: true, moved: 0, runs: 0, wasteBytes: 0, failed: 0, error: "" };
  assert.equal(lastRunLine(null, 14, when), "No move ran yet.");
  assert.equal(lastRunLine(undefined, 14, when), "No move ran yet.");
  assert.equal(lastRunLine(run, 14, when), "Last move: T5 · nothing was old enough");
  assert.equal(lastRunLine({ ...run, moved: 1 }, 14, when), "Last move: T5 · 1 task moved");
  assert.equal(
    lastRunLine({ ...run, moved: 12, runs: 3, wasteBytes: 1_250_000_000 }, 14, when),
    "Last move: T5 · 12 tasks moved · 3 old runs of the actions moved · 1.3 GB of browser data deleted",
  );
  assert.equal(lastRunLine({ ...run, wasteBytes: 2_400_000 }, 14, when), "Last move: T5 · 2.4 MB of browser data deleted");
  assert.equal(lastRunLine({ ...run, moved: 2, failed: 1, error: "t-9: Access is denied" }, 14, when), "Last move: T5 · 2 tasks moved · 1 move failed (t-9: Access is denied)");
  assert.equal(lastRunLine({ ...run, error: "no tickets file" }, 14, when), "Last move: T5 · failed: no tickets file");
  // The old workers of archived tasks that left the list of Claude Code; a stamp without the field says nothing of them.
  assert.equal(lastRunLine({ ...run, moved: 3, workers: 1700 }, 14, when), "Last move: T5 · 3 tasks moved · 1700 old workers left the list of Claude Code");
  assert.equal(lastRunLine({ ...run, workers: 1 }, 14, when), "Last move: T5 · 1 old worker left the list of Claude Code");
  assert.equal(lastRunLine({ ...run, moved: 3 }, 14, when), "Last move: T5 · 3 tasks moved");
  assert.equal(lastRunLine({ ...run, workers: 0 }, 14, when), "Last move: T5 · nothing was old enough");
  // A run that did not end, and a project whose archive is off.
  assert.equal(lastRunLine({ ...run, ended: false }, 14, when), "Last move: T5 · it did not come to its end");
  assert.equal(lastRunLine(null, 0, when), "The archive is off for this project: nothing moves. No move ran yet.");
  assert.match(lastRunLine({ ...run, moved: 4 }, 0, when), /^The archive is off for this project: nothing moves\. Last move: T5 · 4 tasks moved$/);
});

test("the box of the age and the line of the last move stand in the panel Files in git of Setup pipeline", () => {
  const start = html.indexOf('<fieldset class="setup-group" data-tab-panel="git">');
  assert.ok(start > 0);
  const panel = html.slice(start, html.indexOf("</fieldset>", start));
  const box = /<input type="number" id="setup-archive-age" min="0" max="365" step="1" title="[^"]+" disabled \/>/.exec(panel);
  assert.ok(box, "the number box");
  assert.match(box[0], /0: the archive is off/);
  assert.match(panel, /<div id="setup-archive-last" class="setup-full-last"><\/div>/);
  assert.ok(panel.indexOf('id="setup-archive-last"') > panel.indexOf('id="setup-archive-age"'));
  // The box is no switch: the dialog keeps its checkboxes (tests/setupmark.test.ts counts them).
  assert.doesNotMatch(panel, /data-option="archive/);
  // The Setup code saves the box at its change, as the number of work folders.
  const setup = readFileSync(new URL("../src/pipeline.ts", import.meta.url), "utf8");
  assert.match(setup, /archiveAgeEl\.addEventListener\("change", \(\) => \{\r?\n\s+if \(folder\) void run\("set_project_options", currentOptions\(\)\);/);
  assert.match(setup, /options\.archiveAgeDays = archiveAge\(archiveAgeEl\.value, shownOptions\.archiveAgeDays\);/);
  assert.match(setup, /lastRunLine\(plan\.archiveRun, archiveDays\)/);
});

test("the page calls archive_daily from the driver loop, under the rule and with the field of the task list", () => {
  assert.ok(main.includes('call<ArchiveDaily>(project.host, "archive_daily", { cwd: project.cwd })'));
  assert.match(main, /archiveDue: reply\.archiveDue \?\? false,/);
  assert.match(main, /if \(!dailyCallNow\(facts\)\) return;/);
  assert.match(main, /due: project\.archiveDue, merging, starting, fullRun: fullRuns\.has\(key\), inFlight: archiveRuns\.has\(key\)/);
  // The call stands in `approvePlans`, after the full run, and waits only for a merge and a start.
  const loop = main.slice(main.indexOf("function approvePlans(): void {"));
  const full = loop.indexOf("startFullRun(project, busy.merging !== null || projectBusy(busy) || busy.runs.length > 0);");
  const daily = loop.indexOf("startArchiveRun(project, busy.merging !== null, busy.leased !== null);");
  assert.ok(full > 0 && daily > full, "the call follows the full run");
  assert.ok(loop.indexOf("if (!driverOf(project.host)) continue;") < full, "only the driver window calls");
});

test("the Help says that the archive runs once a day by itself and names the box of the age", () => {
  const from = html.indexOf("<li><b>The archive.</b>");
  assert.ok(from > 0);
  const item = html.slice(from, html.indexOf("</li>", from));
  assert.match(item, /once a day by itself/);
  assert.match(item, /you click nothing/);
  assert.match(item, /<b>Move a finished task to the archive after<\/b> in <b>Setup pipeline<\/b>/);
  assert.match(item, /0 turns the archive off/);
  assert.match(item, /<b>Bring back<\/b>/);
  // The label of the box is the name that the Help gives.
  assert.ok(html.includes("<label>Move a finished task to the archive after"));
});
