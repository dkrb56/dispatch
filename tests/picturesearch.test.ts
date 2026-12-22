// Tests of the search for a picture without a folder (src/picturesearch.ts, ticket
// why-is-image-not-found-starminer-project): the loop that asks until the search is done, the one
// stop of a closed window, the names that leave `missing`, and the text of each missing picture.
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { isBareName, missingPictureLine, type PictureSearchReply, SEARCH_EVERY_MS, searchPictures, type SearchState, withFound } from "../src/picturesearch.ts";

type Reply = PictureSearchReply<string>;

const shot = (name: string) => ({ name, from: "project · Saved/Shots", file: `Saved/Shots/${name}` });
const state = (found: string[], missing: string[], done = false): Reply => ({ found: found.map(shot), missing, unavailable: [], done });

/** Runs a search against replies in order; the window closes when `closeAt` calls, waits or changes went by. */
async function run(replies: (Reply | Error)[], closeAt: { call?: number; wait?: number; change?: number; start?: boolean } = {}) {
  const calls: boolean[] = [];
  const waits: number[] = [];
  const changes: [string[] | null, SearchState][] = [];
  let open = !closeAt.start;
  let inCall = 0;
  await searchPictures<string>({
    ask: async (stop) => {
      assert.equal(++inCall, 1, "never two calls at a time");
      calls.push(stop);
      await Promise.resolve();
      inCall--;
      if (stop) return state([], []);
      if (calls.length === closeAt.call) open = false;
      const reply = replies[calls.length - 1];
      if (reply instanceof Error) throw reply;
      assert.ok(reply, "no call after the last reply");
      return reply;
    },
    isOpen: () => open,
    wait: async (ms) => {
      waits.push(ms);
      if (waits.length === closeAt.wait) open = false;
    },
    onChange: (reply, now) => {
      changes.push([reply && reply.found.map((item) => item.name), now]);
      if (changes.length === closeAt.change) open = false;
    },
  });
  return { calls, waits, changes };
}

test("the search asks again until it is done and shows each change once", async () => {
  const { calls, waits, changes } = await run([
    state([], ["a.png", "b.png"]),
    state([], ["a.png", "b.png"]),
    state(["a.png"], ["b.png"]),
    state(["a.png"], ["b.png"]),
    state(["a.png"], ["b.png"], true),
  ]);
  assert.deepEqual(calls, [false, false, false, false, false], "a done search needs no stop");
  assert.deepEqual(waits, [SEARCH_EVERY_MS, SEARCH_EVERY_MS, SEARCH_EVERY_MS, SEARCH_EVERY_MS]);
  assert.deepEqual(changes, [[[], "looking"], [["a.png"], "looking"], [["a.png"], "done"]]);
});

test("a closed window sends one stop and shows nothing more", async () => {
  const open = state([], ["a.png"]);
  // Closed between two calls.
  const between = await run([open, open, open], { wait: 2 });
  assert.deepEqual(between.calls, [false, false, true]);
  assert.equal(between.changes.length, 1);
  // Closed while a call runs: the stop goes after its reply.
  const during = await run([open, state(["a.png"], [])], { call: 2 });
  assert.deepEqual(during.calls, [false, false, true]);
  assert.deepEqual(during.changes, [[[], "looking"]]);
  // Closed by the change itself, for example when the viewer opens the picture.
  const byChange = await run([state(["a.png"], [])], { change: 1 });
  assert.deepEqual(byChange.calls, [false, true]);
  assert.deepEqual(byChange.waits, []);
  // Closed while the last call runs: the search is done and needs no stop.
  const last = await run([state([], ["a.png"], true)], { call: 1 });
  assert.deepEqual(last.calls, [false]);
  assert.deepEqual(last.changes, []);
  // Closed before the first call: no search started.
  assert.deepEqual((await run([], { start: true })).calls, []);
});

test("a failed call ends the search with an unknown result", async () => {
  const old = await run([new Error("unknown command: picture_search")]);
  assert.deepEqual(old.calls, [false]);
  assert.deepEqual(old.changes, [[null, "unknown"]]);
  const lost = await run([state([], ["a.png"]), new Error("no connection")], { call: 2 });
  assert.deepEqual(lost.calls, [false, false]);
  assert.deepEqual(lost.changes, [[[], "looking"]], "a closed window shows no failure");
});

test("only a name without a folder is a bare name", () => {
  assert.equal(isBareName("smoke.png"), true);
  for (const name of ["shots/smoke.png", "shots\\smoke.png", "D:/shots/smoke.png"]) assert.equal(isBareName(name), false, name);
});

test("a found picture leaves the missing names of its run", () => {
  const before = { found: [shot("a.png")], missing: ["b.png", "dir/c.png", "d.png", "e.png"] };
  const reply: Reply = { found: [shot("b.png"), shot("other.png")], missing: ["e.png"], unavailable: ["d.png"], done: false };
  const after = withFound(before, reply);
  assert.deepEqual(after.found.map((item) => item.name), ["a.png", "b.png"], "a picture of another run stays out");
  assert.deepEqual(after.missing, ["dir/c.png", "e.png"]);
  assert.deepEqual(after.unavailable, ["d.png"]);
  assert.deepEqual(before.missing, ["b.png", "dir/c.png", "d.png", "e.png"], "the first reply stays as it is");
});

test("the line of a missing picture says why it is missing", () => {
  assert.equal(missingPictureLine("a.png", "looking"), "Not in the usual folders: a.png. Dispatch looks in the whole project until you close this window…");
  assert.equal(
    missingPictureLine("a.png", "done"),
    "Not found: a.png. No file with this name is in the project, its work folders or the task branch: the worker did not save it, or it is deleted.",
  );
  assert.equal(missingPictureLine("a.png", "unknown"), "Not found: a.png");
  for (const now of ["looking", "done", "unknown"] as const) {
    assert.equal(missingPictureLine("shots/a.png", now), "Not found: shots/a.png. The report gives this place, but no file is there.");
  }
});
