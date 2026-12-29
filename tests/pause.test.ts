// Tests of Pause tasks (src/pause.ts, ticket pause-tasks): the texts of the switch, and the source
// checks that main.ts writes the setting and starts the queue again at Resume. The
// rules themselves are tested in tests/workstart.test.ts, tests/tickets.test.ts and
// tests/topbar.test.ts. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { autoSwitch, holdPause, PAUSE_BANNER, pauseButton, PAUSED_NEW_EMPTY, PAUSED_WORD, pausedCountText } from "../src/pause.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = read("../src/main.ts");
const CSS = read("../src/styles.css");
const PIPELINE = read("../src/pipeline.ts");

test("the button says Pause, and Paused while the project is paused; each tooltip says what the click does", () => {
  assert.equal(pauseButton(false).text, "Pause");
  assert.equal(pauseButton(true).text, "Paused");
  assert.match(pauseButton(false).title, /^Pause this project/);
  assert.match(pauseButton(true).title, /Click to resume/);
  for (const paused of [false, true]) {
    assert.match(pauseButton(paused).title, /takes no New ticket/);
    assert.match(pauseButton(paused).title, /Approved plans, answers, night mode, merges and actions go on/);
  }
});

test("the banner, the empty New column, the pill word and the Overview line", () => {
  assert.match(PAUSE_BANNER, /^This project is paused\./);
  assert.doesNotMatch(PAUSE_BANNER, /Todo/, "Todo went (ticket auto-todo)");
  assert.equal(PAUSED_NEW_EMPTY, "No tickets. The project is paused: Dispatch starts no plan until Resume.");
  assert.equal(PAUSED_WORD, "paused");
  assert.equal(pausedCountText("2 waiting", true), "2 waiting · paused");
  assert.equal(pausedCountText("2 waiting", false), "2 waiting");
});

test("main.ts: setPaused writes the setting, and at Resume starts the queue again", () => {
  const body = MAIN.slice(MAIN.indexOf("async function setPaused("));
  const head = body.slice(0, body.indexOf("\n}\n"));
  assert.match(head, /call<boolean>\(ref\.host, "set_paused", \{ cwd: ref\.root, on \}\)/);
  assert.match(head, /if \(!on\) \{\s*approvePlans\(\);\s*void dispatchTickets\(\);/);
  assert.doesNotMatch(MAIN, /project-pause/);
  assert.match(MAIN, /el\.append\(tokensButton, actions, schedules, rules, setup, gitState, oldEl, folder\)/);
  assert.match(MAIN, /setAttribute\("aria-checked", String\(look\.on\)\)/);
  assert.match(CSS, /\.project-tool\[aria-pressed="true"\]/);
  assert.match(PIPELINE, /paused: boolean;/);
});

test("the strip above the board shows the state and the action (ticket i-need-more-prominent-button-for)", () => {
  const on = autoSwitch(false, false);
  assert.equal(on.kind, "on");
  assert.equal(on.label, "Run queue");
  assert.equal(on.on, true);
  assert.equal(on.detail, "Run queue: Dispatch takes the New tickets one by one. Night is off: each work run starts after you approve its plan. Turn Night on when you go away, and Dispatch approves plans by itself.");
  assert.equal(on.title, pauseButton(false).title);
  assert.equal(autoSwitch(false, true).detail, "Run queue: Dispatch takes the New tickets one by one. Night is on: Dispatch approves plans and answers questions with the recommended choice; HOLD items and permissions wait for you.");
  const paused = autoSwitch(true, false);
  assert.equal(paused.kind, "paused");
  assert.equal(paused.label, "Run queue");
  assert.equal(paused.on, false);
  assert.equal(paused.detail, PAUSE_BANNER);
  assert.equal(autoSwitch(true, true).detail, PAUSE_BANNER + " Night is on: Dispatch still approves plans and answers questions.");
  for (const pausedNow of [false, true]) {
    const autonomous = autoSwitch(pausedNow, true, true);
    assert.match(autonomous.detail, /Fully autonomous is on: .*HOLD decisions too/);
    assert.match(autonomous.detail, /without a choice, the worker decides by itself/);
    assert.match(autonomous.detail, /merges every finished task/);
    assert.match(autonomous.detail, /starts a stopped run again, three tries at most/);
    assert.match(autonomous.detail, /permissions wait for you\.$/, "a permission always waits for the user");
    assert.doesNotMatch(autonomous.detail, /Night is on/);
    assert.equal(autonomous.on, !pausedNow, "the switch changes no Run queue");
  }
  assert.equal(paused.title, pauseButton(true).title);
  assert.equal(on.tip, on.detail + " Click to pause.");
  assert.equal(paused.tip, PAUSE_BANNER + " Click to resume.");
  const nightFn = MAIN.slice(MAIN.indexOf("function showNightButtons"));
  assert.match(nightFn.slice(0, nightFn.indexOf("\n}\n")), /\.auto-switch-detail/);
  assert.match(nightFn.slice(0, nightFn.indexOf("\n}\n")), /start\.title = look\.tip/);
  const pauseFn = MAIN.slice(MAIN.indexOf("function showPauseButtons"));
  assert.doesNotMatch(pauseFn.slice(0, pauseFn.indexOf("\n}\n")), /auto-switch-detail/);
});

test("a task read keeps the switch as clicked while its save is in flight or when the read began before the click (ticket it-takes-couple-of-seconds-after-i-click)", () => {
  assert.equal(holdPause(1000, undefined, false), false, "no click: the read sets the switch");
  assert.equal(holdPause(1000, 2000, false), true, "the read began before the click");
  assert.equal(holdPause(3000, 2000, false), false, "the read began after the click");
  assert.equal(holdPause(2000, 2000, false), false, "the read began at the click");
  assert.equal(holdPause(3000, 2000, true), true, "a save is in flight");
  assert.equal(holdPause(1000, undefined, true), true, "a save is in flight, no click time");
});

test("main.ts: the Run queue switch changes at the click, before the save (ticket it-takes-couple-of-seconds-after-i-click)", () => {
  const body = MAIN.slice(MAIN.indexOf("async function setPaused("));
  const head = body.slice(0, body.indexOf("\n}\n"));
  const firstAwait = head.indexOf("await ");
  assert.ok(firstAwait > 0, "setPaused awaits the save");
  const before = head.slice(0, firstAwait);
  assert.match(before, /setBoardPaused\(key, on\);/, "the record changes before the save");
  assert.match(before, /showPauseButtons\(\);/, "the switch redraws before the save");
  assert.match(head, /pauseQueue/, "the saves go in click order");
  const store = MAIN.slice(MAIN.indexOf("function storeProjectTasks("));
  assert.match(store.slice(0, store.indexOf("\n}\n")), /holdPause\(readAt, pauseChangedAt\.get\(key\), pauseSaving\(key\)\)/);
});
