// Pause tasks (ticket pause-tasks): a setting per project in `.dispatch/options.json`. While it is
// on, Dispatch takes no New ticket of that project: it starts no plan from New.
// Work on tasks goes on: approved plans, answers, night mode, merges and actions (ticket
// when-project-has-run-queue-disabled-it). The rule sits in tickets.ts (`nextPlanTicket`); this
// module holds the texts of the switch. No DOM, no imports: tests/pause.test.ts imports it in Node.

/** The text and the tooltip of the Pause button of a project. */
export function pauseButton(paused: boolean): { text: string; title: string } {
  return paused
    ? {
        text: "Paused",
        title: "This project is paused: Dispatch takes no New ticket. Approved plans, answers, night mode, merges and actions go on. Click to resume: Dispatch takes New tickets again.",
      }
    : {
        text: "Pause",
        title: "Pause this project: Dispatch takes no New ticket until you resume. Approved plans, answers, night mode, merges and actions go on. You can still write and sort tickets.",
      };
}

/** What goes on by itself with "Fully autonomous" on (ticket add-a-fully-autonomous-switch-right-to); a permission always waits for the user. */
const AUTONOMOUS_DETAIL = "takes the recommended option of each decision, HOLD decisions too, and answers questions with the recommended choice; without a choice, the worker decides by itself; merges every finished task; starts a stopped run again, three tries at most; permissions wait for you.";

/** The switch above the tickets board: on while tickets start by themselves, off while paused. */
export function autoSwitch(paused: boolean, night: boolean, autonomous = false): { label: string; on: boolean; detail: string; tip: string; title: string; kind: "on" | "paused" } {
  if (paused) {
    const detail = autonomous ? `${PAUSE_BANNER} Fully autonomous is on: Dispatch still starts every ready plan, ${AUTONOMOUS_DETAIL}` : night ? PAUSE_BANNER + " Night is on: Dispatch still approves plans and answers questions." : PAUSE_BANNER;
    return { label: "Run queue", on: false, detail, tip: detail + " Click to resume.", title: pauseButton(true).title, kind: "paused" };
  }
  const detail = autonomous
    ? `Run queue: Dispatch takes the New tickets one by one. Fully autonomous is on: Dispatch starts every ready plan, ${AUTONOMOUS_DETAIL}`
    : night
    ? "Run queue: Dispatch takes the New tickets one by one. Night is on: Dispatch approves plans and answers questions with the recommended choice; HOLD items and permissions wait for you."
    : "Run queue: Dispatch takes the New tickets one by one. Night is off: each work run starts after you approve its plan. Turn Night on when you go away, and Dispatch approves plans by itself.";
  return { label: "Run queue", on: true, detail, tip: detail + " Click to pause.", title: pauseButton(false).title, kind: "on" };
}

/**
 * A task read keeps the Run queue switch as the user clicked it (ticket
 * it-takes-couple-of-seconds-after-i-click): a save of the switch is still in flight, or the read
 * began (`readAt`) before the last click (`changedAt`) and so holds the setting of before it.
 */
export function holdPause(readAt: number, changedAt: number | undefined, saving: boolean): boolean {
  return saving || (changedAt !== undefined && readAt < changedAt);
}

/** The banner at the top of the tickets board of a paused project. */
export const PAUSE_BANNER = "This project is paused. Dispatch takes no New ticket until you resume. Approved plans, answers, night mode, merges and actions go on.";

/** The text of the empty New column of a paused project (ticket auto-todo: New is the queue). */
export const PAUSED_NEW_EMPTY = "No tickets. The project is paused: Dispatch starts no plan until Resume.";

/** The word of the pill and of the Overview line of a paused project. */
export const PAUSED_WORD = "paused";

/** The tickets line of an Overview card: the counts, and "paused" while the project is paused. */
export function pausedCountText(count: string, paused: boolean): string {
  return paused ? `${count} · ${PAUSED_WORD}` : count;
}
