// Tests of the rules of the Meeting room (src/meeting.ts, ticket meeting-room-two-chats-talk-to-each):
// whose turn it is, when a meeting ends, how a reply is read, what Dispatch types into a chat, and
// which chats can meet. The last test reads the page.
// Run: node --test tests/meeting.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  addMessage,
  askNote,
  buttonText,
  canMeet,
  clickEnd,
  clampLimit,
  cleanSubject,
  DEFAULT_LIMIT,
  endText,
  failMeeting,
  FINISHED_MARK,
  grewText,
  holdReason,
  lastNote,
  type Meeting,
  missedReply,
  newMeeting,
  nextStep,
  noteTag,
  readReply,
  recordText,
  remindNote,
  REPLY_CLOSE,
  REPLY_OPEN,
  REPLY_WAIT_MS,
  resultNote,
  savedList,
  savedMeeting,
  setResult,
  sideNames,
  startReason,
  turnState,
  typedBefore,
} from "../src/meeting.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const side = (name: string) => ({ pane: `pane-${name}`, chat: `chat-${name}`, project: name, title: `Title ${name}` });
const meeting = (limit = 4): Meeting => newMeeting({ id: "m-1", subject: "How is the plan stored?", limit, sides: [side("alpha"), side("beta")], now: 1000 });
const say = (one: Meeting, text: string, finished = false) => addMessage(one, { text, finished, at: 2000 });

test("the first chat asks, the other answers, in turn", () => {
  let one = meeting();
  assert.deepEqual(nextStep(one), { kind: "ask", side: 0 });
  one = say(one, "question 1");
  assert.deepEqual(nextStep(one), { kind: "ask", side: 1 });
  one = say(one, "answer 1");
  assert.deepEqual(nextStep(one), { kind: "ask", side: 0 });
  assert.deepEqual(one.messages.map((message) => message.side), [0, 1]);
});

test("the limit ends the talk and the first chat writes the result", () => {
  let one = meeting(2);
  one = say(say(one, "question"), "answer");
  assert.equal(one.end, "limit");
  assert.deepEqual(nextStep(one), { kind: "result" });
  one = setResult(one, "Agreed: all", 3000);
  assert.deepEqual(nextStep(one), { kind: "over" });
  assert.equal(one.endedAt, 3000);
});

test("the talk ends early only when both chats are finished", () => {
  let one = say(meeting(12), "question");
  one = say(one, "answer", true);
  assert.equal(one.end, null, "only the second chat is finished");
  one = say(one, "one more question");
  assert.equal(one.end, null, "the first chat asked again");
  one = say(say(one, "answer", true), "nothing more", true);
  assert.equal(one.end, "finished");
  assert.deepEqual(nextStep(one), { kind: "result" });
});

test("a click on End goes to the result; a second click ends the meeting at once", () => {
  let one = clickEnd(say(meeting(), "question"), 3000);
  assert.equal(one.end, "click");
  assert.deepEqual(nextStep(one), { kind: "result" });
  one = clickEnd(one, 4000);
  assert.equal(one.end, "now");
  assert.deepEqual(nextStep(one), { kind: "over" });
  assert.equal(one.endedAt, 4000);
  assert.equal(one.result, null);
  // The reply that ran at the click is still shown, and the end stays the click.
  const late = say(clickEnd(say(meeting(2), "question"), 3000), "late answer");
  assert.equal(late.end, "click");
  assert.equal(late.messages.length, 2);
});

test("a reply is taken only from between its two marks", () => {
  const reply = `I read the file.\n${REPLY_OPEN}\nThe plan is a **file**.\n\n- one\n${REPLY_CLOSE}\nDone.`;
  assert.deepEqual(readReply([reply]), { text: "The plan is a **file**.\n\n- one", finished: false });
  assert.deepEqual(readReply(["I look first.", reply, "Afterwards."]), { text: "The plan is a **file**.\n\n- one", finished: false });
  assert.deepEqual(readReply([`${reply}\n${FINISHED_MARK}`]), { text: "The plan is a **file**.\n\n- one", finished: true });
  assert.deepEqual(readReply([`${REPLY_OPEN}\nText\n${FINISHED_MARK}\n${REPLY_CLOSE}`]), { text: "Text", finished: true });
  assert.equal(readReply(["The plan is a file."]), null, "no marks");
  assert.equal(readReply([`${REPLY_OPEN}\nnot complete`]), null, "no closing mark");
  assert.equal(readReply([`I put it between ${REPLY_OPEN} and ${REPLY_CLOSE}.`]), null, "marks inside a sentence are no marks");
  assert.equal(readReply([`${REPLY_OPEN}\n\n${REPLY_CLOSE}`]), null, "an empty reply is a missing reply");
  assert.equal(readReply([]), null);
});

test("a missing reply gives one reminder, then a stop with a reason", () => {
  assert.deepEqual(missedReply(0, "alpha"), { kind: "remind" });
  const stop = missedReply(1, "alpha");
  assert.equal(stop.kind, "stop");
  assert.match(stop.kind === "stop" ? stop.reason : "", /alpha/);
  const failed = failMeeting(say(meeting(), "question"), "alpha gave no reply.", 5000);
  assert.equal(failed.end, "failed");
  assert.equal(failed.reason, "alpha gave no reply.");
  assert.deepEqual(nextStep(failed), { kind: "over" });
});

test("a turn is over only after the note shows and two idle reads in a row", () => {
  const base = { noteSeen: true, status: "idle", idleReads: 2, reply: true, waitedMs: 1000 };
  assert.equal(turnState(base), "over");
  assert.equal(turnState({ ...base, noteSeen: false }), "runs", "the idle status is still the old one");
  assert.equal(turnState({ ...base, idleReads: 1 }), "runs");
  assert.equal(turnState({ ...base, status: "busy", idleReads: 0 }), "runs");
  assert.equal(turnState({ ...base, status: "shell", idleReads: 0 }), "over", "a background command runs after the turn");
  assert.equal(turnState({ ...base, status: "shell", idleReads: 0, reply: false }), "runs");
  assert.equal(turnState({ ...base, status: "waiting", idleReads: 0 }), "prompt");
  assert.equal(turnState({ ...base, status: "busy", idleReads: 0, waitedMs: REPLY_WAIT_MS }), "late");
  assert.equal(turnState({ ...base, status: "waiting", idleReads: 0, waitedMs: REPLY_WAIT_MS }), "late");
  assert.equal(turnState({ ...base, waitedMs: REPLY_WAIT_MS }), "over", "a reply at the last moment counts");
});

test("a note waits while the chat works, waits at a prompt, or the user types there", () => {
  assert.equal(holdReason({ name: "alpha", status: "idle", menu: false, types: false }), null);
  assert.match(holdReason({ name: "alpha", status: "waiting", menu: false, types: false })!, /alpha waits at a question/);
  assert.match(holdReason({ name: "alpha", status: "idle", menu: true, types: false })!, /alpha waits at a question/);
  assert.match(holdReason({ name: "alpha", status: "idle", menu: false, types: true })!, /You type in alpha/);
  assert.match(holdReason({ name: "alpha", status: "busy", menu: false, types: false })!, /alpha works/);
  assert.notEqual(holdReason({ name: "alpha", status: null, menu: false, types: false }), null);
});

const SECRET = "WORDS-OF-THE-OTHER-CHAT";
const FILE = "C:\\data\\pasted\\meeting-m-1-1.md";

test("each note says that it comes from another chat, is information and approves nothing", () => {
  let one = say(meeting(), SECRET);
  const notes = [
    askNote(meeting(), 1, null),
    askNote(one, 2, FILE),
    askNote(say(one, SECRET), 3, FILE),
    remindNote(one, 2),
    resultNote(clickEnd(say(one, SECRET), 1), 4, FILE),
    lastNote(one, 5),
  ];
  for (const note of notes) {
    assert.match(note, /another chat/, note);
    assert.match(note, /information/, note);
    assert.match(note, /approves nothing/, note);
    assert.doesNotMatch(note, new RegExp(SECRET), "the words of a chat never stand in a note");
    assert.doesNotMatch(note, /^[/!#@]/, "a note is no command of Claude Code");
    assert.doesNotMatch(note, /[\x00-\x09\x0b-\x1f\x7f]/, "a note has no control character");
  }
  one = say(one, SECRET);
  assert.ok(askNote(one, 3, FILE).includes(FILE), "a later note names the file");
  assert.ok(notes[0].includes(noteTag("m-1", 1)));
});

test("the first note of each chat has the subject, the other project, the limit and the rules", () => {
  const first = askNote(meeting(6), 1, null);
  const second = askNote(say(meeting(6), "question"), 2, FILE);
  for (const [note, other] of [[first, "beta"], [second, "alpha"]]) {
    assert.match(note, /How is the plan stored\?/);
    assert.ok(note.includes(other));
    assert.match(note, /6 messages/);
    assert.match(note, /change nothing, start nothing, approve nothing/);
    assert.match(note, /refused/);
    for (const mark of [REPLY_OPEN, REPLY_CLOSE, FINISHED_MARK]) assert.ok(note.includes(mark), mark);
  }
  const later = askNote(say(say(meeting(6), "question"), "answer"), 3, FILE);
  assert.match(later, /4 messages/, "the messages that are left, with this one");
});

test("the notes at the end say that the meeting is over and that the chat waits for the user", () => {
  const ended = clickEnd(say(meeting(), "question"), 1);
  for (const note of [resultNote(ended, 2, null), lastNote(ended, 3)]) {
    assert.match(note, /meeting is over/);
    assert.match(note, /user's own words/);
  }
  for (const heading of ["Agreed", "Still open", "You decide"]) assert.ok(resultNote(ended, 2, null).includes(heading), heading);
});

test("the subject is one line without control characters", () => {
  assert.equal(cleanSubject("  How\r\n is\tit \x1b[201~ stored? "), "How is it [201~ stored?");
  assert.equal(cleanSubject(" \n "), "");
});

test("only an open plain chat with a session can meet", () => {
  const chat = { sessionId: "s-1", sessionName: "My chat" };
  assert.equal(canMeet(chat), true);
  assert.equal(canMeet({ ...chat, sessionName: null }), true);
  assert.equal(canMeet({ ...chat, sessionId: null }), false, "no Claude session");
  assert.equal(canMeet({ ...chat, role: "triage" }), false);
  assert.equal(canMeet({ ...chat, role: "agents" }), false, "the agent view");
  assert.equal(canMeet({ ...chat, runs: "D:\\project" }), false, "a Commands terminal");
  assert.equal(canMeet({ ...chat, attach: "a0a0a0a0" }), false, "an attached worker");
  assert.equal(canMeet({ ...chat, sessionName: "my-ticket [plan]" }), false, "a plan run");
  assert.equal(canMeet({ ...chat, sessionName: "my-ticket [work]" }), false, "a work run");
});

test("Start is grey with a reason", () => {
  const good = { chats: 2, first: "a", second: "b", subject: "Plans", limit: 12 };
  assert.equal(startReason(good), "");
  assert.match(startReason({ ...good, chats: 1 }), /two chats/);
  assert.match(startReason({ ...good, second: "a" }), /two different chats/);
  assert.match(startReason({ ...good, second: null }), /two chats/);
  assert.match(startReason({ ...good, subject: " \n" }), /subject/);
  assert.match(startReason({ ...good, limit: NaN }), /number/);
  assert.equal(DEFAULT_LIMIT, 12);
  assert.equal(clampLimit("12"), 12);
  assert.ok(Number.isNaN(clampLimit("1")));
  assert.ok(Number.isNaN(clampLimit("2.5")));
  assert.ok(Number.isNaN(clampLimit("")));
});

test("the text of the Meeting button", () => {
  assert.equal(buttonText(null), "Meeting");
  let one = say(say(meeting(12), "question"), "answer");
  assert.equal(buttonText(one), "Meeting 2 of 12");
  one = setResult(clickEnd(one, 1), "Agreed", 2);
  assert.equal(buttonText(one), "Meeting: result");
  assert.equal(buttonText(failMeeting(meeting(), "gone", 1)), "Meeting: ended");
});

test("the growth of a chat shows no number after a compaction", () => {
  assert.equal(grewText(10_000, 14_400), "+4k tokens");
  assert.equal(grewText(10_000, 10_200), "+0.2k tokens");
  assert.equal(grewText(10_000, 9_000), "");
  assert.equal(grewText(null, 9_000), "");
  assert.equal(grewText(10_000, null), "");
});

test("the record of a running meeting says that Dispatch closed; the last write has the real end", () => {
  const running = JSON.parse(recordText(say(meeting(), "question")));
  assert.equal(running.end, "closed");
  assert.match(running.reason, /Dispatch closed/);
  assert.equal(running.endedAt, null);
  assert.equal(running.messages[0].text, "question");
  assert.deepEqual(running.sides.map((one: { project: string }) => one.project), ["alpha", "beta"]);
  const ended = JSON.parse(recordText(setResult(clickEnd(say(meeting(), "question"), 1), "Agreed", 2)));
  assert.equal(ended.end, "click");
  assert.equal(ended.result, "Agreed");
  assert.equal(ended.reason, "");
  const waits = JSON.parse(recordText(clickEnd(say(meeting(), "question"), 1)));
  assert.equal(waits.end, "closed", "the result is not written yet");
});

test("two projects with one name stay apart", () => {
  assert.deepEqual(sideNames("alpha", "beta"), ["alpha", "beta"]);
  assert.deepEqual(sideNames("proj", "proj"), ["proj (asks first)", "proj (answers)"]);
});

test("a half sentence from before the meeting counts as typed text; a sent text does not", () => {
  const key = (data: string) => ({ kind: "key", data });
  assert.equal(typedBefore([key("h"), key("i"), key("\r"), key("n"), key("o")], ["hi"]), "no");
  assert.equal(typedBefore([key("h"), key("i"), key("\r")], ["hi"]), "");
  assert.equal(typedBefore([key("a"), { kind: "output", data: "xyz" }, key("\x1b[A"), key("b")], []), "ab");
  // Dispatch pasted a question and sent it with an Enter that is no key of the trail.
  const pasted = key("\x1b[200~What is\rthis?\x1b[201~");
  assert.equal(typedBefore([pasted], ['<pasted_content id="1">\nWhat is\nthis?\n</pasted_content>']), "");
  assert.equal(typedBefore([pasted, key("h"), key("e")], ["What is\nthis?"]), "he");
  assert.equal(typedBefore([pasted], []), "What is\nthis?", "a paste that nobody sent still stands there");
});

/** A record as the list of the program gives it: without its messages, with their number. */
const listed = (id: string, startedAt: number) => ({ id, subject: `Subject ${id}`, startedAt, endedAt: startedAt + 10, end: "limit", reason: "", result: "Agreed", sides: [side("alpha"), side("beta")], messageCount: 4 });

test("the list of the old meetings has the newest first and leaves out the meeting of this window", () => {
  const records = [listed("m-old", 100), listed("m-now", 300), { id: "m-broken" }, listed("m-new", 200)];
  assert.deepEqual(savedList(records, "m-now").map((one) => one.id), ["m-new", "m-old", "m-broken"]);
  assert.deepEqual(savedList(records, null).map((one) => one.id), ["m-now", "m-new", "m-old", "m-broken"]);
  const [first] = savedList(records, null);
  assert.deepEqual([first.subject, first.names, first.count, first.result, first.readable], ["Subject m-now", ["alpha", "beta"], 4, "Agreed", true]);
});

test("a saved record shows again as the window wrote it", () => {
  const ended = setResult(clickEnd(say(meeting(), "question"), 1), "Agreed", 5000);
  const one = savedMeeting(JSON.parse(recordText(ended)))!;
  assert.deepEqual([one.id, one.subject, one.startedAt, one.endedAt, one.result, one.count], ["m-1", "How is the plan stored?", 1000, 5000, "Agreed", 1]);
  assert.deepEqual(one.messages, [{ side: 0, text: "question", finished: false, at: 2000 }]);
});

test("a record with missing or wrong fields breaks neither the list nor the view", () => {
  for (const records of [null, undefined, "text", 7, {}]) assert.deepEqual(savedList(records, null), []);
  for (const record of [null, "text", 7, [], {}, { id: 3 }, { id: "../x" }]) assert.equal(savedMeeting(record), null);
  const bare = savedMeeting({ id: "m-bare" })!;
  assert.deepEqual([bare.readable, bare.subject, bare.startedAt, bare.endedAt, bare.names, bare.count, bare.result, bare.messages], [false, "", null, null, ["", ""], 0, null, []]);
  const wrong = savedMeeting({ id: "m-wrong", subject: 4, startedAt: "today", endedAt: {}, sides: [null, { project: 9 }], result: 5, reason: [], end: 2, messages: [null, { side: 2, text: "x", at: 1 }, { side: 1, text: 6, at: 1 }, { side: 1, text: "kept" }] })!;
  assert.deepEqual([wrong.subject, wrong.startedAt, wrong.endedAt, wrong.names, wrong.result, wrong.reason, wrong.end], ["", null, null, ["", ""], null, "", ""]);
  assert.deepEqual(wrong.messages, [{ side: 1, text: "kept", finished: false, at: null }]);
  assert.equal(wrong.count, 1);
  assert.equal(savedMeeting({ id: "m-far", startedAt: 1e20 })!.startedAt, null, "no date");
  assert.equal(savedList([null, { id: "m-bare" }, listed("m-a", 1)], null).length, 2);
});

test("a meeting without a result says why it has none", () => {
  const text = (record: object) => endText(savedMeeting({ id: "m-1", subject: "s", ...record })!);
  assert.equal(text({ result: "Agreed", end: "limit" }), "");
  assert.equal(text({ result: null, end: "now" }), "You ended the meeting without a result.");
  assert.equal(text({ result: null, end: "failed", reason: "alpha gave no reply." }), "The meeting ended: alpha gave no reply.");
  const running = JSON.parse(recordText(say(meeting(), "question")));
  assert.equal(endText(savedMeeting(running)!), "Dispatch closed before the end of this meeting.");
  assert.equal(text({ result: null }), "This meeting has no result.");
  assert.equal(endText(savedMeeting({ id: "m-broken" })!), "This file cannot be read.");
});

test("the calls of the old meetings stay with the window", () => {
  const backend = read("../src/backend.ts");
  const calls = read("../src-tauri/src/host/calls.rs");
  const stays = calls.slice(calls.indexOf("const WINDOW_ONLY"), calls.indexOf("struct Args"));
  for (const name of ["meeting_list", "meeting_read", "meeting_delete"]) {
    assert.match(backend, new RegExp(`"${name}"`));
    assert.match(stays, new RegExp(`"${name}"`));
    assert.match(read("../src-tauri/src/lib.rs"), new RegExp(`commands::${name},`));
  }
});

test("the page has the Meeting button outside the view switch, and the window", () => {
  const html = read("../index.html");
  const main = read("../src/main.ts");
  assert.match(html, /<button id="meeting-open"[^>]*>Meeting<\/button>/);
  assert.ok(html.indexOf('id="meeting-open"') > html.indexOf('id="bar-setup"'));
  assert.match(html, /<dialog id="meeting" /);
  for (const id of ["meeting-old-list", "meeting-back", "meeting-delete"]) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(read("../src/backend.ts"), /"meeting_save"/);
  assert.doesNotMatch(read("../src/backend.ts"), /"meeting_note"/, "the note file is on the computer of the chat");
  // A meeting starts, approves and answers nothing in Dispatch.
  const block = main.slice(main.indexOf("// ---- The Meeting room"), main.indexOf("// ---- The Actions panel"));
  assert.ok(block.length > 1000, "the block of the Meeting room");
  assert.doesNotMatch(block, /task_approve|task_reply|task_decide|task_reject|ticket_add|tellTriage/);
});
