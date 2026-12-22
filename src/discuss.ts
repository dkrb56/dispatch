// The Ask of the Decisions window (ticket i-need-an-option-to-discuss-tasks): the user asks triage
// about a plan or one of its decisions before Approve or Revise. Dispatch sends the question to the
// triage chat as a line (user decision 1); the answer shows in that chat. An Ask approves nothing
// and changes nothing. The footer names each button and says under it what happens after the click
// (user decision 2). No imports of the page, so a test can load this file with Node
// (tests/discuss.test.ts).

/** The decision that a question is about: its number and the first sentence of its title. */
export interface AskDecision {
  number: number;
  name: string;
}

/** The three buttons of the footer of the Decisions window, left to right. */
export const FOOTER_LABELS = {
  ask: "Ask triage about this plan",
  revise: "Revise the plan with my choices",
  approve: "Approve and start the work",
} as const;

/** The line under each footer button: when to use it and what happens after the click. */
export const FOOTER_HINTS = {
  ask: "Not sure? Ask first. Triage answers in its chat. Nothing changes.",
  revise: "The planner writes the plan again with the answers that you gave and your words. The card comes back.",
  approve: "Your choices go into the plan. The work starts.",
} as const;

/** The mark of an option that the plan has no steps for (ticket the-decisions-window-shows-which-options). */
export const REPLAN_MARK = "needs planning first";
export const REPLAN_MARK_TITLE = "The plan has no steps for this option yet. After Approve the plan goes back to planning, which adds them";
/** The Approve button, its hint and its tooltip while a selected answer needs planning first. */
export const REPLAN_LABEL = "Approve and add the steps first";
export const REPLAN_HINT = "Your choices go into the plan. The plan goes back to planning, which adds the steps.";
export const REPLAN_TITLE = "Write these choices into the plan and send it back to planning, which adds the missing steps";

/** The line that says which decisions send the plan back to planning, or "" when none does. */
export function replanNote(numbers: readonly number[]): string {
  if (numbers.length === 0) return "";
  const one = numbers.length === 1;
  const names = one ? String(numbers[0]) : `${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
  return (
    `${one ? `Your choice for decision ${names} has` : `Your choices for decisions ${names} have`} no steps in the plan yet. ` +
    "After Approve the plan goes back to planning, which adds them. The work then starts by itself when no new question is open."
  );
}

/** The Ask button and its hint in a project with "No triage" on (ticket no-triage-a-project-switch-no-triage-in, user decision 4). */
export const CHAT_ASK_LABEL = "Ask about this plan in a Chat";
export const CHAT_ASK_HINT = "Your question goes to a terminal of this project. Nothing changes.";

/** The question when the user typed none. */
function defaultQuestion(decision?: AskDecision): string {
  return decision ? "Explain this decision and its options in plain words." : "Explain this plan and its decisions in plain words.";
}

/**
 * The line that Dispatch sends to triage for a question of the user. It never starts with `Ticket `:
 * a line of that form is a new ticket for triage. It asks for an explanation only, because only the
 * click in Dispatch approves or revises a plan.
 */
export function askLine(ticket: string, question: string, decision?: AskDecision): string {
  const about = decision ? `, decision ${decision.number} (${decision.name})` : "";
  const text = question.trim().replace(/\s+/g, " ") || defaultQuestion(decision);
  return (
    `Question of the user about plan ${ticket}${about}, from the Decisions window of Dispatch: ${text} ` +
    "Explain in plain words. Do not approve, revise or reject the plan; the user decides in Dispatch."
  );
}

/**
 * The text that Dispatch types into a new plain Chat for a question of the user in a project with
 * "No triage" on (ticket no-triage-a-project-switch-no-triage-in, point 6). It names the plan file,
 * never starts with `Ticket `, and asks for an explanation only: the Chat changes no file and
 * approves, revises or rejects nothing.
 */
export function askChatLine(ticket: string, question: string, decision?: AskDecision): string {
  const about = decision ? `, decision ${decision.number} (${decision.name})` : "";
  const text = question.trim().replace(/\s+/g, " ") || defaultQuestion(decision);
  return (
    `Question of the user about the plan .dispatch/plans/${ticket}.md${about}, from the Decisions window of Dispatch: ${text} ` +
    "Read the plan and explain in plain words. Change no file. Do not approve, revise or reject the plan; the user decides in Dispatch."
  );
}

/** The Discuss button of a ticket card and its tooltip. */
export const DISCUSS_LABEL = "Discuss";
export const DISCUSS_TITLE = "Open a terminal of this project to talk about this ticket. Nothing changes.";

/**
 * The text that Dispatch types into a new plain Chat when the user clicks Discuss on a ticket card.
 * It never starts with `Ticket ` (that form is a new ticket in a triage chat). It names the files of
 * the ticket and asks for a summary only: the Chat changes no file and starts or approves no task.
 */
export function discussLine(ticket: { id: string; task?: string; title: string }): string {
  const task = ticket.task || ticket.id;
  const title = ticket.title.trim().replace(/\s+/g, " ");
  return (
    `Discussion of ticket ${ticket.id} (${title}), from the tickets board of Dispatch. ` +
    `Read the files that exist: the brief .dispatch/briefs/${ticket.id}.md, the plan .dispatch/plans/${task}.md, ` +
    `the report .dispatch/${task}.md and the entry of the ticket in .dispatch/tickets.jsonl. ` +
    "Give a short summary in plain words, then wait for my questions. " +
    "Change no file. Start no task. Do not approve, revise or reject a plan; I decide in Dispatch."
  );
}

/** The line over the Ask box: what the question is about. */
export function askAbout(decision?: AskDecision): string {
  return decision ? `Your question or change to decision ${decision.number}: ${decision.name}` : "Your question or change to this plan";
}

/**
 * The answers that the user gave: a click on an option or own words. The window also selects the
 * recommended option of each decision, and nobody chose that one (ticket revise-a-plan-must-not-show-a-decision).
 */
export function givenAnswers<T extends { given?: boolean }>(answers: T[]): T[] {
  return answers.filter((answer) => answer.given === true);
}

/**
 * The reason that Revise sends to the planner (task_reject adds "Plan rejected: " before it, and
 * " Revise the plan." with the rule for the open decisions after it): the given answers of the user,
 * then the words of the box. Whitespace collapses to single spaces because the reason goes as one
 * process argument.
 */
export function reviseReason(lines: string[], words: string, decision?: AskDecision): string {
  const parts: string[] = [];
  if (lines.length > 0) parts.push(`Answers of the user: ${lines.join("; ")}. In each of these decisions, put the answer first as \`- Default:\` with the same words, end its reason with \`Source: ticket\` and the words of the user, and make a different former first option \`- Other:\`.`);
  const text = words.trim().replace(/\s+/g, " ");
  if (text !== "") {
    const about = decision ? ` about decision ${decision.number} (${decision.name})` : "";
    parts.push(`Change${about} that the user asks for the new plan, in the words of the user: ${text}`);
  }
  return parts.join(" ");
}

/** The tooltip of Approve and Revise while the question box has text. */
export const ASK_FIRST = "Send or clear your question first";

/** True when the question box holds text: spaces alone count as empty. */
export function questionPending(text: string): boolean {
  return text.trim() !== "";
}

/** Why the Ask button is off: "" when the project has an open triage chat, else the reason for its tooltip. With "No triage" on, nothing blocks it: the question goes to a new Chat. */
export function askBlocked(triageOpen: boolean, noTriage = false): string {
  return triageOpen || noTriage ? "" : "This project has no open triage chat. Open triage to ask about the plan.";
}
