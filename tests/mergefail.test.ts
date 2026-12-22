// Tests of the refusal of a merge whose gate failed (src/mergefail.ts, ticket merge-fail-list): the
// parts of the refusal text of the worker script, the failed checks of the gate log, the fallback
// line and the cut. The fixture is the gate log of the refused merge of the user's screenshot. The
// page checks read src/main.ts as text; the test does not draw the card. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkAgainHeadline, checkAgainLine, checkAgainQueued, checkAgainRefusal, checkAgainText, EARLIER_CHOICE, FAIL_CUT, failLines, freshOnly, gateRefusal, isCheckAgain, isMergeMessage, lastLines, logName, mergeMessageLine, mergeMessageSent, refusalHeadline, regateText, groupAloneText, groupFailedLine, groupFailedQueued, groupHeadline, groupRefusal, groupRefusedWith, groupTestedWith, groupText, isGroupFailed } from "../src/mergefail.ts";
import { autoContinueLine } from "../src/mergewait.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const FIXTURE = read("./fixtures/merge-gate-fail.txt").replace(/\n$/, "").split("\n");
const MAIN = read("../src/main.ts");
const GATE = "node scripts/merge-check.mjs . --gate auto --merged";
const LOG = "D:\\projects\\game\\.dispatch\\merge\\t-1.log";

const COPY = "D:\\projects\\game\\.dispatch\\merge\\t-1-failed";
const MISSING =
  " The file .claude\\state\\session-log names the log logs/t-9.md, and the merged code has no such file: the task t-1 added no log of its own in that folder, so the gate had no log of this task to write into.";
const UNDO = "error: Entry 'logs/gate.md' not uptodate. Cannot merge.; fatal: Could not reset index file to revision 'HEAD'";

/**
 * The refusal as the worker script writes it to stderr: `Refuse` adds `refused: `, the tail joined
 * with LF. `copy` and `undo` are the parts of ticket a-failed-merge-gate-undoes-the-merge; an older
 * host writes neither.
 */
const refusal = (gate: string, lines: readonly string[], code = 1, end = "\n", parts: { copy?: string; undo?: string; missing?: boolean } = {}) =>
  `refused: the gate command failed with exit code ${code}, so nothing was merged (${gate}; the log is ${LOG}${parts.copy ? `; the copy is ${parts.copy}` : ""}).` +
  `${parts.missing ? MISSING : ""}` +
  `${parts.undo ? ` Dispatch could not undo the merge, so the project folder still has the open merge: ${parts.undo}. Run git merge --abort there.` : ""}` +
  ` Its last 40 lines:${end}${lines.join(end)}`;

test("the fixture is the 12-line gate log of the screenshot", () => {
  assert.equal(FIXTURE.length, 12);
  assert.equal(FIXTURE[11], "FAIL");
});

test("a gate refusal gives the exit code, the gate, the log path and the 12 tail lines", () => {
  const parts = gateRefusal(refusal(GATE, FIXTURE));
  assert.ok(parts);
  assert.equal(parts.code, 1);
  assert.equal(parts.gate, GATE);
  assert.equal(parts.log, LOG);
  assert.deepEqual(parts.tail, FIXTURE);
  assert.equal(refusalHeadline(parts), "refused: the gate command failed with exit code 1, so nothing was merged.");
  assert.equal(logName(parts.log), "t-1.log");
});

test("the list of the fixture has the FAIL lines only, in order, without the bare verdict", () => {
  const lines = failLines(gateRefusal(refusal(GATE, FIXTURE))!.tail);
  assert.deepEqual(
    lines.map((line) => line.full.split(":")[0]),
    ["fresh", "nettest", "review", "log-check"],
  );
  assert.ok(lines.every((line) => line.full !== "FAIL"));
  assert.ok(!lines.some((line) => line.full.startsWith("tests:")), "the line '0 failed' is no failure");
  assert.ok(!lines.some((line) => line.full.startsWith("behind:")), "a passed line is not listed");
});

test("a gate command with ; and ) inside still gives the right log path", () => {
  const gate = "cmd /c (npm test; echo done) & exit 1";
  const parts = gateRefusal(refusal(gate, FIXTURE));
  assert.ok(parts);
  assert.equal(parts.gate, gate);
  assert.equal(parts.log, LOG);
});

test("a refusal with the copy gives the copy folder and the same log path and gate", () => {
  const gate = "cmd /c (npm test; echo done) & exit 1";
  const parts = gateRefusal(refusal(gate, FIXTURE, 1, "\n", { copy: COPY }));
  assert.ok(parts);
  assert.equal(parts.gate, gate);
  assert.equal(parts.log, LOG);
  assert.equal(parts.copy, COPY);
  assert.equal(parts.undo, "");
  assert.deepEqual(parts.tail, FIXTURE);
  assert.equal(logName(parts.copy), "t-1-failed");
  assert.equal(refusalHeadline(parts), "refused: the gate command failed with exit code 1, so nothing was merged.");
});

test("a refusal whose undo failed gives git's message, and the headline says so", () => {
  const parts = gateRefusal(refusal(GATE, FIXTURE, 1, "\n", { copy: COPY, undo: UNDO }));
  assert.ok(parts);
  assert.equal(parts.gate, GATE);
  assert.equal(parts.log, LOG);
  assert.equal(parts.copy, COPY);
  assert.equal(parts.undo, UNDO);
  assert.deepEqual(parts.tail, FIXTURE);
  assert.equal(
    refusalHeadline(parts),
    `refused: the gate command failed with exit code 1, so nothing was merged. Dispatch could not undo the merge, so the project folder still has the open merge: ${UNDO}. Run git merge --abort there.`,
  );
});

test("the refusal of an older host has no copy and no undo message", () => {
  const parts = gateRefusal(refusal(GATE, FIXTURE));
  assert.ok(parts);
  assert.equal(parts.copy, "");
  assert.equal(parts.undo, "");
  assert.equal(parts.missing, "");
  assert.equal(parts.log, LOG);
});

test("a refusal with CRLF gives the same lines", () => {
  const parts = gateRefusal(refusal(GATE, FIXTURE, 1, "\r\n"));
  assert.ok(parts);
  assert.deepEqual(parts.tail, FIXTURE);
});

test("a refusal for another reason gives null and keeps its text", () => {
  assert.equal(gateRefusal("refused: the checkout has uncommitted changes; commit or stash them first:\n M README.md"), null);
  assert.equal(gateRefusal("refused: the merge of task/x into main does not apply; nothing was merged. Conflicts in:\nsrc/a.ts"), null);
  assert.equal(gateRefusal("refused: the checkout is on task/y, not on the base main; Dispatch switches back when the work run has ended"), null);
});

test("a tail without a FAIL line gives one line with the last line of the log", () => {
  const lines = failLines(["build: ok", "tests: 3 failed", "stopped after 60 s: the time limit of the measuring commands", ""]);
  assert.deepEqual(lines.map((line) => line.text), ["No line of the log says FAIL. Its last line: stopped after 60 s: the time limit of the measuring commands"]);
  assert.deepEqual(failLines([]).map((line) => line.text), ["No line of the log says FAIL, and the log has no lines."]);
});

test("a long line is cut with an ellipsis and keeps its whole text for the tooltip", () => {
  const long = FIXTURE.find((line) => line.startsWith("log-check:"))!;
  assert.ok(long.length > FAIL_CUT);
  const [line] = failLines([long]);
  assert.equal(line.text.length, FAIL_CUT);
  assert.ok(line.text.endsWith("…"));
  assert.equal(line.full, long);
  const short = failLines(["fresh: FAIL no time"])[0];
  assert.equal(short.text, short.full);
});

// Ticket auto-merge-keep-finish-order-and-re-gate: a refusal only for "fresh" gets a new gate run.
test("freshOnly: true only when the one failed check is the fresh line", () => {
  const fresh = "fresh: FAIL main's side of the merge changed 3 files a gate run uses";
  assert.equal(freshOnly(["build: ok", fresh, "tests: 0 failed", "FAIL"]), true);
  assert.equal(freshOnly([fresh]), true);
  assert.equal(freshOnly(FIXTURE), false, "the fixture has four FAIL lines");
  assert.equal(freshOnly(["build: ok", "tests: 3 failed", "stopped after 60 s"]), false, "no FAIL line");
  assert.equal(freshOnly([]), false);
  assert.equal(freshOnly(["freshness: FAIL x"]), false);
});

test("the merge card uses the module, and actionError is unchanged", () => {
  const card = MAIN.slice(MAIN.indexOf("function mergeCard("), MAIN.indexOf("function branchRow("));
  assert.match(card, /gateRefusal\(/);
  assert.match(card, /failLines\(/);
  assert.match(card, /merge-fails/);
  assert.match(card, /Gate log/);
  assert.match(card, /openViewer\(/);
  assert.match(card, /Saved copy/);
  assert.match(card, /openPath\(refusal\.copy\)/);
  const error = MAIN.slice(MAIN.indexOf("function actionError("), MAIN.indexOf("\n}\n", MAIN.indexOf("function actionError(")));
  assert.equal(
    error.replace(/\s+/g, " "),
    'function actionError(task: Task): HTMLElement | null { const error = actionErrors.get(task.name); if (!error) return null; const reason = document.createElement("div"); reason.className = "card-reason"; reason.textContent = labelledText(error, task.project?.tickets ?? []); return reason;',
  );
});

test("main.ts: a fresh-only refusal sends the re-gate reply once per base commit, and the card shows it as old", () => {
  const merge = MAIN.slice(MAIN.indexOf("async function mergeTask("), MAIN.indexOf("function mergeCard("));
  assert.match(merge, /freshOnly\(refusal\.tail\)/);
  const end = merge.indexOf("} finally {");
  assert.ok(merge.indexOf("regateTask(") > end, "the reply goes out after the finally block");
  const regate = MAIN.slice(MAIN.indexOf("async function regateTask("), MAIN.indexOf("\n}\n", MAIN.indexOf("async function regateTask(")));
  assert.match(regate, /regated\.get\(key\)\?\.head === head\) return;/);
  const headWrite = regate.indexOf("changeCard(key, { regate: { head, at: sentAt } });");
  assert.ok(headWrite > 0 && headWrite < regate.indexOf("await "), "the commit stands on the board before the first await");
  const store = MAIN.slice(MAIN.indexOf("function storeProjectTasks("), MAIN.indexOf("\n}\n", MAIN.indexOf("function storeProjectTasks(")));
  assert.match(store, /if \(branch\.merge && \(regated\.has\(card\)[^;]*writesQueue\(record\.host\)\) changeCard\(card, \{ regate: null, rank: null, conflict: null \}\);/);
  assert.match(regate, /taskAction\(task, "task_reply", \{ id: task\.name, text: regateText\(base\) \}, line\)/);
  const card = MAIN.slice(MAIN.indexOf("function mergeCard("), MAIN.indexOf("function branchRow("));
  assert.ok(card.includes("function refusalBlock("), "refusalBlock stands between mergeCard and branchRow");
  assert.match(card, /Refused before the new gate run/);
  assert.match(card, /Dispatch asked the work run for a new gate run on/);
});

// Ticket a-repeated-check-takes-the-same-tests-as: a new gate run after a merge takes the earlier choice.
test("regateText: asks for the new gate run and says that the earlier choice of checks holds", () => {
  const text = regateText("main");
  assert.match(text, /^main changed after your gate\. Run build, tests and nettest\.ps1 -Gate again on the merged code, then commit\./);
  assert.match(text, /choice of checks that the user already gave for this task still holds/);
  assert.match(text, /Run the same checks/);
  assert.match(text, /Do not ask for the choice again/);
  assert.match(text, /## Check result/);
  assert.match(text, /earlier choice/);
  assert.match(text, /no earlier choice exists/);
  assert.match(text, /list of files that the task changed is different now/);
});

test("main.ts: the card names the earlier choice only when the report had a check result", () => {
  const regate = MAIN.slice(MAIN.indexOf("async function regateTask("), MAIN.indexOf("\n}\n", MAIN.indexOf("async function regateTask(")));
  const choice = "const choice = (task.info?.checkResult ?? []).some((line) => line.trim() !== \"\");";
  assert.ok(regate.includes(choice), "choice comes from checkResult");
  assert.ok(regate.indexOf(choice) < regate.indexOf("await "), "read before the first await");
  assert.match(regate, /changeCard\(key, \{ regate: \{ head, at: sentAt, old: \{ error, logTime, choice \} \} \}\)/);
  assert.match(MAIN, /if \(old\.choice\) \{[^}]*textContent = EARLIER_CHOICE;[^}]*card\.prepend\(/);
  assert.equal(EARLIER_CHOICE, "Checks again with your earlier choice");
});

const HEADLINE = "refused: the gate command failed with exit code 1, so nothing was merged.";
const GATE2 = "cmd /c (npm test; echo done) & exit 1";

test("the missing-log sentence without copy (Gate-InWorkFolder form)", () => {
  const parts = gateRefusal(refusal(GATE2, FIXTURE, 1, "\n", { missing: true }));
  assert.ok(parts);
  assert.equal(parts.code, 1);
  assert.equal(parts.gate, GATE2);
  assert.equal(parts.log, LOG);
  assert.equal(parts.copy, "");
  assert.equal(parts.undo, "");
  assert.equal(parts.missing, MISSING.trim());
  assert.deepEqual(parts.tail, FIXTURE);
  assert.equal(refusalHeadline(parts), `${HEADLINE}${MISSING}`);
});

test("the missing-log sentence with the copy (Merge-Branch form)", () => {
  const parts = gateRefusal(refusal(GATE2, FIXTURE, 1, "\n", { copy: COPY, missing: true }));
  assert.ok(parts);
  assert.equal(parts.gate, GATE2);
  assert.equal(parts.log, LOG);
  assert.equal(parts.copy, COPY);
  assert.equal(parts.undo, "");
  assert.equal(parts.missing, MISSING.trim());
  assert.deepEqual(parts.tail, FIXTURE);
  assert.equal(refusalHeadline(parts), `${HEADLINE}${MISSING}`);
});

test("the missing-log sentence with the copy and the undo sentence", () => {
  const parts = gateRefusal(refusal(GATE2, FIXTURE, 1, "\n", { copy: COPY, undo: UNDO, missing: true }));
  assert.ok(parts);
  assert.equal(parts.copy, COPY);
  assert.equal(parts.undo, UNDO);
  assert.equal(parts.missing, MISSING.trim());
  assert.equal(
    refusalHeadline(parts),
    `${HEADLINE}${MISSING} Dispatch could not undo the merge, so the project folder still has the open merge: ${UNDO}. Run git merge --abort there.`,
  );
});

test("a fresh-only tail still gives freshOnly through a refusal with the missing-log sentence", () => {
  const tail = ["build: ok", "fresh: FAIL main's side of the merge changed 3 files a gate run uses", "FAIL"];
  const parts = gateRefusal(refusal(GATE2, tail, 1, "\n", { copy: COPY, missing: true }));
  assert.ok(parts);
  assert.equal(freshOnly(parts.tail), true);
});

test("the script still holds the fixed start and end of the missing-log sentence", () => {
  const rs = read("../src-tauri/src/core/pipeline.rs");
  assert.ok(rs.includes(' The file .claude\\state\\session-log names the log $($pointer.Rel), and the merged code has no such file: the task $Id added no log of its own in that folder, so the gate had no log of this task to write into."'));
});

test("the message from the Merge card: its triage line, its test and its sent line", () => {
  const line = mergeMessageLine("t-1", "Fix the gate, then commit.");
  assert.equal(line, "The user sent a message from the Merge card of t-1 in Dispatch: Fix the gate, then commit.");
  assert.equal(isMergeMessage(line), true);
  assert.equal(isMergeMessage("The user replied to t-1 in Dispatch."), false);
  assert.equal(isMergeMessage(autoContinueLine("t-1", ["t-2"])), false);
  assert.equal(mergeMessageSent("06:55", "hi"), "Your message went to the worker at 06:55: hi");
});

test("main.ts: the merge card has a message box with Send that goes through replyOrQueue", () => {
  const card = MAIN.slice(MAIN.indexOf("function mergeCard("), MAIN.indexOf("function branchRow("));
  assert.match(card, /merge-message/);
  assert.match(card, /"Send"/);
  assert.match(card, /replyOrQueue\(/);
});

// Ticket after-main-changed-a-script-checks-a: a check-again command that failed on the merged code.
const AGAIN_LOG = "D:\\projects\\game\\.dispatch\\merge\\t-1-102.log";
const againRefusal = (command: string, lines: readonly string[], end = "\n") =>
  `refused: the check-again command failed with exit code 7, so nothing was merged (${command}; the log is ${AGAIN_LOG}). Its last 40 lines:${end}${lines.join(end)}${end}`;

test("a refusal of a check-again command gives the command, the exit code, the log and the lines; no gate refusal", () => {
  const command = 'cmd /c (npm run "net test"; echo done) & exit 7';
  for (const end of ["\n", "\r\n"]) {
    const text = againRefusal(command, ["net-join: broken", "fresh: FAIL x"], end);
    assert.deepEqual(checkAgainRefusal(text), { code: 7, command, log: AGAIN_LOG, tail: ["net-join: broken", "fresh: FAIL x"] });
    assert.equal(gateRefusal(text), null);
  }
  assert.equal(checkAgainRefusal(refusal(GATE, FIXTURE)), null, "a gate refusal is none");
  assert.equal(checkAgainRefusal(""), null);
  assert.equal(checkAgainHeadline("main", checkAgainRefusal(againRefusal("x", []))!), "refused: main changed, and a check command failed with exit code 7, so nothing was merged.");
});

test("the script still writes the refusal text that checkAgainRefusal reads", () => {
  const rs = read("../src-tauri/src/core/pipeline.rs");
  assert.ok(rs.includes('return "the check-again command failed with exit code $code, so nothing was merged ($command; the log is $log). Its last 40 lines:`n$tail"'));
});

test("the worker gets the failed command, its log and its last lines, in one line without double quotes", () => {
  const text = checkAgainText("main", checkAgainRefusal(againRefusal('npm run "net test"', ["", "net-join: \u001b[31mbroken\u001b[0m", "3 of 40 failed"]))!);
  assert.match(text, /^main changed after your gate/);
  assert.ok(text.includes(`failed with exit code 7, so nothing was merged: npm run 'net test' (the whole output is in ${AGAIN_LOG})`), text);
  assert.ok(text.includes("Its last lines: net-join: broken / 3 of 40 failed."), text);
  assert.match(text, /write the report again with state: done/);
  assert.match(text, /ask the user under ## Questions/);
  assert.doesNotMatch(text, /["\r\n\u001b]/);
  assert.match(checkAgainText("main", { code: 1, command: "x", log: AGAIN_LOG, tail: [] }), /It gave no output\./);
});

test("the message stays short enough for a command line: 20 lines, 200 characters each, 3,000 in all", () => {
  const many = Array.from({ length: 40 }, (_, n) => `line ${n + 1}`);
  assert.deepEqual(lastLines(many), many.slice(20), "the newest lines stay");
  const long = Array.from({ length: 40 }, (_, n) => `${n} `.padEnd(900, "x"));
  const lines = lastLines(long);
  assert.ok(lines.every((line) => line.length <= FAIL_CUT));
  assert.ok(lines.join(" / ").length <= 3000 && lines.length > 10, `${lines.length} lines`);
  assert.ok(lines[lines.length - 1].startsWith("39 "));
  assert.ok(checkAgainText("main", { code: 1, command: "y".repeat(7000), log: AGAIN_LOG, tail: long }).length < 6000);
});

test("the lines for triage: sent by Dispatch, and waiting in the queue", () => {
  const line = checkAgainLine("t-1", "main", "npm test");
  assert.ok(isCheckAgain(line) && line.includes("npm test"), line);
  assert.equal(isCheckAgain("The user replied to t-1 in Dispatch."), false);
  assert.match(checkAgainQueued("t-1", "The checkout is on task/t-2."), /^A check command of t-1 failed after its base changed\. The checkout is on task\/t-2\. Dispatch sends it to the work run then by itself/);
});

test("main.ts: a failed check goes to the worker after the finally, once per pair of commits, through the queue", () => {
  const merge = MAIN.slice(MAIN.indexOf("async function mergeTask("), MAIN.indexOf("function mergeCard("));
  assert.ok(merge.indexOf("if (refused) await sendFailedCheck(task, refused);") > merge.indexOf("if (regate) await regateTask("));
  const at = MAIN.indexOf("async function sendFailedCheck(");
  const send = MAIN.slice(at, MAIN.indexOf("\n}\n", at));
  assert.match(send, /if \(!branch \|\| failedCheckSent\(fresh\) \|\| replyComes\(fresh\)\) return;/);
  assert.ok(send.indexOf("failedCheckSent(") < send.indexOf("checkAgainSent.set(") && send.indexOf("saveOwnFacts();") < send.indexOf("await replyOrQueue("), "the pair is saved before the send");
  assert.match(MAIN, /return `again:\$\{projectKey\(/, "its own key, so a conflict of the same commits still goes out");
  assert.match(MAIN, /return !!sent && sent\.base === pair\.base && sent\.branch === pair\.branch;/);
  const queue = MAIN.slice(MAIN.indexOf("function queueReply("), MAIN.indexOf("function queuedReplyOf("));
  assert.match(queue, /isCheckAgain\(line\)\s*\? checkAgainQueued\(task\.name, wait\)/);
  const card = MAIN.slice(MAIN.indexOf("function mergeCard("), MAIN.indexOf("function branchRow("));
  assert.match(card, /checkAgainBlock\(task, again\)/);
  assert.match(card, /"Check log"/);
});

// Ticket dispatch-starts-the-groups-and-the-cards: the task that broke the test of the joined code.
const GROUP_LOG = "D:\\projects\\game\\.dispatch\\merge\\t-3-301.log";
const groupError = (command: string, others: string, lines: readonly string[], end = "\n") =>
  `refused: the group check failed with exit code 7, so t-3 was not merged (${command}; the log is ${GROUP_LOG}). Tested together with: ${others}. Its last 40 lines:${end}${lines.join(end)}${end}`;

test("a refusal of the joined test gives the command, the exit code, the log, the other tasks and the lines", () => {
  const command = 'cmd /c (npm run "net test"; echo done). Tested together with: x & exit 7';
  for (const end of ["\n", "\r\n"]) {
    const text = groupError(command, "t-1, release-1.2.3", ["net-join: broken", "fresh: FAIL x"], end);
    assert.deepEqual(groupRefusal(text), { code: 7, command, log: GROUP_LOG, tail: ["net-join: broken", "fresh: FAIL x"], others: ["t-1", "release-1.2.3"] });
    assert.equal(gateRefusal(text), null);
    assert.equal(checkAgainRefusal(text), null);
  }
  assert.deepEqual(groupRefusal(groupError("x", "no other task", []))?.others, []);
  assert.equal(groupRefusal(againRefusal("x", [])), null, "a failed check-again command is none");
  assert.equal(groupRefusal(""), null);
});

test("the script still writes the refusal text that groupRefusal reads", () => {
  const rs = read("../src-tauri/src/core/pipeline.rs");
  assert.ok(rs.includes('"the group check failed with exit code $($failed.Code), so $($Task.Id) was not merged ($($failed.Command); the log is $log). Tested together with: $with. Its last 40 lines:`n$($failed.Tail)"'));
  assert.ok(rs.includes("if (-not $with) { $with = 'no other task' }"));
});

test("the card of a failed joined test names the other tasks, and the worker gets the failure in one line", () => {
  const refusal = groupRefusal(groupError('npm run "net test"', "t-1, t-2", ["", "net-join: \u001b[31mbroken\u001b[0m", "3 of 40 failed"]))!;
  assert.equal(groupHeadline("main", refusal), "refused: the joined test failed with exit code 7, so this task is not in main.");
  assert.equal(groupTestedWith(["Add the shop", "Fix the map"]), "Tested together with: Add the shop, Fix the map.");
  assert.equal(groupTestedWith([]), "Tested alone, after the other tasks.");
  const text = groupText("main", refusal);
  assert.ok(text.includes("This task failed the test together with: t-1, t-2."), text);
  assert.ok(text.includes(`failed with exit code 7, so this task was not merged: npm run 'net test' (the whole output is in ${GROUP_LOG})`), text);
  assert.ok(text.includes("Its last lines: net-join: broken / 3 of 40 failed."), text);
  assert.match(text, /write the report again with state: done/);
  assert.match(text, /ask the user under ## Questions/);
  assert.doesNotMatch(text, /["\r\n\u001b]/);
  assert.match(groupText("main", { ...refusal, others: [], tail: [] }), /failed the test alone on main\..*It gave no output\./);
  assert.ok(groupText("main", { ...refusal, command: "y".repeat(7000), tail: Array.from({ length: 40 }, () => "x".repeat(900)) }).length < 6000);
});

test("the lines for triage of a failed joined test have a start of their own", () => {
  const line = groupFailedLine("t-3", "main", "npm test");
  assert.ok(isGroupFailed(line) && line.includes("npm test"), line);
  assert.equal(isCheckAgain(line), false);
  assert.equal(isGroupFailed(checkAgainLine("t-3", "main", "npm test")), false);
  assert.match(groupFailedQueued("t-3", "The checkout is on task/t-2."), /^t-3 broke the joined test of several finished tasks\. The checkout is on task\/t-2\. Dispatch sends it to the work run then by itself/);
});

test("the card says why the tasks of a group merge one at a time", () => {
  assert.equal(
    groupAloneText("this project names no test for the joined code; write its commands into .dispatch\\group-check.txt\r\nat line 3"),
    "Dispatch merges the finished tasks one at a time now, because they could not merge together: this project names no test for the joined code; write its commands into .dispatch\\group-check.txt.",
  );
  assert.match(groupAloneText("refused: a change is in the way."), /together: a change is in the way\.$/);
});

test("main.ts: the poll starts a group, and each result of it goes to its own card", () => {
  const fn = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  const poll = fn("approvePlans");
  assert.match(poll, /const group = mergeGroupOf\(stepFacts\(project, tasks, busy\), task\.name\)/);
  assert.match(poll, /if \(group\.length > 1\) \{\s*void mergeTogether\(project, group, night \? "night" : "auto"\);\s*continue;/);
  assert.equal(MAIN.split(" mergeTogether(").length - 1, 2, "only the poll starts a group: a click merges one task");
  const group = fn("mergeTogether");
  const call = group.indexOf('"task_merge_group"');
  assert.ok(group.indexOf("nightDone.add(mergeTryKey(task));") < call && group.indexOf("busyTasks.add(task.name);") < call, "each task counts as tried and busy before the call");
  assert.ok(group.indexOf('"task_pick_choice"') < call, "the choice of the picked checks goes first");
  // Without the mark taken away a waiting task never merges by itself; without `mergesAlone` the same group comes again at each poll.
  assert.match(group, /\} else \{[^}]*?again\(task\);\s*const holders = folderRefusal\(result\?\.text \?\? ""\);/);
  assert.match(group, /merged\.size === 0 && refused\.size === 0 && !held\) \{\s*mergesAlone\.set\(mergeTryKey\(tasks\[0\]\)/);
  assert.match(group, /tasks\.forEach\(again\);[^]*?if \(mergeRefusal\(String\(error\)\) === null\) for \(const task of tasks\) mergesAlone\.set\(mergeTryKey\(task\), String\(error\)\);/);
  const end = group.indexOf("} finally {");
  assert.ok(end > 0 && group.indexOf("sendGroupFailed(") > end && group.indexOf("sendConflictFollowUp(") > end, "the messages go out after the finally block");
  const facts = fn("stepFacts");
  assert.match(facts, /mergeGroup: project\.mergeGroup,\s*groupSize: project\.groupSize,/);
  assert.match(facts, /alone: mergesAlone\.has\(mergeTryKey\(task\)\)/);
  assert.match(MAIN, /mergeGroup: reply\.mergeGroup \?\? \[\],\s*groupSize: reply\.groupSize \?\? 0,/, "an older host has no group");
});

test("main.ts: the failed joined test goes to the worker once per pair of commits, and stays on the card meanwhile", () => {
  const fn = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`)).split("\n}\n")[0];
  const send = fn("sendGroupFailed");
  assert.match(send, /if \(!branch \|\| groupFailedSent\(fresh\) \|\| replyComes\(fresh\)\) return;/);
  assert.ok(send.indexOf("groupFailedSent(") < send.indexOf("checkAgainSent.set(") && send.indexOf("saveOwnFacts();") < send.indexOf("await replyOrQueue("), "the pair is saved before the send");
  assert.ok(send.indexOf("old: { error, logTime") < send.indexOf("groupFailedSent("), "the refusal is kept also without a message");
  assert.match(fn("groupFailedKey"), /`group:\$\{projectKey\(/);
  assert.match(fn("queueReply"), /isGroupFailed\(line\)\s*\? groupFailedQueued\(task\.name, wait\)/);
  assert.match(fn("sendQueuedReply"), /\|\| isGroupFailed\(reply\.line\) \|\|[^?]*\? reply\.line :/, "the line goes word for word");
  assert.match(fn("mergeCard"), /groupBlock\(task, group\)/);
  assert.match(fn("mergeCard"), /const error = failedNow \? null : actionError\(task\);/, "an error of the message stands below the failed test, not in its place");
  assert.match(fn("groupBlock"), /groupTestedWith\(titles\)/);
  assert.match(MAIN, /const group = mergeWaits\(task\) \? null : oldGroupOf\(task\);/);
  assert.match(MAIN, /together: groupOf\(task\)\.filter\(\(name\) => name !== task\.name\)\.map\(\(name\) => labelIn\(task\.project, name\)\)/);
});

test("the refusal of a bad task names every task of the joined test, not only the ones of its last part", () => {
  const command = "node test.mjs; echo Tested together with: x";
  for (const end of ["\n", "\r\n"]) {
    const text = groupError(command, "t-1, t-2", ["bad.txt is there"], end);
    assert.deepEqual(groupRefusal(groupRefusedWith(text, ["t-1", "t-2", "t-4"])), { ...groupRefusal(text), others: ["t-1", "t-2", "t-4"] });
    assert.equal(groupRefusedWith(text, []), text);
  }
  assert.equal(groupRefusedWith("refused: something else", ["t-1"]), "refused: something else");
});
