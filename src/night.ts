// Night mode (ticket nightmode-switch-sync): the switch of Dispatch is the one state. Each project
// has its own switch, the Night button next to Pause, kept in `shared.json` of the program that does
// the work (ticket i-need-per-project-nightmode-option). This module holds the look of the button and
// the rules of a changed shared file. No DOM, no imports: tests/night.test.ts imports it in Node.

/** The text and the tooltip of the Night button of a project. */
export function nightButton(on: boolean): { text: string; title: string } {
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
