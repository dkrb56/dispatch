// Night mode (ticket nightmode-switch-sync): the switch of Dispatch is the one state. Each project
// has its own switch, the Night button next to Pause, kept in `shared.json` of the program that does
// the work (ticket i-need-per-project-nightmode-option). This module holds the look of the button and
// the rules of a changed shared file, and the look of the switch "Fully autonomous" beside it. No DOM, no imports: tests/night.test.ts imports it in Node.

/** The label of the switch right of Night, also the name of Dispatch in the decisions that this switch takes. */
export const AUTONOMOUS_LABEL = "Fully autonomous";

/**
 * The text and the tooltip of the switch "Fully autonomous" of a project (ticket
 * add-a-fully-autonomous-switch-right-to). A refused permission waits for the user also with the switch on
 * (user decision 4), so no text says that nothing waits. The merges: ticket fully-autonomous-merges-every-finished.
 * The stopped runs: ticket fully-autonomous-starts-a-stopped-run.
 */
export function autonomousButton(on: boolean): { text: string; title: string } {
  const takes =
    "Dispatch starts every ready plan by itself and takes the recommended option of each decision without you, also of the decisions that Night leaves to you. " +
    "It also answers a worker that asks a question without options, needs a decision but asks nothing, asks again what has an answer, or waits for the merge of a task that cannot finish: the worker then decides by itself and gives its reason in the report. " +
    "It merges every finished task, also one that changed a guarded file and also in a project without a merge test. A failed merge test goes back to the worker. " +
    "A run that stopped, hangs on a command, met the usage limit or did not start goes on by itself, three tries at most. " +
    "A refused permission still waits for you. ";
  return {
    text: AUTONOMOUS_LABEL,
    title: on
      ? `${AUTONOMOUS_LABEL} is on for this project: ${takes}Click to turn it off; Night then goes back to your own setting.`
      : `Turn on ${AUTONOMOUS_LABEL} for this project: ${takes}It includes Night. Other projects stay as they are. The setting is kept over a restart.`,
  };
}

/** The text and the tooltip of the Night button of a project. `included`: "Fully autonomous" is on and holds Night on. */
export function nightButton(on: boolean, included = false): { text: string; title: string } {
  if (included) return { text: "Night", title: `Night is on because ${AUTONOMOUS_LABEL} includes it. Turn ${AUTONOMOUS_LABEL} off to change it; Night then goes back to your own setting.` };
  return on
    ? {
        text: "Night",
        title:
          "Night mode is on for this project: its decisions take their recommended default, HOLD items and permissions wait for you. Click to end it and get the morning list. " +
          "The computer that does the work of this project stays awake while one of its projects has night mode on (the display may turn off).",
      }
    : {
        text: "Night",
        title:
          "Turn on night mode for this project when you go away: work goes on with the recommended default for each decision, and you get a morning list. " +
          "Other projects stay as they are. The setting is kept over a restart.",
      };
}

/** The start of the mark of an answer that night mode gave: no click of the user made it. */
const NIGHT_ANSWER = "DEFAULT DECISION (night mode)";

/** The mark of the answer of night mode to the questions of `task`. */
export function nightAnswerLine(task: string): string {
  return `${NIGHT_ANSWER}: Dispatch answered ${task} with the recommended option.`;
}

/** Whether a reply line is the mark of an answer of night mode. */
export function isNightAnswer(line: string): boolean {
  return line.startsWith(NIGHT_ANSWER);
}

/**
 * The projects of one backend whose night mode a read of its shared file changed (ticket
 * title-nightmode-switch-shows-on-but-this: another window or Dispatch program can change the
 * file). `known` and `saved` hold the path keys of the projects that are on; a key missing in the
 * file is off.
 */
export function nightChanges(known: ReadonlySet<string>, saved: Readonly<Record<string, true>>): { on: string[]; off: string[] } {
  const on = Object.keys(saved).filter((key) => !known.has(key));
  const off = [...known].filter((key) => saved[key] !== true);
  return { on, off };
}
