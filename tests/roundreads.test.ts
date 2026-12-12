// Tests of the task reads of one poll round (src/roundreads.ts, ticket
// the-window-sends-one-task-read-for-each): one send per project and round, the start time of the
// first read for a later caller, a fresh send for a read without a round, and a shared failure.
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { newRound, roundRead } from "../src/roundreads.ts";

/** A fake send that counts its calls, and a fake clock that moves 10 ms on each look. */
function fakes(fail = false) {
  const sent: string[] = [];
  let time = 1000;
  const clock = () => (time += 10);
  const send = (key: string) => () => {
    sent.push(key);
    return fail ? Promise.reject(new Error(`no project: ${key}`)) : Promise.resolve({ key, n: sent.length });
  };
  return { sent, clock, send };
}

test("one send for a project that the side panel and the views ask for in one round", async () => {
  const { sent, clock, send } = fakes();
  const round = newRound<{ key: string; n: number }>();
  const panel = roundRead(round, "d:/p", send("d:/p"), clock);
  const views = roundRead(round, "d:/p", send("d:/p"), clock);
  assert.equal(sent.length, 1);
  assert.equal(panel.joined, false);
  assert.equal(views.joined, true);
  assert.equal(views.reply, panel.reply);
  assert.deepEqual(await views.reply, await panel.reply);
});

test("the second caller gets the start time of the first read", () => {
  const { clock, send } = fakes();
  const round = newRound<{ key: string; n: number }>();
  const first = roundRead(round, "d:/p", send("d:/p"), clock);
  const second = roundRead(round, "d:/p", send("d:/p"), clock);
  assert.equal(first.readAt, 1010);
  assert.equal(second.readAt, first.readAt);
});

test("a read without a round (a read after a click) always sends", async () => {
  const { sent, clock, send } = fakes();
  const one = roundRead(undefined, "d:/p", send("d:/p"), clock);
  const two = roundRead(undefined, "d:/p", send("d:/p"), clock);
  assert.equal(sent.length, 2);
  assert.equal(one.joined, false);
  assert.equal(two.joined, false);
  assert.ok(two.readAt > one.readAt);
  assert.notDeepEqual(await one.reply, await two.reply);
});

test("a read after a click sends also while a round holds the project", () => {
  const { sent, clock, send } = fakes();
  const round = newRound<{ key: string; n: number }>();
  roundRead(round, "d:/p", send("d:/p"), clock);
  const click = roundRead(undefined, "d:/p", send("d:/p"), clock);
  assert.equal(sent.length, 2);
  assert.equal(click.joined, false);
});

test("a new round sends again", () => {
  const { sent, clock, send } = fakes();
  roundRead(newRound(), "d:/p", send("d:/p"), clock);
  const next = roundRead(newRound(), "d:/p", send("d:/p"), clock);
  assert.equal(sent.length, 2);
  assert.equal(next.joined, false);
});

test("a failed read reaches both callers, and the next round sends again", async () => {
  const { sent, clock, send } = fakes(true);
  const round = newRound<unknown>();
  const panel = roundRead(round, "d:/x", send("d:/x"), clock);
  const views = roundRead(round, "d:/x", send("d:/x"), clock);
  await assert.rejects(panel.reply, /no project: d:\/x/);
  await assert.rejects(views.reply, /no project: d:\/x/);
  assert.equal(sent.length, 1);
  const next = roundRead(newRound(), "d:/x", send("d:/x"), clock);
  await assert.rejects(next.reply);
  assert.equal(sent.length, 2);
});

test("a send that throws at once fails like a failed reply", async () => {
  const round = newRound<unknown>();
  const first = roundRead(round, "d:/x", () => {
    throw new Error("no host");
  });
  const second = roundRead(round, "d:/x", () => Promise.resolve("never"));
  await assert.rejects(first.reply, /no host/);
  await assert.rejects(second.reply, /no host/);
});

test("two projects get two sends in one round", () => {
  const { sent, clock, send } = fakes();
  const round = newRound<{ key: string; n: number }>();
  roundRead(round, "d:/a", send("d:/a"), clock);
  roundRead(round, "d:/b", send("d:/b"), clock);
  roundRead(round, "d:/a", send("d:/a"), clock);
  roundRead(round, "d:/b", send("d:/b"), clock);
  assert.deepEqual(sent, ["d:/a", "d:/b"]);
});
