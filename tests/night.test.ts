// Tests of night mode (src/night.ts, ticket nightmode-switch-sync): the Night button of a project
// and the read of the shared file (ticket i-need-per-project-nightmode-option), and the
// Help text of index.html. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AUTONOMOUS_LABEL, autonomousButton, nightButton, nightChanges } from "../src/night.ts";

const HTML = readFileSync(new URL("../index.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the Night button of a project says its state", () => {
  assert.equal(nightButton(true).text, "Night");
  assert.equal(nightButton(false).text, "Night");
  assert.match(nightButton(true).title, /Click to end it/);
  assert.match(nightButton(false).title, /Other projects stay as they are/);
});

test("the Help text says the switch is kept over a restart", () => {
  const start = HTML.indexOf("<h3>Night mode</h3>");
  assert.ok(start >= 0, "index.html has the Night mode section");
  // The whole section, with its folded details (help-short).
  const section = HTML.slice(start, HTML.indexOf("<h3>Tasks and chats of a column</h3>", start));
  assert.match(section, /a restart brings it back/);
  assert.doesNotMatch(section, /night-mode\.json/);
});

// Ticket title-nightmode-switch-shows-on-but-this: the switch showed on while shared.json of this PC
// said off, so this PC approved no plan. The window read that file only at the start.

/** The body of `pollShared` in main.ts: the poll that rereads the shared files. */
function pollBody(): string {
  return MAIN.slice(MAIN.indexOf("async function pollShared("), MAIN.indexOf("function userTypes("));
}

/** Whether the poll rereads the shared file of this PC, also without hosts (before the early return). */
function pollReadsThisPC(): boolean {
  const body = pollBody();
  const read = body.indexOf('call(LOCAL, "shared_load")');
  return read >= 0 && read < body.indexOf("if (!usesHosts()) return;");
}

test("the poll rereads the night mode of this PC's projects, also without hosts", () => {
  assert.ok(pollReadsThisPC(), "the poll reads the shared file of this PC before the hosts");
});

// Ticket i-need-per-project-nightmode-option: a click on PC B turned on night mode of every project
// of PC A, because the switch was one value per computer.

test("a read of a shared file: each project follows the file, a missing project is off", () => {
  assert.deepEqual(nightChanges(new Set(["a"]), { a: true }), { on: [], off: [] }, "no change");
  assert.deepEqual(nightChanges(new Set(), { a: true }), { on: ["a"], off: [] }, "another window turned a on");
  assert.deepEqual(nightChanges(new Set(["a", "b"]), { b: true }), { on: [], off: ["a"] }, "another window turned a off");
  assert.deepEqual(nightChanges(new Set(["a"]), { b: true }), { on: ["b"], off: ["a"] });
});

test("two windows on one host: a project of the other window turns on, this window's project stays off", () => {
  // The window on PC A shows project p of the host; the window on PC B turns on its project q.
  const known = new Set<string>();
  const file: Record<string, true> = { "d:\\q": true };
  const after = new Set(known);
  for (const key of nightChanges(known, file).on) after.add(key);
  assert.equal(after.has("d:\\p"), false, "project p of PC A stays off");
  assert.equal(after.has("d:\\q"), true, "only project q is on");
});

test("main.ts: night mode per project, no switch of a whole computer", () => {
  assert.match(MAIN, /function nightOf\(host: HostId, root: string \| null \| undefined\): boolean/);
  assert.doesNotMatch(MAIN, /shared_set", \{ night:/, "no write of the old switch");
  assert.match(MAIN, /shared_set", \{ nights: \{ \[path\]: on \} \}/, "a click writes only its own project");
  assert.doesNotMatch(MAIN, /#night-mode/, "the switch of the top bar is gone");
  assert.doesNotMatch(HTML, /id="night-mode"/, "the switch of the top bar is gone");
  // The Night switch stands right after the Run queue switch, then Fully autonomous (in Focus no detail text follows).
  assert.match(MAIN, /autoEl\.append\([^;]*autoButton, autoNight, autoAutonomous\)/);
  assert.match(MAIN, /\.before\(ticketsNightEl, ticketsAutonomousEl\)/, "the same order in the Tickets window");
  assert.match(MAIN, /setAttribute\("role", "switch"\)/);
  assert.match(MAIN, /auto-switch-night/);
});

// Ticket add-a-fully-autonomous-switch-right-to.

test("the switch Fully autonomous says what it takes, and that a refused permission waits", () => {
  for (const on of [true, false]) {
    const look = autonomousButton(on);
    assert.equal(look.text, "Fully autonomous");
    assert.match(look.title, /takes the recommended option of each decision without you/);
    assert.match(look.title, /A refused permission still waits for you\./);
    // Ticket fully-autonomous-answers-every-question.
    for (const text of ["a question without options", "needs a decision but asks nothing", "asks again what has an answer", "the merge of a task that cannot finish", "the worker then decides by itself"]) assert.ok(look.title.includes(text), text);
    // Ticket fully-autonomous-merges-every-finished.
    for (const text of ["merges every finished task", "changed a guarded file", "a project without a merge test", "A failed merge test goes back to the worker"]) assert.ok(look.title.includes(text), text);
    // Ticket fully-autonomous-starts-a-stopped-run.
    assert.ok(look.title.includes("A run that stopped, hangs on a command, met the usage limit or did not start goes on by itself, three tries at most."));
    assert.doesNotMatch(look.title, /nothing (at all )?waits/i);
  }
  assert.match(autonomousButton(true).title, /Click to turn it off/);
  assert.match(autonomousButton(false).title, /^Turn on Fully autonomous/);
});

test("Night says that Fully autonomous includes it, also when its own switch is off", () => {
  assert.equal(nightButton(true, true).text, "Night");
  assert.match(nightButton(true, true).title, /because Fully autonomous includes it/);
  assert.deepEqual(nightButton(false, true), nightButton(true, true));
  assert.equal(AUTONOMOUS_LABEL, autonomousButton(true).text);
});

test("main.ts: Fully autonomous turns night mode on without a change of the own Night switch", () => {
  const fn = (name: string) => {
    const start = MAIN.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `main.ts has the function ${name}`);
    return MAIN.slice(start, MAIN.indexOf("\n}\n", start));
  };
  assert.match(fn("nightOf"), /return nightSwitchOn\(host, root\) \|\| autonomousOf\(host, root\);/);
  assert.match(fn("setProjectNight"), /nightSwitchOn\(ref\.host, ref\.root\) === on/, "the click reads the own state");
  assert.match(fn("showNightButtons"), /button\.disabled = !own && included;/, "Night is locked");
  const set = fn("setProjectAutonomous");
  assert.match(set, /shared_set", \{ autonomous: \{ \[path\]: on \} \}/, "a click writes only its own project");
  assert.doesNotMatch(set, /nightStates/);
  assert.match(set, /if \(on\) approvePlans\(\);/);
  // Each read takes both switches; a `||` between the two calls would skip the second one.
  for (const body of [fn("applyShared"), pollBody()]) assert.match(body, /takeNights\(\w+, state\.nights\);\n\s+(const autonomous = )?takeNights\(\w+, state\.autonomous, autonomousStates\);/);
});

test("the Help names the switch and the wait for a refused permission", () => {
  const section = HTML.slice(HTML.indexOf("<h3>Night mode</h3>"), HTML.indexOf("<h3>Tasks and chats of a column</h3>"));
  assert.match(section, /<b>Fully autonomous<\/b>, right of Night/);
  assert.match(section, /A refused permission always waits for you/);
  assert.match(section, /after you change the rule and click <b>Continue<\/b>/);
  // Ticket fully-autonomous-answers-every-question: the four cases, the two replies and what still waits.
  for (const text of ["a question without options, a report that needs a decision but asks nothing, a question that comes back after its answer, and a wait for the merge of a task that cannot finish", "gets two replies in a row", "end the task as failed", "its card waits for you and gives an alert"]) assert.ok(section.includes(text), text);
  const leaves = section.slice(section.indexOf("These also wait for you:"));
  assert.doesNotMatch(leaves.slice(0, leaves.indexOf(".")), /question without options/, "the switch answers it now");
  // Ticket fully-autonomous-merges-every-finished: what merges, what nobody tests, and what still waits.
  for (const text of ["merges every finished task without your click", "Without a merge test, nothing tests the joined code", "A task that changed a guarded file merges too", "at most three times per task", "A merge that stopped halfway gets one new try", "With <b>Push after the merge</b> on, Dispatch also pushes these merges"]) assert.ok(section.includes(text), text);
  assert.match(leaves, /^These also wait for you: a plan or a finished task whose files you changed and did not commit, a merge that still fails after three repairs, and a run that still stops after three tries\./);
  // Ticket fully-autonomous-starts-a-stopped-run: the five cases, the pause, the tries, the end and what stays asleep.
  for (const text of ["a plan run without a plan, a work run without a report, a run at a usage limit, a run that hangs on a background command, and a plan whose start failed", "waits three minutes before each try", "the reset time that Claude names", "which of the three tries comes and when", "After the third try the task shows as failed", "<b>Resume</b> brings it back", "A task that you stopped stays stopped", "more than 24 hours ago"]) assert.ok(section.includes(text), text);
  assert.doesNotMatch(section, /a merge that needs your click/);
});
