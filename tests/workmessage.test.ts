// Tests of the box for the user's own words to a run that works (ticket the-card-of-a-working-task-has-a-box): the
// rules and texts of src/workmessage.ts, and the row and its calls in src/main.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { holdLine, holdsMerge, messageLines, messagePlace, messageRefusal, messageWaits, RUN_ENDED, withWords } from "../src/workmessage.ts";

const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const HELP = readFileSync(new URL("../index.html", import.meta.url), "utf8");

const WAITS = { text: "Skip that test.", at: 1, job: "a1", run: "work" as const, mark: "abcdefghkm" };
const TAKEN = { ...WAITS, takenAt: 2 };
const BACK = { ...WAITS, back: RUN_ENDED };
const clock = (at: number): string => `T${at}`;
const LINES = { message: null, job: "a1", place: "run" as const, blocked: false, draft: false, merges: false, clock };

/** The source of one function of the page. */
function body(name: string): string {
  const start = MAIN.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  assert.notEqual(start, -1, name);
  return MAIN.slice(start, MAIN.indexOf("\n}\n", start));
}

test("the box shows only while a run works; a permission prompt has none", () => {
  for (const message of [null, WAITS, TAKEN, BACK]) {
    assert.equal(messagePlace({ live: "working", message, planWaits: false }), "run");
    assert.equal(messagePlace({ live: "blocked", message, planWaits: false }), null);
  }
  for (const message of [null, WAITS, TAKEN]) assert.equal(messagePlace({ live: null, message, planWaits: true }), null);
});

test("words that came back have a box after the end of the run: a reply, or Send back of a plan", () => {
  assert.equal(messagePlace({ live: null, message: BACK, planWaits: false }), "reply");
  assert.equal(messagePlace({ live: null, message: BACK, planWaits: true }), "reject");
});

test("words that wait or came back hold the automatic merge; words that the run read do not", () => {
  assert.deepEqual([null, WAITS, TAKEN, BACK].map(holdsMerge), [false, true, false, true]);
  assert.deepEqual([null, WAITS, TAKEN, BACK].map(messageWaits), [false, true, false, false]);
  assert.match(holdLine(WAITS), /before the run read your words/);
  assert.match(holdLine(BACK), /send your words again or empty the box/);
  assert.equal(holdLine(TAKEN), "");
  assert.equal(holdLine(null), "");
});

test("the lines say that the words wait, when the run read them, and why they came back", () => {
  assert.deepEqual(messageLines(LINES), []);
  assert.deepEqual(messageLines({ ...LINES, message: WAITS }), [{ text: "Sent at T1, waits until the run reads it: Skip that test.", reason: false }]);
  assert.deepEqual(messageLines({ ...LINES, message: TAKEN }), [{ text: "The run read your words at T2: Skip that test.", reason: false }]);
  assert.deepEqual(messageLines({ ...LINES, message: TAKEN, job: "b2" }), [], "another run did not read them");
  assert.deepEqual(messageLines({ ...LINES, message: BACK, job: null, place: "reply" }), [{ text: `Your words came back: ${RUN_ENDED}`, reason: true }]);
  assert.match(messageLines({ ...LINES, message: BACK, job: null, place: "reject" })[0].text, /They stand in the box above "Send back"\.$/);
  assert.equal(messageLines({ ...LINES, message: WAITS, merges: true })[1].text, holdLine(WAITS));
  assert.equal(messageLines({ ...LINES, message: BACK, merges: true })[1].text, holdLine(BACK));
});

test("at a permission prompt the draft stays, and one line says so", () => {
  const prompt = { ...LINES, place: null, blocked: true };
  assert.deepEqual(messageLines(prompt), []);
  assert.match(messageLines({ ...prompt, draft: true })[0].text, /Your words stay here\. Answer the permission first/);
  assert.equal(messageLines({ ...prompt, draft: true, message: BACK }).length, 1, "the reason says it already");
});

test("words that come back stand in front of what the user wrote since", () => {
  assert.equal(withWords("one", ""), "one");
  assert.equal(withWords("one", " \n"), "one");
  assert.equal(withWords("one", "two"), "one\ntwo");
});

test("an older host does not know the call, and the card says so in plain words", () => {
  assert.match(messageRefusal("unknown command: worker_message"), /too old for this\. Update it there\./);
  assert.equal(messageRefusal(new Error("The run waits for a permission.")), "The run waits for a permission.");
});

test("the card: the row stands under the stuck row, and a refusal keeps the words with the reason", () => {
  assert.match(MAIN, /if \(stuck\) body\.append\(stuck\);\n.*\n    const words = messageRow\(task\);\n    if \(words\) body\.append\(words\);/);
  assert.match(body("messageRow"), /sendRunMessage\(task, place, live\)/, "the box that the user saw decides, not a later state");
  const send = body("sendRunMessage");
  assert.match(send, /"worker_message", \{ job: live\.id, text \}/);
  assert.match(send, /back: messageRefusal\(error\)/);
  assert.match(send, /replyOwnWords\(task, text\)/);
  assert.ok(send.indexOf("messageDrafts.delete(key);\n    changeCard") > send.indexOf('"worker_message"'), "the draft goes only after the host took the words");
});

test("words that came back open the card, also on a ticket that is done", () => {
  assert.match(body("taskElement"), /taskOpenChoice\.get\(key\) \?\? \(status\.kind !== "done" \|\| wordsCameBack\(task\)\)/);
  assert.match(MAIN, /const ticketTask = ownTask && \(ticket\.status === "in-progress" \|\| wordsCameBack\(ownTask\)\) \? ownTask : undefined;/);
});

test("the window that writes the board asks for each message that waits, also when the worker list is unchanged", () => {
  const ask = body("askMessages");
  assert.match(ask, /!messageWaits\(message\) \|\| !writesQueue\(host\)/);
  assert.match(ask, /takenAt: Date\.parse/);
  assert.match(ask, /back: RUN_ENDED/);
  const refresh = body("refreshWorkers");
  assert.ok(refresh.indexOf("void askMessages();") !== -1 && refresh.indexOf("void askMessages();") < refresh.indexOf("if (shown === workersShown) return;"));
});

test("the automatic merge waits for the words, and the merge clears them", () => {
  assert.match(body("mergeHeld"), /if \(wordsHold\(task\)\) return true;/);
  assert.match(body("mergeCard"), /holdLine\(runMessages\.get\(queueKey\(task\)\)\)/);
  assert.match(body("storeProjectTasks"), /branch\.merge && runMessages\.has\(card\) && writesQueue\(record\.host\)\) changeCard\(card, \{ message: null \}\);/);
});

test("the Help names the box", () => {
  assert.match(HELP, /<b>Your own words to a run\.<\/b>/);
});
