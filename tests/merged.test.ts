// Tests of a task branch that the user merged with git outside Dispatch (src/merged.ts, ticket
// merged-outside): the words of the branch row, the rule that takes an old merge refusal from the
// card. The page checks read src/main.ts as text. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { autoMergeNote, clickHolds, conflictFiles, conflictFollowUp, conflictFollowUpLine, conflictFollowUpText, isConflictFollowUp, isMergeRefusal, mergedWords, mergeOffered, mergeParts, mergeTriedNow, missingFileGone, pushWords, refusalGoes } from "../src/merged.ts";
import { waitOf } from "../src/waitmark.ts";

const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

const DIRTY = "refused: the checkout has uncommitted changes; commit or stash them first:\n M .claude/mistakes.md\n M CLAUDE.md";
const GATE = "refused: the gate command failed with exit code 1, so nothing was merged (npm test; the log is C:\\p\\.dispatch\\merge\\t-1.log). Its last 40 lines:\nFAIL one";
const CONFLICT = "refused: the merge of task/t-1 into main does not apply; nothing was merged. Conflicts in:\nsrc/a.ts";
// Ticket merge-in-the-work-folder: the two refusals of the merge with Work folder on.
const FOLDER = "refused: the work folder of this project is in use (task t-1); the merge starts when it is free";
const MOVE = "refused: these uncommitted files of the project folder would be overwritten by the merge; commit, stash or undo them, then click Merge again: work-t-1.txt";

test("the merge of Dispatch keeps its words in the branch row", () => {
  assert.equal(mergedWords("done 5cb18fc 2026-11-14T18:10:00"), "merged 5cb18fc 2026-11-14T18:10:00");
  assert.equal(mergedWords("done nothing-to-merge 2026-11-14T18:10:00"), "merged nothing-to-merge 2026-11-14T18:10:00");
});

test("an outside merge by a merge commit names the commit", () => {
  assert.equal(mergedWords("outside 5cb18fc 2026-11-14T18:10:05Z"), "merged outside Dispatch · merge commit 5cb18fc · 2026-11-14T18:10:05Z");
  assert.deepEqual(mergeParts("outside 5cb18fc 2026-11-14T18:10:05Z"), { by: "outside", what: "5cb18fc", time: "2026-11-14T18:10:05Z" });
});

test("an outside fast-forward and an outside squash say how", () => {
  assert.equal(mergedWords("outside fast-forward 2026-11-14T18:10:05Z"), "merged outside Dispatch · fast-forward, no merge commit · 2026-11-14T18:10:05Z");
  assert.equal(mergedWords("outside same-changes 2026-11-14T18:10:05Z"), "merged outside Dispatch · its changes are in the base (squash or rebase) · 2026-11-14T18:10:05Z");
});

test("the refusal of uncommitted changes goes when the checkout is clean, and stays while it is not", () => {
  assert.equal(refusalGoes(DIRTY, { merged: false, dirty: [] }), true);
  assert.equal(refusalGoes(DIRTY, { merged: false, dirty: [" M CLAUDE.md"] }), false);
  // An untracked file does not stop the merge verb, so it does not keep the refusal.
  assert.equal(refusalGoes(DIRTY, { merged: false, dirty: ["?? notes.txt"] }), true);
});

test("a gate refusal and a conflict refusal stay while the branch is unmerged, and go at the merge", () => {
  for (const error of [GATE, CONFLICT]) {
    assert.equal(refusalGoes(error, { merged: false, dirty: [] }), false, error);
    assert.equal(refusalGoes(error, { merged: true, dirty: [] }), true, error);
  }
  assert.equal(refusalGoes(DIRTY, { merged: true, dirty: [" M CLAUDE.md"] }), true);
});

test("the refusals of the merge in the work folder stay while the branch is unmerged, and go at the merge", () => {
  for (const error of [FOLDER, MOVE]) {
    assert.equal(refusalGoes(error, { merged: false, dirty: [] }), false, error);
    assert.equal(refusalGoes(error, { merged: true, dirty: [] }), true, error);
  }
});

/** The tasks of a wait for a work folder, or null for any other text. */
const folderTasks = (text: string): string[] | null => {
  const wait = waitOf(text);
  return wait?.kind === "folder" ? wait.tasks : null;
};

test("waitOf gives the task that holds the work folder, and null for any other text", () => {
  assert.deepEqual(folderTasks(FOLDER), ["t-1"]);
  assert.deepEqual(folderTasks("refused: the work folder of this project is in use (task fix-login); the run starts when it is free"), ["fix-login"]);
  assert.equal(folderTasks(DIRTY), null);
  assert.equal(folderTasks(MOVE), null);
});

// Ticket the-page-lets-more-than-one-work-run: the refusals of the worker script with several work folders.
const ALL_FOLDERS = "refused: all 2 work folders of this project are in use (tasks t-8, t-9); the merge starts when one is free";
const SESSION_FOLDER = "refused: the work folder 2 of this project, where the session of this task runs, is in use (task t-1); the run starts when it is free";

test("waitOf reads the refusals of several work folders: (task X) and (tasks a, b)", () => {
  assert.deepEqual(folderTasks(SESSION_FOLDER), ["t-1"], "the folder of the session of the task");
  assert.deepEqual(folderTasks(ALL_FOLDERS), ["t-8", "t-9"]);
  assert.deepEqual(folderTasks("refused: all 4 work folders of this project are in use (tasks a, b, c, d); the run starts when one is free"), ["a", "b", "c", "d"]);
  assert.deepEqual(folderTasks("refused: all 3 work folders of this project are in use (tasks fix-login); the run starts when one is free"), ["fix-login"]);
  assert.equal(folderTasks("refused: the task t-1 works on the same files (src/a.ts); this work run starts when it has ended"), null, "the same files are no folder refusal");
  assert.equal(folderTasks(""), null);
});

// The fault search of 2026-12-23: a git command that still runs in a folder ends by itself (Refuse-Blocked
// and Enter-WorkFolder of the worker script), so its texts are a wait and no failed try.
test("waitOf takes a running git command in a folder as a wait", () => {
  for (const what of ["run", "merge"]) {
    assert.deepEqual(folderTasks(`refused: a git command still runs in the work folder of this project; the ${what} starts when it ends`), [], what);
    assert.deepEqual(folderTasks(`refused: a git command still runs in the work folder 2 of this project; the ${what} starts when it ends`), [], what);
    assert.deepEqual(folderTasks(`refused: none of the 2 work folders of this project is free. Work folder 1 is used by task t-1. A git command still runs in work folder 2. The ${what} starts when one is free`), ["t-1"], what);
  }
  assert.deepEqual(folderTasks("refused: a git command still runs in the merge folder of this project; the merge starts when it ends"), []);
  assert.deepEqual(folderTasks("refused: none of the 3 work folders of this project is free. Work folder 1 is used by task fix.login. Work folder 2 is used by task t-9. A git command still runs in work folder 3. The run starts when one is free; Dispatch keeps this reply and sends it then"), ["fix.login", "t-9"]);
  // Changes that a stopped git command left need the user: no wait.
  assert.equal(folderTasks("refused: none of the 2 work folders of this project is free. Work folder 1 is blocked: a stopped git command left 1 changed file there that git does not hold (a.txt); keep or undo it in D:\\p\\.dispatch\\work\\1, then delete index.lock. Work folder 2 is used by task t-1."), null);
  assert.equal(folderTasks("refused: the work folder of this project is blocked: a stopped git command left 1 changed file there that git does not hold (a.txt); keep or undo it in D:\\p\\.dispatch\\work\\1, then delete index.lock"), null);
});

// Ticket a-work-folder-that-only-merges: the refusals of a merge with "Merge folder" on.
const MERGE_FOLDER = "refused: the merge folder of this project is in use (task t-1); the merge starts when it is free";
const TASK_FOLDER = "refused: the work folder 2 of this project is in use (task t-8); the merge starts when it is free";
const MERGE_BLOCKED = "refused: the merge folder of this project is blocked: a stopped git command left 1 changed file there that git does not hold (a.txt); keep or undo it in D:\\p\\.dispatch\\work\\5, then delete index.lock";

test("the refusals of a merge in the merge folder: a wait names the task, and each goes at the merge", () => {
  assert.deepEqual(folderTasks(MERGE_FOLDER), ["t-1"]);
  assert.deepEqual(folderTasks(TASK_FOLDER), ["t-8"]);
  assert.equal(folderTasks(MERGE_BLOCKED), null, "a blocked merge folder waits for the user, not for a task");
  for (const error of [MERGE_FOLDER, TASK_FOLDER, MERGE_BLOCKED]) {
    assert.equal(isMergeRefusal(error), true, error);
    assert.equal(refusalGoes(error, { merged: false, dirty: [] }), false, error);
    assert.equal(refusalGoes(error, { merged: true, dirty: [] }), true, error);
  }
});

test("the refusal of all work folders is a merge refusal: it stays while the branch is unmerged, and goes at the merge", () => {
  assert.equal(refusalGoes(ALL_FOLDERS, { merged: false, dirty: [] }), false);
  assert.equal(refusalGoes(ALL_FOLDERS, { merged: true, dirty: [] }), true);
  assert.equal(refusalGoes(SESSION_FOLDER, { merged: true, dirty: [] }), false, "a run of the session is no merge refusal");
});

test("an error of another card is no merge refusal and stays", () => {
  const approve = "refused: the working tree of D:\\p has uncommitted changes; commit or stash them first (after Setup pipeline, …)";
  assert.equal(refusalGoes(approve, { merged: true, dirty: [] }), false);
  assert.equal(refusalGoes("Not started: the work run of x starts in this project now.", { merged: true, dirty: [] }), false);
});

test("main.ts: the branch row, the task lists and the refusal rule use the module", () => {
  assert.match(MAIN, /import \{ autoMergeNote, type AutoMergeFacts, clickHolds, type CommitPair, conflictFiles, conflictFollowUp, conflictFollowUpLine, conflictFollowUpText, isMergeRefusal, mergedWords, mergeTriedNow, missingFileGone, pushWords, refusalGoes \} from "\.\/merged";/);
  const row = MAIN.slice(MAIN.indexOf("function branchRow("), MAIN.indexOf("function stopRow("));
  assert.match(row, /mergedWords\(branch\.merge\)/);
  const store = MAIN.slice(MAIN.indexOf("function storeProjectTasks("), MAIN.indexOf("/** The last reply of the `task_list` command"));
  assert.match(store, /refusalGoes\(error, \{ merged: Boolean\(branch\.merge\), dirty: info\.leftovers \?\? record\.dirty \}\)/);
  // Every place that keeps a task list goes through the check.
  assert.equal(MAIN.match(/projectTasks\.set\(/g)?.length, 1);
  assert.equal(MAIN.match(/storeProjectTasks\(/g)?.length, 5);
});

// Ticket leftover-files-block-tasks (user decision 3): the merge waits only for changes in files
// that the branch changes; the refusal goes when those are gone, an untracked one counts too.
const TASK_DIRTY = "refused: the checkout has uncommitted changes in files that the branch changes; commit, stash or undo them first:\n M src/a.ts";

test("the new refusal of changes in files of the branch goes when they are gone", () => {
  assert.equal(refusalGoes(TASK_DIRTY, { merged: false, dirty: [] }), true);
  assert.equal(refusalGoes(TASK_DIRTY, { merged: false, dirty: [" M src/a.ts"] }), false);
  assert.equal(refusalGoes(TASK_DIRTY, { merged: false, dirty: ["?? src/a.ts"] }), false);
  assert.equal(refusalGoes(TASK_DIRTY, { merged: true, dirty: [" M src/a.ts"] }), true);
});

// Ticket merge-issue: the night of 2026-11-19 left these two lines on the cards after the files were back.
const NO_PLAN_ERROR = "no plan at D:\\Starminer\\.dispatch/plans/t-20261104T210804000Z-2fae6b07.md: The system cannot find the file specified. (os error 2)";
const NO_BRANCH_ERROR = "refused: the task t-20261028T030332690Z-f521a585 has no branch file";

test("a refusal for a missing plan or branch file goes when the file is back, and stays while it is missing", () => {
  assert.equal(missingFileGone(NO_PLAN_ERROR, { plan: false, branchFile: false }), false);
  assert.equal(missingFileGone(NO_PLAN_ERROR, { plan: true, branchFile: false }), true);
  assert.equal(missingFileGone(NO_BRANCH_ERROR, { plan: true, branchFile: false }), false);
  assert.equal(missingFileGone(NO_BRANCH_ERROR, { plan: false, branchFile: true }), true);
  assert.equal(missingFileGone(GATE, { plan: true, branchFile: true }), false, "another refusal is not about a missing file");
});

test("main.ts: each task list takes away a refusal whose missing file is back, also for a task without a branch", () => {
  const store = MAIN.slice(MAIN.indexOf("function storeProjectTasks("), MAIN.indexOf("/** The last reply of the `task_list` command"));
  const check = store.indexOf("missingFileGone(missing, { plan: Boolean(info.plan), branchFile: Boolean(info.branch) })");
  assert.ok(check > 0 && check < store.indexOf("if (!branch) continue;"), "the check runs before the tasks without a branch are skipped");
});

test("main.ts: the card takes the leftovers of the task for an old refusal", () => {
  assert.match(MAIN, /refusalGoes\(error, \{ merged: Boolean\(branch\.merge\), dirty: info\.leftovers \?\? record\.dirty \}\)/);
});

// Ticket simpler-process, change 4: the push line of the branch file in the words of the branch row,
// and the switches of the Setup dialog.
test("the push line gives the words of the branch row", () => {
  assert.deepEqual(pushWords("pushed origin/main 2026-11-17T10:00:00"), { words: "pushed to origin/main", failed: false });
  assert.deepEqual(pushWords("no-upstream"), { words: "no upstream branch, not pushed", failed: false });
  assert.deepEqual(pushWords("failed ! [rejected] main -> main (fetch first) (the log is C:\\p\\.dispatch\\merge\\t-1-push.log)"), { words: "push failed: ! [rejected] main -> main (fetch first) (the log is C:\\p\\.dispatch\\merge\\t-1-push.log)", failed: true });
  assert.equal(pushWords(""), null);
  assert.equal(pushWords("  "), null);
});

test("a push line of the merge verb is no merge refusal", () => {
  for (const line of ["pushed main to origin/main", "push failed: ! [rejected] main -> main (fetch first); main is merged on this computer only", "no push: main has no upstream branch"]) {
    assert.equal(refusalGoes(line, { merged: false, dirty: [] }), false, line);
  }
});

test("main.ts: the branch row shows the push line", () => {
  assert.match(MAIN, /pushWords\(branch\.push \?\? ""\)/);
});

test("index.html: the Setup dialog has the three switches of simpler-process", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  for (const option of ["startPlainPlans", "checksAtGate", "pushAfterMerge"]) {
    assert.match(html, new RegExp(`data-option="${option}"`), option);
  }
  const help = html.slice(html.indexOf("<h3>Project settings</h3>"), html.indexOf("<h3>The workspace</h3>"));
  for (const phrase of ["Start plans without decisions", "Checks at the gate", "Push after the merge"]) {
    assert.ok(help.includes(`<b>${phrase}.</b>`), phrase);
  }
  const night = html.slice(html.indexOf("<h3>Night mode</h3>"), html.indexOf("<h3>Tasks and chats of a column</h3>"));
  assert.match(night, /a merge of night mode also pushes/);
});

// Ticket create-project-settings-option-to-auto: the sentence of the merge card.
const AUTO = { on: true, gate: true, done: true, tried: false, held: false, folder: null };

test("autoMergeNote: no text with the switch off", () => {
  assert.equal(autoMergeNote({ ...AUTO, on: false }, "main"), "");
});

test("autoMergeNote: each state has its sentence", () => {
  assert.match(autoMergeNote({ ...AUTO, gate: false }, "main"), /needs a gate command.*Merge click/);
  assert.match(autoMergeNote({ ...AUTO, done: false }, "main"), /only a done report.*Merge click/);
  assert.match(autoMergeNote({ ...AUTO, tried: true }, "main"), /did not go through.*click Merge/);
  assert.match(autoMergeNote({ ...AUTO, held: true }, "trunk"), /checkout is on trunk.*uncommitted changes/);
  assert.match(autoMergeNote(AUTO, "main"), /starts when no other work runs/);
  // Ticket merge-in-the-work-folder: the wait for the work folder names the task that uses it.
  assert.match(autoMergeNote({ ...AUTO, held: true, folder: "t-1" }, "main"), /waits for the work folder, which t-1 uses, and tries again when it is free/);
});

// Ticket the-page-lets-more-than-one-work-run: with several work folders the card names the tasks that use them.
test("autoMergeNote: all work folders in use names the tasks, before the one-folder sentence", () => {
  assert.equal(autoMergeNote({ ...AUTO, held: true, folders: ["t-1", "t-2"] }, "main"), "Auto-merge waits for a work folder: t-1 and t-2 use them. It tries again when one is free.");
  assert.equal(autoMergeNote({ ...AUTO, held: true, folder: "t-0", folders: ["t-1", "t-2", "t-3"] }, "main"), "Auto-merge waits for a work folder: t-1, t-2 and t-3 use them. It tries again when one is free.");
  assert.match(autoMergeNote({ ...AUTO, held: true, folder: "t-1", folders: [] }, "main"), /waits for the work folder, which t-1 uses/, "an empty list changes nothing");
  assert.match(autoMergeNote({ ...AUTO, tried: true, folders: ["t-1", "t-2"] }, "main"), /did not go through/, "a try comes first");
  assert.match(autoMergeNote({ ...AUTO, folders: [] }, "main"), /starts when no other work runs/);
});

test("autoMergeNote: with the merge folder the note names it, and no work run holds the merge", () => {
  const own = { ...AUTO, mergeFolder: true };
  assert.equal(autoMergeNote(own, "main"), "Auto-merge starts in the merge folder when no other merge runs in this project.");
  assert.equal(autoMergeNote({ ...own, held: true, folder: "t-8" }, "main"), "Auto-merge waits for a folder that t-8 uses, and tries again when it is free.");
  assert.match(autoMergeNote({ ...own, tried: true }, "main"), /did not go through/);
  assert.match(autoMergeNote({ ...own, held: true }, "main"), /checkout is on main/);
  assert.equal(autoMergeNote({ ...AUTO, mergeFolder: false }, "main"), autoMergeNote(AUTO, "main"));
});

// Ticket the-merge-click-on-a-judge-file-task: the card says that an earlier Merge click still holds.
test("autoMergeNote: a kept Merge click comes first while the merge still comes", () => {
  const kept = { ...AUTO, clicked: "25 Dec, 17:37" };
  const holds = "Your Merge click of 25 Dec, 17:37 still holds.";
  assert.equal(clickHolds(kept.clicked), holds);
  assert.equal(clickHolds("") + clickHolds(undefined), "");
  for (const more of [{}, { held: true }, { folder: "t-1" }, { folders: ["t-1", "t-2"] }, { mergeFolder: true }, { mergeFolder: true, folder: "t-1" }]) {
    assert.equal(autoMergeNote({ ...kept, ...more }, "main"), `${holds} ${autoMergeNote({ ...AUTO, ...more }, "main")}`);
    assert.equal(autoMergeNote({ ...AUTO, ...more, clicked: "" }, "main"), autoMergeNote({ ...AUTO, ...more }, "main"));
  }
  for (const more of [{ on: false }, { gate: false }, { done: false }, { tried: true }]) {
    assert.equal(autoMergeNote({ ...kept, ...more }, "main"), autoMergeNote({ ...AUTO, ...more }, "main"), "no merge comes by itself");
  }
});

// Ticket a-task-that-repeats-its-gate-holds-the: the card of each held task names the task that merges first.
test("autoMergeNote: the merge waits for the task that checks again, until a time", () => {
  const hold = { title: "Blue buttons", until: "20:05" };
  const text = "Auto-merge waits for Blue buttons, which had to check again after another merge and merges first. It waits until 20:05 at the latest.";
  for (const more of [{}, { folder: "t-1" }, { folders: ["t-1", "t-2"] }, { mergeFolder: true }]) {
    assert.equal(autoMergeNote({ ...AUTO, ...more, hold }, "main"), `${text} A click on Merge works now.`);
  }
  assert.equal(autoMergeNote({ ...AUTO, held: true, hold }, "main"), text, "Merge cannot start now");
  assert.equal(autoMergeNote({ ...AUTO, clicked: "25 Dec, 17:37", hold }, "main"), `Your Merge click of 25 Dec, 17:37 still holds. ${text} A click on Merge works now.`);
  for (const more of [{ on: false }, { gate: false }, { done: false }, { tried: true }]) {
    assert.equal(autoMergeNote({ ...AUTO, ...more, hold }, "main"), autoMergeNote({ ...AUTO, ...more }, "main"), "no merge comes by itself");
  }
  assert.equal(autoMergeNote({ ...AUTO, hold: null }, "main"), autoMergeNote(AUTO, "main"));
});

test("main.ts: the card, its closed line and the Queue view get the hold, and not for the task that checks again", () => {
  const fn = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  assert.match(fn("shownMergeHold"), /hold && hold\.task !== task\.name \? \{ title: labelIn\(task\.project, hold\.task\), until: clockTime\(hold\.until\) \} : null/);
  assert.match(fn("autoMergeFacts"), /hold: task\.project \? shownMergeHold\(task, mergeHoldOf\(projectTaskList\(task\.project, false\)\)\) : null,/, "the sort of the list asks these facts, so the list comes without it");
  assert.match(fn("taskNow"), /comes \? "auto" : "click", hold: auto\.hold \}/);
  assert.match(fn("projectQueue"), /mergeHold: shownMergeHold\(task, hold\)/);
});

test("main.ts: the card shows the kept click, also during the new check run, and a fresh refusal is the try of its report", () => {
  assert.match(MAIN, /clicked: clickTime\(task\),/);
  assert.match(MAIN, /line\.textContent = \[recheck, clickHolds\(clickTime\(task\)\)\]/);
  const body = MAIN.slice(MAIN.indexOf("async function mergeTask("), MAIN.indexOf("function mergeCard("));
  assert.match(body, /freshOnly\(refusal\.tail\) && autoMergeFacts\(task\)\.on\) \{[^}]*regate = \{[^}]*\};[^}]*nightDone\.add\(mergeTryKey\(task\)\);/);
});

test("the Help says when a Merge click on a guarded file still holds", () => {
  const help = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const line = help.split(/\r?\n/).find((one) => one.includes("Auto-merge finished tasks</b> is off at the start")) ?? "";
  assert.match(line, /changed a guarded file .*needs your <b>Merge<\/b> click first/);
  assert.match(line, /only because the base branch moved, your click still holds after the new check run, while the changes of the task to these files stay the same; the task card says so/);
});

test("the Help says that the other tasks wait for a task that checks again, and when that ends", () => {
  const lines = readFileSync(new URL("../index.html", import.meta.url), "utf8").split(/\r?\n/);
  const auto = lines.find((one) => one.includes("Auto-merge finished tasks</b> is off at the start")) ?? "";
  assert.match(auto, /no other task of the project merges by itself: the task that checks again merges first, and each waiting task names it and the latest time/);
  assert.match(auto, /ends when that task is merged, stops, fails, asks a question or cannot merge, and at the latest 2 hours after/);
  assert.match(auto, /Your click on <b>Merge<\/b>, new work runs and your answers do not wait for it/);
  const together = lines.find((one) => one.includes("Merge finished tasks together</b> is off at the start")) ?? "";
  assert.match(together, /A task that had to check again after another merge merges alone first too/);
});

test("main.ts: a refusal for the work folder is no try of auto-merge", () => {
  const body = MAIN.slice(MAIN.indexOf("async function mergeTask("), MAIN.indexOf("function mergeCard("));
  assert.match(body, /const wait = waitOf\(refused\);\n\s*const holders = wait && pauseOf\(wait\);/);
  assert.match(body, /folderWaits\.set\(task, \{ holders, at: Date\.now\(\) \}\)/);
  assert.match(body, /nightDone\.delete\(mergeTryKey\(task\)\)/);
  const held = MAIN.slice(MAIN.indexOf("function mergeHeld("), MAIN.indexOf("function autoMergeFacts("));
  assert.match(held, /folderHolders\(task\)\.length > 0/);
  const facts = MAIN.slice(MAIN.indexOf("function autoMergeFacts("));
  assert.match(facts.slice(0, facts.indexOf("\n}\n")), /folders: holders\.length > 1 \? holders : \[\]/, "the card names every task that uses a work folder");
});

test("main.ts: night mode and auto-merge merge through task_auto_merge, the click through task_merge", () => {
  const body = MAIN.slice(MAIN.indexOf("async function mergeTask("), MAIN.indexOf("function mergeCard("));
  // Ticket fully-autonomous-merges-every-finished: the state of the switch goes with the automatic merge only.
  assert.match(body, /if \(by === "click"\) await call<string>\(host, "task_merge", \{ cwd, id: task\.name \}\);\s*else await call<string>\(host, "task_auto_merge", \{ cwd, id: task\.name, autonomous: autonomousMerges\(task\) \}\);/, "the judge files hold only night mode and auto-merge");
  assert.equal(MAIN.split('"task_merge"').length - 1, 1, "only a click sends it");
});

test("index.html: the Setup dialog and the Help name Auto-merge finished tasks", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /data-option="autoMerge"/);
  const help = html.slice(html.indexOf("<h3>Project settings</h3>"), html.indexOf("<h3>The workspace</h3>"));
  assert.ok(help.includes("<b>Auto-merge finished tasks.</b>"));
  assert.ok(help.includes("<b>Auto-merge finished tasks</b> is off at the start"));
});

// Ticket 1: no merge while the work run has not finished, or while an answer of the user waits.
test("Merge shows only for a done report with no answer in the queue or on its way", () => {
  const facts = { report: "done", stopped: false, queued: false, sending: false };
  assert.equal(mergeOffered(facts), true);
  for (const report of ["needs-decision", "waiting", "failed", "working", undefined]) {
    assert.equal(mergeOffered({ ...facts, report }), false, `report ${report}`);
  }
  assert.equal(mergeOffered({ ...facts, queued: true }), false, "an answer in the queue holds the merge");
  assert.equal(mergeOffered({ ...facts, sending: true }), false, "an answer on its way holds the merge");
  assert.equal(mergeOffered({ ...facts, report: "needs-decision", queued: true }), false, "the Starminer case");
});

test("a stopped task keeps its Merge (user decision 1 of ticket 1)", () => {
  assert.equal(mergeOffered({ report: undefined, stopped: true, queued: false, sending: false }), true);
  assert.equal(mergeOffered({ report: "needs-decision", stopped: true, queued: true, sending: false }), true);
});

test("main.ts: mergeWaits gives its rule the queue of answers", () => {
  const body = MAIN.slice(MAIN.indexOf("function mergeWaits("), MAIN.indexOf("function mergeTryKey("));
  assert.match(body, /mergeWaitsRule\(\{[\s\S]*queued: \(\) => queuedReplies\.has\(queueKey\(task\)\),\n\s*sending: \(\) => replySendingOf\(task\),/);
});

// Ticket a-finished-task-whose-merge-has-a: a merge refused for a conflict sends one follow-up to the
// work run; any other refusal sends nothing.
const PAIR = { base: "1a2b3c4", branch: "5d6e7f8" };
const MARKERS = "refused: the merge of task/t-1 into main would keep conflict markers in .dispatch/t-1.md; nothing was merged. Remove the lines that start with <<<<<<< or >>>>>>> from that file on both branches, then merge again";

test("conflictFiles gives the files of a conflict refusal, and null for any other text", () => {
  assert.deepEqual(conflictFiles(CONFLICT), ["src/a.ts"]);
  assert.deepEqual(conflictFiles("refused: the merge of task/t-1 into main does not apply; nothing was merged. Conflicts in:\r\nsrc/a.ts\r\nsrc/b.ts\r\n"), ["src/a.ts", "src/b.ts"]);
  for (const error of [GATE, DIRTY, FOLDER, MOVE, MARKERS, ""]) assert.equal(conflictFiles(error), null, error);
});

test("conflictFollowUp: a conflict refusal gives its files and a follow-up", () => {
  assert.deepEqual(conflictFollowUp(CONFLICT, PAIR, undefined), ["src/a.ts"]);
  // A new commit of the base or of the branch is a new pair: one more follow-up.
  assert.deepEqual(conflictFollowUp(CONFLICT, PAIR, { ...PAIR, base: "9999999" }), ["src/a.ts"]);
  assert.deepEqual(conflictFollowUp(CONFLICT, PAIR, { ...PAIR, branch: "9999999" }), ["src/a.ts"]);
});

test("conflictFollowUp: a failed gate, uncommitted files and a work folder in use give none", () => {
  const uncommitted = "refused: the checkout has uncommitted changes in files that the branch changes; commit, stash or undo them first:\n M src/a.ts";
  for (const error of [GATE, DIRTY, uncommitted, FOLDER, MOVE, MARKERS, "refused: all 2 work folders of this project are in use (tasks t-1, t-2); the merge starts when one is free"]) {
    assert.equal(conflictFollowUp(error, PAIR, undefined), null, error);
  }
});

test("conflictFollowUp: the same base and branch commits give none a second time", () => {
  assert.equal(conflictFollowUp(CONFLICT, PAIR, { ...PAIR }), null);
});

test("the follow-up asks the run to join, commit, report done, or ask the user", () => {
  const text = conflictFollowUpText("main", ["src/a.ts", "src/b.ts"]);
  assert.match(text, /these files changed on both sides: src\/a\.ts, src\/b\.ts/);
  assert.match(text, /Join main into the task branch as the note after this message says/);
  assert.match(text, /Keep the intent of both sides, and commit the merge on the task branch/);
  assert.match(text, /write the report again with state: done, and name the joined files/);
  assert.match(text, /ask the user under ## Questions/);
  assert.doesNotMatch(text, /"/, "a reply loses its quotes");
  const line = conflictFollowUpLine("t-1", "main", ["src/a.ts"]);
  assert.ok(isConflictFollowUp(line), line);
  assert.ok(!isConflictFollowUp("The user replied to t-1 in Dispatch."));
});

test("autoMergeNote: the conflict texts of the merge card say what Dispatch does, and no click Merge", () => {
  const joining = autoMergeNote({ ...AUTO, tried: true, conflict: "joining" }, "main");
  assert.equal(joining, "The merge had a conflict. Dispatch asked the task to join main into its branch; auto-merge tries again after its new report.");
  const again = autoMergeNote({ ...AUTO, tried: true, conflict: "again" }, "main");
  assert.equal(again, "The merge still has a conflict after the task joined main. Answer the task with a follow-up, or join the branch yourself.");
  for (const text of [joining, again]) assert.doesNotMatch(text, /click Merge/i);
  assert.match(autoMergeNote({ ...AUTO, tried: true }, "main"), /did not go through.*click Merge/, "another refusal keeps its text");
});

// Ticket new-tasks-and-answers-start-while-a: with the merge folder an answer can wait for the merge of its own task.
test("main.ts: no conflict message and no new check request goes out while an answer of the user waits", () => {
  const fn = (name: string) => MAIN.slice(MAIN.indexOf(`async function ${name}(`), MAIN.indexOf("\n}\n", MAIN.indexOf(`async function ${name}(`)));
  const conflict = fn("sendConflictFollowUp");
  const regate = fn("regateTask");
  const held = "if (replyComes(fresh)) return;";
  assert.ok(conflict.includes(held) && conflict.indexOf(held) < conflict.indexOf("changeCard(key, { conflict:"), "nothing is remembered as sent");
  assert.ok(regate.includes("if (replyComes(currentTask(task))) return;") && regate.indexOf("replyComes(") < regate.indexOf("changeCard(key, { regate:"));
  const at = MAIN.indexOf("function replyComes(");
  const body = MAIN.slice(at, MAIN.indexOf("\n}\n", at));
  assert.match(body, /!!task\.project\?\.mergeFolder && /, "switch off: as before");
  for (const fact of ["queuedReplyOf(task)", "replySendingOf(task)", "task.info?.kept"]) assert.ok(body.includes(fact), fact);
});

test("main.ts: mergeTask sends the conflict follow-up after the finally, through the queue, once per pair", () => {
  const body = MAIN.slice(MAIN.indexOf("async function mergeTask("), MAIN.indexOf("function mergeCard("));
  assert.match(body, /refused = String\(error\);/);
  assert.ok(body.indexOf("if (refused) await sendConflictFollowUp(task, refused);") > body.indexOf("} finally {"));
  const send = MAIN.slice(MAIN.indexOf("async function sendConflictFollowUp("), MAIN.indexOf("/** The merge of the task runs now"));
  assert.match(send, /const fresh = currentTask\(task\);/);
  assert.match(send, /conflictFollowUp\(error, pair, conflictSent\.get\(key\)\)/);
  const pairWrite = send.indexOf("changeCard(key, { conflict: { ...pair, modified, at: Date.now() } });");
  assert.ok(pairWrite > 0 && pairWrite < send.indexOf("await replyOrQueue("), "the pair is saved before the send");
  // Ticket the-host-keeps-the-re-gate-the-old-gate: the end of a merge takes the place off the board, a merge also the rest.
  const rankEnd = body.indexOf("changeCard(key, merged ? { rank: null, regate: null, conflict: null } : { rank: null });");
  assert.ok(rankEnd > body.indexOf("} finally {") && rankEnd < body.indexOf("await refreshTasks();"), "the place goes before the task read");
  assert.match(send, /replyOrQueue\(fresh, answeredRecord\(modified, \[\], new Map\(\), text\), text, conflictFollowUpLine\(fresh\.name, branch\.base, files\)\)/);
  // User decision 3: the pairs live on the board, for an older host in localStorage, so a restart sends no second follow-up.
  assert.match(MAIN, /const CONFLICT_SENT_KEY = "conflict-follow-ups";/);
  assert.match(MAIN, /localStorage\.setItem\(CONFLICT_SENT_KEY, /);
  assert.match(MAIN, /localStorage\.getItem\(CONFLICT_SENT_KEY\)/);
  // The pair falls back to the report time without the hashes of a newer host.
  assert.match(MAIN, /base: task\.info\?\.branch\?\.baseHead \|\| report, branch: task\.info\?\.branch\?\.branchHead \|\| report/);
  assert.match(MAIN, /conflict: conflictState\(task\),/);
});

// Ticket the-old-merge-refusal-shows-under-stop: the Stop row of a new run drops an old merge
// refusal, keeps the reason of a refused Stop, and its reason wraps inside the card.
test("isMergeRefusal: the merge refusals are true, a refused Stop and a start or reply refusal are false", () => {
  for (const error of [GATE, DIRTY, CONFLICT, FOLDER, MOVE, ALL_FOLDERS]) assert.equal(isMergeRefusal(error), true, error);
  // Ticket after-main-changed-a-script-checks-a: a failed check-again command is one too, and goes after the merge.
  const again = "refused: the check-again command failed with exit code 7, so nothing was merged (npm test; the log is C:\\p\\t-1-101.log). Its last 40 lines:\nbroken";
  assert.equal(isMergeRefusal(again), true);
  assert.equal(refusalGoes(again, { merged: true, dirty: [] }), true);
  assert.equal(refusalGoes(again, { merged: false, dirty: [] }), false);
  // Ticket dispatch-starts-the-groups-and-the-cards: a failed joined test too.
  const group = "refused: the group check failed with exit code 7, so t-1 was not merged (npm test; the log is C:\\p\\t-1-301.log). Tested together with: t-2. Its last 40 lines:\nbroken";
  assert.equal(isMergeRefusal(group), true);
  assert.equal(refusalGoes(group, { merged: true, dirty: [] }), true);
  assert.equal(refusalGoes(group, { merged: false, dirty: [] }), false);
  assert.equal(isMergeRefusal("refused: the worker of t-1 is not running"), false, "a refused Stop");
  assert.equal(isMergeRefusal("Not started: the work run of x starts in this project now."), false);
  assert.equal(isMergeRefusal(SESSION_FOLDER), false, "a run of the session is no merge refusal");
  assert.equal(isMergeRefusal(""), false);
});

test("main.ts: stopRow drops a merge refusal before it shows the reason of the row", () => {
  const start = MAIN.indexOf("function stopRow(");
  const body = MAIN.slice(start, MAIN.indexOf("\n}\n", start));
  assert.match(body, /if \(isMergeRefusal\(actionErrors\.get\(task\) \?\? ""\)\) actionErrors\.delete\(task\);\n\s*const error = actionError\(task\);/);
});

test("styles.css: the reason under the Stop row wraps inside the card", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const rule = /\.task-stop \.card-reason \{([^}]*)\}/.exec(css);
  assert.ok(rule, "the rule .task-stop .card-reason");
  assert.match(rule[1], /min-width: 0;/);
  assert.match(rule[1], /overflow-wrap: anywhere;/);
});

// Ticket fully-autonomous-merges-every-finished.
test("mergeTriedNow: a merge that stopped halfway waits for the click, and with Fully autonomous it gets one new try", () => {
  const facts = { tried: false, aborted: false, autonomous: false, again: false };
  for (const autonomous of [false, true]) {
    assert.equal(mergeTriedNow({ ...facts, autonomous }), false);
    assert.equal(mergeTriedNow({ ...facts, autonomous, tried: true }), true, "one try per report, also when the switch is on");
    assert.equal(mergeTriedNow({ ...facts, autonomous, tried: true, again: true }), true, "the new try did not go through");
  }
  for (const tried of [false, true]) {
    const stopped = { ...facts, tried, aborted: true };
    assert.equal(mergeTriedNow(stopped), true, "switch off: the user clicks Merge");
    assert.equal(mergeTriedNow({ ...stopped, autonomous: true }), false, "the new try comes, also after a restart");
    assert.equal(mergeTriedNow({ ...stopped, autonomous: true, again: true }), true, "a second stop waits");
    assert.equal(mergeTriedNow({ ...stopped, again: true }), true);
  }
});

test("autoMergeNote: with Fully autonomous on the note names that switch; without it each text stays", () => {
  const states = [{}, { done: false }, { tried: true, conflict: "joining" as const }, { hold: { title: "Blue buttons", until: "20:05" } }, { folders: ["t-1", "t-2"] }, { folder: "t-1" }, { mergeFolder: true, folder: "t-1" }, { held: true }, { mergeFolder: true }, { clicked: "25 Dec, 17:37" }];
  for (const more of states) {
    const off = autoMergeNote({ ...AUTO, ...more }, "main");
    assert.match(off, /auto-merge/i);
    assert.equal(autoMergeNote({ ...AUTO, ...more, autonomous: false, halfway: false }, "main"), off);
    assert.equal(autoMergeNote({ ...AUTO, ...more, autonomous: true }, "main"), off.replace(/auto-merge/i, "Fully autonomous"));
  }
  assert.equal(autoMergeNote({ ...AUTO, autonomous: true, tried: true }, "main"), "The automatic merge did not go through. Fix the cause, or click Merge.");
});

test("autoMergeNote: the new try of a merge that stopped halfway, until it was made", () => {
  const stopped = { ...AUTO, autonomous: true, halfway: true };
  assert.equal(autoMergeNote(stopped, "main"), "The last merge stopped halfway, so Dispatch tries it one more time. Fully autonomous starts when no other work runs in this project.");
  assert.match(autoMergeNote({ ...stopped, held: true }, "main"), /^The last merge stopped halfway, .* no uncommitted changes\.$/);
  assert.equal(autoMergeNote({ ...stopped, tried: true }, "main"), "The automatic merge did not go through. Fix the cause, or click Merge.");
});

test("main.ts: Fully autonomous counts as Auto-merge without a gate command for the card, the alert and the status line", () => {
  const fn = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  assert.match(fn("autonomousMerges"), /return autonomousOf\(taskHost\(task\), taskCwd\(task\)\);/);
  const facts = fn("autoMergeFacts");
  assert.match(facts, /on: autonomous \|\| \(task\.project \? task\.project\.autoMerge : autoMerge\),/);
  assert.match(facts, /gate: autonomous \|\| \(task\.project \? task\.project\.gate : gateCommand\)\.trim\(\) !== "",/);
  assert.match(facts, /autonomous,\s*halfway: autonomous && !!task\.info\?\.branch\?\.aborted,/);
  assert.match(fn("mergeTogether"), /"task_merge_group", \{ cwd, ids: names, autonomous: autonomousOf\(host, cwd\) \}\)/);
});

test("main.ts: the new try of a stopped merge is saved before the call, and a wait of the script takes it back", () => {
  const fn = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  assert.match(fn("mergeTried"), /mergeTriedNow\(\{\s*tried: nightDone\.has\(mergeTryKey\(task\)\),\s*aborted: !!task\.info\?\.branch\?\.aborted,\s*autonomous: autonomousMerges\(task\),\s*again: !!again && again\.modified === \(task\.info\?\.report\?\.modified \?\? 0\),/, "a new report gives a new try");
  assert.match(fn("halfwayKey"), /`halfway:\$\{projectKey\(/);
  assert.match(fn("markHalfway"), /if \(!task\.info\?\.branch\?\.aborted\) return;[^]*checkAgainSent\.set\([^]*saveOwnFacts\(\);/, "a restart keeps it");
  assert.match(fn("approvePlans"), /nightDone\.add\(mergeTryKey\(task\)\);\s*markHalfway\(task\);\s*void mergeTask\(/);
  const group = fn("mergeTogether");
  assert.ok(group.indexOf("markHalfway(task);") > 0 && group.indexOf("markHalfway(task);") < group.indexOf('"task_merge_group"'));
  assert.match(group, /if \(wait\) forgetHalfway\(task\);/, "a group that failed or stopped is a try");
  assert.match(fn("mergeTask"), /if \(wait && by !== "click"\) forgetHalfway\(task\);/);
});
