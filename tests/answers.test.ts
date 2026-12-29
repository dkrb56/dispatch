// Tests of the answers of a report (src/answers.ts, ticket questions-answer-all): the reply goes to
// the worker only when every question has a choice, with all answers in one text;
// the count of the card; and the Help text of index.html. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ALONE_REPLIES, type AutonomousFacts, autonomousReply, chosenCount, hasOwnWords, holdReason, ownAnswer, questionWaitToOpen, replySending, replyText, replyWithWords, SENDING_LIMIT_MS, windowChoices, windowTitle, wordsReply } from "../src/answers.ts";
import { WORKER_DECIDES } from "../src/discuss.ts";

const HTML = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");

const TWO = [
  { number: 1, text: "Which store?", options: ["Keep the map", "Use a file"] },
  { number: 2, text: "Which name?", options: ["answers", "choices"] },
];
const ONE = [{ number: 1, text: "Go on?", options: ["Yes", "No"] }];

test("no reply while a question of the report has no choice", () => {
  assert.equal(replyText(TWO, new Map()), null, "no choice");
  assert.equal(replyText(TWO, new Map([[1, "Use a file"]])), null, "question 2 has no choice");
  assert.equal(replyText(TWO, new Map([[2, "answers"]])), null, "question 1 has no choice");
  assert.equal(replyText([], new Map()), null, "a report without questions");
});

test("the reply with several answers is one text in the order of the questions", () => {
  // The order of the clicks does not count: question 2 was chosen first.
  const choices = new Map([[2, "choices"], [1, "Keep the map"]]);
  assert.equal(replyText(TWO, choices), "Answer to question 1: Keep the map Answer to question 2: choices");
});

test("the reply of one question is the text of one click as before", () => {
  assert.equal(replyText(ONE, new Map([[1, "No"]])), "Answer to question 1: No");
});

test("the card counts the questions with a choice", () => {
  assert.equal(chosenCount(TWO, new Map()), "0 of 2 chosen");
  assert.equal(chosenCount(TWO, new Map([[1, "Use a file"]])), "1 of 2 chosen");
});

test("the Help says that the answers of several questions go together", () => {
  // Since help-short the details of the item stand in the folded block of the section.
  const start = HTML.indexOf("<h3>Tasks and chats of a column</h3>");
  const item = HTML.slice(start, HTML.indexOf("<h3>Where the work runs</h3>", start));
  assert.ok(item.includes("<b>Questions.</b>"), "index.html has the Questions item");
  assert.match(item, /each click is a choice/);
  assert.match(item, /go to the worker together/);
  assert.match(item, /Answer in a window/);
  assert.match(item, /Send the answers/);
});

test("the Help names the box for your own words and Ctrl+V", () => {
  const start = HTML.indexOf("<h3>Tasks and chats of a column</h3>");
  const item = HTML.slice(start, HTML.indexOf("<h3>Where the work runs</h3>", start));
  assert.match(item, /box for your own words/);
  assert.match(item, /Ctrl\+V/);
  assert.match(item, /Send only my words/);
});

test("the window selects the recommended option of each question", () => {
  assert.deepEqual([...windowChoices(TWO, new Map())], [[1, "Keep the map"], [2, "answers"]]);
  assert.deepEqual([...windowChoices(ONE, new Map())], [[1, "Yes"]]);
});

test("the window keeps a choice of the card, and drops one that is no option", () => {
  assert.deepEqual([...windowChoices(TWO, new Map([[2, "choices"]]))], [[1, "Keep the map"], [2, "choices"]]);
  assert.deepEqual([...windowChoices(TWO, new Map([[1, "Gone"]]))], [[1, "Keep the map"], [2, "answers"]]);
});

test("a question without options gets no choice, so no reply goes", () => {
  const empty = [{ number: 1, text: "Why?", options: [] }];
  assert.equal(windowChoices(empty, new Map()).size, 0);
  assert.equal(replyText(empty, windowChoices(empty, new Map())), null);
  assert.match(holdReason(empty, new Map()) ?? "", /Write your answer in the box/);
});

const SEVEN = [
  ...[1, 2, 3, 4, 5, 6].map((number) => ({ number, text: `Step ${number}`, options: [] as string[] })),
  { number: 7, text: "Done?", options: ["Done, the mockup is saved", "Not yet"] },
];

test("items without options never block the send of the one real question", () => {
  const choices = new Map([[7, "Done, the mockup is saved"]]);
  assert.equal(replyText(SEVEN, choices), "Answer to question 7: Done, the mockup is saved");
  assert.equal(chosenCount(SEVEN, choices), "1 of 1 chosen");
  assert.equal(holdReason(SEVEN, choices), null);
  assert.equal(windowTitle("T-1", SEVEN, "alpha"), "alpha · Question of T-1");
});

test("several real questions with one choice give no reply and the hold text names the other", () => {
  const choices = new Map([[1, "Use a file"]]);
  assert.equal(replyText(TWO, choices), null);
  assert.equal(holdReason(TWO, choices), "Choose an answer for question 2 too; then all answers go to the worker.");
  assert.equal(holdReason(TWO, new Map()), null);
});

test("the reply of the window with the recommended options is the reply of the card", () => {
  assert.equal(replyText(TWO, windowChoices(TWO, new Map())), "Answer to question 1: Keep the map Answer to question 2: answers");
});

test("the title of the window counts the questions", () => {
  assert.equal(windowTitle("T-1", ONE, "alpha"), "alpha · Question of T-1");
  assert.equal(windowTitle("T-1", TWO, "alpha"), "alpha · 2 questions of T-1");
});

test("a new question wait opens the window, other waits and an open window do not", () => {
  const found = [
    { kind: "plan", key: "p|a" },
    { kind: "question", key: "p|b" },
    { kind: "question", key: "p|c" },
  ];
  assert.equal(questionWaitToOpen(found, false), "p|b");
  assert.equal(questionWaitToOpen(found, true), null);
  assert.equal(questionWaitToOpen([{ kind: "permission", key: "p|d" }], false), null);
  assert.equal(questionWaitToOpen([], false), null);
});

test("a reply in flight keeps the task as answered until a worker shows, the report changes, or the limit passes", () => {
  const now = 1_000_000;
  assert.equal(replySending(undefined, 5, false, now), false, "no entry");
  assert.equal(replySending({ modified: 4, sentAt: null }, 5, false, now), false, "other report time");
  assert.equal(replySending({ modified: 5, sentAt: null }, 5, false, now), true, "call in flight");
  assert.equal(replySending({ modified: 5, sentAt: now - 1000 }, 5, false, now), true, "settled, inside the limit");
  assert.equal(replySending({ modified: 5, sentAt: now - SENDING_LIMIT_MS }, 5, false, now), false, "settled, past the limit");
  assert.equal(replySending({ modified: 5, sentAt: null }, 5, true, now), false, "live worker");
});

test("words and pictures go after the answers of the options", () => {
  const reply = "Answer to question 1: Keep the map";
  assert.equal(replyWithWords(reply, "", []), reply, "an empty box changes nothing");
  assert.equal(replyWithWords(reply, "  but smaller ", []), `${reply} My words: but smaller`);
  assert.equal(replyWithWords(reply, "", ["C:\p\paste-1.png"]), `${reply} My pictures: C:\p\paste-1.png`);
  assert.equal(replyWithWords(reply, "look", ["a.png", "b.png"]), `${reply} My words: look My pictures: a.png b.png`);
});

test("line breaks of the box become spaces", () => {
  assert.equal(replyWithWords("Answer to question 1: Yes", "Look B,\r\n  but changed\nlike this", []), "Answer to question 1: Yes My words: Look B, but changed like this");
  assert.equal(ownAnswer("one\n\ntwo", []), "one two");
});

test("the words only answer every question, also those without options", () => {
  assert.equal(wordsReply(ONE, "Look B", []), "Answer to question 1: Look B");
  assert.equal(wordsReply(TWO, "Look B", []), "Answer to questions 1 and 2: Look B");
  assert.equal(wordsReply(SEVEN, "done", []), "Answer to questions 1, 2, 3, 4, 5, 6 and 7: done");
  const empty = [{ number: 1, text: "Why?", options: [] }];
  assert.equal(wordsReply(empty, "Because", ["a.png"]), "Answer to question 1: Because My pictures: a.png");
  assert.equal(wordsReply(empty, "", ["a.png"]), "Answer to question 1: My pictures: a.png");
  assert.equal(wordsReply(ONE, "  \n ", []), null, "an empty box sends nothing");
  assert.equal(wordsReply([], "words", []), null, "a report without questions");
});

test("the box counts as filled with words or pictures", () => {
  assert.equal(hasOwnWords(" \n", []), false);
  assert.equal(hasOwnWords("x", []), true);
  assert.equal(hasOwnWords("", ["a.png"]), true);
});

// Ticket fully-autonomous-answers-every-question: the rule of the switch "Fully autonomous".

const OPEN_ONE = [{ number: 1, text: "How should it look?", options: [] }];
const MIXED = [{ number: 1, text: "Which store?", options: ["Keep the map", "Use a file"] }, { number: 2, text: "How should it look?", options: [] }];
const ANSWERED = [{ ...ONE[0], answer: "No" }, { ...OPEN_ONE[0], number: 2, answer: WORKER_DECIDES }];
const facts = (change: Partial<AutonomousFacts> = {}): AutonomousFacts => ({ permission: false, open: [], repeats: null, empty: false, wait: null, alone: 0, ...change });
const turn = (change: Partial<AutonomousFacts>) => autonomousReply(facts(change), WORKER_DECIDES);
/** The reply of a turn that must give one. */
function replyOf(change: Partial<AutonomousFacts>): { reply: string; choices: Map<number, string>; alone?: number } {
  const made = turn(change);
  assert.ok(made && "reply" in made, JSON.stringify(made));
  assert.doesNotMatch(made.reply, /["\r\n]/, "one line without double quotes");
  return made;
}
/** The three cases without progress, as the facts of a report. */
const STUCK: [string, Partial<AutonomousFacts>][] = [["a repeat", { repeats: ANSWERED }], ["a report that asks nothing", { empty: true }], ["a wait that cannot end", { wait: ["t-9: This task failed."] }]];

test("Fully autonomous: a report that waits for nothing gets no reply", () => {
  assert.equal(turn({}), null);
  assert.equal(turn({ alone: 3 }), null);
});

test("Fully autonomous: new questions with options get the reply of night mode, without a count", () => {
  const made = replyOf({ open: TWO, alone: 2 });
  assert.equal(made.reply, "Answer to question 1: Keep the map Answer to question 2: answers");
  assert.deepEqual([...made.choices], [[1, "Keep the map"], [2, "answers"]]);
  assert.equal("alone" in made, false);
});

test("Fully autonomous: a question without options gets the reply that the worker decides, and one reply answers a mixed report", () => {
  assert.deepEqual(replyOf({ open: OPEN_ONE }), { reply: `Answer to question 1: ${WORKER_DECIDES}`, choices: new Map([[1, WORKER_DECIDES]]), alone: 1 });
  const mixed = replyOf({ open: MIXED });
  assert.equal(mixed.reply, `Answer to question 1: Keep the map Answer to question 2: ${WORKER_DECIDES}`);
  assert.equal(mixed.alone, 1);
  assert.equal(replyOf({ open: OPEN_ONE, alone: 2 }).alone, 1, "a new question counts as progress");
});

test("Fully autonomous: a repeat gets the kept answers again, and the worker decides", () => {
  const made = replyOf({ repeats: ANSWERED, alone: 1 });
  assert.match(made.reply, /asks again.*decide yourself, go on.*its reason in the report\./);
  assert.ok(made.reply.endsWith(`Answer to question 1: No Answer to question 2: ${WORKER_DECIDES}`), made.reply);
  assert.deepEqual([...made.choices], [[1, "No"], [2, WORKER_DECIDES]], "the record keeps the answers, so the next repeat is found");
  assert.equal(made.alone, 2);
  // Night mode answered only the questions with options, and the worker asks for the open one again.
  assert.ok(replyOf({ repeats: [{ ...ANSWERED[1], answer: "" }] }).reply.endsWith(`Answer to question 2: ${WORKER_DECIDES}`), "no empty answer");
});

test("Fully autonomous: a report that asks nothing and a wait that cannot end get the reply that the worker decides", () => {
  assert.match(replyOf({ empty: true }).reply, /asks no question\..*decide yourself, go on.*its reason in the report\.$/);
  const wait = replyOf({ wait: ["t-8: This task was stopped.", "t-9: This task failed."] }).reply;
  assert.match(wait, /t-8: This task was stopped\. t-9: This task failed\. Go on without it\..*decide yourself/);
  assert.match(replyOf({ wait: [] }).reply, /names no task\. Go on without the wait\..*decide yourself/);
});

test("Fully autonomous: after two replies without progress the third one ends the task, then the user answers", () => {
  assert.equal(ALONE_REPLIES, 2);
  for (const [name, stuck] of STUCK) {
    const replies = [0, 1, 2].map((alone) => replyOf({ ...stuck, alone }));
    assert.deepEqual(replies.map((made) => made.alone), [1, 2, 3], name);
    for (const made of replies.slice(0, 2)) assert.doesNotMatch(made.reply, /End this task/, name);
    assert.match(replies[2].reply, /End this task now: write the report with state: failed, needs: nothing and no questions, and say in it what is missing\.$/, name);
    assert.deepEqual(turn({ ...stuck, alone: 3 }), { leaves: "unanswered" }, name);
  }
  assert.deepEqual(turn({ open: TWO, alone: 3 }), { leaves: "unanswered" }, "after the order to end, a new question waits too");
});

test("Fully autonomous: a refused permission stays for the user, except for new questions that all have options", () => {
  const leaves = { leaves: "permission" };
  assert.deepEqual(turn({ permission: true }), leaves, "no question");
  assert.deepEqual(turn({ permission: true, open: OPEN_ONE }), leaves, "a question without options");
  assert.deepEqual(turn({ permission: true, open: MIXED }), leaves, "both kinds of question");
  assert.deepEqual(turn({ permission: true, repeats: ANSWERED }), leaves, "a repeat");
  assert.deepEqual(turn({ permission: true, open: ONE, alone: 3 }), leaves, "after the order to end");
  assert.equal(replyOf({ permission: true, open: ONE }).reply, "Answer to question 1: Yes");
});
