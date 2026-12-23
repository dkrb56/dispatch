// Tests of faults that the search of 2026-12-23 found and that are not repaired yet. Each test
// states the behaviour that the rule wants, so it fails today. The mark `todo` keeps the test run
// green: node lists the test as todo, not as failed. The work run that repairs a fault removes
// the mark of its test, and the test must then pass. The proofs of each fault are in
// .dispatch/proof/bug-hunt-2026-12-23/.
// Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { reportFiles } from "../src/filelinks.ts";

// CLAUDE.md, Background workers: "`files` (the changed files, or `none`)". A worker can write the
// list as list items on the next lines. The reader of the header in the host (`parse_report`) ends
// the header at such a line too, so the repair belongs to both readers.
test("the files line of a report keeps files on the next lines", { todo: "reportFiles and parse_report drop a files list on the next lines" }, () => {
  assert.deepEqual(reportFiles("state: done\nneeds: nothing\nfiles:\n- src/a.ts\n- src/b.ts\nplan: .dispatch/plans/x.md\n"), ["src/a.ts", "src/b.ts"]);
});
