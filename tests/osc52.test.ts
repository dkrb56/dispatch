// Tests of OSC 52 in a terminal pane (src/osc52.ts, ticket text-in-a-terminal-can-be-copied-on-a):
// a write puts its text on the clipboard; a read request gets no answer and writes nothing; a write
// that the window does not allow, and bad data, write nothing.
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import xterm from "@xterm/xterm";
import { osc52Text, registerOsc52 } from "../src/osc52.ts";

const { Terminal } = xterm;
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** Writes `output` into a real xterm with the handler; returns the clipboard writes and the answers of the terminal. */
async function run(output: string, allowed = true): Promise<{ written: string[]; answers: string[] }> {
  const term = new Terminal({ cols: 40, rows: 5, allowProposedApi: true });
  const written: string[] = [];
  const answers: string[] = [];
  term.onData((data) => answers.push(data));
  registerOsc52(term, () => allowed, (text) => written.push(text));
  await new Promise<void>((done) => term.write(output, done));
  term.dispose();
  return { written, answers };
}

test("an OSC 52 write puts its UTF-8 text on the clipboard", async () => {
  const text = "Ticket text: Größe 5 € ✓\nsecond line";
  assert.deepEqual(await run(`\x1b]52;c;${b64(text)}\x07`), { written: [text], answers: [] });
  // The ST end (ESC \) and the empty target list work too.
  assert.deepEqual(await run(`\x1b]52;;${b64("abc")}\x1b\\`), { written: ["abc"], answers: [] });
});

test("an OSC 52 read request gets no answer and writes nothing", async () => {
  assert.deepEqual(await run("\x1b]52;c;?\x07"), { written: [], answers: [] });
  assert.equal(osc52Text("c;?"), null);
});

test("a write that the window does not allow writes nothing", async () => {
  assert.deepEqual(await run(`\x1b]52;c;${b64("not now")}\x07`, false), { written: [], answers: [] });
});

test("bad data writes nothing", async () => {
  assert.deepEqual(await run("\x1b]52;c;not base64!\x07"), { written: [], answers: [] });
  assert.equal(osc52Text("c;" + b64("x").replace("=", "") + "%"), null);
  // Bytes that are no UTF-8, no target separator, and an empty payload (a clear) give no text.
  assert.equal(osc52Text("c;" + Buffer.from([0xff, 0xfe]).toString("base64")), null);
  assert.equal(osc52Text(b64("abc")), null);
  assert.equal(osc52Text("c;"), null);
});
