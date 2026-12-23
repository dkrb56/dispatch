// Tests of the rows of a terminal screen joined to lines and of the file name of a terminal record
// (src/menurecord.ts). Run: node --test tests/
import assert from "node:assert/strict";
import { test } from "node:test";
import { joinRows, recordName, type ScreenRow } from "../src/menurecord.ts";

const QUESTION = "How should a worker question reach you from now on?";
const FOOTER = "Enter to select · ↑/↓ to navigate · Esc to cancel";

/** The complete screen of a question. */
const COMPLETE_SCREEN = [
  "● It is not a technical limit. The card works without the chat.",
  "",
  " ☐ Decisions",
  "",
  QUESTION,
  "",
  "❯ 1. Keep the card only (Recommended)",
  "  2. Popup here, relayed to the worker",
  "  3. Popup in the Dispatch app",
  "  4. Type something.",
  "",
  FOOTER,
];

/** Screen rows of lines; `wrapAt` splits that line into two rows, the second marked as wrapped. */
function rowsOf(lines: string[], wrapAt = -1): ScreenRow[] {
  return lines.flatMap((text, index) =>
    index === wrapAt && text.length > 10 ? [{ text: text.slice(0, 10), wrapped: false }, { text: text.slice(10), wrapped: true }] : [{ text, wrapped: false }],
  );
}

test("the file name holds the local time and the pane id with letters, digits and - only", () => {
  const now = new Date(2026, 10, 12, 0, 17, 5, 42).getTime();
  assert.equal(recordName(now, "0f3c9a2e-1b2c-4d5e-8f90-123456789abc"), "menu-20261112-001705-042-0f3c9a2e-1b2c-4d5e-8f90-123456789abc.json");
  assert.equal(recordName(now, "a/b\\..c d"), "menu-20261112-001705-042-abcd.json");
  assert.equal(recordName(now, "../"), "menu-20261112-001705-042-pane.json");
});

test("a row that xterm marked as wrapped joins the line above, as `terminalLines` does", () => {
  const wrapped = rowsOf(COMPLETE_SCREEN, 4);
  assert.equal(wrapped.length, COMPLETE_SCREEN.length + 1);
  assert.deepEqual(joinRows(wrapped), COMPLETE_SCREEN);
});

// Ticket question-card-text: Claude Code pads its rows with spaces to the last column, and xterm then marks
// the next row as wrapped. With the width only a real wrap joins: a row above that is full to its last
// column with a character that is no space, and a wrapped row with text.
test("joinRows with the width: a blank wrapped row, a row after a short or padded row stay lines; a row after a full row joins", () => {
  const pad = (text: string) => text.padEnd(20);
  const rows: ScreenRow[] = [
    { text: pad("● A message."), wrapped: false },
    { text: pad(""), wrapped: true },
    { text: pad(" ☐ Bug task"), wrapped: true },
    { text: "short", wrapped: false },
    { text: "next after short", wrapped: true },
    { text: "abcdefghijklmnopqrst", wrapped: false },
    { text: "uvw", wrapped: true },
    { text: "─".repeat(20), wrapped: false },
    { text: "  4. Chat about this", wrapped: true },
  ];
  assert.deepEqual(joinRows(rows, 20), [
    pad("● A message."),
    pad(""),
    pad(" ☐ Bug task"),
    "short",
    "next after short",
    "abcdefghijklmnopqrstuvw",
    `${"─".repeat(20)}  4. Chat about this`,
  ]);
  // Without the width each wrapped row joins, as before.
  assert.equal(joinRows(rows).length, 4);
  // A blank wrapped row after a full row stays a line too.
  assert.deepEqual(joinRows([{ text: "abcdefghijklmnopqrst", wrapped: false }, { text: "", wrapped: true }], 20), ["abcdefghijklmnopqrst", ""]);
  // A wide character takes two columns: ten of them fill a row of 20.
  assert.deepEqual(joinRows([{ text: "漢".repeat(10), wrapped: false }, { text: "字", wrapped: true }], 20), [`${"漢".repeat(10)}字`]);
});
