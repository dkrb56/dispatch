# Work folders: Dispatch never switches or merges in the project folder

Design written 2026-11-21, after the user's question why the merge fixes do not hold. The user agreed to the five rules the same day. No code change comes with this file. Each task in "Tasks that follow" gets its own brief and plan.

## The problem and the result

With Task branches on, one project folder does four jobs at once, and Dispatch switches it between them by guesses. Each fix closed one order of events, and the next feature opened a new one: 15 fixes in 9 days, 2 more open on 2026-11-21. The result of this design: the project folder stays on the base branch, a work run and a merge happen in a folder that only Dispatch uses, and the base moves in one step or not at all.

## What happens today

The project folder (the main checkout) is at the same time:

1. the work place of the user, with uncommitted changes,
2. the work place of the work run, on `task/<ticket>`,
3. the place of the merge and the gate: `git merge --no-commit`, then the gate for up to hours, then the commit,
4. the store of the card files in `.dispatch`.

Dispatch moves the folder between these jobs with `git checkout`, and decides when by file times, the git reflog and the worker list.

| Cause | Tickets that it produced |
|---|---|
| The folder switches between the base and task branches | `merge-issue`, `local-only-deletes-task-files`, `leftover-files-block-tasks`, `task-branches-blocked-work`, `title-approve-now-its-work-run-starts`, `an-answer-waits-in-the-queue-while`, problem 2 of `bug-report-from-the-project-rockhoppers` |
| The merge stays open in the folder while the gate runs | `title-auto-merge-left-the-main-checkout`, `approve-during-a-merge-is-refused-by-the`, the gate line that left the base changed |
| Card files exist on two branches | `stale-report-loop` (two fixes), `tickets-in-git`, the conflict marks of `board-in-progress` |
| The state is a guess from file times and the reflog | `branch-switch-on-reply`, `stale-report-loop` |
| The base moves under a branch that waits | `bringing-main-into-a-task-branch-can`, `auto-merge-keep-finish-order-and-re-gate` |

Cases of the same kind that are in the code and have no ticket yet:

- `Start-Plan` runs in the project folder on any branch. A plan run that starts during a work run reads the half-done code of that task.
- `Resume-Run` calls `Task-Leftovers -Plan` before `Enter-TaskBranch` waits for the merge lock, as `approve` did.

A project with Task branches off has none of these problems, and no gate before the code reaches the base.

## The five rules

1. **The project folder stays on the base branch.** Dispatch runs no `git checkout` of a branch and no `git merge` of a task there. The only change is one fast-forward.
2. **A work run works in a work folder of Dispatch.** A work folder is a git worktree that Dispatch makes once, keeps and uses again, so the build output stays.
3. **The merge is made and gated in the work folder, as a finished commit.** The base then moves to that commit in one step, or not at all.
4. **Card files exist one time, in `.dispatch` of the project folder.** No task branch changes them, and a work folder holds no copy.
5. **Dispatch writes who uses a work folder into a record.** It does not read the state from file times or the reflog.

The user's decisions of 2026-11-21: the five rules; one work folder at the start; the two open fixes of the old path finish, and after them the old path gets fixes only for data loss.

## How each step works

### The work folder

- A project with the switch on has one work folder. Place: `.dispatch/work/1`, ignored by git (the line `work/` in `.dispatch/.gitignore` when the project tracks `.dispatch`). The proof of 2026-11-21 chose it, because Claude Code trusts it through the project folder and the page already counts a worker there as a worker of the project.
- The folder is a worktree of the project's repository: the branches and commits are shared, the files are separate.
- A set-up command of the project (one line, for example `npm ci`) runs after Dispatch makes the folder. Files that git does not track are absent until then.
- Only Dispatch and its workers write in the folder. Thus Dispatch can clean it without a question: `git merge --abort`, `git reset --hard`, `git clean -fd`. Build output that git ignores stays.
- A stop can cut a git command in the folder; git then leaves `index.lock` in the git folder of the worktree. Before a start uses a free folder with that lock, it looks for a git process that started before the lock and still runs: then the start waits. Else, when each changed file has the content of a commit (HEAD, an open merge, the base of the old task or of the new one), the start removes the lock, runs `git reset --hard` and `git clean -fd`, and commits nothing as work in progress. Else the folder keeps its files and its lock, no start takes it, and the refusal names the first unsaved file, the folder and the lock.
- The record of the folder names its user: the ticket, the kind of use (work run or merge) and the id of the job or process. The folder is free when that job or process has ended. A second user waits; its card says "waits for the work folder" and names the task that has it.
- A work run whose turn ended while its own background command runs keeps its folder, also when Claude Code marks the run blocked or done and also when its report has a question. The folder is free when the command has ended and the run went on or stopped. Stop on the card, for the command or for the task, ends the wait. Two notes of Claude Code do not count as a running command: a waiting message, 10 minutes after the last change of the run, and the watch of a published web page.
- After a work run stops at a connection error, its folder stays reserved for the same task for 10 minutes, so that Continue finds it free. Stop frees it at once, and so does a report that the run wrote.
- The switch: `workFolders` in `.dispatch/options.json`, "Work folder" under Task branches in Setup pipeline. It works only with Task branches on.
- The set-up command: `.dispatch/work-setup.txt`, one command line; a first line `# limit <seconds>` sets its time limit (default 3600).
- The record: `.dispatch/work/1.record`, with the lines `ticket:`, `use:` (`work`, `check`, `merge`, or `start`: the claim while the script prepares the folder), `pid:`, `job:` and `since:`. The script picks a folder and writes its claim under one lock (`.dispatch/work/lock`), so two starts in the same moment never take the same folder.
- The set-up log: `.dispatch/work/1-setup.log`.
- The design holds for more than one folder. More folders permit parallel work runs; each costs disk space and one first build. The section "More than one work folder" says how.

### Plan run

- As today, in the project folder, read-only. The folder is always on the base, so a plan run always reads the base.

### Approve and the work run

- Dispatch takes the work folder and checks out `task/<ticket>` there. A new branch starts from the tip of the base. An existing branch takes the newer commits of the base with a plain `git merge` in the work folder; a conflict is undone and the prompt tells the worker.
- The worker starts with the work folder as its folder. The prompt names the brief, the plan and the report by their full paths in `.dispatch` of the project folder.
- The work run sees only committed work of the base. An uncommitted change of the user in the project folder holds no Approve and no Reply.
- At the end of the run, Dispatch commits what the run left uncommitted in the work folder as `<ticket> WIP`. Every file there is a file of the run, so no time rule is needed. The folder is then free.

### Question, reply, stop, resume, checks

- A reply takes the work folder again, checks out the task branch and resumes the session in the same folder.
- The checks of a task (`check <ticket>`) run in the work folder on the task branch. The full run of all checks runs in the project folder, which is always on the base.

### Merge

1. Dispatch takes the work folder and checks out the tip of the base without a branch (detached). While a work run or a check run of another task has the folder, the merge waits up to a minute, then the card names that task ("the work folder of this project is in use (task <name>)"). That refusal is no try of auto-merge: the card says that auto-merge waits for the work folder, and auto-merge tries again by itself when the folder is free. With "Merge folder" on, these steps run in the merge folder in place of a work folder (see "The merge folder").
2. The merge commit is built as a finished commit, with no index of a folder: the tree of `git merge-tree --write-tree <tip> task/<ticket>`, with `.dispatch` as the tip of the base has it, and a commit with the tip and the branch as parents (as `git merge --no-ff` makes it). The work folder then checks out its files and opens a merge as `git merge --no-ff --no-commit` leaves it: `HEAD` is the tip of the base, `MERGE_HEAD` is the tip of the branch, and the merged files are staged. A conflict outside `.dispatch` makes no commit, and the card lists the files. The project folder is not touched.
3. The picked checks and the gate command run in the work folder on that open merge, as with Work folders off. Before them, Dispatch copies each file that git ignores under `.claude/state` of the folder of the work run into the merge folder when the merge folder has no file of that name (ticket the-merge-gate-finds-the-logs-that-a); when that folder is not known, it takes each other work folder. A failure cancels the open merge. A check or a gate that commits or cancels the open merge stops the merge, and nothing is merged. When the only failed line of the gate is `fresh: FAIL …` (the base moved after the gate of the task) and the project has commands in `.dispatch/check-again.txt`, these commands run one by one on the same open merge, and then the gate runs once more (ticket after-main-changed-a-script-checks-a). Only that second gate run decides. A failed command cancels the merge, and the work run gets the command and its last lines. The commands get the variables of the gate and `DISPATCH_WORK_FOLDER`, the number of the folder; their logs are `.dispatch/merge/<ticket>-101.log` and up. A new file that a command writes reaches the base only when the command also runs `git add` on it. Without the file, the refusal of the gate stands as before.
4. After they pass, `HEAD` of the work folder moves to the merge commit of step 2, and the merge is no longer open. Tracked files that the gate changed follow the decision of ticket `bug-report-from-the-project-rockhoppers`: they are committed on top of the merge commit.
5. The base moves. With the project folder on the base: `git merge --ff-only <commit>` there. Git refuses the step as a whole when a changed file of the user is a file of the merge; the card names the file ("these uncommitted files of the project folder would be overwritten by the merge; commit, stash or undo them, then click Merge again: <paths>"), and the base stays as it was. With the project folder on another branch: `git update-ref` with the old tip as the condition.
6. When the base moved since step 1, Dispatch makes the merge again on the new tip, up to three times. Same code as the gated commit (the files outside `.dispatch` are equal): no new gate, and the commit of the gate files is picked onto the new merge. Different code: the gate runs again, and after a `fresh: FAIL` the check-again commands run again too. The file `.dispatch/merge/<ticket>.gated` remembers the gated merge (the merge commit, the commit of the gate files or `-`, and the tip of the task branch), so a later Merge of the same code, for example after a stopped step 5, runs no new gate either.
7. The branch file gets `merge: done`, the branch goes, and Push after the merge works as today.

A killed merge leaves its rest in the work folder only. The next user of the folder cleans it.

Proved in a scratch repository on 2026-11-21 (git only, no Claude Code): the merge commit was made in the worktree; the main folder had no `MERGE_HEAD` at any time; a gate line in a tracked file stayed in the worktree; a changed file of the merge in the main folder made `git merge --ff-only` exit with 1 and changed nothing; a changed file outside the merge stayed and the step passed.

### Card files

- The worker writes its report and its log into `.dispatch` of the project folder, by the full path.
- The work folder has no `.dispatch` on the disk (sparse checkout) when git tracks the folder.
- A task branch does not change `.dispatch`, so a merge takes the base side of each card file without a conflict. A card file that a worker committed by mistake is dropped at the merge.
- Dispatch commits card files on the base in the project folder, as today. The folder is always on the base, so such a commit cannot land on a task branch.

## Moving a project

Ticket moving-a-project, 2026-11-22. The user turns the switch on per project, also while tasks of the old path wait. Nothing of such a task is lost:

- A task whose run still has the project folder on its branch keeps it there. The task read switches the folder back to the base when the run has ended, as on the old path; a changed file of the task holds the switch, and the card names it.
- While the project folder is on the branch of a task, an answer, Resume, Run checks and Merge of that task are refused with a plain text, because git checks out a branch in one folder only, and a merge would leave the folder on a merged branch.
- An answer to a worker whose session started in the project folder starts a new session in the work folder (user decision 1). Its prompt is the prompt of Approve, a sentence that it takes over the old run with the branch and the report, the user's words, and the sentence of the work folder. A worker of the work folder, or a worker without a folder in the list, is resumed as before.
- An old branch takes the newer commits of the base with `Sync-Base -Before` in place of a plain `git merge` in the work folder: the work folder lets go of the branch, the merge commit takes `.dispatch` of the base (rule 4), and task files that the old branch committed make no conflict.
- A newer report that an old branch holds comes onto the base also with the switch on, so a question or an answer of the old run stands on the card. The merge of the work folder then takes the card files of the base.

## More than one work folder

Tickets up-to-4-work-folders-more-than-one-task and setup-pipeline-shows-the-cost-of-a, 2026-11-22. Rules 1 to 5 hold for each folder.

- The setting: `workFolderCount` in `.dispatch/options.json`, 1 to 4, the box "Work folders" under the switch "Work folder" in Setup pipeline. The folders are `.dispatch/work/1` to `.dispatch/work/4`, each with its own record `<n>.record`. The default is 1, and then every path and text is the one of one folder.
- The pick of a folder for a task: the folder that has `task/<ticket>` checked out (git checks out a branch in one folder only), else the folder whose record names the task, else, for the next part of a chain, the folder of the part before it (its record names that part, or the session of the work run of that part ran there), else the lowest free folder that exists, else the lowest number without a folder; Dispatch makes that folder at that time. A free folder whose record names a task that waits for an answer (an open question, a queued answer or a wait for a merge) comes last, also when it is the folder of the part before, so that answer can go on where its build output is; nothing reserves a folder for a chain, and another task can use it while the part plans or waits for the user; the plan card says before the start when only such folders are free.
- The wait: up to N tasks are in their work run at once. A task beyond N waits, and its card names the tasks that use the folders.
- The folder of an answer (ticket a-waiting-answer-goes-out-in-any-free): when a task stops with a question, its folder becomes free. The answer later goes to the same folder when that folder is free. While another task uses it, the answer goes on in another free folder, by the pick above; Dispatch makes a folder that is not there yet. The answer waits only while other tasks use all folders. A Continue, a Confirm and Resume follow the same rule. A check run still waits for the folder of its task.
- What moves with an answer: the task branch, with the files that were not committed as a WIP commit, and the logs that git ignores in `.claude/state`. The conversation goes on as a copy in the new folder (`claude --bg --resume <id> --fork-session`), and its first message names both folders. The build output and each other file that git ignores stay in the old folder, so the first build in the new folder can take long.
- What a move never does: it takes no folder that another task uses, and it changes nothing in the old folder. While the task branch is still checked out in the used folder, its files can be not committed yet, so the answer waits. The guard refuses an Edit and a Write of the moved run in a folder that belongs to another task (`docs/worker-rules.md`); it does not see a write by a Bash command.
- The real try of 2026-12-22, with Claude Code 2.1.354, the model haiku and a small practice project: a task stopped with a question in its work folder, another task took that folder, and the answer went on in a different folder. The conversation still knew a word from before the move, the branch, the file that was not committed and the ignored log were there, and the folder of the other task did not change. A plain `--resume` did the same; `--fork-session` stays in use because its documentation promises the new folder. Nobody tried a large project.
- The same-file rule (ticket two-tasks-on-the-same-files-run-together): two tasks whose plans name the same file work at the same time, each in its own folder. When the branch of the later task cannot take the newer commits of the base without a conflict, its prompt says so, and its work run merges the base into its branch itself (`git merge --no-ff <base>` in its folder), joins both sides, commits the merge on its task branch and asks the user only when the two sides want different results. The merge step still refuses a merge with conflicts or conflict markers. A task in the shared project folder (no work folders) gets only the note, as before.
- The build folder: a test or build output folder that the project rules share between runs keeps its name in work folder 1 and gets the suffix `-<n>` in work folder `<n>`: the variable `DISPATCH_WORK_FOLDER` holds the number, and a test copy builds into `test-copy-<n>`. Two runs never write into one folder.
- A folder above a lowered number: Dispatch does not remove it. It stays and serves its task until that task ends; Setup pipeline says it is there. A new task does not take it.
- The merge: it takes any free folder, one merge at a time (the merge lock), and runs beside the work runs in other folders.
- The cost: each folder takes about the disk space of folder 1 and one first build. Setup pipeline measures folder 1 each time the window opens, in the background, and shows the size under the number; the line says "Measuring…" until the number arrives, and says so when the folder does not exist yet. A walk over 43 GB (this repository, with its build output) took 5.6 seconds on 2026-11-22.
- The user's decisions of the plan of ticket up-to-4-work-folders-more-than-one-task: (1) a folder becomes free when its task stops with a question, and the answer waits only for that same folder (ticket a-waiting-answer-goes-out-in-any-free replaced this second part: the answer goes to any free folder); (2) two tasks on the same file do not work at the same time (ticket two-tasks-on-the-same-files-run-together replaced this decision: they work at the same time, and the later one joins the changes); (3) the shared build folder gets the number of the work folder; (4) a folder above a lowered number stays and keeps serving its task.

## The merge folder

Ticket a-work-folder-that-only-merges, 2026-12-22. The switch "Merge folder" in Setup pipeline (`mergeFolder` in `.dispatch/options.json`, off at the start, only with "Work folder" on) gives merges a folder of their own. With the switch off, each path and text is the one of the sections above.

- The folder is `.dispatch/work/5`, with `5.record` and `5-setup.log`. The number lies above the work folders 1 to 4, so no work run, answer, check run or plan run takes it.
- A merge does not wait for a work folder: it starts while tasks use every work folder. One merge at a time stays the rule (the merge lock).
- What a running merge holds (ticket new-tasks-and-answers-start-while-a): only its own task. Approved plans and answers of other tasks start while it runs. An answer to the task that merges waits in the queue, and its card names the merge folder. The worker script has the same guard: it refuses a reply, a resume and a check run of that task ("a merge of this project runs (task x); the run starts when it has ended") and keeps the reply, because a commit of that run would miss the merge. After the merge the answer goes out. If the merge ended with a conflict or an old gate while an answer waits, the answer goes first, and Dispatch sends no message of its own. The full run of all checks and the daily archive still wait for every merge.
- Dispatch makes the folder at the first merge, with the set-up command of the side folder. It costs the disk space of one more folder and one first build; the row of the switch shows the measured size of folder 1.
- The task branch: a work folder can still have it checked out, with files that the run did not commit. Before the merge, Dispatch commits these files on the task branch, as before a merge in that folder, and detaches that folder, because git deletes no branch that a worktree has checked out. The merge claims that folder only for this moment and then puts its record back. While another task uses it, the merge waits up to a minute, then the card names the folder and the task.
- A merge folder that cannot be used (a failed set-up command, or a stopped git command that left a change that no commit holds) stops the merge, and the card says what is wrong with the merge folder. The merge does not go to a work folder in its place.
- The user's decisions of 2026-12-22: (1) a running merge holds only its own task (ticket new-tasks-and-answers-start-while-a); (2) Dispatch makes the folder at the first merge; (3) a merge folder that cannot be used stops the merge; (4) the proof is a small practice project.
- The risk: one more folder can build and test at the same time. In a project whose build writes a file outside the project (an engine file), two folders already collided once, and nobody measured three.

## Merging a group

Ticket dispatch-merges-finished-tasks-together, 2026-12-22. Without it, each merge changes main, and each other finished task can need a new test run: up to 45 runs for 10 tasks. A group merges several finished tasks with one test run of the joined code. This is the merge itself (the verb `merge-group` of the worker script and the call `task_merge_group`); the page starts it (ticket dispatch-starts-the-groups-and-the-cards).

- The start: the switch "Merge finished tasks together" and the number "Tasks in one group" stand under "Merge folder" in Setup pipeline. `task_list` gives `groupSize`, and 0 means that no group can run (the switch off, or no command in `group-check.txt`): tasks then merge one at a time, with no line on the card. The poll takes the merge that is next, as for a single merge, so a group starts only with "Auto-merge finished tasks" or in night mode. A click on Merge merges one task.
- The choice (`mergeGroupOf` in `src/workstart.ts`): the task that is next goes first, then each other finished task that can merge now, in the order of the Queue view. Left out: a task that is held, tried or busy, a task for another base branch, and the task with the mark "Do this first", which merges alone.
- From the start of the group each card and the phone page say "Merges together with: <titles>". The Queue view gives each task of the group its own line "Merge folder".
- A result `waiting` is no try, so the poll takes the task again. When all tasks of a group wait and no work folder is the reason, the first one merges alone next. When the call of the group fails (for example a worker script from before Apply), its tasks merge one at a time and each card says why. Without these two rules the poll repeats the same group without an end.
- The bad task keeps the failed test and the names of the others on its card until its new report. Its worker gets the failure one time per pair of base and branch commits.
- A group can run when `mergeGroup` in `.dispatch/options.json` is on (off at the start), "Merge folder" is on, and `.dispatch/group-check.txt` names at least one command. It has 2 to `mergeGroupSize` tasks (10 at the start, and 10 at most). Without one of these, tasks merge one at a time.
- `.dispatch/group-check.txt` has the form of `check-again.txt`: one command per line, with an optional first line `# limit <seconds>` (4 hours each at the start). These commands take the place of the gate. They run in the merge folder on the finished last commit, with no open merge, and get `DISPATCH_TICKETS` (the ids in the tested code, parted by a space), `DISPATCH_BASE` (the commit of main before the merge) and `DISPATCH_WORK_FOLDER` (5). They make no commit: a command that moves HEAD stops the whole group. The file is a judge path and stands in the Rules window.
- With "Pick the checks after the work run" on, the picked checks of the tasks run before the list, each different command one time.
- The steps: Dispatch builds one merge commit per task with `git merge-tree`, each on top of the one before, in the order of the queue. It tests the last commit one time. When the test passes, main moves one time. The files that the test wrote go into one more commit on top.
- When the test fails, Dispatch tests the first half, then the second half on top of what passed, until it knows the bad task. The good tasks then merge together. Main gets only a last commit whose code passed. The same code outside `.dispatch` is never tested two times. A bad third task of four costs 4 runs.
- The bad task gets "the group check failed ..." with the last lines of the log and the names of the tasks that were tested with it. Of tasks that fail only together, the later one in the queue is the bad one.
- A task that conflicts with an earlier task of the group leaves the group. When it still conflicts with the new main, it gets the conflict refusal of a single merge. Else the earlier task did not merge, and this one waits for its next merge.
- A task that a single merge would refuse leaves the group with the same text. A task whose work folder is in use waits.
- When main moved during the test, Dispatch builds the commits again on the new main. It tests again only when files outside `.dispatch` changed, and it stops after three moves.
- While a group runs, `merge/group` names its tasks, and no answer, resume or check run of them starts. The age of the merge lock counts from the last command of the group. After a kill, main did not move, and each task of the group shows the reason.
- The logs are `merge/<first task>-201.log` and up, one per command; the bad task has a copy, `merge/<task>-301.log`. The results are in `merge/group-results.json`. With "Push after the merge", main is pushed one time after the group.
- The user's decisions of 2026-12-22: (1) off at the start, the user turns it on per project; (2) 10 tasks at most; (3) a task marked "Do this first" merges alone before the group; (4) the test of the joined code has its own list; (5) the good tasks go into main together, when the bad one is known.

## What goes away

When every project uses work folders (the last task below):

- Worker script: the checkout in `Enter-TaskBranch`, `Set-CardFilesAside`, `Put-CardFiles`, `Align-Tasks`, the `.dispatch` tree steps of `Sync-Base`, `Task-Leftovers`, `Own-Changes`, `Merge-Branch` (the merge in the project folder, with its side choice for card files), the marker `merge\open`, and the refusals of moving-a-project for a project folder on a task branch.
- Rust: `return_to_base`, `switch_lock`, `set_card_changes_aside`, `put_card_changes_back`, `report_from_branch`, `checkout_wrote_report`, `cancel_left_merge`, `repair_conflicts`, `untrack_tasks_at`.
- Page: the queue for "the checkout is on the branch of another task". Its place takes one wait: the work folder is in use.

## What stays

- The two runs, the plan, Approve, the questions, the report and its header.
- The branch `task/<ticket>`, the branch file, the gate command, the picked checks, auto-merge in the order of the done reports, Push after the merge, the detection of a merge outside Dispatch.
- One work run per project at a time, while the project has one work folder; with N work folders, up to N.
- A project with Task branches off works as today.

## Open points to prove first

Proved on 2026-11-21 by ticket `work-folders-prove-a-work-run-and-a` (Claude Code 2.1.319, git 2.53.0, Windows 11). The script `.dispatch/proof/work-folders-prove-a-work-run-and-a/proof.ps1` builds a scratch project at `src-tauri/target/compact-prompt-proof/proj`, starts real haiku background sessions with the options of `work-flags.txt` in the work folders `.dispatch/work/1` and `/2`, and makes the merges. Its result lines are in `result.txt` next to the script; the names in "Evidence" are the names of these lines. The script and its results stay on this computer, because this repository ignores `.dispatch/`.

1. A real Claude Code background session that starts in a worktree: the trust question, the worker list (`claude agents --json --all`, `--cwd`), the folder of its transcript, a resume in the same folder.
- Answer: It works. The session starts with no trust question, because the work folder is inside a trusted project folder; Claude Code writes no trust record of its own for it. `claude agents --json --all` lists it with `cwd` = the work folder, and `--cwd <project>` lists it too. The transcript folder is named after the work folder; Dispatch finds the file by its session id, as today. A finished session keeps its process (state `done`, status `idle`), so a resume starts a copy with a new job id and a new session id in the same folder; the worker script must take the id after `backgrounded ·`, because the note before it names the original. The living process holds the folder: `git worktree remove` fails while it lives, but checkouts, merges and commits in the folder work.
- Evidence: `case A trust`, `case A worker list`, `agents --cwd` (17 of 813 sessions, the work folder session in them), `case A transcript` (folder `D--dev-projects-dispatch-src-tauri-target-compact-prompt-proof-proj--dispatch-work-1`), `resume` (claude printed "session … is already running in the background, so this started a copy as …"), `resume in the same folder` (commit `t-1-second` on `task/t-1`), `work folder removal while a finished session lives` (exit 255, "Permission denied"); the merges ran in `.dispatch/work/1` while these processes lived.
2. The settings of the session: `.claude/settings.json` and `.claude/settings.local.json` of the project folder (allow rules, `worktree.bgIsolation`), also in a project where git ignores `.claude/`.
- Answer: A session reads `.claude/` of its start folder, the work folder, not of the project folder. Where git tracks `.claude/`, the work folder has a copy and the rules of the project hold. Where git ignores `.claude/`, the work folder has no rules; the normal case on this computer, because the global git ignore file ignores `**/.claude/settings.local.json`. A second `--settings <project>/.claude/settings.local.json` gives the rules back. The session stayed in the work folder in both cases, also with no `worktree.bgIsolation` in the work folder or in the user settings.
- Evidence: `case A rules of the project` (the deny rule refused `echo deny-probe`), `case B without help` (`echo deny-probe` ran), `case B rules by a second --settings` (refused again), `global ignore` (`C:\Users\dani/.config/git/ignore` line 3), the `cwd` of `case B worker entry`.
3. The write of the report into `.dispatch` of the project folder from a session in the work folder (the permission rule and the path form).
- Answer: It works with the full path, for example `D:\…\proj\.dispatch\t-1.md`. The rule form is `Edit(//d/<project path>/.dispatch/**)`. With `--permission-mode auto` of the work run, the write passed also without that rule; the rule is needed only in a mode that asks or refuses, such as `dontAsk`.
- Evidence: `case A report into the project .dispatch` (ALLOWED with the rule), `case B calls` (report write ALLOWED with no rule of the project), the four header lines in the report file of each case.
4. The place of the folder: inside `.dispatch` or next to the project folder. Path length on Windows, tools that scan the project folder, the trust rule of Claude Code.
- Answer: `.dispatch/work/1` works and is the place. It adds 17 characters to each path; the longest tracked path of this repository becomes 86 characters, far below 260. A project that tracks `.dispatch` needs the line `work/` in `.dispatch/.gitignore`, else `git status` of the project lists the folder. Trust comes from the project folder. The page joins the worker to the project by its folder prefix, but the backend (`Project::find`, `git rev-parse --show-toplevel`) gives the work folder as the root, so Dispatch must map a work folder to its project. The place next to the project folder was not tried (user decision 2 of the plan).
- Evidence: `path length in the work folder`, `this repository` (longest tracked path), `work folder ignore line` (`?? .dispatch/work/` without the line), `case A trust`, `case A joins the project by folder prefix`, `work folder roots`.
5. Sparse checkout in a worktree with `.dispatch` tracked.
- Answer: It works with `git sparse-checkout set --no-cone '/*' '!/.dispatch/'` in the work folder. The work folder has no `.dispatch` on the disk, `git status` there is clean, and a card commit on the base merges into the task branch without a conflict. The project folder keeps its full `.dispatch`.
- Evidence: `sparse checkout`, `sparse checkout and a card commit`, `case A report into the project .dispatch` (the project `.dispatch` is still there).
6. Files that git does not track: what a work folder needs (set-up command, local settings, Git LFS files).
- Answer: A new work folder has no ignored file: no dependencies, no local settings, no `.claude/settings.local.json` (see point 2). The set-up command makes the first ones; the local settings of Claude Code go in by `--settings`. Git LFS files arrive with their real content, because the LFS store is shared through the common `.git`.
- Evidence: `ignored files in a new work folder`, `Git LFS file in the work folder` (200 bytes, not the pointer), `this repository` (`node_modules` 86 MB in 820 files, made by `npm ci`).
7. Disk space and the first build of a large project (Unreal). The gate scripts of Starminer and Rockhoppers in another folder.
- Answer: Not run here, because no large project is in this checkout. This repository shows the size: a work folder builds `src-tauri/target/debug` (22.7 GB) and `release` (3.3 GB) once again, so it needs about as much free space as the project folder has build output. The scratch gate ran in the work folder with `DISPATCH_TICKET` and `DISPATCH_CHECKS`, its line was committed on top of the merge commit and reached the base. Trap: a shell of Claude Code has `NoDefaultCurrentDirectoryInExePath=1`, so `cmd /c gate.cmd` does not find a gate in the current folder; call it as `.\gate.cmd` or by its full path.
- Evidence: `this repository` (debug and release lines), `merge and gate in the work folder`, `base moved` (GATE.txt holds "gate t-1 passed checks [none]"), the first run of the script ("'gate.cmd' is not recognized").
8. The mode Use hosts and a second computer.
- Answer: A work folder belongs to one computer. A clone has no work folder, and the `.git` file of a work folder holds an absolute path, so the folder cannot move to another computer. By reasoning, not by a run: each computer that runs work runs makes its own work folder, and the record of the folder names that computer. The mode Use hosts was not run.
- Evidence: `second computer` (the clone lists 1 worktree), `work folder .git file` (`gitdir: D:/…/proj/.git/worktrees/1`).

The merge steps 1 to 5 ran again with real work runs: `project folder` (MERGE_HEAD seen 0 times during the merge), `base moved`, `failed gate` (nothing outside the work folder changed), `blocked fast-forward` (exit 1, HEAD and file unchanged), `change outside the merge` (passed, change kept) and `base on another branch` (`update-ref` with a wrong old tip refused, with the right one passed).

Still untried:

- Unreal or another large build in a work folder, and the time of its first build.
- The gate scripts of Starminer and Rockhoppers in a work folder.
- The mode Use hosts, and a second computer at run time.
- The place next to the project folder.
- Tools that scan the project folder (file watchers, search tools, editors) with a work folder inside it.
- Whether a second `--settings` replaces or adds to the first; the proof showed only that the rules of the second hold.
- The Merge button and auto-merge of the running app with the switch on, also while another task has the work folder; the tests call the same backend command.
- A project folder or a work folder that Claude Code does not trust.

## Tasks that follow

1. **Proof.** A scratch project, one real work run and one gated merge in a work folder; the answers to the open points in this file. No change of the app.
2. **Work run in the work folder** (ticket work-run-in-the-work-folder, 2026-11-21). A project switch (only with Task branches on, off by default): the folder with its set-up command and its record; Approve, reply, stop, resume and the checks there; the report by its full path; the card names the wait for the folder. With the switch off, every text and step is the one of today.
3. **Merge in the work folder** (ticket merge-in-the-work-folder, 2026-11-22). The merge commit, the checks and the gate there; the one-step move of the base; "same code, no new gate"; the cleaning of a left merge; auto-merge and Push after the merge.
4. **Moving a project** (ticket moving-a-project, 2026-11-22). A task that waits on a branch of the old path (with card files on the branch) merges and answers with the switch on; Setup pipeline, the Help and the README say what the switch does.
5. **Removing the old path.** Only on the user's word, after this project, Starminer and Rockhoppers ran with the switch on. The user turns the switch on per project in Setup pipeline.
