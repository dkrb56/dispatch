// Tests of the Ask of the Decisions window (src/discuss.ts, ticket i-need-an-option-to-discuss-tasks):
// the three footer buttons with their labels and hints, the line that goes to triage with a decision
// and without one (a plan without decisions), and the Ask button that is off without a triage chat.
// The page checks read src/main.ts and index.html as text. Run: node --test tests/
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { ANSWERED_MARK, answerCount, approvalChoices, ASK_FIRST, changedAnswers, EARLIER_MARK, type EarlierAnswer, earlierAnswer, earlierLine, OPEN_MARK, windowAnswer, CHAT_ASK_HINT, CHAT_ASK_LABEL, DISCUSS_LABEL, discussLine, FOOTER_HINTS, FOOTER_LABELS, askAbout, askBlocked, askChatLine, askLine, givenAnswers, questionPending, replanNote, REPLAN_HINT, REPLAN_LABEL, REPLAN_MARK, REPLAN_MARK_TITLE, REPLAN_TITLE, reviseReason } from "../src/discuss.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const MAIN = read("../src/main.ts");
const CSS = read("../src/styles.css");

test("text in the question box greys Approve, keeps Revise on and makes Ask the main button", () => {
  assert.equal(questionPending(""), false);
  assert.equal(questionPending("   "), false);
  assert.equal(questionPending("x"), true);
  assert.equal(ASK_FIRST, "Send or clear your question first");
  assert.match(MAIN, /footerButton\("#decisions-approve", busy \|\| asking, asking \? ASK_FIRST : ""\)/);
  assert.match(MAIN, /footerButton\("#decisions-revise", busy \|\| noneWait,/);
  assert.doesNotMatch(MAIN, /footerButton\("#decisions-revise"[^\n]*asking/);
  assert.match(MAIN, /"#decisions-approve"\)!\.classList\.toggle\("primary", !asking\)/);
  assert.match(MAIN, /"#decisions-ask"\)!\.classList\.toggle\("primary", asking\)/);
  assert.match(MAIN, /decisionsAskText\(\)\.addEventListener\("input", updateDecisionsFooter\)/);
});

test("the help text and the Goal fold behind Show more; your words are normal text with bold headings", () => {
  assert.match(MAIN, /decisions-words/);
  assert.match(MAIN, /decisions-more/);
  assert.match(MAIN, /decisionsDialog\.classList\.remove\("show-more"\)/);
  assert.match(MAIN, /"Show less" : "Show more"/);
  assert.match(CSS, /#decisions:not\(\.show-more\) #decisions-intro,\n#decisions:not\(\.show-more\) \.decisions-more \{\n  display: none;/);
  assert.doesNotMatch(CSS, /\.decisions-words \{[^}]*font-weight: 600/);
  assert.match(CSS, /\.ctx-heading \{[^}]*font-weight: 700/);
});
const HTML = read("../index.html");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const FOOTER = /<footer id="decisions-footer">([\s\S]*?)<\/footer>/.exec(HTML)?.[1] ?? "";

test("the footer has three buttons in the order Ask, Revise, Approve, each with its label and hint", () => {
  assert.ok(FOOTER, "index.html has the footer decisions-footer");
  const ids = [...FOOTER.matchAll(/<button id="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids, ["decisions-ask", "decisions-revise", "decisions-approve"]);
  for (const key of ["ask", "revise", "approve"] as const) {
    const action = new RegExp(
      `<div class="decisions-action">\\s*<button id="decisions-${key}"[^>]*>${escape(FOOTER_LABELS[key])}</button>\\s*<div class="decisions-hint">${escape(FOOTER_HINTS[key])}</div>\\s*</div>`,
    );
    assert.match(FOOTER, action, key);
  }
  assert.match(FOOTER, /<button id="decisions-approve" class="primary"/);
  assert.match(CSS, /\.decisions-action \{[^}]*align-self: flex-start/);
  assert.doesNotMatch(HTML, /Send back to the planner|Approve with these decisions/);
});

test("the footer has the Ask box, and the intro and the Help name the Ask", () => {
  assert.match(FOOTER, /<textarea id="decisions-ask-text"/);
  assert.match(FOOTER, /<div id="decisions-ask-about">Your question or change to this plan<\/div>/);
  assert.equal(askAbout(), "Your question or change to this plan");
  const intro = /<p id="decisions-intro">([\s\S]*?)<\/p>/.exec(HTML)?.[1] ?? "";
  assert.match(intro, /Ask about this/);
  for (const words of [FOOTER_LABELS.ask, FOOTER_LABELS.revise, FOOTER_LABELS.approve, "Ask about this", "approves nothing and changes nothing"]) {
    assert.ok(HTML.includes(words), `index.html names: ${words}`);
  }
});

test("a question about one decision names the plan, the decision and the question", () => {
  const line = askLine("add-gallery", "  Why not\n its own page?  ", { number: 2, name: "Where the gallery shows" });
  assert.equal(
    line,
    "Question of the user about plan add-gallery, decision 2 (Where the gallery shows), from the Decisions window of Dispatch: Why not its own page? " +
      "Explain in plain words. Do not approve, revise or reject the plan; the user decides in Dispatch.",
  );
  assert.equal(askAbout({ number: 2, name: "Where the gallery shows" }), "Your question or change to decision 2: Where the gallery shows");
});

test("a question about a plan without decisions, and an empty box, still ask for an explanation", () => {
  assert.match(askLine("fix-typo", ""), /^Question of the user about plan fix-typo, from the Decisions window of Dispatch: Explain this plan and its decisions in plain words\. /);
  assert.match(askLine("fix-typo", "   ", { number: 1, name: "Which file" }), /decision 1 \(Which file\)[^:]*: Explain this decision and its options in plain words\. /);
  assert.match(askLine("fix-typo", "What does it change?"), /Do not approve, revise or reject the plan/);
});

test("the line never starts with Ticket, so triage never takes it for a new ticket", () => {
  for (const line of [askLine("t", "Ticket x: y"), askLine("Ticket", "q", { number: 1, name: "Ticket 2" }), askLine("x", "")]) {
    assert.ok(!line.startsWith("Ticket "), line);
  }
});

test("the Ask button is off with a reason when the project has no open triage chat", () => {
  assert.equal(askBlocked(true), "");
  assert.match(askBlocked(false), /no open triage chat/);
  // The project of the task, and "No triage" as the second argument (ticket no-triage-a-project-switch-no-triage-in).
  assert.match(MAIN, /const askProject = projectFor\(taskHost\(decisionsTask\), taskCwd\(decisionsTask\)\);/);
  assert.match(MAIN, /const blocked = askBlocked\(triagePane\(askProject\) !== null, chatAsk\);/);
  assert.match(MAIN, /footerButton\("#decisions-ask", blocked !== "", blocked\);/);
});

test("Ask sends the line to the triage chat of the project and closes the window; it approves nothing", () => {
  const body = /function sendPlanQuestion\(task: Task\): void \{([\s\S]*?)\n\}/.exec(MAIN)?.[1] ?? "";
  assert.ok(body, "src/main.ts has sendPlanQuestion");
  assert.match(body, /tellTriage\(project, askLine\(task\.name, askBoxText\(\), askDecision\)\);/);
  assert.match(body, /decisionsDialog\.close\(\);/);
  assert.match(body, /showTriageView\(pane, "chat"\);/);
  assert.doesNotMatch(body, /approveOrQueue|task_reject|task_approve|taskAction/);
});

test("each decision has its Ask about this, the card has Ask, and the picks stay for the plan time", () => {
  assert.match(MAIN, /askThis\.textContent = "Ask about this";/);
  assert.match(MAIN, /setAskDecision\(\{ number: decision\.number, name: decisionName\(decision\) \}\)/);
  assert.match(MAIN, /ask\.addEventListener\("click", \(\) => openDecisions\(task, true\)\);/);
  assert.match(MAIN, /decisionsDialog\.addEventListener\("close", \(\) => \{\s*if \(decisionsTask\) saveDecisionPicks\(decisionsTask\);/);
  assert.match(MAIN, /stored\.modified === task\.info\?\.plan\?\.modified \? stored\.picks : undefined/);
});

// Ticket no-triage-a-project-switch-no-triage-in: with "No triage" on, the Ask goes to a new plain Chat.
test("no triage: the question for the Chat names the plan file and never starts with Ticket", () => {
  const line = askChatLine("add-gallery", "  Why not\n its own page?  ", { number: 2, name: "Where the gallery shows" });
  assert.equal(
    line,
    "Question of the user about the plan .dispatch/plans/add-gallery.md, decision 2 (Where the gallery shows), from the Decisions window of Dispatch: Why not its own page? " +
      "Read the plan and explain in plain words. Change no file. Do not approve, revise or reject the plan; the user decides in Dispatch.",
  );
  assert.match(askChatLine("fix-typo", ""), /\.dispatch\/plans\/fix-typo\.md, from the Decisions window of Dispatch: Explain this plan and its decisions in plain words\. /);
  for (const one of [askChatLine("t", "Ticket x: y"), askChatLine("Ticket", "q", { number: 1, name: "Ticket 2" })]) assert.ok(!one.startsWith("Ticket "), one);
});

test("no triage: nothing blocks the Ask, and the button names the Chat", () => {
  assert.equal(askBlocked(false, true), "");
  assert.equal(askBlocked(true, true), "");
  assert.match(askBlocked(false, false), /no open triage chat/);
  assert.equal(CHAT_ASK_LABEL, "Ask about this plan in a Chat");
  assert.equal(CHAT_ASK_HINT, "Your question goes to a terminal of this project. Nothing changes.");
  assert.match(MAIN, /askButton\.textContent = chatAsk \? CHAT_ASK_LABEL : FOOTER_LABELS\.ask;/);
  assert.match(MAIN, /askHint\.textContent = chatAsk \? CHAT_ASK_HINT : FOOTER_HINTS\.ask;/);
  const body = /function sendPlanQuestion\(task: Task\): void \{([\s\S]*?)\n\}/.exec(MAIN)?.[1] ?? "";
  assert.match(body, /if \(projectNoTriage\(project\)\) return void askInChat\(task, askChatLine\(task\.name, askBoxText\(\), askDecision\)\);/);
  assert.ok(body.indexOf("askInChat(") < body.indexOf("tellTriage("), "the Chat comes before the line to triage");
  const chat = /async function askInChat\(task: Task, text: string\): Promise<void> \{([\s\S]*?)\n\}/.exec(MAIN)?.[1] ?? "";
  assert.match(chat, /const id = \(await askTerminal\(ref\)\) \?\? \(await openProjectChat\(ref\)\);/);
  const terminal = /async function askTerminal\(ref: ProjectRef\): Promise<string \| undefined> \{([\s\S]*?)\n\}/.exec(MAIN)?.[1] ?? "";
  assert.match(terminal, /focusColumns\.get\(key\)/);
  assert.match(terminal, /if \(!focusOn \|\| !column\) return undefined;/);
  assert.match(terminal, /setColumnSize\(key, "restore"\)/);
  assert.match(terminal, /await openProjectTerminal\(ref\);/);
  assert.match(terminal, /projectTerminalPane\(ref\)/);
  assert.match(chat, /pane\.term\.paste\(text\);/);
  assert.match(chat, /"pty_write", \{ id: pane\.id, data: KEY_ENTER \}/, "user decision 3: Dispatch sends it");
  assert.doesNotMatch(chat, /approveOrQueue|task_reject|task_approve|taskAction|tellTriage/);
});

// Ticket plan-form-a-free-message-to-the-planner: Revise also sends the text of the box.
test("reviseReason: choices only, words only, both, a decision named, newlines collapsed", () => {
  const lines = ["1. Where: Page", "2. Size: Small"];
  const choices = "Answers of the user: 1. Where: Page; 2. Size: Small. In each of these decisions, put the answer first as `- Default:` with the same words, end its reason with `Source: ticket` and the words of the user, and make a different former first option `- Other:`.";
  assert.equal(reviseReason(lines, ""), choices);
  assert.equal(reviseReason(lines, "   "), choices);
  const words = reviseReason([], "  Use\n a   new file ");
  assert.match(words, /in the words of the user: Use a new file$/);
  assert.doesNotMatch(words, /Answers of the user/);
  const both = reviseReason(lines, "Add a test", { number: 2, name: "Size" });
  assert.ok(both.startsWith(choices + " "));
  assert.match(both, /Change about decision 2 \(Size\) that the user asks for the new plan, in the words of the user: Add a test$/);
  for (const one of [choices, words, both]) assert.ok(!/Revise the plan\.$/.test(one) && !/[\r\n]/.test(one), one);
});

test("the Revise click sends the box text and clears it only on success", () => {
  assert.match(MAIN, /const given = givenAnswers\(decisionAnswers\(task\)\);\s*const reason = reviseReason\(decisionLines\(given\), askBoxText\(\), askDecision\);/);
  assert.match(MAIN, /if \(done\) \{\s*clearAskBox\(\);\s*askDecision = undefined;/);
});

// Ticket add-an-option-to-discuss-on-the-ticket: the Discuss button of a ticket card.
test("discussLine names the ticket, its files and asks for talk only", () => {
  const line = discussLine({ id: "t-1", task: "t-task", title: "  A  title\n here " });
  assert.ok(line.startsWith("Discussion of ticket t-1 (A title here)"));
  assert.ok(!line.startsWith("Ticket "));
  assert.match(line, /\.dispatch\/briefs\/t-1\.md/);
  assert.match(line, /\.dispatch\/plans\/t-task\.md/);
  assert.match(line, /\.dispatch\/t-task\.md/);
  assert.match(line, /Change no file\. Start no task\./);
  assert.doesNotMatch(discussLine({ id: "t-1", title: "x" }), /t-task/);
  assert.match(discussLine({ id: "t-1", task: "", title: "x" }), /\.dispatch\/plans\/t-1\.md.*\.dispatch\/t-1\.md/);
});

test("ticketCard appends the Discuss button and discussTicket opens a plain Chat", () => {
  assert.equal(DISCUSS_LABEL, "Discuss");
  assert.match(MAIN, /ticketButton\(DISCUSS_LABEL, DISCUSS_TITLE, \(\) => void discussTicket\(project, ticket\)\)/);
  assert.match(MAIN, /async function discussTicket[\s\S]*?openProjectChat\(\{ host, root: cwd \}\)/);
});

// Ticket revise-a-plan-must-not-show-a-decision: only an answer that the user gave goes to the planner as one.
const TWO = [{ line: "1. Address: The address on the app" }, { line: "2. Row: At the end of the menu" }];
const sentFor = (answers: { line: string; given?: boolean }[], words: string) => reviseReason(givenAnswers(answers).map(({ line }) => line), words);

test("Revise with two decisions, no answer and only text sends the text and no option", () => {
  const sent = sentFor(TWO, "The public must see it");
  assert.match(sent, /in the words of the user: The public must see it$/);
  assert.doesNotMatch(sent, /Answers of the user|as decided|The address on the app|At the end of the menu/);
  assert.equal(sentFor(TWO, ""), "");
});

test("Revise with one answered decision sends only that answer, also a click on the recommended option", () => {
  const sent = sentFor([TWO[0], { ...TWO[1], given: true }], "");
  assert.match(sent, /^Answers of the user: 2\. Row: At the end of the menu\. /);
  assert.doesNotMatch(sent, /The address on the app/);
  // The click marks every option in the same way, the recommended one too; building the window marks none.
  assert.match(MAIN, /other\.value = "";\s*select\(index\);\s*give\(index\);\s*updateDecisionsFooter\(\);/);
  assert.doesNotMatch(/const select = \(index: number\) => \{[\s\S]*?\n {6}\};/.exec(MAIN)![0], /given|give\(/);
});

test("own words count as given, an emptied Other box does not, and a close keeps the mark", () => {
  assert.deepEqual(windowAnswer({ options: [{ choice: "Blue" }] }, "Green", -1, false), { answer: "Green", own: true, given: true });
  assert.match(MAIN, /select\(other\.value\.trim\(\) \? -1 : home\);\s*give\(-1\);\s*updateDecisionsFooter\(\);/);
  assert.match(MAIN, /picks\.set\(decision\.number, \{ index, given: buttons\[index\]\.classList\.contains\("given"\) \}\)/);
  assert.match(MAIN, /if \(kept\?\.given\) give\(kept\.index\);/);
});

test("Revise is off without an answer and without text", () => {
  assert.match(MAIN, /const noneWait = !asking && givenAnswers\(decisionAnswers\(decisionsTask\)\)\.length === 0;/);
  assert.match(MAIN, /"Choose an answer or type a change in the box first"/);
});

// Ticket the-decisions-window-shows-which-options: before the click on Approve the window says which
// options send the plan back to planning.
test("the yellow line names each decision whose answer needs planning, and is empty without one", () => {
  assert.equal(replanNote([]), "");
  assert.match(replanNote([2]), /^Your choice for decision 2 has no steps in the plan yet\. After Approve the plan goes back to planning, which adds them\./);
  assert.match(replanNote([1, 3]), /^Your choices for decisions 1 and 3 have no steps/);
  assert.match(replanNote([1, 2, 4]), /^Your choices for decisions 1, 2 and 4 have no steps/);
  assert.match(replanNote([2]), /the work then starts by itself when no new question is open\.$/i);
});

test("the mark and the texts of Approve for a choice without steps", () => {
  assert.equal(REPLAN_MARK, "needs planning first");
  assert.equal(REPLAN_LABEL, "Approve and add the steps first");
  for (const text of [REPLAN_MARK_TITLE, REPLAN_HINT, REPLAN_TITLE]) assert.match(text, /back to planning/);
  assert.doesNotMatch(REPLAN_HINT, /The work starts\./);
  assert.ok(/<p id="decisions-intro">([\s\S]*?)<\/p>/.exec(HTML)![1].includes(`<b>${REPLAN_MARK}</b>`), "the intro names the mark");
  const help = HTML.split("\n").find((line) => line.includes("The Decisions window starts with your words"))!;
  assert.ok(help.includes(`<b>${REPLAN_MARK}</b>`), "the Help names the mark");
});

/** A top-level function of main.ts as text. */
const source = (name: string) => MAIN.slice(MAIN.indexOf(`function ${name}(`), MAIN.indexOf("\n}\n", MAIN.indexOf(`function ${name}(`)));

// Ticket the-decisions-window-and-the-card-mark: a plan that comes back with new questions shows which
// decisions the user answered before, and every way to approve keeps those answers.
interface Asked {
  number: number;
  title: string;
  options: { choice: string }[];
  answered?: EarlierAnswer;
}
/** `decisionLines` of main.ts: the lines that go into the section User decisions. */
const decisionLines = new Function(`${stripTypeScriptTypes(`${source("decisionName")}\n}\n${source("decisionLines")}\n}`)}\nreturn decisionLines;`)() as (choices: { decision: Asked; answer: string; own?: boolean }[]) => string[];
const asked = (number: number, answered?: EarlierAnswer): Asked => ({ number, title: `Question ${number}. More words.`, options: [{ choice: `First ${number}` }, { choice: `Second ${number}` }], ...(answered ? { answered } : {}) });
/** The plan of the ticket: decisions 1 to 8 with an answer, 9 to 14 without one. */
const FOURTEEN = Array.from({ length: 14 }, (_, at) => {
  const number = at + 1;
  if (number === 3) return asked(number, { text: "Second 3", own: false, option: 1 });
  if (number === 5) return asked(number, { text: "First 5", own: true, option: 0 });
  if (number === 7) return asked(number, { text: "Both, please", own: true, option: null });
  return number <= 8 ? asked(number, { text: `First ${number}`, own: false, option: 0 }) : asked(number);
});
/** The lines of the plan for decisions 1 to 8. */
const EIGHT = ["1. Question 1: First 1", "2. Question 2: First 2", "3. Question 3: Second 3", "4. Question 4: First 4", "5. Question 5: First 5 (the user's own words)", "6. Question 6: First 6", "7. Question 7: Both, please (the user's own words)", "8. Question 8: First 8"];
/** The answers of the window as it opens: what `openDecisions` selects, and no click. */
const untouched = (decisions: Asked[]) =>
  decisions.map((decision) => {
    const earlier = earlierAnswer(decision);
    const typed = earlier && earlier.option === null ? earlier.text : "";
    return { decision, ...windowAnswer(decision, typed, typed ? -1 : (earlier?.option ?? 0), false) };
  });

test("the count says how many decisions have an earlier answer, and nothing without one", () => {
  assert.equal(answerCount(FOURTEEN), "8 answered, 6 open");
  assert.equal(answerCount(FOURTEEN.slice(8)), "");
  assert.equal(answerCount([]), "");
  // An answer that names no option of the plan any more counts as open.
  const lost = asked(1, { text: "Third", own: false, option: null });
  assert.equal(earlierAnswer(lost), null);
  assert.equal(answerCount([lost, asked(2)]), "");
  assert.equal(answerCount([lost, FOURTEEN[1]]), "1 answered, 1 open");
  assert.match(earlierLine(lost), /"Third".*no longer an option/);
  assert.equal(earlierLine(FOURTEEN[6]), 'Your earlier answer: "Both, please"');
  assert.equal(earlierLine(FOURTEEN[2]), "", "the option has the mark");
  assert.equal(earlierLine(asked(1)), "");
});

test("Approve in the window writes the same lines for the eight answers, and the first option of the open ones", () => {
  const lines = decisionLines(untouched(FOURTEEN));
  assert.deepEqual(lines.slice(0, 8), EIGHT);
  assert.deepEqual(lines.slice(8), [9, 10, 11, 12, 13, 14].map((number) => `${number}. Question ${number}: First ${number}`));
  // A click on the option of the earlier answer keeps its text and its mark.
  assert.deepEqual(windowAnswer(FOURTEEN[4], "", 0, true), { answer: "First 5", own: true, given: true });
  assert.equal(windowAnswer(FOURTEEN[4], "", 1, true).answer, "Second 5");
  assert.ok(!windowAnswer(FOURTEEN[4], "", 1, true).own);
});

test("Approve all and night mode keep the earlier answers and take the first option of the open decisions", () => {
  assert.deepEqual(decisionLines(approvalChoices(FOURTEEN)), decisionLines(untouched(FOURTEEN)));
  // Without earlier answers: the first option of each decision, as before.
  const open = FOURTEEN.slice(8);
  assert.deepEqual(approvalChoices(open), open.map((decision) => ({ decision, answer: decision.options[0].choice })));
  assert.deepEqual(approvalChoices([{ number: 1, title: "Colour", options: [] }]).map(({ answer }) => answer), [""]);
  assert.deepEqual(approvalChoices([asked(1, { text: "Third", own: false, option: null })]).map(({ answer }) => answer), ["First 1"]);
  assert.equal(MAIN.match(/approvalChoices\(decisions\)/g)?.length, 2, "the click on the card and the night start");
});

test("Revise without a click sends no earlier answer, also not own words in the box", () => {
  assert.deepEqual(givenAnswers(untouched(FOURTEEN)), []);
  assert.deepEqual(changedAnswers(untouched(FOURTEEN)), []);
  // Changed words in the box are a new answer.
  assert.deepEqual(windowAnswer(FOURTEEN[6], "Both, but small", -1, false), { answer: "Both, but small", own: true, given: true });
});

test("Revise writes a changed earlier answer with all the other earlier answers", () => {
  const answers = untouched(FOURTEEN);
  answers[2] = { decision: FOURTEEN[2], ...windowAnswer(FOURTEEN[2], "", 0, true) };
  answers[9] = { decision: FOURTEEN[9], ...windowAnswer(FOURTEEN[9], "", 1, true) };
  assert.deepEqual(decisionLines(changedAnswers(answers)), EIGHT.map((line, at) => (at === 2 ? "3. Question 3: First 3" : line)));
  // An answer to an open question alone, and a click on the same answer again, write nothing.
  answers[2] = { decision: FOURTEEN[2], ...windowAnswer(FOURTEEN[2], "", 1, true) };
  assert.deepEqual(changedAnswers(answers), []);
  const revise = MAIN.slice(MAIN.indexOf('reviseButton.addEventListener("click"'), MAIN.indexOf('reviseButton.addEventListener("click"') + 2000);
  assert.ok(revise.indexOf("writeDecisionLines(task, changed)") > 0 && revise.indexOf("writeDecisionLines(task, changed)") < revise.indexOf('"task_reject"'), "the write comes first");
  assert.match(revise, /if \(written === null\) return false;/);
});

test("the card and the window show the count and the marks, and the intro and the Help name them", () => {
  assert.deepEqual([ANSWERED_MARK, OPEN_MARK, EARLIER_MARK], ["Answered", "Open", "your earlier answer"]);
  assert.match(MAIN, /decide\.textContent = count \? [^\n]*: waiting > 0 \? `Decisions · \$\{waiting\} wait` : `Decisions \(\$\{decisions\.length\}\)`;/, "the old text without an earlier answer");
  const intro = /<p id="decisions-intro">([\s\S]*?)<\/p>/.exec(HTML)![1];
  const help = HTML.split("\n").find((line) => line.includes("The Decisions window starts with your words"))!;
  for (const text of [intro, help]) for (const mark of [ANSWERED_MARK, OPEN_MARK, EARLIER_MARK]) assert.ok(text.includes(`<b>${mark}</b>`), mark);
});

test("the window asks the rule of Approve for each option and for each answer", () => {
  assert.match(source("openDecisions"), /if \(needsPlanSteps\(task, \[\{ decision, answer: option\.choice \}\]\)\) \{[\s\S]{0,200}REPLAN_MARK/);
  const footer = source("updateDecisionsFooter");
  assert.match(footer, /filter\(\(answer\) => needsPlanSteps\(task, \[answer\]\)\)/);
  assert.match(footer, /busy \? running : replanNote\(replan\) \|\| wait/);
  assert.match(footer, /if \(!decisionsSending\) approveButton\.textContent = replan\.length > 0 \? REPLAN_LABEL : FOOTER_LABELS\.approve;/, "a running send keeps its spinner, and a ready pick gets the old label back");
  assert.match(footer, /approveHint\.textContent = replan\.length > 0 \? REPLAN_HINT : FOOTER_HINTS\.approve;/);
  assert.ok(footer.indexOf('footerButton("#decisions-approve"') < footer.indexOf("approveButton.title = REPLAN_TITLE"), "after the call that sets the normal tooltip");
});
