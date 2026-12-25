// Tests of the reason why an approved task waits (src/waitreason.ts, ticket task-wait-reason): the
// short line of the task row and the full text of the card, for another work run and for
// uncommitted changes. The page checks read src/main.ts, src/styles.css and index.html as text. The
// test does not draw the row. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answerWait, namedFacts, waitReason, type WaitFacts, folderWorkText, mergeTurnWait, mergesWait, turnWait } from "../src/waitreason.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = read("../src/main.ts");
const CSS = read("../src/styles.css");
const HTML = read("../index.html");

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

test("another work run: the short line names it, the full text is the text of the card", () => {
  const reason = waitReason({ editing: "chat-question-unseen", dirty: [] });
  assert.deepEqual(reason, {
    short: "Waits for the work run of chat-question-unseen.",
    full: "Its work run starts when the work run of chat-question-unseen ends.",
  });
});

test("one changed file: the short line counts it in the singular", () => {
  const reason = waitReason({ editing: null, dirty: [" M src/main.ts"] });
  assert.equal(reason?.short, "Waits for 1 changed file of this task.");
  assert.equal(reason?.full, "Its work run starts once these changes in files of this task are committed, stashed or undone:\n M src/main.ts");
});

test("three changed files: the plural, and the full text lists them", () => {
  const dirty = [" M a.ts", " M b.ts", "?? c.ts"];
  const reason = waitReason({ editing: null, dirty });
  assert.equal(reason?.short, "Waits for 3 changed files of this task.");
  assert.equal(reason?.full, `Its work run starts once these changes in files of this task are committed, stashed or undone:\n${dirty.join("\n")}`);
});

test("more than five changed files: the full text shows five and then …", () => {
  const dirty = ["1", "2", "3", "4", "5", "6", "7"].map((n) => ` M f${n}.ts`);
  const reason = waitReason({ editing: null, dirty });
  assert.equal(reason?.short, "Waits for 7 changed files of this task.");
  assert.equal(reason?.full, `Its work run starts once these changes in files of this task are committed, stashed or undone:\n${dirty.slice(0, 5).join("\n")}\n…`);
});

test("a work run and changes: the work run comes first", () => {
  const reason = waitReason({ editing: "other-task", dirty: [" M a.ts"] });
  assert.equal(reason?.short, "Waits for the work run of other-task.");
});

test("nothing holds the work run back: no reason", () => {
  assert.equal(waitReason({ editing: null, dirty: [] }), null);
});

test("every short line has 12 words at most and no line break", () => {
  const cases = [
    waitReason({ editing: "a-long-ticket-name-with-many-parts", dirty: [] }),
    waitReason({ editing: null, dirty: [" M a.ts"] }),
    waitReason({ editing: null, dirty: Array.from({ length: 120 }, (_, n) => ` M f${n}.ts`) }),
  ];
  for (const reason of cases) {
    assert.ok(reason);
    assert.ok(words(reason.short) <= 12, reason.short);
    assert.doesNotMatch(reason.short, /\n/);
  }
});

test("the reason meets the page: the tooltip of the status line has it in full, the Help names it", () => {
  assert.match(MAIN, /from "\.\/waitreason"/);
  assert.match(MAIN, /state\.title = \(approvalQueued\(task\) \? holdWaitOf\(task\)\?\.full : null\) \?\?/);
  assert.match(HTML, /says at its top which work run it waits for/);
});

test("a merge holds the work run first, before another work run and changed files (ticket task-branches)", () => {
  const reason = waitReason({ editing: "other-task", dirty: [" M a.ts"], merging: "t-1" });
  assert.deepEqual(reason, {
    short: "Waits for the merge of t-1.",
    full: "Its work run starts when the merge of t-1 ends.",
  });
  assert.equal(waitReason({ editing: null, dirty: [], merging: null }), null);
});

test("the checkout on the branch of another task: the reason names the branches and keeps the note after :\\n", () => {
  const checkout = { task: "t-other", branch: "task/t-other", base: "main", note: "" };
  const reason = waitReason({ editing: null, dirty: [" M a.ts"], checkout });
  assert.ok(reason);
  assert.match(reason.full, /^Its work run starts/);
  assert.ok(reason.full.includes("task/t-other") && reason.full.includes("main"));
  assert.ok(words(reason.short) <= 12);
  const noted = waitReason({ editing: null, dirty: [], checkout: { ...checkout, note: "The checkout stays on task/t-other." } });
  assert.ok(noted?.full.includes(":\nThe checkout stays on task/t-other."));
  assert.equal(waitReason({ editing: "x", dirty: [], checkout })?.short, "Waits for the work run of x.", "a running work run comes first");
  assert.equal(waitReason({ editing: null, dirty: [], checkout: null }), null);
});

test("leftovers outside the files of the task: no reason; the card names only the files of the task (ticket leftover-files-block-tasks)", () => {
  // main.ts gives the leftovers of the task, so an empty list is a free task in a project with other changes.
  assert.equal(waitReason({ editing: null, dirty: [] }), null);
  const reason = waitReason({ editing: null, dirty: [" M src/main.ts"] });
  assert.doesNotMatch(reason?.full ?? "", /changes of the project/);
  assert.match(reason?.full ?? "", /files of this task are committed, stashed or undone/);
});

// Ticket when-ticket-is-approved-i-need-more: an approved task shows a blue "✓ Approved" mark.
test("an approved task shows the Approved mark in its row, its card and the tickets board", () => {
  assert.match(MAIN, /function approvedMark\(task: Task\): boolean \{\n  return approvalQueued\(task\) \|\| taskPhase\(task\) === "starting";/);
  assert.match(MAIN, /badge\.className = "task-approved";\n    badge\.textContent = "✓ Approved";/);
  assert.match(MAIN, /made\.classList\.add\("approved"\)/);
  assert.match(MAIN, /title\.classList\.add\("approved"\)/);
  assert.match(MAIN, /if \(ticketTask && approvedMark\(ticketTask\)\) state\.classList\.add\("approved"\);/);
  assert.match(CSS, /\.task\.approved \{[^}]*var\(--accent-line\)/);
  assert.match(CSS, /\.task-approved \{[^}]*var\(--accent-bg\)[^}]*var\(--accent\)/);
  assert.match(CSS, /\.task-card \.card-title\.approved::before \{[^}]*background: none;[^}]*content: "✓";/);
  assert.match(CSS, /\.ticket-state\.approved \{[^}]*var\(--accent\)[^}]*font-weight: 600/);
  assert.ok(CSS.indexOf(".task-card .card-title.approved::before") > CSS.lastIndexOf(".task-card .card-title::before {"), "the approved rule comes after the calm-look dot");
  assert.match(HTML, /show a blue "✓ Approved" mark/);
});

// Ticket i-need-a-button-here-which-would-commit: the wait reason of a plan card has a Commit files
// button that opens a window with the changed files of the task and an editable commit message.
test("the wait reason of a plan card has a Commit files button and its window", () => {
  assert.match(MAIN, /commit\.textContent = "Commit files…";/);
  assert.match(MAIN, /if \(facts\.dirty\.length > 0 && !facts\.editing && !facts\.merging && !facts\.checkout\) \{/, "only while no other work run, no merge and no other checkout holds the task");
  assert.match(MAIN, /commit\.disabled = busy;/);
  assert.match(MAIN, /call<\{ lines: string\[\]; message: string; hint: string \}>\(host, "task_commit_preview"/);
  assert.match(MAIN, /if \(preview\.hint\) intro\.textContent = `\$\{intro\.dataset\.base\} \$\{preview\.hint\}`;/, "the window shows the old-script hint");
  assert.match(MAIN, /call<string>\(host, "task_commit_message"/);
  assert.match(MAIN, /call<string>\(taskHost\(task\), "task_commit", \{ cwd: taskCwd\(task\), id: task\.name, message: message\.value, files: commitLines \}\)/);
  assert.match(MAIN, /if \(!message\.dataset\.typed && !commitSending\) message\.value = text;/, "Claude's message does not replace typed text");
  assert.match(MAIN, /setDialogSending\(commitDialog, send, "Committing…"\);/);
  assert.match(MAIN, /initCommit\(\);/);
  assert.match(HTML, /<dialog id="commit" aria-labelledby="commit-title">/);
  assert.match(HTML, /<textarea id="commit-message"/);
  assert.match(HTML, /Dispatch does not push\./);
  assert.match(HTML, /The <b>Commit files…<\/b> button under that reason opens a window with these files and a suggested commit message/);
  assert.match(HTML, /With an older worker script in the project, every changed file holds the task and the window lists them all; Setup pipeline &gt; Apply updates the script\./);
  assert.match(CSS, /#commit-files \{[^}]*"Cascadia Mono"/);
});

// Ticket an-answer-waits-in-the-queue-while: answers, a Confirm or a Continue that wait in the queue
// while the checkout is on the branch of another task say so on the card, and name that task.
test("answerWait: the text names the other task, its branch and the base; the short line has 12 words at most", () => {
  const checkout = { task: "t-nightly-routes-20261120", branch: "task/t-nightly-routes-20261120", base: "main", note: "" };
  const reason = answerWait({ editing: null, dirty: [], checkout });
  assert.ok(reason);
  assert.match(reason.full, /^Your answers go to the worker when/);
  for (const part of ["t-nightly-routes-20261120", "task/t-nightly-routes-20261120", "main"]) assert.ok(reason.full.includes(part), part);
  assert.ok(reason.short.includes("t-nightly-routes-20261120"));
  const running = answerWait({ editing: "t-nightly-routes-20261120", dirty: [], checkout });
  assert.equal(running?.short, "Your answers wait for the work run of t-nightly-routes-20261120.", "the running work run comes first");
  assert.match(running?.full ?? "", /checkout is back on the base/);
  assert.match(answerWait({ editing: null, dirty: [], merging: "t-1", checkout })?.short ?? "", /merge of t-1/);
  assert.equal(answerWait({ editing: null, dirty: [" M a.ts"] }), null, "uncommitted changes hold no reply");
  assert.equal(answerWait({ editing: null, dirty: [], checkout: null }), null);
  const cases = [reason, running, answerWait({ editing: null, dirty: [], merging: "a-long-ticket-name" })];
  for (const one of cases) {
    assert.ok(one);
    assert.ok(words(one.short) <= 12, one.short);
    assert.doesNotMatch(one.short, /\n/);
    assert.doesNotMatch(one.full, /Its work run starts/);
  }
});

// Ticket work-run-in-the-work-folder: a task waits for the work folder that another task uses, and
// the switch "Work folder" stands under Task branches in Setup pipeline with the box of its set-up command.
test("the work folder: the reason comes after a merge and before the work run, and the switch stands in index.html", () => {
  assert.deepEqual(waitReason({ editing: "t-1", dirty: [], folder: "t-1" }), {
    short: "Waits for the work folder, which t-1 uses.",
    full: "Its work run starts when the work run of t-1 ends and the work folder is free.",
  });
  assert.equal(waitReason({ editing: "t-1", dirty: [], folder: "t-1", merging: "t-0" })?.short, "Waits for the merge of t-0.", "a merge comes first");
  assert.equal(waitReason({ editing: "t-1", dirty: [], folder: null })?.short, "Waits for the work run of t-1.", "null changes nothing");
  assert.equal(waitReason({ editing: "t-1", dirty: [] })?.short, "Waits for the work run of t-1.", "absent changes nothing");
  assert.equal(waitReason({ editing: null, dirty: [" M a.ts"], folder: null })?.short, "Waits for 1 changed file of this task.");
  assert.equal(waitReason({ editing: null, dirty: [], folder: null }), null);
  assert.deepEqual(answerWait({ editing: "t-1", dirty: [], folder: "t-1" }), {
    short: "Your answers wait for the work folder, which t-1 uses.",
    full: "Your answers go to the worker when the work run of t-1 ends and the work folder is free.",
  });
  assert.match(answerWait({ editing: "t-1", dirty: [], folder: "t-1", merging: "t-0" })?.short ?? "", /merge of t-0/);
  assert.equal(answerWait({ editing: "t-1", dirty: [], folder: null })?.short, "Your answers wait for the work run of t-1.");
  const long = "a-long-ticket-name-with-many-parts";
  for (const reason of [waitReason({ editing: long, dirty: [], folder: long }), answerWait({ editing: long, dirty: [], folder: long })]) {
    assert.ok(reason);
    assert.ok(words(reason.short) <= 12, reason.short);
    assert.doesNotMatch(reason.short, /\n/);
  }
  assert.match(HTML, /<label class="switch-row" data-under="taskBranches">\s*<input type="checkbox" data-option="workFolders" \/>/);
  assert.match(HTML, /<textarea id="setup-work-setup"/);
});

// Ticket the-page-lets-more-than-one-work-run: with several work folders a task waits for a free
// folder. An answer waits only while other tasks use all of them (ticket a-waiting-answer-goes-out-in-any-free).
test("several work folders: all in use names the tasks, after a merge and before one folder and the work run", () => {
  assert.deepEqual(waitReason({ editing: null, dirty: [], folders: ["t-1", "t-2"] }), {
    short: "Waits for a work folder: t-1 and t-2 use them.",
    full: "Its work run starts when a work folder is free. All work folders of the project are in use: t-1 and t-2.",
  });
  assert.equal(waitReason({ editing: null, dirty: [], folders: ["a", "b", "c"] })?.short, "Waits for a work folder: a, b and c use them.");
  assert.equal(waitReason({ editing: "x", dirty: [], folders: ["t-1", "t-2"], merging: "t-0" })?.short, "Waits for the merge of t-0.", "a merge comes first");
  assert.equal(waitReason({ editing: "x", dirty: [" M a.ts"], folder: "t-3", folders: ["t-1", "t-2"] })?.short, "Waits for a work folder: t-1 and t-2 use them.", "before one folder and the work run");
  for (const folders of [null, undefined, []]) {
    assert.equal(waitReason({ editing: "t-1", dirty: [], folders })?.short, "Waits for the work run of t-1.", String(folders));
    assert.equal(waitReason({ editing: null, dirty: [], folders }), null, String(folders));
  }
});

test("several work folders: an answer waits only while all of them are in use, and names the tasks", () => {
  assert.match(answerWait({ editing: null, dirty: [], folders: ["t-1", "t-2"], merging: "t-0" })?.short ?? "", /merge of t-0/);
  assert.deepEqual(answerWait({ editing: null, dirty: [], folders: ["t-1", "t-2"] }), {
    short: "Your answers wait: t-1 and t-2 use all work folders.",
    full: "Your answers go to the worker when a work folder is free. All work folders of the project are in use: t-1 and t-2.",
  });
  assert.equal(answerWait({ editing: null, dirty: [], folders: null }), null, "a folder is free");
});

test("several work folders: every short line has 12 words at most, also with four names", () => {
  const four = ["a-long-ticket-name-one", "a-long-ticket-name-two", "a-long-ticket-name-three", "a-long-ticket-name-four"];
  const long = "a-long-ticket-name-with-many-parts";
  const cases = [
    waitReason({ editing: null, dirty: [], folders: four }),
    answerWait({ editing: null, dirty: [], folders: four }),
    answerWait({ editing: null, dirty: [], folder: long }),
  ];
  for (const reason of cases) {
    assert.ok(reason);
    assert.ok(words(reason.short) <= 12, reason.short);
    assert.doesNotMatch(reason.short, /\n/);
  }
  assert.equal(cases[0]?.short, "Waits for a work folder: a-long-ticket-name-one, a-long-ticket-name-two, a-long-ticket-name-three and a-long-ticket-name-four use them.");
});

test("answerWait: an approval clicked earlier names the task whose work run starts first (ticket question-possible-bug-a-waiting-task)", () => {
  assert.deepEqual(answerWait({ editing: null, dirty: [], approval: "t-2" }), {
    short: "Your answers wait: the approved plan of t-2 starts first.",
    full: "The plan of t-2 stands above this reply in the queue, so its work run starts first. Then your answers go to the worker.",
  });
  assert.equal(answerWait({ editing: null, dirty: [], approval: null }), null);
  assert.equal(waitReason({ editing: null, dirty: [], approval: "t-2" }), null, "the approval of the first task holds only an answer");
});

test("answerWait: the scheduled full run of all checks holds the answer (ticket question-possible-bug-a-waiting-task)", () => {
  assert.deepEqual(answerWait({ editing: null, dirty: [], fullRun: true }), {
    short: "Your answers wait for the full run of all checks.",
    full: "Your answers go to the worker when the scheduled full run of all checks of the project ends.",
  });
  assert.equal(answerWait({ editing: null, dirty: [], fullRun: false }), null);
});

test("answerWait: the automatic Continue gets texts about Continue, not about your answers (ticket question-possible-bug-a-waiting-task)", () => {
  assert.deepEqual(answerWait({ editing: null, dirty: [], folders: ["the-late-joiner-s-loading-screen-did-not", "t-2"], autoContinue: true }), {
    short: "Continue waits: the-late-joiner-s-loading-screen-did-not and t-2 use all work folders.",
    full: "Dispatch sends Continue to the worker when a work folder is free. All work folders of the project are in use: the-late-joiner-s-loading-screen-did-not and t-2.",
  });
  assert.deepEqual(answerWait({ editing: null, dirty: [], approval: "t-2", autoContinue: true }), {
    short: "Continue waits: the approved plan of t-2 starts first.",
    full: "The plan of t-2 stands above this Continue in the queue, so its work run starts first. Then Dispatch sends Continue to the worker.",
  });
  assert.equal(answerWait({ editing: null, dirty: [], fullRun: true, autoContinue: true })?.short, "Continue waits for the full run of all checks.");
  assert.equal(answerWait({ editing: null, dirty: [], autoContinue: true }), null, "the flag alone holds nothing");
});

test("answerWait: the reasons keep the order of the holds of the queue (ticket question-possible-bug-a-waiting-task)", () => {
  const all = {
    editing: "t-run",
    dirty: [],
    merging: "t-merge",
    fullRun: true,
    folders: ["t-folder", "t-run"],
    checkout: { task: "t-out", branch: "task/t-out", base: "main", note: "" },
    approval: "t-approved",
  };
  assert.match(answerWait(all)?.short ?? "", /merge of t-merge/);
  assert.match(answerWait({ ...all, merging: null })?.short ?? "", /full run of all checks/, "the full run holds the queue before the reply is chosen");
  assert.match(answerWait({ ...all, merging: null, fullRun: false })?.short ?? "", /t-folder and t-run use all work folders/);
  assert.match(answerWait({ ...all, merging: null, fullRun: false, folders: null })?.short ?? "", /work run of t-run/);
  assert.match(answerWait({ ...all, merging: null, fullRun: false, folders: null, editing: null })?.short ?? "", /checkout on the branch of t-out/);
  assert.match(answerWait({ ...all, merging: null, fullRun: false, folders: null, editing: null, checkout: null })?.short ?? "", /approved plan of t-approved starts first/, "the approval of the first task comes last");
  const long = "a-long-ticket-name-with-many-parts";
  for (const reason of [
    answerWait({ editing: null, dirty: [], approval: long }),
    answerWait({ editing: null, dirty: [], approval: long, autoContinue: true }),
    answerWait({ editing: null, dirty: [], fullRun: true, autoContinue: true }),
    answerWait({ editing: null, dirty: [], folder: long, autoContinue: true }),
    answerWait({ editing: null, dirty: [], folders: ["a-long-ticket-name-one", "a-long-ticket-name-two", "a-long-ticket-name-three", "a-long-ticket-name-four"], autoContinue: true }),
  ]) {
    assert.ok(reason);
    assert.ok(words(reason.short) <= 12, reason.short);
    assert.doesNotMatch(reason.short, /\n/);
  }
});

test("the Help and the README name Work folder (ticket moving-a-project)", () => {
  const help = HTML.slice(HTML.indexOf("<h3>Project settings</h3>"), HTML.indexOf("<h3>The workspace</h3>"));
  assert.ok(help.includes("<b>Work folder.</b>"));
  assert.ok(help.includes("<b>Work folder</b> is off at the start"));
  assert.match(HTML, /<tr><td>Work folder<\/td><td><code>\.dispatch\/work\/1<\/code><\/td>/);
  assert.ok(read("../README.md").includes('"Work folder"'));
});

test("the Help and the README explain more than one work folder (ticket setup-pipeline-shows-the-cost-of-a)", () => {
  const help = HTML.slice(HTML.indexOf("<h3>Project settings</h3>"), HTML.indexOf("<h3>The workspace</h3>"));
  assert.ok(help.includes("1 to 4"));
  assert.ok(help.includes("a task beyond that number waits"));
  // Ticket a-waiting-answer-goes-out-in-any-free: another free folder when a different task uses that one.
  assert.ok(help.includes("An answer goes to the folder where its task worked. While another task uses that folder, the task goes on in another free folder"));
  assert.ok(!HTML.includes("waits until that folder is free"));
  assert.ok(help.includes("Two tasks that change the same file work at the same time."));
  assert.ok(!HTML.includes("Two tasks whose plans name the same file never work at the same time"));
  assert.ok(help.includes("a folder above it stays and serves its task"));
  assert.ok(!HTML.includes("One task uses the side folder at a time."));
  assert.ok(!HTML.includes("A second task waits until the side folder is free."));
  // The size line stands in the block of the number, under its explanation.
  const at = HTML.indexOf('id="setup-work-size"');
  assert.ok(at > 0);
  const block = HTML.slice(HTML.lastIndexOf('<div class="switch-field setup-full">', at), at);
  assert.ok(block.includes('id="setup-work-count"'));
  const readme = read("../README.md");
  assert.ok(readme.includes('"Work folders"'));
  assert.ok(readme.includes("or to another free one while a different task uses that folder"));
  assert.ok(readme.includes("1 to 4"));
});

test("the window, the Help and the README have the merge folder (ticket a-work-folder-that-only-merges)", () => {
  assert.match(HTML, /<label class="switch-row" data-under="taskBranches workFolders">\s*<input type="checkbox" data-option="mergeFolder" \/>\s*<span><b>Merge folder<\/b>/);
  const at = HTML.indexOf('data-option="mergeFolder"');
  assert.ok(HTML.indexOf('id="setup-work-count"') < at, "the switch stands below the number of work folders");
  assert.ok(HTML.slice(at, HTML.indexOf("</label>", at)).includes('id="setup-merge-size"'), "the cost stands in the row of the switch");
  const help = HTML.slice(HTML.indexOf("<h3>Project settings</h3>"), HTML.indexOf("<h3>The workspace</h3>"));
  assert.ok(help.includes('With the switch "Merge folder"'));
  assert.ok(help.includes("Other tasks start and get their answers while it runs; only the task that merges waits."));
  assert.doesNotMatch(HTML, /new tasks still wait while it runs/);
  assert.ok(read("../README.md").includes('"Merge folder"'));
});

test("the window, the Help and the README have the merge of several tasks (ticket dispatch-starts-the-groups-and-the-cards)", () => {
  const at = HTML.indexOf('data-option="mergeGroup"');
  assert.ok(HTML.indexOf('data-option="mergeFolder"') < at && at < HTML.indexOf('id="setup-merge-group-size"'), "under Merge folder, with the size below it");
  assert.match(HTML, /<label class="switch-row" data-under="taskBranches workFolders mergeFolder">\s*<input type="checkbox" data-option="mergeGroup" \/>\s*<span><b>Merge finished tasks together<\/b>/);
  const row = HTML.slice(at, HTML.indexOf("</label>", at));
  for (const need of ["Turn on Merge folder first.", "<code>.dispatch/group-check.txt</code>", "click Apply", "Auto-merge finished tasks"]) assert.ok(row.includes(need), need);
  assert.match(HTML, /id="setup-merge-group-size" min="2" max="10"/);
  const page = read("../src/pipeline.ts");
  assert.match(page, /if \(shownOptions\?\.mergeGroupSize !== undefined\) \{/, "an older host gets no size");
  assert.match(page, /Math\.min\(10, Math\.max\(2, size\)\)/);
  assert.match(page, /mergeGroupSizeEl\.disabled = [^;]*plan\.options\.mergeGroupSize === undefined;/);
  const help = HTML.slice(HTML.indexOf("<h3>Project settings</h3>"), HTML.indexOf("<h3>The workspace</h3>"));
  assert.ok(help.includes("<b>Merge finished tasks together</b> is off at the start."));
  assert.ok(HTML.includes("<td>Merge finished tasks together</td><td><code>.dispatch/group-check.txt</code></td>"));
  const readme = read("../README.md");
  assert.ok(readme.includes('"Merge finished tasks together"') && readme.includes("`.dispatch/group-check.txt`"));
});

test("the limit of pipeline work runs: the card names the pipeline tasks, after all folders and before one folder (ticket pipeline-tickets-use-at-most-a-set)", () => {
  const pipeline = { tasks: ["A"], limit: 1 };
  const reason = waitReason({ editing: null, dirty: [], pipeline });
  assert.ok(reason);
  assert.equal(reason.short, "Waits for a pipeline slot: A uses the limit of 1.");
  assert.ok(words(reason.short) <= 12, reason.short);
  assert.ok(reason.full.startsWith("Its work run starts when a pipeline work run ends."), reason.full);
  assert.ok(reason.full.includes("A uses it now") && reason.full.includes("Other tasks start in the free folders."), reason.full);
  assert.equal(waitReason({ editing: null, dirty: [], pipeline: { tasks: ["A", "D"], limit: 2 } })?.short, "Waits for a pipeline slot: A and D use the limit of 2.");
  assert.equal(waitReason({ editing: null, dirty: [], pipeline: { tasks: [], limit: 1 } }), null, "no holder: no wait");
  assert.equal(waitReason({ editing: null, dirty: [], pipeline, folders: ["t-1", "t-2"] })?.short, "Waits for a work folder: t-1 and t-2 use them.", "all folders come first");
  assert.equal(waitReason({ editing: null, dirty: [], pipeline, merging: "t-0" })?.short, "Waits for the merge of t-0.", "a merge comes first");
  const after = waitReason({ editing: "x", dirty: [" M a.ts"], pipeline, folder: "t-3", checkout: { task: "t-4", branch: "task/t-4", base: "main", note: "" } });
  assert.equal(after?.short, "Waits for a pipeline slot: A uses the limit of 1.", "before one folder, the work run, the checkout and changed files");
  assert.equal(answerWait({ editing: null, dirty: [], pipeline }), null, "an answer does not wait for the limit");
});

test("the Setup box, the Help and the README name Pipeline work folders (ticket pipeline-tickets-use-at-most-a-set)", () => {
  assert.match(HTML, /<input type="number" id="setup-pipeline-folders" min="0" max="4" step="1"/);
  const help = HTML.slice(HTML.indexOf("<li><b>Work folder</b>"));
  assert.ok(help.slice(0, help.indexOf("</li>")).includes('"Pipeline work folders"'));
  assert.ok(read("../README.md").includes('"Pipeline work folders"'));
});

// Ticket no-task-ids-in-the-texts-that-the-user.
test("namedFacts puts the title of each task into the reasons, and keeps the branch and the files", () => {
  const label = (name: string) => `Title ${name}`;
  const none: WaitFacts = { editing: null, dirty: [] };
  const cases: [Partial<WaitFacts>, string][] = [
    [{ merging: "a" }, "Waits for the merge of Title a."],
    [{ editing: "a" }, "Waits for the work run of Title a."],
    [{ folder: "a" }, "Waits for the work folder, which Title a uses."],
    [{ folders: ["a", "b"] }, "Waits for a work folder: Title a and Title b use them."],
    [{ pipeline: { tasks: ["a"], limit: 1 } }, "Waits for a pipeline slot: Title a uses the limit of 1."],
  ];
  for (const [facts, short] of cases) assert.equal(waitReason(namedFacts({ ...none, ...facts }, label))?.short, short);
  assert.equal(answerWait(namedFacts({ ...none, folders: ["a", "b"] }, label))?.short, "Your answers wait: Title a and Title b use all work folders.");
  assert.equal(answerWait(namedFacts({ ...none, approval: "a" }, label))?.short, "Your answers wait: the approved plan of Title a starts first.");
  const checkout = { task: "a", branch: "task/a", base: "main", note: "a note" };
  const facts: WaitFacts = { ...none, dirty: [" M a"], checkout };
  const named = namedFacts(facts, label);
  assert.deepEqual(named, { ...facts, checkout: { ...checkout, task: "Title a" } });
  assert.equal(checkout.task, "a", "the facts keep the id");
  assert.deepEqual(namedFacts(none, label), none, "no fact stays no fact");
});

test("main.ts: the card names a task by its title, the wait of an approval by its id", () => {
  const body = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`), MAIN.indexOf("\n}\n", MAIN.indexOf(`function ${name}(`)));
  const card = body("taskElement");
  assert.ok(card.includes("title.textContent = labelOf(task);"));
  assert.ok(card.includes("made.dataset.task = task.name;"));
  assert.ok(!card.includes("textContent = task.name"));
  assert.match(body("holdWaitOf"), /holdWait\(shownFacts\(task\),/);
  assert.match(body("approveWait"), /waitReason\(waitFacts\(task\)\)/, "the id form");
  assert.match(body("waitingReplyCard"), /replyWait\(task\);/, "the title form for the card");
  for (const name of ["openTokenConsumer", "openFirstLimitStop"]) assert.match(body(name), /dataset\.task === /, `${name} finds the card by its id`);
});

// The texts of the Queue view (ticket a-queue-view-shows-the-order-of-all).
test("mergeTurnWait: a waiting merge names the merge, the full run or the users of the folders", () => {
  const free = { editing: null, dirty: [] };
  assert.equal(mergeTurnWait(free), null);
  assert.equal(mergeTurnWait({ ...free, merging: "Fix A", folders: ["B", "C"] })?.short, "Its merge waits for the merge of Fix A.");
  assert.equal(mergeTurnWait({ ...free, fullRun: true })?.short, "Its merge waits for the full run of all checks.");
  assert.equal(mergeTurnWait({ ...free, folders: ["B", "C"] })?.short, "Its merge waits for a work folder: B and C use them.");
  assert.equal(mergeTurnWait({ ...free, folder: "B" })?.short, "Its merge waits for a work folder: B uses it.");
  assert.equal(mergeTurnWait({ ...free, editing: "B" })?.short, "Its merge waits for a work folder: B uses it.");
});

// Ticket a-task-that-repeats-its-gate-holds-the: the merge waits for the task that checks again after a merge.
test("mergeTurnWait: a merge that waits for a task that checks again names it and the latest time", () => {
  const held: WaitFacts = { editing: null, dirty: [], mergeHold: { title: "Fix A", until: "20:05" } };
  for (const more of [{}, { mergeFolder: true }, { folders: ["B", "C"] }]) {
    const reason = mergeTurnWait({ ...held, ...more });
    assert.equal(reason?.short, "Its merge waits for Fix A, until 20:05 at the latest.");
    assert.ok(words(reason!.short) <= 12);
    assert.equal(reason?.full, "Fix A had to check again after another merge, so it merges first. Dispatch waits for it until 20:05 at the latest.");
  }
  assert.equal(mergeTurnWait({ ...held, merging: "B" })?.short, "Its merge waits for the merge of B.");
  assert.equal(mergeTurnWait({ ...held, fullRun: true })?.short, "Its merge waits for the full run of all checks.");
  assert.equal(waitReason(held), null, "a start does not wait for it");
  assert.equal(answerWait(held), null, "nor does an answer");
});

// Ticket new-tasks-and-answers-start-while-a: a merge in the merge folder holds only its own task.
test("the merge folder: a merge of another task gives no reason, and the answer of the merging task names the folder", () => {
  const other: WaitFacts = { editing: null, dirty: [], merging: "Fix A", mergeFolder: true };
  assert.equal(waitReason(other), null);
  assert.equal(answerWait(other), null);
  assert.equal(waitReason({ ...other, folders: ["B", "C"] })?.short, "Waits for a work folder: B and C use them.", "the next reason counts");
  assert.equal(answerWait({ ...other, folders: ["B", "C"] })?.short, "Your answers wait: B and C use all work folders.");
  const own: WaitFacts = { ...other, ownMerge: true };
  assert.deepEqual(answerWait(own), {
    short: "Your answers wait for its merge in the merge folder.",
    full: "Your answers go to the worker when the merge of this task in the merge folder ends.",
  });
  assert.equal(answerWait({ ...own, autoContinue: true })?.short, "Continue waits for its merge in the merge folder.");
  assert.equal(waitReason(own)?.short, "Waits for the merge of Fix A.");
  for (const more of [{}, { autoContinue: true }, { regate: true }]) {
    const reason = answerWait({ ...own, ...more });
    assert.ok(reason && words(reason.short) <= 12, reason?.short);
    assert.match(reason.full, /in the merge folder ends\.$/);
  }
  for (const off of [{}, { mergeFolder: false }]) {
    assert.equal(waitReason({ editing: null, dirty: [], merging: "Fix A", ...off })?.short, "Waits for the merge of Fix A.");
    assert.equal(answerWait({ editing: null, dirty: [], merging: "Fix A", ...off })?.short, "Your answers wait for the merge of Fix A.");
  }
  // One merge at a time stays, but a merge waits for no work folder.
  assert.equal(mergeTurnWait(other)?.short, "Its merge waits for the merge of Fix A.");
  assert.equal(mergeTurnWait({ ...other, merging: null, folders: ["B", "C"] }), null);
});

test("turnWait and mergesWait name the tasks that come first", () => {
  assert.equal(turnWait(null).short, "Goes on at the next check of Dispatch.");
  assert.equal(turnWait("Fix A").short, "Waits for its turn after Fix A.");
  assert.equal(mergesWait(["Fix A"]).short, "Waits for the merge of Fix A.");
  assert.equal(mergesWait(["Fix A", "Fix B"]).full, "Dispatch tells the worker to go on when Fix A and Fix B are merged.");
});

test("answerWait: a check after a merge has its own words, and the reply of the user keeps its words", () => {
  const facts = { editing: null, dirty: [], folders: ["Fix A", "Fix C"] };
  assert.equal(answerWait({ ...facts, regate: true })?.short, "The check after a merge waits: Fix A and Fix C use all work folders.");
  assert.match(answerWait({ ...facts, regate: true })?.full ?? "", /^The worker runs its check again when a work folder is free/);
  assert.equal(answerWait({ editing: null, dirty: [], regate: true, approval: "Fix B" })?.full, "The plan of Fix B stands above this reply in the queue, so its work run starts first. Then the worker runs its check again.");
  assert.equal(answerWait(facts)?.short, "Your answers wait: Fix A and Fix C use all work folders.");
});

test("folderWorkText: each use of a folder has one line", () => {
  const uses = ["start", "work", "held", "regate", "merge", "checks"] as const;
  assert.equal(new Set(uses.map(folderWorkText)).size, uses.length);
  assert.equal(folderWorkText("merge"), "Its merge runs now, with the check before it.");
  assert.equal(folderWorkText("regate"), "Its check runs again, because another task was merged after its first check.");
});
