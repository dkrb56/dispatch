// Tests of the size of the columns in Focus mode (src/focuslayout.ts, ticket focus-column-size):
// minimize, maximize, restore, the column that always shows, the drag partner and the stored
// choices. The last test reads the style rules, main.ts and the Help as text. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { applyAction, type ColumnChoices, columnGrow, columnStates, columnTabs, dragPartner, dragShares, hiddenKeys, liftShares, mayMinimize, openAction, paneShares, parseChoice, parseSplit, parseTab, parseTermSplit, shareField, titleAction, toggleSplit, toggleTermSplit } from "../src/focuslayout.ts";

const KEYS = ["a", "b", "c"];

/** The states of the three columns, in order. */
const shown = (choices: ColumnChoices) => KEYS.map((key) => columnStates(KEYS, choices)[key]);

test("no choice: every column is normal", () => {
  assert.deepEqual(shown({}), ["normal", "normal", "normal"]);
  assert.deepEqual(columnStates([], {}), {});
});

test("minimize the second column: it is a strip, the others stay normal", () => {
  const { choices, changed } = applyAction(KEYS, {}, "b", "minimize");
  assert.deepEqual(shown(choices), ["normal", "min", "normal"]);
  assert.deepEqual(changed, ["b"]);
});

test("maximize the first column: the others are strips; maximize the second: the first loses max", () => {
  const first = applyAction(KEYS, {}, "a", "maximize");
  assert.deepEqual(shown(first.choices), ["max", "min", "min"]);
  assert.deepEqual(first.changed, ["a"]);
  const second = applyAction(KEYS, first.choices, "b", "maximize");
  assert.deepEqual(shown(second.choices), ["min", "max", "min"]);
  assert.deepEqual(second.changed, ["a", "b"]);
});

test("a second click on maximize gives the layout back, with the strips the user made before", () => {
  const minimized = applyAction(KEYS, {}, "c", "minimize").choices;
  const maximized = applyAction(KEYS, minimized, "a", "maximize").choices;
  assert.deepEqual(shown(maximized), ["max", "min", "min"]);
  const back = applyAction(KEYS, maximized, "a", "maximize");
  assert.deepEqual(shown(back.choices), ["normal", "normal", "min"]);
  assert.deepEqual(back.changed, ["a"]);
});

test("restore: a strip comes back; a strip of a maximized layout brings the whole layout back", () => {
  const minimized = applyAction(KEYS, {}, "b", "minimize").choices;
  assert.deepEqual(shown(applyAction(KEYS, minimized, "b", "restore").choices), ["normal", "normal", "normal"]);
  const maximized = applyAction(KEYS, {}, "a", "maximize").choices;
  const restored = applyAction(KEYS, maximized, "c", "restore");
  assert.deepEqual(shown(restored.choices), ["normal", "normal", "normal"]);
  assert.deepEqual(restored.changed, ["a"]);
});

test("minimize the maximized column: it is a strip and the others come back", () => {
  const maximized = applyAction(KEYS, {}, "b", "maximize").choices;
  assert.deepEqual(shown(applyAction(KEYS, maximized, "b", "minimize").choices), ["normal", "min", "normal"]);
});

test("one column always shows its contents", () => {
  let choices: ColumnChoices = {};
  choices = applyAction(KEYS, choices, "a", "minimize").choices;
  assert.equal(mayMinimize(KEYS, choices, "b"), true);
  choices = applyAction(KEYS, choices, "b", "minimize").choices;
  // Only c shows its contents: it may not be minimized, and a or b may not take its place.
  assert.equal(mayMinimize(KEYS, choices, "c"), false);
  assert.equal(mayMinimize(KEYS, choices, "a"), true);
  // A store with every column minimized shows the first one anyway.
  assert.deepEqual(shown({ a: "min", b: "min", c: "min" }), ["normal", "min", "min"]);
  // A single column may never be minimized.
  assert.equal(mayMinimize(["a"], {}, "a"), false);
  assert.equal(mayMinimize(KEYS, {}, "gone"), false);
});

test("the drag partner is the next normal column; a strip is never a partner", () => {
  const states = columnStates(KEYS, { b: "min" });
  assert.equal(dragPartner(KEYS, states, "a"), "c");
  assert.equal(dragPartner(KEYS, states, "b"), null);
  assert.equal(dragPartner(KEYS, states, "c"), null);
  assert.equal(dragPartner(KEYS, columnStates(KEYS, {}), "a"), "b");
  assert.equal(dragPartner(KEYS, columnStates(KEYS, { a: "max" }), "a"), null);
});

test("a stored value other than min or max counts as normal", () => {
  assert.equal(parseChoice("min"), "min");
  assert.equal(parseChoice("max"), "max");
  for (const value of [undefined, null, "", "MIN", 1, {}, "normal"]) assert.equal(parseChoice(value), undefined);
  const broken = { a: "wide", b: "min" } as unknown as ColumnChoices;
  const { choices, changed } = applyAction(KEYS, broken, "c", "minimize");
  assert.deepEqual(shown(choices), ["normal", "min", "min"]);
  // The broken value of a reads as no choice already, so only c changes.
  assert.deepEqual(changed, ["c"]);
});

test("the layout value: only a stored rows stacks, every other value is side by side", () => {
  assert.equal(parseSplit("rows"), "rows");
  for (const value of [undefined, null, "", "ROWS", "columns", 1, {}]) assert.equal(parseSplit(value), "columns");
});

test("the layout button switches between the two layouts", () => {
  assert.equal(toggleSplit("columns"), "rows");
  assert.equal(toggleSplit("rows"), "columns");
});

test("the terminal place: only a stored below stacks, every other value is beside", () => {
  assert.equal(parseTermSplit("below"), "below");
  for (const value of [undefined, null, "", "BELOW", "beside", "above", 1, {}]) assert.equal(parseTermSplit(value), "beside");
});

test("the terminal button switches between beside and below", () => {
  assert.equal(toggleTermSplit("beside"), "below");
  assert.equal(toggleTermSplit("below"), "beside");
});

test("the share field: widths and heights are stored apart", () => {
  assert.equal(shareField("columns"), "grow");
  assert.equal(shareField("rows"), "rowGrow");
});

test("column grow: a maximized column takes 1, a strip 0, a normal column its share", () => {
  assert.equal(columnGrow("min", 0.57), "0");
  assert.equal(columnGrow("max", 0.57), "1");
  assert.equal(columnGrow("max", 2), "1");
  assert.equal(columnGrow("normal", 0.57), "0.57");
});

test("row shares: the smallest becomes 1 and the proportions stay, so one row alone fills the view", () => {
  const lifted = liftShares({ a: 1.2, b: 0.8, c: 1 });
  assert.deepEqual(lifted, { a: 1.5, b: 1, c: 1.25 });
  assert.ok(Object.values(lifted).every((share) => share >= 1));
  // Shares that are already large enough stay as they are.
  assert.deepEqual(liftShares({ a: 1, b: 2.5 }), { a: 1, b: 2.5 });
});

test("terminal shares: a saved share per open terminal, 1 without one, lifted so the panel stays full", () => {
  assert.deepEqual(paneShares(undefined, ["a", "b"]), { a: 1, b: 1 });
  assert.deepEqual(paneShares({ a: 2, b: 1 }, ["a", "b"]), { a: 2, b: 1 });
  // A closed terminal drops out; a new one gets 1; a bad value counts as 1.
  assert.deepEqual(paneShares({ a: 2, gone: 5, c: "x" }, ["a", "b", "c"]), { a: 2, b: 1, c: 1 });
  // A lone terminal with a small share is lifted to 1.
  assert.deepEqual(paneShares({ a: 0.5 }, ["a"]), { a: 1 });
  assert.deepEqual(paneShares({ a: 0.5, b: 1.5 }, ["a", "b"]), { a: 1, b: 3 });
  assert.deepEqual(paneShares({ a: 2 }, []), {});
});

test("terminal drag: the two shares keep their sum and each terminal keeps its smallest size", () => {
  // Two even terminals of 300 px; 150 px down gives 450 and 150.
  assert.deepEqual(dragShares([300, 300], [120, 120], 2, 150), [1.5, 0.5]);
  // Past the end: the other terminal keeps 120 px.
  assert.deepEqual(dragShares([300, 300], [120, 120], 2, 1000), [1.6, 0.4]);
  assert.deepEqual(dragShares([300, 300], [120, 120], 2, -1000), [0.4, 1.6]);
  // No room measured: even shares.
  assert.deepEqual(dragShares([0, 0], [120, 120], 2, 50), [1, 1]);
});

// ---- The page ---------------------------------------------------------------------------------

test("the tabs of a column: Tickets, Queue and Workers", () => {
  assert.deepEqual(columnTabs(), ["tickets", "queue", "workers"]);
});

test("the stored tab: a known tab stays, a missing or unknown one gives the first tab", () => {
  assert.equal(parseTab("workers", columnTabs()), "workers");
  assert.equal(parseTab("tickets", columnTabs()), "tickets");
  assert.equal(parseTab(undefined, columnTabs()), "tickets");
  assert.equal(parseTab("chat", columnTabs()), "tickets");
  assert.equal(parseTab(3, columnTabs()), "tickets");
  // An older version stored the Triage tab, which is gone: it gives Tickets.
  assert.equal(parseTab("triage", columnTabs()), "tickets");
});

test("a click on the project name: strip, restore, or nothing", () => {
  assert.equal(titleAction("normal", true), "minimize");
  assert.equal(titleAction("normal", false), null);
  assert.equal(titleAction("min", false), "restore");
  assert.equal(titleAction("max", true), "restore");
});

test("a click on a strip of a maximized layout moves the whole width to its project", () => {
  assert.equal(openAction(KEYS, {}, "b"), "restore");
  const max = applyAction(KEYS, {}, "a", "maximize").choices;
  assert.equal(openAction(KEYS, max, "b"), "maximize");
  const moved = applyAction(KEYS, max, "b", openAction(KEYS, max, "b"));
  assert.deepEqual(shown(moved.choices), ["min", "max", "min"]);
  assert.deepEqual(moved.changed, ["a", "b"]);
  const only = applyAction(KEYS, {}, "a", "only").choices;
  assert.equal(openAction(KEYS, only, "c"), "only");
  const alone = applyAction(KEYS, only, "c", openAction(KEYS, only, "c"));
  assert.deepEqual(hiddenKeys(KEYS, alone.choices), ["a", "b"]);
  assert.equal(openAction(KEYS, { a: "max", b: "min" }, "b"), "maximize");
});

test("show only: the others hide fully, a second click or a restore gives the layout back", () => {
  const only = applyAction(KEYS, {}, "b", "only");
  assert.deepEqual(shown(only.choices), ["min", "max", "min"]);
  assert.deepEqual(hiddenKeys(KEYS, only.choices), ["a", "c"]);
  assert.deepEqual(hiddenKeys(KEYS, applyAction(KEYS, {}, "b", "maximize").choices), []);
  assert.deepEqual(shown(applyAction(KEYS, only.choices, "b", "only").choices), ["normal", "normal", "normal"]);
  const moved = applyAction(KEYS, only.choices, "c", "only");
  assert.deepEqual(hiddenKeys(KEYS, moved.choices), ["a", "b"]);
  assert.deepEqual(moved.changed, ["b", "c"]);
  for (const [key, action] of [["b", "maximize"], ["b", "restore"], ["a", "restore"]] as const) {
    const back = applyAction(KEYS, only.choices, key, action).choices;
    assert.deepEqual(shown(back), ["normal", "normal", "normal"]);
    assert.deepEqual(hiddenKeys(KEYS, back), []);
  }
  assert.equal(parseChoice("only"), "only");
});

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the page: a strip hides the body, main.ts uses the rule, the Help names both controls", () => {
  const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.focus-col\.min\s*>\s*\.focus-body\s*[,{][^}]*display:\s*none/);
  assert.match(css, /\.focus-col\.min\s*\{[^}]*max-width:/);
  // A narrow column: the project buttons shrink and clip, so –, ⤢ and × keep their room.
  assert.match(css, /\.focus-col > \.focus-head > \.project-tools\s*\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden/);
  assert.match(css, /\.focus-size-button\s*\{[^}]*flex:\s*none/);
  const main = read("../src/main.ts");
  assert.match(main, /from "\.\/focuslayout"/);
  assert.match(main, /columnStates\(/);
  assert.match(main, /dragPartner\(/);
  assert.match(css, /\.focus-col\.gone\s*\{[^}]*display:\s*none/);
  assert.match(main, /hiddenKeys\(/);
  const html = read("../index.html");
  assert.match(html, /<b>–<\/b>[^<]*narrow strip/);
  assert.match(html, /<b>⤢<\/b>[^<]*whole width/);
  assert.match(main, /titleAction\(/);
  assert.match(main, /openAction\(/);
  assert.match(html, /<b>–<\/b>[\s\S]*?A click on the name of the project/);
  assert.match(html, /<b>Show only this project<\/b>: the other columns hide/);
});

test("the page: the stacked layout has its rules, its button and its Help item", () => {
  const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /#focus\.rows\s*\{[^}]*flex-direction:\s*column[^}]*overflow-y:\s*auto/);
  assert.match(css, /#focus\.rows > \.focus-col\s*\{[^}]*min-width:\s*0[^}]*min-height:\s*calc\(260px \* var\(--text-scale\)\)/);
  assert.match(css, /#focus\.rows > \.focus-col > \.col-resize\s*\{[^}]*cursor:\s*row-resize/);
  // A double-click writes a share on every column, also on a bar: its maximum keeps it thin.
  assert.match(css, /#focus\.rows > \.focus-col\.min\s*\{[^}]*min-height:\s*44px[^}]*max-height:\s*44px/);
  // The button shows only in Focus.
  assert.match(css, /#bar #focus-split\s*\{[^}]*display:\s*none/);
  assert.match(css, /body\.focus-mode #bar #focus-split\s*\{[^}]*display:\s*flex/);
  const html = read("../index.html");
  const viewMode = html.slice(html.indexOf('<div id="view-mode"'), html.indexOf('<button id="focus-split"'));
  assert.doesNotMatch(viewMode, /focus-split/);
  assert.match(html, /<button id="focus-split"[^>]*aria-pressed="false"/);
  assert.match(html, /<li>[^\n]*one above the other[^\n]*lower edge[^\n]*thin bar[^\n]*whole height[^\n]*<\/li>/);
  const main = read("../src/main.ts");
  assert.match(main, /size\[shareField\(focusSplit\)\]/);
  assert.match(main, /liftShares\(shares\)/);
  assert.match(main, /columnGrow\(state, 1\)/);
  assert.match(main, /localStorage\.getItem\(FOCUS_SPLIT_KEY\)/);
});

test("the page: the terminal below the board has its wrapper, its button, its drag and its Help", () => {
  const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.focus-work\s*\{[^}]*display:\s*flex[^}]*flex:\s*1[^}]*min-width:\s*0[^}]*min-height:\s*0/);
  // The DOM order is terminal, handle, board: the reversed column puts the terminal below.
  assert.match(css, /\.focus-work\.stacked\s*\{[^}]*flex-direction:\s*column-reverse/);
  assert.match(css, /\.focus-work\.stacked > \.focus-terminal\s*\{[^}]*width:\s*auto/);
  assert.match(css, /\.focus-work\.stacked > \.term-resize\s*\{[^}]*height:\s*5px[^}]*cursor:\s*row-resize/);
  assert.match(css, /\.focus-terminal\s*\{[^}]*padding:\s*0 0 14px 14px/);
  assert.match(css, /\.focus-terminal \.term\s*\{[^}]*padding-top:\s*0/);
  // During a drag the panels do not take the pointer, but the handle in the wrapper keeps it.
  assert.match(css, /body\.resizing \.focus-body :is\(\.focus-side, \.focus-terminal, \.focus-main\)\s*\{[^}]*pointer-events:\s*none/);
  assert.doesNotMatch(css, /body\.resizing \.focus-body > :not\(\.side-resize\)/);
  assert.match(css, /#focus\.rows > \.focus-col:not\(\.min\):has\(\.focus-work\.stacked > \.focus-terminal:not\(\[hidden\]\)\)\s*\{[^}]*min-height/);
  const main = read("../src/main.ts");
  assert.match(main, /termHead\.append\(mapElement\("span", "", "Terminal"\), termAddEl, termSpacer, detailsEls\.terminal, termSplitEl\);/);
  assert.match(main, /workEl\.classList\.toggle\("stacked", below\);/);
  assert.match(main, /termSplit: toggleTermSplit\(parseTermSplit\(/);
  assert.match(main, /saveFocusSize\(key, \{ termHeight: Math\.round\(term\.height\) \}\)/);
  assert.match(main, /size - dy/);
  const html = read("../index.html");
  assert.match(html, /Click <b>Below<\/b> above the terminal to put it below the board[^<]*<b>Beside<\/b> to put it back/);
});

test("the page: the line between two terminals of the panel has its rules, its drag, its restore and its Help", () => {
  const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.term-pane-resize\s*\{[^}]*height:\s*6px[^}]*margin:\s*-6px 0[^}]*cursor:\s*row-resize[^}]*pointer-events:\s*auto/);
  assert.match(css, /\.focus-work\.stacked > \.focus-terminal \.term-pane-resize\s*\{[^}]*width:\s*6px[^}]*margin:\s*0 -6px[^}]*cursor:\s*col-resize/);
  assert.match(css, /body\.resizing:has\(\.focus-work:not\(\.stacked\) \.term-pane-resize\.dragging\)\s*\{[^}]*cursor:\s*row-resize/);
  const main = read("../src/main.ts");
  assert.match(main, /dragTermPanes\(handle, key, slot, workEl\);/);
  assert.match(main, /saveFocusSize\(key, below \? \{ termRowShares: shares \} : \{ termShares: shares \}\)/);
  assert.match(main, /placeTermHandles\(key, slot, column\.workEl\);\s*applyTermShares\(key, slot, column\.workEl\);/);
  assert.match(main, /if \(child\.classList\.contains\("term-pane-resize"\)\) continue;/);
  // A pane that leaves the panel gets the share of its place in the tab back.
  assert.match(main, /pane\.el\.style\.flexGrow = placeholder\.style\.flexGrow;\s*if \(placeholder\.isConnected\) placeholder\.replaceWith\(pane\.el\);/);
  const html = read("../index.html");
  assert.match(html, /drag the line between two terminals to give one of them more room \(double-click for even sizes\)/);
});

test("the page: the column tabs and the Details switch of the column have their rules, code and Help", () => {
  const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.focus-tabs\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.focus-tab\.active\s*\{/);
  assert.match(css, /\.focus-board\[hidden\],\s*\.focus-queue\[hidden\]/);
  // The side panel is a slim band above the terminal: a grid of two columns, placed first. The
  // Workers pane takes the same band (ticket no-details-mode, user decision 4).
  const band = ":is\\(\\.focus-terminal, \\.focus-agents\\)\\.details";
  assert.match(css, new RegExp(`${band} \\.side\\s*\\{[^}]*display:\\s*grid[^}]*grid-template-columns:\\s*1fr 1fr[^}]*order:\\s*-1`));
  assert.match(css, new RegExp(`${band} \\.side\\s*\\{[^}]*flex:\\s*0 0 auto[^}]*max-height:\\s*33%`));
  assert.doesNotMatch(css, /flex:\s*0 0 33%/);
  assert.match(css, new RegExp(`${band} \\.pane\\s*\\{[^}]*flex-direction:\\s*column`));
  assert.match(css, /\}\s*\.focus-agents \.side\s*\{\s*display:\s*none/);
  assert.match(css, /@container focus-term \(max-width: 360px\)\s*\{\s*\.focus-terminal\.details \.side\s*\{[^}]*grid-template-columns:\s*1fr;/);
  assert.doesNotMatch(css, /flex:\s*0 0 45%/);
  assert.doesNotMatch(css, /workers-hide/);
  const main = read("../src/main.ts");
  // The Workers button of the head and the × of the Workers bar went; the tabs took their place.
  assert.doesNotMatch(main, /workersEl|workersOpen|setWorkersOpen|workers-hide/);
  assert.match(main, /setColumnTab\(column, "workers"\);/);
  assert.match(main, /saveFocusSize\(projectKey\(column\.host, column\.root\), \{ tab \}\);/);
  // The switch is off at the start and not stored (user decision 2); the poll reaches its pane.
  assert.match(main, /detailsOn: \{ agents: false, terminal: false \}/);
  assert.doesNotMatch(main, /saveFocusSize\([^)]*detailsOn/);
  assert.match(main, /\.\.\.tabPanes\(activeId \?\? ""\), \.\.\.focusDetailPanes\(\)/);
  // Ticket issues-with-details-button: one switch per pane, in a head line above it, shown only with its
  // pane; each turns on the band of its own pane only.
  assert.match(main, /main\.append\(boardEl, queueEl, agentsHeadEl, agentsEl, commandsEl\);/);
  // Ticket when-i-click-on-chats-or-terminal-these: the bar stands between the head and the body.
  assert.match(main, /el\.append\(head, tabRowEl, body, colHandle\);/);
  assert.match(css, /\.focus-col\.min\s*>\s*\.focus-tabs\s*,[^{]*\{[^}]*display:\s*none/);
  assert.match(main, /termHead\.append\(mapElement\("span", "", "Terminal"\), termAddEl, termSpacer, detailsEls\.terminal, termSplitEl\);/);
  assert.match(main, /column\.agentsHeadEl\.hidden = shown !== "workers" \|\| !agents;/);
  assert.match(main, /detailSlot\(column, panel\)\.classList\.toggle\("details", on\);/);
  assert.doesNotMatch(main, /tabSpacer|detailsEl\b/);
  const html = read("../index.html");
  assert.match(html, /<b>Tickets<\/b> shows the tickets board[^<]*<b>Queue<\/b> shows[^<]*<b>Workers<\/b> shows the agent view/);
  // Ticket a-queue-view-shows-the-order-of-all: the Queue tab shows one slot, and a click on a line opens the card.
  assert.match(main, /column\.queueEl\.hidden = shown !== "queue";/);
  assert.match(main, /if \(shownTab === "queue"\) renderFocusQueue\(column, queue\);/);
  assert.match(main, /line\.addEventListener\("click", \(\) => openTaskCard\(key, name\)\);/);
  assert.match(css, /\.focus-queue\[hidden\]/);
  assert.match(html, /The number on <b>Queue<\/b> counts the tasks that wait for their turn/);
  assert.match(html, /The tabs and the switches stand in one line at the top of the column, above the left panel, the terminal and the board/);
  assert.doesNotMatch(html, /<b>Triage<\/b> as the first tab/);
  assert.match(html, /Each project remembers its tab after a restart/);
  assert.match(html, /The Workers and terminal panes each have their own <b>Details<\/b> switch above them; it shows the side panels of that pane with Environment, Context and Outputs[^<]*off at each start/);
  assert.doesNotMatch(html, /<b>Workers<\/b> in the head of a column/);
});

test("the page: the Queue tab has aligned columns, a width limit and two blocks on a very wide window", () => {
  const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.focus-queue\s*\{[^}]*container:\s*focus-queue \/ inline-size/);
  assert.match(css, /\.queue-blocks\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*minmax\(0, calc\(1100px \* var\(--text-scale\)\)\)/);
  assert.match(css, /@container focus-queue \(min-width: 125em\)\s*\{\s*\.queue-blocks\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, calc\(1100px \* var\(--text-scale\)\)\)\)/);
  assert.match(css, /\.queue-block\s*\{[^}]*container:\s*queue-block \/ inline-size/);
  // Four fixed columns: a line without a number or a time keeps the empty cell, so the texts stay aligned.
  assert.match(css, /\.queue-line\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:/);
  for (const [part, column] of [["number", 1], ["main", 2], ["wait", 3], ["time", 4]]) {
    assert.match(css, new RegExp(`\\.queue-${part}\\s*\\{[^}]*grid-column:\\s*${column};`));
  }
  assert.match(css, /@container queue-block \(max-width: 58em\)\s*\{[\s\S]*?\.queue-wait,\s*\.queue-time\s*\{[^}]*grid-column:\s*2/);
  // "Do this first" always shows, in a quiet look without a border (user decision 2).
  assert.match(css, /\.queue-row > \.first-button\s*\{[^}]*border:\s*0[^}]*color:\s*var\(--muted\)/);
  assert.doesNotMatch(css, /\.queue-row[^{]*\.first-button[^{]*\{[^}]*opacity/);
  const main = read("../src/main.ts");
  const body = main.slice(main.indexOf("function renderFocusQueue("), main.indexOf("column.queueEl.replaceChildren(...(view.notice"));
  assert.match(body, /"queue-main"/);
  assert.match(body, /group\.id !== "waits"/);
  assert.match(main, /"queue-blocks"/);
});

test("a narrow column keeps room for its board: panel and terminal shrink first, then the row scrolls", () => {
  const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\n\.focus-side\s*\{[^}]*flex:\s*0 1 auto[^}]*min-width:\s*180px/);
  assert.match(css, /\.focus-work:not\(\.stacked\) > \.focus-terminal\s*\{[^}]*flex:\s*0 1 auto[^}]*min-width:\s*240px/);
  assert.match(css, /\.focus-col:not\(\.min\)\s*\{[^}]*min-width:\s*\d+px/);
  assert.match(css, /\.focus-col:not\(\.min\):has\(\.focus-work:not\(\.stacked\) > \.focus-terminal:not\(\[hidden\]\)\)\s*\{[^}]*min-width:\s*\d+px/);
  assert.doesNotMatch(css, /\n\.focus-main\s*\{[^}]*min-width:\s*0/);
  const main = read("../src/main.ts");
  // A drag of a column edge stops at the room that the panels of the column need.
  assert.match(main, /parseFloat\(getComputedStyle\(box\)\.minWidth\) \|\| FOCUS_COL_MIN/);
  // A drag of the panel edge leaves the board (and a terminal beside it) its room.
  assert.match(main, /function dragSide[\s\S]*?FOCUS_BOARD_MIN[\s\S]*?FOCUS_TERM_MIN[\s\S]*?\n\}/);
  const html = read("../index.html");
  assert.match(html, /When the projects do not fit side by side, the left panel and the terminal get narrower first, then the row scrolls sideways\./);
});

test("the page: the terminal panels of Focus mode have a frame", () => {
  const css = read("../src/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const sel of ["\\.focus-terminal \\.pane", "\\.focus-agents \\.pane", "\\.focus-commands \\.pane"]) {
    const m = css.match(new RegExp("\\n" + sel + "\\s*\\{([^}]*)\\}"));
    assert.ok(m, sel);
    assert.match(m[1], /border:\s*1px solid var\(--line\)/);
    assert.doesNotMatch(m[1], /border:\s*0[;\s]/);
  }
});
