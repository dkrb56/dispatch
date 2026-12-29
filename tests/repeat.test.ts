// Tests of an answered question that comes back (src/repeat.ts, ticket answered-question-repeat): a
// newer report with the same questions as the answered report is a repeat, not a new question; a
// changed question or a new question shows as before; the stored records survive a restart. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { replyText } from "../src/answers.ts";
import { type AnsweredReport, answeredRecord, answerKept, answerStands, type KeptReply, keptToQueue, parseAnswered, parseQueuedReplies, type QueuedReply, repeatCardText, repeatedQuestions, sentRecord, serializeAnswered, serializeQueuedReplies } from "../src/repeat.ts";
import { errorStop, isConnectionError } from "../src/errorstop.ts";
import { nowLine } from "../src/nowline.ts";
import { workLost } from "../src/overview.ts";

const HTML = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** The source text of a top-level function of main.ts, up to the closing brace at the line start. */
function mainFunction(name: string): string {
  const start = MAIN.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `main.ts has the function ${name}`);
  return MAIN.slice(start, MAIN.indexOf("\n}\n", start));
}

// The case of the Starminer project on 2026-11-14 (task t-20261113T210602543Z-6c3bd16c).
const TASK = "t-20261113T210602543Z-6c3bd16c";
const GATE = [{ number: 1, text: "Run the net test gate again now, or stop here?", options: ["Run the gate now", "Stop here; I run the gate myself later"] }];
const FIRST_REPORT = 1_000;
const REWRITTEN_REPORT = 2_000;

/** What `sendAnswers` in main.ts keeps after the click: the record of the answered report. */
function answered(questions = GATE, choice = "Stop here; I run the gate myself later"): AnsweredReport {
  const choices = new Map([[1, choice]]);
  return answeredRecord(FIRST_REPORT, questions, choices, replyText(questions, choices) ?? "");
}

test("the replay: an answer, then a newer report with the same question is a repeat, not an open question", () => {
  const record = answered();
  const repeats = repeatedQuestions(record, REWRITTEN_REPORT, GATE);
  assert.deepEqual(repeats, [{ ...GATE[0], answer: "Stop here; I run the gate myself later" }]);
});

test("the answered report itself is no repeat: it waits for the worker as before", () => {
  assert.equal(repeatedQuestions(answered(), FIRST_REPORT, GATE), null);
});

test("without an answer there is no repeat: the first question shows its card as today", () => {
  assert.equal(repeatedQuestions(undefined, FIRST_REPORT, GATE), null);
});

test("a changed question, changed options or a question N+1 show as a new question", () => {
  const record = answered();
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, [{ ...GATE[0], text: "Run the gate on CI too?" }]), null, "changed text");
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, [{ ...GATE[0], options: ["Run the gate now", "Skip it"] }]), null, "changed options");
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, [{ ...GATE[0], number: 2 }]), null, "question 2");
  const both = [...GATE, { number: 2, text: "Push now?", options: ["No", "Yes"] }];
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, both), null, "question 1 again and a new question 2 (decision 4)");
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, []), null, "a report without questions");
});

test("white space at the ends of a question or an option does not make it a new question", () => {
  const spaced = [{ ...GATE[0], text: `  ${GATE[0].text} `, options: GATE[0].options.map((option) => `${option} `) }];
  assert.notEqual(repeatedQuestions(answered(), REWRITTEN_REPORT, spaced), null);
});

test("several questions repeat only when every one matches an answered one (decision 4)", () => {
  const two = [...GATE, { number: 2, text: "Push now?", options: ["No", "Yes"] }];
  const choices = new Map([[1, "Run the gate now"], [2, "No"]]);
  const record = answeredRecord(FIRST_REPORT, two, choices, replyText(two, choices) ?? "");
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, two)?.length, 2);
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, [two[1]])?.length, 1, "the worker took question 1 out and kept question 2");
});

test("a Continue for a permission keeps no questions, so nothing repeats", () => {
  const record = answeredRecord(FIRST_REPORT, [], new Map(), "Continue");
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, GATE), null);
});

test("the repeat card says what the user answered and that the worker kept the question", () => {
  const card = repeatCardText(repeatedQuestions(answered(), REWRITTEN_REPORT, GATE) ?? []);
  assert.match(card.title, /answered/i);
  assert.deepEqual(card.lines, ["1. Run the net test gate again now, or stop here? Your answer: Stop here; I run the gate myself later"]);
  assert.match(card.note, /went to the worker/);
  assert.match(card.note, /same question/);
});

test("the stored records come back after a restart; a broken value gives none", () => {
  const records = new Map([[TASK, answered()]]);
  const back = parseAnswered(serializeAnswered(records));
  assert.deepEqual([...back], [...records]);
  assert.equal(repeatedQuestions(back.get(TASK), REWRITTEN_REPORT, GATE)?.length, 1);
  assert.equal(parseAnswered(null).size, 0);
  assert.equal(parseAnswered("not json").size, 0);
  assert.equal(parseAnswered('{"x": {"modified": "late"}}').size, 0);
});

test("the store keeps the newest records only", () => {
  const records = new Map<string, AnsweredReport>();
  for (let index = 0; index < 250; index++) records.set(`t-${index}`, answeredRecord(index, GATE, new Map([[1, "Run the gate now"]]), ""));
  const back = parseAnswered(serializeAnswered(records));
  assert.equal(back.size, 200);
  assert.ok(back.has("t-249") && !back.has("t-0"));
});

test("the Help says that an answered question does not come back as new", () => {
  const start = HTML.indexOf("<h3>Tasks and chats of a column</h3>");
  const item = HTML.slice(start, HTML.indexOf("<h3>Where the work runs</h3>", start));
  assert.match(item, /leaves? (?:an|the|your) answered question in its report/);
  assert.match(item, /Send the answer again/);
});

test("the Stop button of the permission card: first click only asks, Stop now ends, Keep waiting steps back", () => {
  const controls = mainFunction("permissionStopControls");
  assert.match(controls, /"Stop"/);
  assert.match(controls, /"Stop now"/);
  assert.match(controls, /"Keep waiting"/);
  assert.match(controls, /"task-stop"/);
  assert.match(controls, /"task-stop-text"/);
  assert.match(controls, /"danger"/);
  // Only the Stop now handler runs the verb: the text before it holds the first click and no task_stop.
  assert.equal(controls.match(/task_stop/g)?.length, 1);
  assert.ok(controls.indexOf('"Stop now"') < controls.indexOf("task_stop"), "task_stop stands in the Stop now handler");
  assert.ok(controls.indexOf("task_stop") < controls.indexOf('"Keep waiting"'), "task_stop stands before Keep waiting");
  assert.ok(mainFunction("permissionCard").includes("permissionStopControls(task"));
  assert.ok(!mainFunction("permissionCard").includes("task_stop"));
});

test("an armed Stop of the permission card holds for its report only, and Continue clears it", () => {
  const controls = mainFunction("permissionStopControls");
  assert.match(MAIN, /const permissionStopArmed = new Map<string, number>\(\)/);
  assert.match(controls, /permissionStopArmed\.get\(task\.name\) === modified/);
  assert.match(controls, /permissionStopArmed\.set\(task\.name, modified\)/);
  const card = mainFunction("permissionCard");
  // The Continue goes through replyOrQueue (ticket an-answer-waits-in-the-queue-while).
  assert.ok(card.indexOf("permissionStopArmed.delete(task.name)") < card.indexOf("replyOrQueue("), "Continue clears the armed click first");
});

test("the Help says that a task that needs a permission can be stopped", () => {
  const start = HTML.indexOf("<h3>Tasks and chats of a column</h3>");
  const item = HTML.slice(start, HTML.indexOf("<h3>Where the work runs</h3>", start));
  const line = item.split("\n").find((text) => text.includes("A worker that stopped at a refused step")) ?? "";
  assert.match(line, /<b>Continue<\/b>/);
  assert.match(line, /<b>Stop<\/b>/);
  assert.match(line, /<b>Stop now<\/b>/);
});

test("a report that needs a decision but asks no question gets a card with Continue and Stop", () => {
  const card = mainFunction("emptyDecisionCard");
  assert.ok(card.includes('"Continue"'));
  assert.ok(card.includes("permissionStopControls(task, actions)"));
  assert.ok(!card.includes("task_stop"));
  assert.ok(card.indexOf("permissionStopArmed.delete(task.name)") < card.indexOf("replyOrQueue("), "Continue clears the armed click first");
  const waits = mainFunction("emptyDecisionWaits");
  for (const text of ["openQuestions(task)", '"permission"', '"merge"']) assert.ok(waits.includes(text), text);
  const element = mainFunction("taskElement");
  const calls = ["repeatCard(", "confirmCard(", "questionCard(", "permissionCard(", "mergeWaitCard(", "emptyDecisionCard("].map((call) => element.indexOf(call));
  assert.ok(calls.every((at) => at >= 0), "every card is called");
  assert.ok(calls.every((at, index) => index === 0 || at > calls[index - 1]), "the cards keep their order");
  for (const call of ["confirmCard(", "questionCard(", "permissionCard(", "mergeWaitCard(", "emptyDecisionCard("]) {
    const line = element.split("\n").find((text) => text.includes(call)) ?? "";
    assert.match(line, /else if/, call);
  }
  assert.ok(mainFunction("taskStatus").includes("waits for you · asks no question"));
});

test("the Help names Continue and Stop for a worker that waits and asks no question", () => {
  const line = HTML.split("\n").find((text) => text.includes("waits but asks no question")) ?? "";
  assert.match(line, /<b>Continue<\/b>/);
  assert.match(line, /<b>Stop<\/b>/);
});

test("the plan card has a Cancel with a confirm that stops the task", () => {
  const card = mainFunction("planCard");
  for (const text of ['"Cancel"', '"Cancel now"', '"Keep the plan"', "planReady(task)", "planCancelArmed"]) assert.ok(card.includes(text), text);
  assert.equal(card.split('"task_stop"').length - 1, 1);
  assert.ok(card.indexOf('"Cancel now"') < card.indexOf('"task_stop"'));
});

test("the Help describes the Cancel of the plan card", () => {
  const line = HTML.split("\n").find((text) => text.includes("<b>Cancel</b> ends a task")) ?? "";
  assert.match(line, /<b>Cancel now<\/b>/);
});

// Ticket an-answer-waits-in-the-queue-while: a reply that waits in the queue survives a restart of
// Dispatch word for word, and a broken entry holds no reply.
test("waiting replies survive serialize and parse word for word; a broken entry is dropped", () => {
  const record = answered();
  const waiting: QueuedReply[] = [
    { key: "local\nD:/dev/starminer\nstation-controls-and-bottom-bars", record, text: record.reply, line: "Answered in Dispatch.", at: 1_700_000_000_000 },
    { key: "local\nD:/dev/starminer\nother", record: { modified: 3_000, questions: [], reply: "Continue" }, text: "Continue", line: "Permission changed.", at: 1_700_000_000_500 },
  ];
  const text = serializeQueuedReplies(waiting);
  assert.deepEqual(parseQueuedReplies(text), waiting);
  assert.equal(parseQueuedReplies(text)[0].text, "Answer to question 1: Stop here; I run the gate myself later");
  const broken = JSON.stringify([waiting[0], { key: "x", text: "Continue", line: "", at: 1 }, { key: 5 }, null, waiting[1]]);
  assert.deepEqual(parseQueuedReplies(broken), waiting, "an entry without a record or with a wrong field is left out");
  assert.deepEqual(parseQueuedReplies("{not json"), []);
  assert.deepEqual(parseQueuedReplies(null), []);
  assert.deepEqual(parseQueuedReplies("{}"), []);
});

// Ticket keep-a-reply-that-the-worker-script: a reply from a chat or the phone that the worker script
// refused for a busy work folder is kept by the host, and the window takes it into its queue once.
test("a kept reply of the host becomes a queued reply once", () => {
  const key = "local\nD:/dev/starminer\nmeasure-rocks";
  const kept: KeptReply = { text: "Answer to question 1: Keep it", at: 1_700_000_000_000, report: 3_000 };
  const queued = keptToQueue(key, kept, 3_000, new Map(), new Map());
  assert.deepEqual(queued, { key, record: { modified: 3_000, questions: [], reply: kept.text }, text: kept.text, line: "", at: kept.at });
  // The record survives a restart of Dispatch.
  assert.deepEqual(parseQueuedReplies(serializeQueuedReplies([queued!])), [queued]);
  // A reply of the card of the same task waits already: it stays, and the kept one is not added.
  const card: QueuedReply = { key, record: answered(), text: "Answer to question 1: From the card", line: "Answered in Dispatch.", at: 1 };
  assert.equal(keptToQueue(key, kept, 3_000, new Map([[key, card]]), new Map()), null);
  // A taken-back reply is not adopted again until a new one comes.
  assert.equal(keptToQueue(key, kept, 3_000, new Map(), new Map([[key, kept.at]])), null);
  assert.ok(keptToQueue(key, { ...kept, at: kept.at + 1 }, 3_000, new Map(), new Map([[key, kept.at]])));
  // A reply of another report, an empty one or none is not adopted.
  assert.equal(keptToQueue(key, kept, 4_000, new Map(), new Map()), null);
  assert.equal(keptToQueue(key, { ...kept, text: " " }, 3_000, new Map(), new Map()), null);
  assert.equal(keptToQueue(key, null, 3_000, new Map(), new Map()), null);
  assert.equal(keptToQueue(key, undefined, 3_000, new Map(), new Map()), null);
});

// Ticket continue-comes-back-on-the-task-card: the Continue of 09:29 on 2026-11-23 for the task
// a-worker-that-waits-at-a-permission. The workers before the send were bf98b7c9 and b15b7e32; the
// run of the reply was the new job fad648e8, which ended stopped without a new report.
const PERMISSION_REPORT = 3_000;
const BEFORE = ["bf98b7c9", "b15b7e32"];
function continued(workers: string[] | null = BEFORE): AnsweredReport {
  const record = answeredRecord(PERMISSION_REPORT, [], new Map(), "Continue");
  return workers ? { ...record, workers } : record;
}
const OLD = [{ id: "bf98b7c9", state: "done" }, { id: "b15b7e32", state: "done" }];

test("a Continue run that ended without a new report shows the wait again", () => {
  assert.equal(answerStands(continued(), PERMISSION_REPORT, [...OLD, { id: "fad648e8", state: "stopped" }]), false);
  assert.equal(answerStands(continued(), PERMISSION_REPORT, [...OLD, { id: "fad648e8", state: "done" }]), false);
});

test("the run of the Continue that still runs keeps the wait hidden", () => {
  assert.equal(answerStands(continued(), PERMISSION_REPORT, [...OLD, { id: "fad648e8", state: "working" }]), true);
  assert.equal(answerStands(continued(), PERMISSION_REPORT, [...OLD, { id: "fad648e8", state: "blocked" }]), true);
});

test("before the run of the Continue shows, the wait stays hidden", () => {
  assert.equal(answerStands(continued(), PERMISSION_REPORT, OLD), true);
});

test("a rewritten report does not match the answered record: only the new report shows", () => {
  assert.equal(answerStands(continued(), PERMISSION_REPORT + 1, OLD), false);
  assert.equal(answerStands(continued(), PERMISSION_REPORT + 1, [...OLD, { id: "fad648e8", state: "working" }]), false);
  assert.equal(answerStands(undefined, PERMISSION_REPORT, OLD), false);
});

test("a record of an older version without workers stands as before (decision 1)", () => {
  assert.equal(answerStands(continued(null), PERMISSION_REPORT, [...OLD, { id: "fad648e8", state: "stopped" }]), true);
});

test("the questions of an answer that no longer stands show with buttons again", () => {
  const record: AnsweredReport = { ...answered(), workers: ["a1"] };
  assert.equal(answerStands(record, FIRST_REPORT, [{ id: "a1", state: "done" }, { id: "a2", state: "done" }]), false);
  assert.equal(repeatedQuestions(record, FIRST_REPORT, GATE), null);
});

test("the stored record keeps its workers and drops a broken list", () => {
  const records = new Map([["a-worker-that-waits-at-a-permission", continued()]]);
  assert.deepEqual(parseAnswered(serializeAnswered(records)).get("a-worker-that-waits-at-a-permission")?.workers, BEFORE);
  const broken = JSON.stringify({ t: { modified: 1, questions: [], reply: "Continue", workers: ["a", 2] } });
  assert.equal(parseAnswered(broken).get("t")?.workers, undefined);
  assert.equal("workers" in (parseAnswered(broken).get("t") ?? {}), false);
});

test("reportWaits and the Report row use the answered rule with the workers of the task", () => {
  assert.ok(mainFunction("reportWaits").includes("answerStands(answeredReports.get(queueKey(task)), info.report.modified, task.workers)"));
  assert.ok(MAIN.includes("const answered = answerStands(answeredReports.get(queueKey(task)), info.report.modified, task.workers) || answerKeptOf(task) !== null;"));
  assert.ok(mainFunction("replyOrQueue").includes("markAnswered(task, sentRecord(answeredReports.get(sendKey), record, text, workers));"));
  assert.ok(mainFunction("sendQueuedReply").includes("answered: { ...sentRecord(answeredReports.get(reply.key), reply.record, reply.text, workers) },"));
});

// Ticket an-answer-stays-given-when-its-run-loses: the answer went out while the worker w1 was there; its
// run a1 stopped at a connection error, and Continue started the run a2.
/** The record of the answer as the send keeps it. */
const given = (): AnsweredReport => ({ ...answered(), workers: ["w1"] });
const CONTINUE_RECORD = answeredRecord(FIRST_REPORT, [], new Map(), "Continue");

test("the answer survives the Continue", () => {
  const record = sentRecord(given(), CONTINUE_RECORD, "Continue", ["w1", "a1"]);
  assert.deepEqual(repeatedQuestions(record, REWRITTEN_REPORT, GATE), [{ ...GATE[0], answer: "Stop here; I run the gate myself later" }], "the same question in the next report is a repeat, not a new question");
});

test("the case of the ticket: a connection error ends the run of the answer, and the report did not change", () => {
  const error = "API Error: Connection refused (ECONNREFUSED)";
  const run = (id: string, startedAt: number, failed: boolean) => ({ id, startedAt, state: "done", run: "work" as const, result: !failed, finished: true, error: failed ? error : null });
  const workers = [run("w1", 500, false), run("a1", 1_500, true)];
  assert.ok(isConnectionError(error, null));
  assert.equal(answerStands(given(), FIRST_REPORT, workers), false, "without the rule of the stop the question comes back");
  assert.equal(workLost({ state: "working", hasReport: true, reportModified: FIRST_REPORT, workers }), true, "reportWaits asks this first, so the card shows no question");
  // The session of a1 has the answer: Continue is enough.
  assert.equal(answerKept(given(), FIRST_REPORT, "a1"), "kept");
  assert.equal(nowLine({ state: "connection", at: "", next: "10:03", kept: true }).before, "Your answer is kept; the work goes on after the connection error, at 10:03.");
  // The run w1 was there before the answer: its session does not have it, and the answer goes out again.
  assert.equal(answerKept(given(), FIRST_REPORT, "w1"), "again");
  const again = sentRecord(given(), given(), given().reply, ["w1"]);
  assert.deepEqual(again, given(), "the answer sent again starts a new count of the workers");
  const stop = errorStop({ endedAt: "2026-12-21T14:04:00Z", finished: true, count: 1, handled: true }, Date.parse("2026-12-21T14:08:00Z"));
  assert.equal(stop.step, "ask", "a run in the list of the send is handled: only the click sends the answer");
});

test("two stops in a row: the second Continue keeps the answer and never sends it again", () => {
  const first = sentRecord(given(), CONTINUE_RECORD, "Continue", ["w1", "a1"]);
  assert.deepEqual(first, { ...given(), given: ["w1"], workers: ["w1", "a1"] });
  assert.equal(answerKept(first, FIRST_REPORT, "a2"), "kept");
  assert.equal(answerKept(first, FIRST_REPORT, "a1"), "kept", "the Continue started no run: a1 still has the answer");
  const second = sentRecord(first, CONTINUE_RECORD, "Continue", ["w1", "a1", "a2"]);
  assert.deepEqual(second, { ...first, workers: ["w1", "a1", "a2"] });
  assert.equal(answerKept(second, FIRST_REPORT, "a3"), "kept");
});

test("a record of an older version without workers counts as received", () => {
  assert.equal(answerKept(answered(), FIRST_REPORT, "a1"), "kept");
  const record = sentRecord(answered(), CONTINUE_RECORD, "Continue", ["w1", "a1"]);
  assert.deepEqual(record.given, []);
  assert.equal(answerKept(record, FIRST_REPORT, "w1"), "kept");
});

test("the kept answer hides no changed question and no question after a normal end", () => {
  const record = sentRecord(given(), CONTINUE_RECORD, "Continue", ["w1", "a1"]);
  assert.equal(repeatedQuestions(record, REWRITTEN_REPORT, [{ ...GATE[0], text: "Run the gate on CI too?" }]), null);
  assert.equal(answerKept(record, REWRITTEN_REPORT, "a2"), null, "the answer is for the old report only");
  assert.equal(answerStands(record, FIRST_REPORT, [{ id: "w1", state: "done" }, { id: "a1", state: "done" }, { id: "a2", state: "done" }]), false);
});

test("the repeat card: Continue keeps the start of the answer, and the answer sent again sets a new one", () => {
  const next = { ...given(), modified: REWRITTEN_REPORT };
  assert.deepEqual(sentRecord(given(), next, "Continue", ["w1", "a1"]), { ...next, given: ["w1"], workers: ["w1", "a1"] });
  assert.deepEqual(sentRecord(given(), { ...next, given: ["w1"] }, next.reply, ["w1", "a1"]), { ...next, workers: ["w1", "a1"] });
});

test("a Continue without an answer, and a new answer, replace the record as before", () => {
  assert.deepEqual(sentRecord(undefined, CONTINUE_RECORD, "Continue", ["w1"]), { ...CONTINUE_RECORD, workers: ["w1"] });
  assert.equal(answerKept({ ...CONTINUE_RECORD, workers: ["w1"] }, FIRST_REPORT, "a1"), null);
  const other = answered(GATE, "Run the gate now");
  assert.deepEqual(sentRecord({ ...given(), given: ["w0"] }, other, other.reply, ["w1", "a1"]), { ...other, workers: ["w1", "a1"] });
});

test("the stored record keeps the workers from before the answer and drops a broken list", () => {
  const record = sentRecord(given(), CONTINUE_RECORD, "Continue", ["w1", "a1"]);
  assert.deepEqual(parseAnswered(serializeAnswered(new Map([["t", record]]))).get("t"), record);
  const broken = JSON.stringify({ t: { ...record, given: ["a", 2] } });
  assert.equal("given" in (parseAnswered(broken).get("t") ?? {}), false);
});

// Ticket fully-autonomous-answers-every-question.
test("the count of the replies of Fully autonomous survives a Continue and a restart, and a new answer drops it", () => {
  const asked: AnsweredReport = { ...given(), alone: 2 };
  const nothingAsked: AnsweredReport = { ...answeredRecord(FIRST_REPORT, [], new Map(), "Decide yourself"), alone: 1, workers: ["w1"] };
  // The connection stopped the run of the reply, and Continue goes out for the same report.
  assert.equal(sentRecord(asked, CONTINUE_RECORD, "Continue", ["w1", "a1"]).alone, 2);
  assert.deepEqual(sentRecord(nothingAsked, CONTINUE_RECORD, "Continue", ["w1", "a1"]), { ...CONTINUE_RECORD, alone: 1, workers: ["w1", "a1"] });
  assert.equal("alone" in sentRecord(nothingAsked, { ...CONTINUE_RECORD, modified: REWRITTEN_REPORT }, "Continue", ["w1"]), false, "a Continue of the user for a newer report starts the count again");
  assert.equal(sentRecord(asked, { ...asked, modified: REWRITTEN_REPORT, alone: 3 }, "End the task", ["w1"]).alone, 3, "the count of the new reply");
  assert.equal("alone" in sentRecord(asked, answered(), answered().reply, ["w1"]), false, "an answer of the user");
  assert.deepEqual(parseAnswered(serializeAnswered(new Map([["t", asked]]))).get("t"), asked);
  assert.equal("alone" in (parseAnswered(JSON.stringify({ t: { ...asked, alone: "2" } })).get("t") ?? {}), false, "a broken count goes");
  const waiting: QueuedReply = { key: "k", record: nothingAsked, text: "Decide yourself", line: "", at: 5 };
  assert.deepEqual(parseQueuedReplies(serializeQueuedReplies([waiting])), [waiting], "a waiting reply keeps it too");
});

test("the page asks the stop before the answered rule, and Continue sends the answer that the session does not have", () => {
  const waits = mainFunction("reportWaits");
  assert.ok(waits.indexOf("if (workLostOf(task)) return false;") >= 0);
  assert.ok(waits.indexOf("workLostOf(task)") < waits.indexOf("answerStands("));
  assert.ok(mainFunction("continueParts").includes('run === "work" && answerKeptOf(task) === "again" ? answeredReports.get(queueKey(task)) : undefined'));
  assert.ok(mainFunction("continueParts").includes("replyOrQueue(task, record, record.reply)"));
});
