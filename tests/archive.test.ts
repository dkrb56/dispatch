// Tests of the rules of the window Archive (src/archive.ts, ticket the-archive-list-in-the-window):
// the name and the order of the months, the months that the page asks the host for, the button
// rule, the split of the proof files with their short names, and the reply of an older request.
// The page checks read index.html and src/main.ts as text. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { archiveButton, archiveCount, monthName, monthOf, monthOrder, monthsToAsk, proofName, requestTurns, splitProof, TASKS_GROUP_NAME } from "../src/archive.ts";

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
