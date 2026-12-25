# The archive of finished tasks

Written 2026-12-12 for ticket finished-tasks-move-to-an-archive.

## The problem and the result

Each finished task stayed in the live task folder `.dispatch/` for ever, and Dispatch read the whole ticket file at each read. Now a finished old task can move with its files and its ticket lines into `.dispatch/archive/`, and back. Nothing is deleted, with one exception: the move only changes the place of the files. The exception is the browser data of the test copies in the proofs of the archive (section "The browser data of the test copies").

The first piece (this ticket) builds the move and the way back in `src-tauri/src/core/archive.rs`. The call `archive_old` (ticket dispatch-finds-the-tasks-that-are-old) chooses the old finished tasks of a project and moves each one. The call `archive_daily` starts it once a day for each open project (ticket the-archive-runs-by-itself-with-the, section "The daily run"); no button starts it. The window Archive of the ticket board (ticket the-archive-list-in-the-window) reads the archive and brings a task back; the section "The window" has its calls. The other parts of the ticket add the save, the window, the two computers, the action runs, the worker rule, the waste, and the daily start.

## The layout

The path of each file comes only from the name of the task, so it is the same on each computer.

- `.dispatch/archive/tasks/<task>/<old path below .dispatch>`: the files of one task that git saves. Examples: `archive/tasks/t-1/plans/t-1.md`, `archive/tasks/t-1/t-1.md`, `archive/tasks/t-1/proof/t-1/run.mjs`.
- `.dispatch/archive/tickets/<year-month>.jsonl`: the ticket lines of the archived tickets, by the month in which the ticket was opened (the first 7 characters of the opening time, UTC). An open line without a time gives `1970-01`. These files only grow.
- `.dispatch/archive/local/<task>/<old path below .dispatch>`: the files of the task that stay on this computer. The file `archive/local/.gitignore` holds the line `*`, and the save of the task files leaves `archive/local` out of the branch `dispatch/tasks`.
- `.dispatch/archive/actions/<run>.json`: the old run files of the actions, with the same name as in `.dispatch/actions/` (ticket old-runs-of-the-actions-move-to-the). A run file with other bytes at the target goes aside into `archive/actions/.replaced/<time>/` first. The web copies in `actions/web/` stay where they are.

A task folder is always below `archive/tasks/`, never directly in `archive/`: a task can have the name `tickets`.

## The rules

- A move never overwrites and never drops a file. A file that is already at the target with other bytes goes aside into `.replaced/<time>/<old path>` of the archive folder of the task first. A file at the target with the same bytes stays, and the source goes.
- The order of a move in: the ticket lines go into the month file first, then the files move, then the live file `tickets.jsonl` loses the lines. A stop half way leaves the ticket live, and the same move runs again and finishes it.
- A move in refuses a ticket of the live file that is not in Done or Canceled. Then no file and no line moves.
- The way back moves the files to their old paths and puts the lines back into the live file: at the end, or in front of the first line of the ticket that is still in the live file. The month file keeps its lines.
- Live wins. A ticket with an open line or a delete line in the live file is a live ticket, also when a month file holds lines of it. The way back then puts no line back.
- The ids of archived tickets and the names of archived tasks stay taken. No new ticket gets one.
- Two computers: a move on one computer arrives on the other as the same move. A task that the other computer changed after the move comes back on both. See the section "Two computers".
- The save of the task files keeps the file list of `.dispatch/archive` and lists its folders again only after a move in, a move back, a join that wrote or removed a file, or a start of Dispatch. It has no minute rule. A file that someone changes by hand in the archive is saved at the next start, or earlier with the next other change. A new call that writes into the archive (the waste delete of part 7, the action runs of part 5) must call `archive_changed` of `pipeline.rs` too. The commit of a move names the task: `archive of <task>`. A file that git cannot add, for example one with a path that is too long for Windows, stays out of the save, and the log names it one time per start of Dispatch. The browser profile of a test copy (`proof/**/profile/AppData`) stays on the disk and never goes into the save.
- A worker finds a file of an old task at `.dispatch/archive/tasks/<task>/` plus the old path. The section Background workers names this path. At Approve, a Read first range of a file below `.dispatch/` that is gone from its old path comes from the archive copy, and the reads file names both paths. A live file wins.

## The choice of the old tasks

The call `archive_old` takes a project folder and the age of its settings (section "The daily run"); with the age 0 it gives an error text. It holds the lock of the task reads, reads the tasks once as the task list does, chooses the units that can move, and moves each one with the move in. The choice is the function `choose` of `archive.rs`; the call and its reply are in `pipeline.rs`.

A unit is a closed ticket with the files of its task, or a finished task that no ticket of the live file names. A closed ticket that never had a task is a unit too.

A unit moves only when all of these are true:
- No run: the rule `task_finished` says finished.
- No wait: the task asks no question, waits for no merge of other tasks, has no branch that waits for Merge, and has no open checks. A stopped task with a branch that was never merged waits too.
- A closed ticket: the ticket of the task, when it has one, is in Done or Canceled.
- The age: the newest of the last ticket line and the task files is as old as the age of the project or older. The age is the setting `archiveAgeDays`, 14 days at the start. The time of a task file is the modified time of each path of the section "The files of a task", the path itself: the call does not look into a folder.

The links between tickets come on top. The call repeats them until nothing changes:
- A parent and its parts move together or not at all.
- A ticket stays while a ticket of the live file that does not move in the same call comes after it. So no live ticket loses an arrow.
- Tickets that name the same task move together or not at all: the files of that task belong to each of them.

A topic group of the Plan view holds no ticket back. An archived ticket leaves the count of its group, and the call writes nothing into `plan-groups.json`.

The order of the moves: a ticket before each ticket that it comes after (so a stop half way leaves no live ticket with an arrow to an archived one), the parts before their parent, and the tasks without a ticket last. A task without a ticket stays when a live ticket has the name of the task as its id.

The reply of the call:
- `moved`: the ids of the tickets and the names of the tasks without a ticket that moved, in the order of the moves.
- `paths` and `lines`: the count of the files and folders, and of the ticket lines, that moved.
- `stayed`: the count of what stayed, by the first reason that holds: `open` (the ticket is not closed or the task is not finished), `waits`, `young`, `linked` (one of the link rules). A task without a ticket counts in the same way, and as `linked` when a live ticket has its name as id.
- `failed`: the name and the error of each move that failed. Such a unit is in no count of `stayed`. Its ticket stays live, the link rules hold the tickets that depend on it, and the other units move. A failed move of the action runs has the name `actions`. A file of the browser data that failed to go has the name `waste`.
- `runs`: the count of the run files of the actions that moved into `archive/actions/`.
- `wasteFiles` and `wasteBytes`: the count and the bytes of the files of the browser data that the call deleted.

A second call moves nothing. After the moves the call takes the kept transcript facts and the kept task files of each moved task out of the memory.

The setup time of a project is the oldest creation time of the task folder and of the live state files. A state file that moves would make it later. So the call writes the oldest creation time of the state files that it moves into `work/archive-setup.txt` before the moves, as one number of milliseconds, and keeps an older number of that file. The task list reads the file with the state files. The folder `work` stays on this computer.

## The old runs of the actions

After the tasks, still under the lock, the call `archive_old` moves the old run files of the actions (`archive_runs` of `actions.rs`, `move_runs` of `archive.rs`). It groups the run files of `.dispatch/actions/` by their field `action` and sorts each group as the Actions panel does: newest `started` first, then the id. A run stays when one of these holds:
- it is among the 10 newest of its group (the rows of the panel);
- its state is `running` or `held`;
- its newest time (`ended`, else `started`) is younger than the age of the project (14 days at the start).

Each other run file moves. A file that does not parse as a run, a `.tmp` file and the folder `actions/web` stay. No run file is written, so the panel shows the same rows after the move. The move marks the archive as changed (`ArchiveMark`).

Delete action removes the live and the archived run files of the action and the web copies of each, and marks the archive as changed when an archived file went.

## The browser data of the test copies

A test copy of an app leaves the data of its browser in its proof folder: thousands of files in a folder `EBWebView`, often twice (`proof/<t>/scripts/<x>/profile/AppData/Local/<identifier>/EBWebView` and `proof/<t>/scripts/<x>-backup/data1/EBWebView`). The user agreed that this data may go (ticket browser-data-of-test-copies-leaves-the).

After the action runs, still under the lock, the call `archive_old` runs `drop_waste` of `archive.rs`:
- It walks each folder `archive/tasks/<task>/`, also its `.replaced` copies. It never walks `archive/local`, `archive/tickets` or `archive/actions`.
- It deletes each folder with the exact name `EBWebView` that has a path part `proof` above it. Each other file stays: scripts, pictures, results and the backup copies of the settings (only the `EBWebView` folder inside them goes).
- It deletes file by file and then the emptied folders. It never enters a symlink or a junction: it removes the link itself and counts its own length.
- A file that fails to go (open, read-only) stays, the walk goes on, and the reply names the error as `waste`. The counts hold only what went.
- It marks the archive as changed (`ArchiveMark`) at the first delete only, so a call with nothing to delete does not make the next save walk the archive.

The live proof folders stay as they are. A join of another computer can bring such files back; the next call deletes them again. The history of the branch `dispatch/tasks` keeps the old files.

## The daily run

Ticket the-archive-runs-by-itself-with-the. Dispatch starts the move by itself, once a day for each open project. Dispatch must be open: no service runs the move. A project that was closed for days gets its move at the first poll after it opens.

- The age: `archiveAgeDays` in `.dispatch/options.json`, a whole number of days from 0 to 365. A settings file without the field has 14. The age 0 turns the archive off for the project: `archive_daily` replies `off`, `archive_old` gives an error text, and the task list never says "due". The save (`set_project_options`) keeps the number inside its limits. `OLD_AGE_MS` of `archive.rs` is only the age at the start.
- The stamp: `.dispatch/work/archive-run.json`, on this computer only (the folder `work` is out of the branch `dispatch/tasks`). Its modified time is the start of the last run. Its text is the record of the last run: `at` (the start in milliseconds), `ended`, `moved`, `runs`, `wasteBytes`, `failed` and `error` (the error of the run, else the first failed move as `<name>: <error>`).
- The due rule (`archive_due` of `pipeline.rs`): the age is above 0, and the stamp is missing or its time is 24 hours old or older. A stamp with a time of the future is not due.
- The call `archive_daily` with `cwd` replies `{ state, run }`. The state is `off`, `not due` or `ran`; `run` is the reply of `archive_old` after a run. A folder without the task folder gets `not due`, and the call makes no folder. When the run is due, the call writes the stamp first, then runs the move of `archive_old`, then writes the result into the stamp and sets the time of the file back to the start. The app and the host are two processes and share no lock: the stamp of the start lets the second caller see "not due". A lock inside the process covers the look at the stamp. The call writes one log line: `archive run of <root> (age N days): ...`. A run that fails keeps its stamp: the next try comes a day later, and Setup pipeline shows the error.
- The task list: the field `archiveDue` of the reply of `task_list` follows the due rule. It is true only for a project with a ticket or a task. The time of the stamp comes from the list of `work` that the read makes anyway, so the field costs no file operation. A host of an older version sends no field.
- The window (`startArchiveRun` of `main.ts`, the rule `dailyCallNow` of `src/archive.ts`): only the window that drives the host of the project calls, in the loop `approvePlans`, at each poll. It calls `archive_daily` when `archiveDue` is true, no merge runs, no start of a work run is in flight, no full run of the checks and no other daily call of the project is in flight, and the last call is 60 seconds old or older. A worker that runs does not hold the call (user decision 2): the move takes only old finished tasks. A paused project gets the call too. After a run that moved a unit, the page reads the tasks again.
- Setup pipeline, tab Files in git: the number box "Move a finished task to the archive after" (`#setup-archive-age`) saves at its change, with the other settings. The line under it (`#setup-archive-last`, the text of `lastRunLine`) says when the last move ran, what it moved, and a failure. It comes from the field `archiveRun` of the plan of Setup pipeline, which is the record of the stamp. A host of an older version sends no age: the box stays closed.
- An older page that saves a switch sends no age, and the host then writes 14 (the default of the struct `Options`). The same holds for the other number settings.

The proof of the first run is in `.dispatch/proof/the-archive-runs-by-itself-with-the/`. `first-run.ps1` copies the task folders of real projects, runs the daily call on each copy (ignored test `first_run_of_the_archive`, only on a folder with the file `.dispatch-load-copy`), compares each file before and after by its old path and its SHA-256, and measures the repeated task read before and after (`load_of_the_task_list`). `daily.mjs` shows in a test copy that the move starts with no click. `window.mjs` opens each archived task of the Dispatch copy in the window Archive.

## The workers of an archived task

Ticket the-workers-of-an-archived-task-leave. The list of background sessions of Claude Code (`claude agents --json --all`) keeps each worker for ever, and each call reads all entries. After a daily run that ran, Dispatch removes the ended workers of the archived tasks of the project from that list with `claude rm <id>`.

- The choice (`old_workers` of `archive.rs`) takes an entry when it is a background session with a `cwd`, the `cwd` is the project folder or a numbered work folder directly in `.dispatch/work` (compared without case, with `/`, without `//?/`), its name is `<t> [plan]` or `<t> [work]` (or the bare `<t>` when the archived session file `archive/tasks/<t>/<t>.session` names its session id), the task `<t>` is archived and not live (no live path, no open ticket with `<t>` as its id or task name), the entry ended (`done`, `failed` or `stopped`) and has no `pid`, and it started at least the age of the project ago. A session that Dispatch did not start, a worker of a task on the board and a worker of another project stay.
- The removal (`workers_leave` of `pipeline.rs`) runs one `claude rm` after the other. A refusal of Claude Code (it prints `kept`) counts as kept with its text; a failure counts as failed and the next one runs; the fifth failure in a row stops the call. At the end it lists again and counts as left only an id that is gone. A project with a folder in `.claude/worktrees` loses no entry: `claude rm` deletes a worktree that Claude Code made.
- The thread: `archive_daily` starts the removal in a thread after the reply `ran`, so the first run with many entries does not hold the call of the window. One such thread works at a time in the process. A test build starts no thread. At its end the thread writes `workers` and `workersKept` into the stamp and one log line `workers of archived tasks of <root>: ...`. Setup pipeline adds "<n> old workers left the list of Claude Code" to the line of the last move.
- What `claude rm` does to a worker of Dispatch (proof `rm-safe.txt`, Claude Code 2.1.337): it prints `removed <id>`, removes the entry and the job folder `~/.claude/jobs/<id>`. The project folder, the work folder, `git worktree list`, the branches and the chat file stay byte for byte. Dispatch sets `worktree.bgIsolation` to `none`, so its workers have no worktree of Claude Code.
- A task that comes back from the archive has no worker in the list any more. A reply or a resume on it gets the refusal "no worker named ..." with the sentence that a new task goes on with its work. Its chat stays: `claude --resume <session> --bg` still continued the removed session in the proof.

The proof is in `.dispatch/proof/the-workers-of-an-archived-task-leave/`. `rm-safe.ps1` runs the real `claude rm` on two scratch sessions of the scratch project. `first-run.ps1` copies the ended job folders into a Claude Code folder in the temp folder (`CLAUDE_CONFIG_DIR`, marker `.dispatch-claude-copy`) and the task folders of real projects, runs the daily call on each copy, then the ignored test `old_workers_first_run` on the copy, and compares the list before and after by its own rule.

## The window

The ticket board has the button Archive (ticket the-archive-list-in-the-window): in the head of the Tickets window and in the head of the board in Focus, after the search box. The button shows only when the reply of `task_list` has the field `archive` as true. The host sets it when the folder `.dispatch/archive` is there. An older host sends no such field, so its window shows no button and calls nothing of the archive.

The window lists the months that hold an archived ticket, newest first, each closed with its count, and at the end the group "Tasks without a ticket". The page asks the host for the tickets of a month only when the user opens that month. The list is on the left, the details of one ticket are on the right. The rules of the page are in `src/archive.ts`, the functions of the host in `archive.rs` and `pipeline.rs`.

The rule "archived": a ticket is archived when the fold of its month file has it and the live file has no open line and no delete line of its id. So live wins: a ticket that came back is in no list, also when its month file keeps its lines. Each ticket is in the list once, under the month of its opening (the month of its file), also when the file holds its lines twice.

A task without a ticket is a folder of `archive/tasks` or `archive/local` whose name is the task name of no archived ticket. A folder that holds only `.replaced` is not in the list.

The four calls, each with the project folder `cwd`:
- `archive_months`: the reply has `months` (each with `month` as `2026-11` and `count`, newest first, without a month of count 0) and `tasks` (the names of the tasks without a ticket, sorted).
- `archive_tickets` with `month` and `search`: with an empty `search` it gives the archived tickets of the one month; `month` must be four digits, `-`, two digits. With words in `search` it gives the archived tickets of all months that agree: lower case, each word in the title, the words, the id or the type, as the search of the board. The reply has `tickets` (newest opening first, 200 at most) and `more` (the count of the rest). The page sends both fields as text each time.
- `archive_task` with `name` (a ticket id or a task name): the reply has `task`, `ticket` (none for a task without a ticket), `family` (the ticket, its parent and the parts, from the live file and the month files, for the part line), the entries `brief`, `plan`, `report` and `log` at their archive paths, `proofDir`, `proof` (the files of the proof folder in path order, 300 at most, without each folder `EBWebView`) and `proofMore` (the count of the rest). The viewer reads each entry with the usual file read.
- `archive_back` with `name`: it holds the lock of the task reads, does the way back, and writes the mark of the change. The reply has the counts `paths`, `lines` and `replaced` of the way back.

The mark of Bring back: the task counts as changed at the time of the call, so the choice of the old tasks leaves it for the age of the project, and its card stands first in its column. For a ticket the mark is one update line with only the time in the live file. For a task without a ticket it is the modified time of one of its files: the state file, else the report, else the plan. When the move worked and the mark failed, the call gives an error that says so; the task is on the board.

After Bring back the page reads the tasks of the project again, draws the board, and reads the months again.

## Two computers

Ticket two-computers-the-archive-joins-like-the. The archive goes to the other computer with the branch `dispatch/tasks`, as the live task files do. For git, a move in is a deletion of the live files plus new files below `.dispatch/archive/`. The join of that branch (`join_tasks_branch` and `joined_tasks_tree` of `pipeline.rs`) knows this.

The union rule: `.dispatch/.gitattributes` has the lines `tickets.jsonl merge=union` and `archive/tickets/*.jsonl merge=union`. The join adds each missing line before the merge, because git reads the rules from the disk. So a month file that both computers created or extended holds the lines of both, each once. The check of the Setup step still asks only for the first line. A month file that is still in conflict is joined in code: the local lines, then the other lines that the local file lacks.

Moved files: when a tip holds `.dispatch/archive`, the merge runs with `merge.renames=false`. Git then does not follow a moved file. With the follow, a small change of a moved report goes into the archive copy where nobody sees it, and a new proof file of the other computer goes to an archive path and can be dropped.

A conflicted path follows the rule of before (the local version, or the path goes when the local tip lacks it), with three new cases:
- A live path of a task that the local tip lacks and the other tip holds, while the local tip holds the archive folder of the task: the other version stays. This computer moved the file, the other computer changed it.
- A path below `.dispatch/archive/` that only the other tip holds: it stays. A join never drops an archive file.
- A path below `.dispatch/archive/tasks/<task>/` that both tips hold with other bytes: the local version stays, and the other version goes to `.replaced/<time>/` of that task folder.

After the files of the join are on the disk:
- Git keeps no empty folder. The folders that the removals emptied go, upward, but never a folder directly in `.dispatch` or directly in `.dispatch/archive`.
- The setup time stays: the state files that the join removes give their creation time to `work/archive-setup.txt` first.
- A file that the other computer moved into the archive or back without a change keeps the modified time of its old place. Else a state file gets the time of the join, the task seems to run again, and the ticket rules can close a ticket that the user opened again.

The settle (`settle` of `archive.rs`) then finishes each unit that the join touched: each task with a changed path below its archive folder, each task with a changed live path whose archive folder exists, and, after a change of the tickets file or a month file, each ticket that both the live file and a month file name. A unit is archived when its archive folder holds a file outside `.replaced`, or a month file holds its ticket. A unit that is not archived stays as it is. An archived unit goes one of two ways:
- Changed after the move: the live file holds a line of the ticket that no month file holds, or a live file of the task has other bytes than its archive copy. Then the task comes back. Each archive file goes to its old path. Where a live file with other bytes is, the live file stays and the archive file goes into `.replaced/<time>/`. The local files come back from `archive/local`. The archived ticket lines come first in the live file, then the live lines that they lack. The month file keeps its lines, and live wins. The log has the line `task <task> came back from the archive: the other computer changed it after the move`.
- Not changed: the move in is finished. Live copies with the same bytes go, the local files move to `archive/local/<task>`, and the live lines of the ticket leave the live file. This also takes a line out again that the union put back into the live file.

A settle that fails does not fail the join. Its task goes into a list per project in the memory, and the next save of the task files tries it again. The error is logged once per text.

An older Dispatch on the other computer does not know the archive:
- Its join follows moved files. A new file of a task that this computer archived at the same moment can leave its disk. The history of `dispatch/tasks` keeps it.
- It leaves its local files in the live folders.
- It shows no Archive button.
- It can give a new ticket the id of an archived ticket.
- It shows no ticket whose open line the join took, until a newer Dispatch brings the ticket back.

The limits:
- A project that still tracks `.dispatch` in its checkout has no join of Dispatch: the git of the user merges.
- The retry list is lost at a restart of Dispatch.
- A way back through a join brings one task with its tickets, not its parent or its other parts.
- A ticket without files that came back without its time mark can go into the archive again at a join.
- The live file and the archive copy are compared byte for byte. A file that differs only in its line ends (CRLF or LF) counts as changed.

## The tickets file and its lock

The app and `dispatch-host` are two processes, and both write the tickets file. Each write and each read of the tickets file takes a lock of the file that every process obeys: an append and a rewrite take the exclusive lock, a read takes the shared lock. On Windows a locked file refuses the reads and writes of each other handle, so each read of Dispatch goes through the shared lock.

A rewrite (the move in and the way back) works in place through its locked handle: it writes the whole old text to `tickets.jsonl.bak.tmp`, renames that file to `tickets.jsonl.bak`, writes the new text, and removes the bak file. So a bak file is always whole; a leftover temp file means a stop before the rename, and the next read removes it. A bak file at a read means a stop in the middle of a rewrite: the read puts the bak file back first. One case is different: when the tickets file starts with the whole text of the bak file, it has every line of it, and the read only removes the bak file. So a cut bak file of an older version never replaces the full list.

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
- `merge/<t>.log`, `<t>.gated`, `<t>.aborted`, `<t>.judge` and `<t>.click`.
- `merge/<t>-<digits>.log` (a gate log), only when no task `<t>-<digits>` has a file: that name is also the gate log of such a task.

The move in takes the proof folder and the logs first, and the report and the state file last.
