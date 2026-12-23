// The rows of a terminal screen joined to lines (ticket question-card-text), and the name of the file
// that the button "Save record" writes into the folder `menu-reads` of the data folder of the window.
// No DOM and no imports, so a test can load this file.

/** One row of the visible terminal screen: its text, and whether xterm marked it as the wrapped continuation of the row above. */
export interface ScreenRow {
  text: string;
  wrapped: boolean;
}

/** A character that takes two columns of the terminal: East Asian wide characters and most emoji. */
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1F300}-\u{1FAFF}]/u;

/** The columns that a text takes in the terminal. */
function columns(text: string): number {
  let count = 0;
  for (const char of text) count += WIDE.test(char) ? 2 : 1;
  return count;
}

/**
 * A row that xterm marks as wrapped is a real wrap of the row above (ticket question-card-text): the
 * row above is full to its last column with a character that is no space, and the row has text.
 * Claude Code pads its rows with spaces to the last column, and the terminal then marks the next row
 * as wrapped although Claude Code drew it as a line of its own.
 */
function realWrap(above: ScreenRow, row: ScreenRow, width: number): boolean {
  return row.text.trim() !== "" && !/\s$/.test(above.text) && columns(above.text) >= width;
}

/**
 * The terminal rows joined as `terminalLines` in main.ts joins them: a wrapped row continues the line
 * above. With the `width` of the terminal only a real wrap joins; without it each wrapped row joins.
 */
export function joinRows(rows: ScreenRow[], width?: number): string[] {
  const lines: string[] = [];
  rows.forEach((row, index) => {
    const joins = row.wrapped && lines.length > 0 && (width === undefined || realWrap(rows[index - 1], row, width));
    if (joins) lines[lines.length - 1] += row.text;
    else lines.push(row.text);
  });
  return lines;
}

/** The file name of a record: `menu-<yyyyMMdd-HHmmss-SSS>-<pane>.json` in local time; the pane id keeps only letters, digits and `-`. */
export function recordName(now: number, pane: string): string {
  const date = new Date(now);
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`;
  const id = pane.replace(/[^A-Za-z0-9-]/g, "") || "pane";
  return `menu-${stamp}-${id}.json`;
}
