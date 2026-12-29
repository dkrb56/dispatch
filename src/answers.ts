// The answers of a report with questions (ticket questions-answer-all): a click on an option is a
// choice, and the answers of a report go to the worker in one reply once every question has its
// choice. This module holds the rule and the texts. No DOM, no imports: tests/answers.test.ts
// imports it in Node.

/** A question of a report, as `task_list` gives it. */
export interface AnswerQuestion {
  number: number;
  text: string;
  options: string[];
}

/** The text per answer that a worker understands (CLAUDE.md, section Background workers). */
function answerText(number: number, option: string): string {
  return `Answer to question ${number}: ${option}`;
}

/** The questions that the user can answer: those with options. Items without options never block a send. */
export function answerable(questions: AnswerQuestion[]): AnswerQuestion[] {
  return questions.filter((question) => question.options.length > 0);
}

/**
 * The reason why no reply goes, or null when nothing is held back. No question has options: write
 * the answer in the box. Some questions have no choice while another has one: name the open ones.
 */
export function holdReason(questions: AnswerQuestion[], choices: ReadonlyMap<number, string>): string | null {
  const real = answerable(questions);
  if (real.length === 0) return "The report lists no options for its questions. Write your answer in the box and send it.";
  const open = real.filter((question) => !choices.has(question.number)).map((question) => question.number);
  if (open.length === 0 || open.length === real.length) return null;
  const names = open.length === 1 ? `question ${open[0]}` : `questions ${open.slice(0, -1).join(", ")} and ${open[open.length - 1]}`;
  return `Choose an answer for ${names} too; then all answers go to the worker.`;
}

/**
 * The reply to the worker: one `Answer to question N: <option>` per question, in the order of the
 * questions, joined with spaces (the worker script joins a message to one line). Null while a
 * question has no choice: then nothing goes to the worker.
 */
export function replyText(questions: AnswerQuestion[], choices: ReadonlyMap<number, string>): string | null {
  const real = answerable(questions);
  if (real.length === 0) return null;
  const answers: string[] = [];
  for (const question of real) {
    const choice = choices.get(question.number);
    if (choice === undefined) return null;
    answers.push(answerText(question.number, choice));
  }
  return answers.join(" ");
}

// The answers of the switch "Fully autonomous" (ticket fully-autonomous-answers-every-question): night
// mode answers only questions with options; the switch also answers what night mode leaves open.

/** How many replies in a row the switch gives in its own words; the next one orders the end of the task. */
export const ALONE_REPLIES = 2;

/** What the last report of a task asks, as the switch sees it. */
export interface AutonomousFacts {
  /** The report waits and says `needs: permission`. */
  permission: boolean;
  /** The questions that wait for a first answer. */
  open: AnswerQuestion[];
  /** The answered questions that the report asks again, with their answers, or null. */
  repeats: (AnswerQuestion & { answer: string })[] | null;
  /** The report needs a decision but asks nothing. */
  empty: boolean;
  /** One line per task that the report waits for and that cannot finish; empty when it names no task; null without such a wait. */
  wait: string[] | null;
  /** The count of the last reply (`alone` of its record), 0 without one. */
  alone: number;
}

/** The turn of the switch: a reply with the answers and the count for its record, or what stays for the user. */
export type AutonomousTurn = { reply: string; choices: Map<number, string>; alone?: number } | { leaves: "permission" | "unanswered" };

const NOBODY_ANSWERS = "Nobody answers now: decide yourself, go on with the work, and give your decision and its reason in the report.";
const END_TASK = "Nobody answers, and the last replies gave no progress. End this task now: write the report with state: failed, needs: nothing and no questions, and say in it what is missing.";

/**
 * What "Fully autonomous" does with the last report of a task, or null when the report waits for nothing.
 * `decides` is the answer to a question without options. New questions count as progress; a repeat, a
 * report that asks nothing and a wait that cannot end do not. A refused permission stays for the user,
 * except for new questions that all have options, as in night mode. After the order to end the task,
 * everything stays for the user.
 */
export function autonomousReply(facts: AutonomousFacts, decides: string): AutonomousTurn | null {
  const { permission, open, repeats, empty, wait, alone } = facts;
  if (!permission && open.length === 0 && !repeats && !empty && !wait) return null;
  const own = open.some((question) => question.options.length === 0);
  const ended = alone > ALONE_REPLIES;
  if (permission && (ended || own || open.length === 0)) return { leaves: "permission" };
  if (ended) return { leaves: "unanswered" };
  if (open.length > 0) {
    const questions = open.map((question) => (question.options.length > 0 ? question : { ...question, options: [decides] }));
    const choices = new Map(questions.map((question) => [question.number, question.options[0]]));
    const reply = replyText(questions, choices) ?? "";
    return own ? { reply, choices, alone: 1 } : { reply, choices };
  }
  // A question without options has no answer in the record of night mode or of the user: the worker decides it.
  const answered = (repeats ?? []).map((question) => ({ number: question.number, answer: question.answer || decides }));
  const choices = new Map(answered.map((question) => [question.number, question.answer]));
  const next = alone + 1;
  if (next > ALONE_REPLIES) return { reply: END_TASK, choices, alone: next };
  // The answers stand last: a worker reads the text after `Answer to question N:` as the answer.
  if (repeats) {
    const answers = answered.map((question) => answerText(question.number, question.answer)).join(" ");
    return { reply: `Your report asks again what has an answer. ${NOBODY_ANSWERS} ${answers}`, choices, alone: next };
  }
  if (wait) {
    const why = wait.length > 0 ? `The wait for the merge cannot end. ${wait.join(" ")} Go on without it.` : "The report waits for a merge but names no task. Go on without the wait.";
    return { reply: `${why} ${NOBODY_ANSWERS}`, choices, alone: next };
  }
  return { reply: `Your report needs a decision but asks no question. ${NOBODY_ANSWERS}`, choices, alone: next };
}

/** How many questions have a choice, for the title of the card: `1 of 2 chosen`. */
export function chosenCount(questions: AnswerQuestion[], choices: ReadonlyMap<number, string>): string {
  const real = answerable(questions);
  const chosen = real.filter((question) => choices.has(question.number)).length;
  return `${chosen} of ${real.length} chosen`;
}

// The Questions window (ticket question-window): it shows the questions of one report with their
// options, like the Decisions window of a plan, and sends all answers in one reply.

/**
 * The choices of the window when it opens: for each question the choice that the card kept, else
 * the recommended option (the first one). A question without options gets no choice.
 */
export function windowChoices(questions: AnswerQuestion[], saved: ReadonlyMap<number, string>): Map<number, string> {
  const choices = new Map<number, string>();
  for (const question of questions) {
    const kept = saved.get(question.number);
    if (kept !== undefined && question.options.includes(kept)) choices.set(question.number, kept);
    else if (question.options.length > 0) choices.set(question.number, question.options[0]);
  }
  return choices;
}

/** The title of the window: `<project> · Question of <task>` for one question, `<project> · <N> questions of <task>` for several. */
export function windowTitle(task: string, questions: AnswerQuestion[], project: string): string {
  const count = answerable(questions).length;
  return `${project} · ` + (count === 1 ? `Question of ${task}` : `${count} questions of ${task}`);
}

/** A wait that alerted, as far as the window needs it: its kind and its key. */
export interface WaitRef {
  kind: string;
  key: string;
}

/**
 * The wait whose window opens by itself: the key of the first new wait of the kind `question`, or
 * null. Null also while a window of the app is open, so the window never covers another one.
 */
export function questionWaitToOpen(found: WaitRef[], dialogOpen: boolean): string | null {
  if (dialogOpen) return null;
  return found.find((wait) => wait.kind === "question")?.key ?? null;
}

// A reply in flight (ticket this-task-was-waiting-for-my-answers-i): from the click that sends the
// answers until the worker shows as running, the task shows "answered", not "has a question".

/** A reply that goes out: the time of the report it answers, and the time it went (null while the call runs). */
export interface SendingReply {
  modified: number;
  sentAt: number | null;
}

/** The status text while a reply is sending or has just gone. */
export const SENDING_STATUS = "answered · the worker starts again";

/** How long "answered" stays after the reply went, when no worker shows. */
export const SENDING_LIMIT_MS = 30_000;

/**
 * Whether the task shows "answered": the entry belongs to the report that stands now, no worker of
 * the task is live, and (after the call) the time limit has not passed.
 */
export function replySending(entry: SendingReply | undefined, reportModified: number | undefined, live: boolean, now: number): boolean {
  if (!entry || live || entry.modified !== reportModified) return false;
  return entry.sentAt === null || now - entry.sentAt < SENDING_LIMIT_MS;
}

// The user's own words and pictures (ticket worker-questions-no-text-box-refused): a box on the
// question card and in the Questions window takes free words and pasted pictures. They go after the
// answers of the options, or alone as the answer to every question of the report.

/** The words of a box on one line: line breaks become spaces, white space at the ends goes. */
function oneLine(words: string): string {
  return words.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

/** The pictures as the worker reads them: plain paths after `My pictures:`, or "" without pictures. */
function picturesText(pictures: readonly string[]): string {
  return pictures.length > 0 ? `My pictures: ${pictures.join(" ")}` : "";
}

/** True when the box has words or pictures. */
export function hasOwnWords(words: string, pictures: readonly string[]): boolean {
  return oneLine(words) !== "" || pictures.length > 0;
}

/**
 * The words and pictures for the end of a text that has an answer already: ` My words: <words>` and
 * ` My pictures: <path> <path>`, with a space in front; "" for an empty box.
 */
export function ownWordsSuffix(words: string, pictures: readonly string[]): string {
  const text = oneLine(words);
  return [text ? `My words: ${text}` : "", picturesText(pictures)].filter(Boolean).map((part) => ` ${part}`).join("");
}

/** The reply of the options with the words and pictures of the box after it. */
export function replyWithWords(reply: string, words: string, pictures: readonly string[]): string {
  return reply + ownWordsSuffix(words, pictures);
}

/** The words and pictures of a box as the text of a free answer: the words, then `My pictures: …`. */
export function ownAnswer(words: string, pictures: readonly string[]): string {
  return [oneLine(words), picturesText(pictures)].filter(Boolean).join(" ");
}

/** `question 1`, `questions 1 and 2`, `questions 1, 2 and 3`. */
function numbersText(questions: readonly AnswerQuestion[]): string {
  const numbers = questions.map((question) => question.number);
  if (numbers.length === 1) return `question ${numbers[0]}`;
  return `questions ${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
}

/**
 * The reply of the words only, for every question of the report, also those without options:
 * `Answer to question N: <words>` or `Answer to questions 1 and 2: <words>`. Null for an empty box
 * or a report without questions.
 */
export function wordsReply(questions: readonly AnswerQuestion[], words: string, pictures: readonly string[]): string | null {
  const answer = ownAnswer(words, pictures);
  if (answer === "" || questions.length === 0) return null;
  return `Answer to ${numbersText(questions)}: ${answer}`;
}

/** The placeholder of the box for the user's own words. */
export const WORDS_PLACEHOLDER = "Your own words, if you like. Ctrl+V adds a picture. Write before you click an option: the words go with it.";

/** The tooltip of the button that sends only the words of the box. */
export const WORDS_ONLY_TIP = "Send the words and pictures of the box as your answer to every question, without an option";
