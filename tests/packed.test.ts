// Tests of the packed frames of a host in the window (src/packed.ts, ticket
// the-connection-to-a-host-is-compressed): the unpack, the test of the call id and the order of the
// inbox. Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { inbox, isPacked, unpack } from "../src/packed.ts";

/** A packed frame as the host makes it: the call id 0, then raw deflate of the text. */
function packed(text: string): ArrayBuffer {
  const frame = Buffer.concat([Buffer.alloc(4), deflateRawSync(Buffer.from(text, "utf8"))]);
  return frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
}

test("a packed frame unpacks to the same text", async () => {
  const text = JSON.stringify({ type: "reply", id: 7, value: Array(300).fill("task") });
  const frame = packed(text);
  assert.ok(isPacked(frame));
  assert.ok(frame.byteLength < text.length);
  assert.equal(await unpack(frame), text);
});

test("a binary reply and a frame with only the id are not packed", () => {
  const reply = new Uint8Array([0, 0, 0, 1, 137, 80, 78, 71]).buffer;
  assert.equal(isPacked(reply), false);
  assert.equal(isPacked(new Uint8Array([0, 0, 0, 0]).buffer), false);
});

test("terminal output with escapes and non-ASCII letters round-trips", async () => {
  const data = "\u001b[2J\u001b[1;1H\u001b[38;5;214mŽluťoučký kůň 🐎\u001b[0m\r\n".repeat(50);
  const text = JSON.stringify({ type: "event", event: "pty-output", payload: { id: "t-1", data } });
  const frame = JSON.parse(await unpack(packed(text)));
  assert.equal(frame.payload.data, data);
});

test("the inbox keeps the order of a slow packed frame before a quick text frame", async () => {
  const seen: string[] = [];
  const push = inbox();
  const slow = packed(JSON.stringify({ n: 1, pad: "x".repeat(5000) }));
  push(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    seen.push(String(JSON.parse(await unpack(slow)).n));
  });
  push(() => {
    seen.push("2");
  });
  // A handler that fails stops no later frame.
  push(() => {
    throw new Error("bad frame");
  });
  const done = new Promise<void>((resolve) => push(() => resolve()));
  push(() => {
    seen.push("3");
  });
  await done;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(seen, ["1", "2", "3"]);
});
