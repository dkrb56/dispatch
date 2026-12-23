// Tests of a tab that an older version saved with a triage pane (src/savedlayout.ts, ticket
// with-no-triage-on-a-project-shows-no): the saved tab keeps only the agent view.
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutOldRole } from "../src/savedlayout.ts";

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
