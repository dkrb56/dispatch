# The archive of finished tasks

Written 2026-12-12 for ticket finished-tasks-move-to-an-archive.

## The problem and the result

Each finished task stayed in the live task folder `.dispatch/` for ever, and Dispatch read the whole ticket file at each read. Now a finished old task can move with its files and its ticket lines into `.dispatch/archive/`, and back. Nothing is deleted: the move only changes the place of the files.

The first piece (this ticket) builds the move and the way back in `src-tauri/src/core/archive.rs`. No button and no timer starts a move yet. The parts of the ticket add the choice of the tasks, the save, the window, the two computers, the action runs, the worker rule, the waste, and the daily start.

## The layout

The path of each file comes only from the name of the task, so it is the same on each computer.

- `.dispatch/archive/tasks/<task>/<old path below .dispatch>`: the files of one task that git saves. Examples: `archive/tasks/t-1/plans/t-1.md`, `archive/tasks/t-1/t-1.md`, `archive/tasks/t-1/proof/t-1/run.mjs`.
- `.dispatch/archive/tickets/<year-month>.jsonl`: the ticket lines of the archived tickets, by the month in which the ticket was opened (the first 7 characters of the opening time, UTC). An open line without a time gives `1970-01`. These files only grow.
- `.dispatch/archive/local/<task>/<old path below .dispatch>`: the files of the task that stay on this computer. The file `archive/local/.gitignore` holds the line `*`, and the save of the task files leaves `archive/local` out of the branch `dispatch/tasks`.
- `.dispatch/archive/actions/`: old runs of the actions (part 5).

A task folder is always below `archive/tasks/`, never directly in `archive/`: a task can have the name `tickets`.

## The rules

- A move never overwrites and never drops a file. A file that is already at the target with other bytes goes aside into `.replaced/<time>/<old path>` of the archive folder of the task first. A file at the target with the same bytes stays, and the source goes.
- The order of a move in: the ticket lines go into the month file first, then the files move, then the live file `tickets.jsonl` loses the lines. A stop half way leaves the ticket live, and the same move runs again and finishes it.
- A move in refuses a ticket of the live file that is not in Done or Canceled. Then no file and no line moves.
- The way back moves the files to their old paths and puts the lines back into the live file: at the end, or in front of the first line of the ticket that is still in the live file. The month file keeps its lines.
- Live wins. A ticket with an open line or a delete line in the live file is a live ticket, also when a month file holds lines of it. The way back then puts no line back.
- The ids of archived tickets and the names of archived tasks stay taken. No new ticket gets one.
- Two computers: a move on one computer arrives on the other as the same move (part 4).
- A worker finds a file of an old task at `.dispatch/archive/tasks/<task>/` plus the old path (part 6).

## The tickets file and its lock

The app and `dispatch-host` are two processes, and both write the tickets file. Each write and each read of the tickets file takes a lock of the file that every process obeys: an append and a rewrite take the exclusive lock, a read takes the shared lock. On Windows a locked file refuses the reads and writes of each other handle, so each read of Dispatch goes through the shared lock.

A rewrite (the move in and the way back) works in place through its locked handle: it writes the whole old text to `tickets.jsonl.bak`, writes the new text, and removes the bak file. A bak file at a read means a stop in the middle of a rewrite: the read puts the bak file back first.

## The files of a task

The files of a task `<t>`, with exact names only (the files of `<t>-other` stay).

Saved in git, below `archive/tasks/<t>/`:
- `<t>.<kind>` directly in `.dispatch`, for each kind of the task files (`md`, `state`, `session`, `models`, `branch`, `taken`, `checks`, `picked`, `checked`, `approved`, `cost`) and for `reply`.
- `plans/<t>.md`, `briefs/<t>.md`, `logs/<t>.md`.
- The folder `proof/<t>`.

This computer only, below `archive/local/<t>/`:
- The folders `measure/<t>` and `checks/<t>`.
- `work/<t>.setup-error`.
- `run-settings/<t>.plan.json`, `<t>.json`, `<t>.repeat.json` and `<t>.reads.md`.
- `merge/<t>.log`, `<t>.gated`, `<t>.aborted` and `<t>.judge`.
- `merge/<t>-<digits>.log` (a gate log), only when no task `<t>-<digits>` has a file: that name is also the gate log of such a task.

The move in takes the proof folder and the logs first, and the report and the state file last.
