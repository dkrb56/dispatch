// Tests of a tab that an older version saved with a triage pane (src/savedlayout.ts): the saved tab keeps only the agent view.
// Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chatStarts, paneChat, withoutOldRole } from "../src/savedlayout.ts";

type Node = { id?: string; role?: string; size?: number } | { dir: string; children: Node[]; size?: number };

const triage = { id: "t", role: "triage", size: 2 };
const agents = { id: "a", role: "agents", size: 3 };

test("a saved tab with a triage pane and an agent view keeps only the agent view", () => {
  const layout: Node = { dir: "row", children: [triage, agents] };
  const left = withoutOldRole(layout);
  assert.equal(left !== null && "id" in left ? left.id : null, "a");
  assert.equal(left !== null && "role" in left ? left.role : null, "agents");
});

test("the agent view takes the full space: the split with one child goes", () => {
  // The split had no share of its own: the agent view takes the default share.
  assert.deepEqual(withoutOldRole<Node>({ dir: "row", children: [triage, agents] }), { id: "a", role: "agents" });
  // A split in a split: the child takes the share of the split it replaces.
  const inner: Node = { dir: "column", children: [triage, agents], size: 5 };
  const other = { id: "o", size: 1 };
  assert.deepEqual(withoutOldRole<Node>({ dir: "row", children: [inner, other] }), {
    dir: "row",
    children: [{ id: "a", role: "agents", size: 5 }, other],
  });
});

test("a tab with a triage pane only gives no tab", () => {
  assert.equal(withoutOldRole<Node>(triage), null);
  assert.equal(withoutOldRole<Node>({ dir: "row", children: [triage, { id: "t2", role: "triage" }] }), null);
});

test("a tab without a triage pane stays the same", () => {
  const layout: Node = { dir: "row", children: [agents, { id: "o", size: 1 }], size: 2 };
  assert.deepEqual(withoutOldRole(layout), layout);
  assert.deepEqual(withoutOldRole<Node>(agents), agents);
});

test("the chat of a terminal is kept while the chat list names it", () => {
  assert.equal(paneChat("a", ["a"], false), "a");
  assert.equal(paneChat("a", ["b", "a"], false), "a");
  assert.equal(paneChat(undefined, ["b"], false), "b");
});

test("another chat in the terminal, for example after /clear, takes the place of the old one", () => {
  assert.equal(paneChat("a", ["b"], false), "b");
  assert.equal(paneChat("a", ["b"], true), "b");
});

test("a chat that ended is dropped, and a chat that still starts is kept", () => {
  assert.equal(paneChat("a", [], false), undefined);
  assert.equal(paneChat("a", [], true), "a");
  assert.equal(paneChat(undefined, [], true), undefined);
});

test("each terminal with a saved chat starts with it, also in a split of a split", () => {
  const layout = { dir: "row", children: [{ id: "p1", chatId: "c-1" }, { dir: "column", children: [{ id: "p2", chatId: "c-2" }, { id: "p3" }] }] };
  assert.deepEqual([...chatStarts(layout, undefined)], [["p1", { resume: "c-1" }], ["p2", { resume: "c-2" }]]);
  assert.deepEqual([...chatStarts({ id: "p1", chatId: "c-1" }, undefined)], [["p1", { resume: "c-1" }]]);
});

test("a workspace pane, a Commands terminal and a joined terminal start no saved chat", () => {
  const agentStart = { run: "claude agents" };
  const starts = new Map([["a", agentStart]]);
  const layout = { dir: "row", children: [{ id: "a", role: "agents", chatId: "c-1" }, { id: "r", runs: "D:/p", chatId: "c-2" }, { id: "j", joined: true, chatId: "c-3" }] };
  assert.deepEqual([...chatStarts(layout, starts)], [["a", agentStart]]);
  assert.equal(starts.size, 1, "the given map stays as it is");
});

test("a saved chat id with other characters gives a plain shell", () => {
  for (const chat of ["", "a b", "a;calc", "a\nb"]) assert.equal(chatStarts({ id: "p1", chatId: chat }, undefined).size, 0, JSON.stringify(chat));
});

test("main.ts: the chat of a terminal is saved and starts again with the window and after a new start of a host", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const part = (from: string, to: string) => main.slice(main.indexOf(from), main.indexOf(to, main.indexOf(from)));
  assert.match(part("function saveNode(", "\n}\n"), /\.\.\.\(chatId \? \{ chatId \} : \{\}\)/);
  assert.match(main, /await openTab\(\{ \.\.\.tab, layout \}, true, chatStarts\(layout, starts\)\);/);
  assert.match(part("async function reattachShown(", "\n}\n"), /const chat = pane\.chatId \? \{ resume: pane\.chatId \} : \{\};/);
  // The chats are kept before the early return of an equal list, and an empty window saves nothing.
  const refresh = part("async function refreshChats(", "\n}\n");
  assert.ok(refresh.indexOf("keepPaneChats(byHost)") > 0 && refresh.indexOf("keepPaneChats(byHost)") < refresh.indexOf("if (shown === chatsShown) return;"));
  assert.match(part("function keepPaneChats(", "\n}\n"), /if \(changed\) void saveState\(\)/);
});
