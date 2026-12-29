# Worker rules: which ones a machine checks

Written 2026-12-08 for ticket enforce-the-worker-rules-that-a-machine.

## The problem and the result

The section Background workers of `CLAUDE.md` gave each worker rule as text only. A worker that knew a rule could still break it: push, merge into the base, switch the branch or stage every file. Now the run settings of each worker refuse the commands of the rules that a machine can check, with the reason of the rule.

## How the guard works

- At each start of a run, the worker script writes the settings of that run: `.dispatch/run-settings/<ticket-id>.json` for the work run and `.dispatch/run-settings/<ticket-id>.plan.json` for the plan run. Git ignores the folder, because the hooks name paths of this computer. The shared `.dispatch/worker-settings.json` stays as it is.
- The run settings add the variable `DISPATCH_WORKER` (the ticket id) and `PreToolUse` hooks after the hooks of the user. Each hook runs `worker.ps1 guard <ticket-id>` with the tool call as JSON on stdin.
- The `if` rule of each hook limits it to the calls that it checks: `Bash(git *)`, `Bash(claude *)`, an Edit or a Write of the tickets file, and the lines of `worker-deny.txt`. Each other call starts no PowerShell.
- A refused call gets the decision `deny` with the reason. Claude Code shows the reason to the worker as `PreToolUse:Bash hook error: Dispatch refused this call: ...`. A hook decision wins over an allow rule, also over an allow rule of the user's own settings.
- A refusal is no permission stop: the worker goes on without the command and writes no `needs: permission`. The section Background workers says so.
- The guard lets a call pass when it cannot read it (an error writes one line to stderr). It is a check against mistakes, not a wall against a worker that hides a command.
- A guarded `git` or `claude` call of a worker waits about one second for the guard on Windows (measured 0.9 to 1.2 s; 0.3 s of it is the start of PowerShell).

## The rules

The rules of the section Background workers that say "never", "only", "no" or "always", and how each one is checked. The column "In the section" gives the words of the section that hold the rule since ticket shorter-prose-for-the-enforced-worker: the rules that the guard enforces stand in one bullet of the section, the "refused list". Since ticket shorten-or-remove-the-worker-rules-that that bullet names only three examples, because each refusal gives its own reason. The "start text" is the prompt of the work run, which the worker script writes.

| Rule (who) | Kind | How | In the section |
|---|---|---|---|
| Never `git push` (work run) | checkable | guard hook: refuses each `git push` | refused list: "for example `git push`" |
| Never merges (work run); only the merge of the base into the task branch is allowed, after a conflict and when a check says that the branch is behind the base | checkable | guard hook: refuses `git merge` and `git pull` unless HEAD of the folder (`-C`, else the folder of the session) is on a `task/` branch; `--abort`, `--continue` and `--quit` always pass | — (the refusal reason tells the worker) |
| Switches no branch (work run) | checkable | guard hook: refuses `git switch`, and `git checkout` without `--` | refused list: "a branch switch" |
| Never `git add -A`, `git add .` (work run) | checkable | guard hook: refuses `-A`, `--all`, `-u`, `--update`, `--no-ignore-removal`, a short option group with `A` or `u`, and the paths `.`, `./`, `:/`, `*` (also `git stage`) | refused list: "`git add -A`"; start text: "never run git add -A, git add . or git commit -a" |
| Never `git commit -a` (work run) | checkable | guard hook: refuses `-a`, `--all`, and a short option group with `a` before a letter that takes a value (`-am` is refused, `-ma` is the message "a") | start text: "never run git add -A, git add . or git commit -a" |
| Leaves every other change as it is (work run) | judgment (whose change it is); the commands that throw away all changes are checkable | guard hook: refuses `git stash` (except `list` and `show`), `git reset --hard`, `git clean` (except a dry run), and `git restore` or `git checkout --` of the whole tree (except `git restore --staged`) | start text: "leave every other change in the checkout as it is"; the refusal reason tells the worker the rest |
| Workers do not edit `.dispatch/tickets.jsonl` | checkable for Edit and Write; judgment for a Bash redirect | guard hook on Edit and Write of that path (one hook for each tool) | new-tickets bullet: "never into `.dispatch/tickets.jsonl`"; the refusal reason tells the worker |
| A run that goes on after an answer edits no file in the work folder of another task (ticket a-waiting-answer-goes-out-in-any-free) | checkable for Edit and Write; judgment for a Bash write | guard hook on Edit and Write below each other `.dispatch/work/<n>`, only for a reply or a resume in a project with 2 or more work folders: refuses while the record of that folder names another task | — (the first message after a move and the refusal reason tell the worker) |
| A worker starts no session | checkable | `plan`, `approve`, `reply`, `resume` and `stop` of the worker script refuse a caller with `DISPATCH_WORKER`; the guard hook refuses `claude --bg`, `--resume`, `-r`, `--continue` and `-c` | — (the refusal reason tells the worker) |
| A chat never runs approve; only the Merge button merges. The exception is a chat with sudo (see "Sudo in a chat") | checkable | the verbs `approve` and `merge` of the worker script refuse a caller with `CLAUDECODE` and without the switch of sudo; the deny rules of older versions are gone | "Only the Approve click of the user in Dispatch starts a work run, or night mode"; the same line names the switch Fully autonomous, which also takes the first option of a `HOLD:` decision; Task branches line: "The user merges the branch in Dispatch." |
| No question tool; no message to a chat | checkable, existed before | `--disallowedTools AskUserQuestion,SendMessage` (unchanged) | — (the worker does not have these tools) |
| The plan run changes nothing outside `.dispatch/plans/` | checkable, existed before | permission mode `dontAsk` and the Edit allow rule; the guard hooks now also run in the plan run, so an allow rule of the user (for example `Bash(git push origin main)`) no longer lets a plan run push | first bullet: "writes only its plan `.dispatch/plans/<ticket-id>.md`" |
| One commit, with the ticket id in the message | judgment | a message can come from a file or from the merge | work-run bullet: "one local commit on the current branch, with the ticket id in the message" |
| Commits only the files that it changed, each by name | judgment past the add rules | a folder name or a glob is not refused | start text: "Commit only the files that this run changed, each by name in git add and git commit" |
| Follows the plan; a deviation goes into the report | judgment | — | work-run bullet: "The work run follows the plan."; start text: "A deviation goes into the report, not into the code." |
| Report header and sections; the chosen checks run | the facts of the report (state, needs, changed files, questions, tasks to wait for) are checkable; the sections and the checks are checked by Dispatch after the run (existed before) | the verb `facts` of the worker script checks the facts that the worker hands over, refuses a wrong value with the reason, and writes `.dispatch/<ticket-id>.facts`; without a valid file for the report as it is now, Dispatch reads the text of the report | report bullet: the four lines and the sections; facts bullet: "the work run gives its facts to `.dispatch/worker.ps1 facts <ticket-id>`"; checks line: "The work run runs each check of the section Checks chosen" |
| A rule of the project | checkable | a line of `.dispatch/worker-deny.txt` (see below) | — (the refusal reason tells the worker) |

## The rules of a project: worker-deny.txt

A project adds its own refused calls in `.dispatch/worker-deny.txt`, one per line:

```
# the rules of this project
Bash(npm publish *) | the user publishes the package
Edit(secrets/**) | the secrets stay as they are
WebFetch | no web pages in a worker
```

- A line is a permission rule of Claude Code, then ` | ` and the reason that the worker reads. Without a reason the worker reads "the project forbids this call".
- `#` starts a note. An empty line is skipped.
- Each line becomes its own hook with the rule as its `if` rule. An `Edit(...)` line also covers the Write tool, as a permission rule does.
- For a `Bash(...)` line the guard checks the command again: Claude Code runs the hook also for a command that it cannot split (with `$(...)`, backticks or `$VAR`), and only a match is refused. `*` stands for any text, and a rule that ends in ` *` also matches the command without that end.
- A line that is no permission rule gets no hook; the script writes a warning when it writes the run settings.
- The file changes nothing until the next start of a run, because the run settings are written at the start.

## What the section left out

Ticket shorter-prose-for-the-enforced-worker made the section Background workers half as long. Every worker reads it at each start. The section keeps what a session must do. This is the story that it lost: what Dispatch does and shows by itself. It is grouped by the bullet of the section.

- Where a worker works: a worker works in the main checkout (`worktree.bgIsolation` is `none`). With Work folder on, a plan run works in the main checkout and a work run in a work folder.
- The plan run: `worker.ps1 plan <ticket-id>` starts it on the options of `.dispatch/plan-flags.txt`, with the model and the effort of `.dispatch/<ticket-id>.models` when that file has them. It has no Edit tool, no Agent tool and no prompt, and its Write tool can write only into `.dispatch/plans/`.
- The sections of a plan: the task card shows the Summary. The Decisions window shows the TL;DR under the Goal. Dispatch shows each option of a decision as a button. The task card shows the advice of Work run at Approve, and the user can change it. The task card shows the Parts before Approve. Approve opens one Backlog ticket per part, linked to the ticket of the plan. When a part is done, Dispatch moves the next one to New.
- Approve and night mode: Dispatch runs `worker.ps1 approve <ticket-id>`. The work run starts as a new session on the options of `.dispatch/work-flags.txt`, with the model and the effort of the ticket, and with the brief, the plan and the user's decisions as its input. Night mode is a switch per project. An uncommitted change in a file of the task, or a part whose parent ticket has no ticked night box also keep a plan waiting for the click. The script refuses to start when an uncommitted change outside `.dispatch/` touches a file of the task (a path of Files to change, or a file that its task branch changed), when the worker still runs, or when the task was stopped. Other uncommitted changes stay where they are and hold no task. Dispatch commits the task files on the branch `dispatch/tasks`; git ignores `.dispatch/` on the other branches. A Read first range of a file below `.dispatch/` that moved to the archive comes from `.dispatch/archive/tasks/<task>/` plus its old path; a live file wins.
- Approve from a chat: a chat that the user told to approve a plan runs `worker.ps1 queue-approval <ticket-id> <answers file>`. The verb calls `dispatch-host --queue-approval`, which checks each answer against the options of the plan, writes the section User decisions (it says that a chat took the decisions), the checks that the plan recommends and the marker `.dispatch/<ticket-id>.approved` with the word `chat`. It starts no run: the window of Dispatch takes the marker into its queue, as it does for an approval from the phone, and starts the work run when the project is free. A choice that the plan has no steps for is refused: only Dispatch sends a plan back to its plan run. The verb `approve` stays refused for a chat without sudo. The verb finds the host program in `DISPATCH_HOST_PROGRAM`, then in the installed place, then on `PATH`.
- The list of checks: the task card shows the checks as checkboxes, with the recommended ones ticked, and the user changes them before Approve. Dispatch writes the choice at the end of the plan as the section Checks chosen and into `.dispatch/<ticket-id>.checks` (the name, a tab and the command of each check). A done report whose work run has no command with that text counts as working, and its ticket stays open.
- Pick the checks after the work run: a check of the list can have `| covers: <what the check tests>` for the picker. When the report says done, Dispatch reads the change of the task and picks the checks with an agent, with one reason per check. A check marked always is always picked. A check whose command the work run ran with exit code 0 is not picked. A changed file that `.dispatch/checks-all.txt` names picks every check. The task card shows the picks with their reasons as checkboxes. The ticked checks run with `worker.ps1 check <ticket-id>` in the checkout, or at the merge with Task branches. The results are in `.dispatch/<ticket-id>.checked`. A failed check keeps the ticket open until the user takes the task as done.
- Checks at the gate: the gate command reads the chosen checks from the file that `DISPATCH_CHECKS` names. The report check does not look for them.
- Judge paths: Dispatch keeps a plan that names a judge path waiting for the click, also without a `HOLD:` decision. With the switch Fully autonomous on, Dispatch starts such a plan by itself, and it also merges the task branch without the click. With that switch off, a task branch that changed a judge path merges only with the Merge click, also in night mode and with Auto-merge finished tasks. The task card names the file. When the gate refuses that merge only because the base moved (`fresh`), the click still holds for the next report, while the changes of the task to the judge files are the same as at the click.
- Start plans without decisions: such a plan starts with the recommended checks. It stays readable in the task card.
- The report: Dispatch reads the commands of the work run from the transcripts and shows each one under the report, with its exit code and its last lines. A done report whose work run ran no command counts as working, and its ticket stays open.
- Questions: Dispatch shows each option as a button and sends it back word for word. Dispatch shows a wait for a merge on the task card. In a project without task branches, a named task counts as merged when its report says done and its run ended. A wait for the task itself, a loop of waits, or a wait for a task that failed, was stopped or does not exist goes back to the user.
- Check result: the task card shows the result with a box for changes and a Confirm button. The first option comes back as `Answer to question N: <first option>`. The task card has a row that opens the confirmed result. With Confirm check results automatically on, Dispatch confirms a result that still comes with a question with its first option, without a click.
- Task branches: the plan verb writes the base branch (the current branch) into `.dispatch/<ticket-id>.branch`. Approve makes the branch and checks it out in the main checkout. When a run forgot its WIP commit, Dispatch commits the changed task files that are not newer than the report as `<ticket-id> WIP (Dispatch: files of the work run)`. At each start of a run (Approve and each reply), Dispatch merges the newer commits of the base into the branch. When a file outside `.dispatch` changed on both sides, the branch stays as it is. When the report is written, Dispatch switches the checkout back to the base and commits the task files there. Uncommitted changes outside the task files go along with each switch. A change in a file of the task, or in a file that the branch holds in another version, holds the switch, and the task card names the file. The Merge button merges with `--no-ff` into the base after the gate command of `.dispatch/merge-gate.txt` passed on the merged code. The tracked files that the gate command changed go into their own commit, `<ticket-id>: files that the merge gate wrote`. Night mode merges a task with a done report by itself when the project has a gate command.
- Work folder: Approve, a reply, a resume and the Run checks button check out the task branch in the work folder and run there. One task uses a work folder at a time, and another task waits until a folder is free. Dispatch never switches the project folder. A change that a run left uncommitted in a work folder is committed on its branch as `<ticket-id> WIP (Dispatch: files of the work run)` before the folder is used again. An uncommitted change of the user in the project folder holds no Approve and no reply. The Merge button and auto-merge build the merge commit in a free work folder, run the picked checks and the gate command there, and move the base in one step (`git merge --ff-only` in the project folder, or `git update-ref` when the project folder is on another branch). A change of the user in a file of the merge stops that step and changes nothing. The project folder never has an open merge. Merges run one at a time, and a merge waits up to a minute for a free work folder. With more than one folder, a reply, a resume and Run checks go into the folder where the session of the task runs. A folder above the number stays and serves the task whose session runs there. Tasks whose plans name the same file work at the same time. With one folder, a conflict with the base leaves the branch as it is, and the prompt says so.
- Push after the merge: the push is never with force. A refused or failed push leaves the base merged on this computer, and the task card says so. A chat pushes nothing after a merge.
- Auto-merge finished tasks: one merge runs at a time. A refused merge merges nothing and waits in the task card with the Merge button. A chat and the workers never merge.
- Measure before the plan: the script runs each command with cmd.exe (sh on macOS) in the project folder, one measuring at a time per project. It prints the last 40 lines of the output and ends with the exit code of the command. Git ignores the measure folder.
- A question or a ticket with only images: Dispatch writes its brief too. The task card and the alerts tell the user when a plan is ready, when a worker has a question, and when a task is done or failed.

## Sudo in a chat

A message that the user types and that starts with `sudo` frees that chat from the rules for a plain chat (ticket a-message-that-starts-with-sudo-frees-a). The code is in `src-tauri/src/core/sudo.rs`.

What it frees:

- The chat runs `worker.ps1 approve <ticket-id> <answers file>`. The answers file is the one of `queue-approval`. The work run starts at once, with the checks that the plan recommends. A choice without steps goes back to the plan run, as in Dispatch.
- The chat runs `worker.ps1 merge <ticket-id>`, which does what the Merge button does. It can push after a merge. `merge-group` stays refused.
- The chat writes a brief, and runs `plan`, `reply`, `stop` and `resume` without a further word of the user.
- The chat runs `worker.ps1 ticket <ticket-id> <file>`. The file holds one JSON object:
  - `{"do": "edit", "title": "…", "summary": "…", "kind": "…", "level": "…", "fields": {"why": "…"}}`, with only the keys that change;
  - `{"do": "move", "column": "Scheduled", "note": "…"}`, with Backlog, Scheduled, Done or Canceled;
  - `{"do": "delete"}`.
- The calls of the board make the change, under the lock of the tickets file. A ticket whose task runs is refused, as on the board. The chat never opens `tickets.jsonl` with an edit tool, because such a write takes no lock. A move into Scheduled lets Dispatch start the plan.

What it does not lift: the permission prompts and the auto mode of Claude Code, the Working rules, and the rules and the guard of the workers.

How long it stays: until the chat is closed, cleared or opened again. A compaction keeps it. A clear and a fork give a new session id, so the new chat has no switch. A resume removes the switch.

Who can switch it on:

- The window of Dispatch sees the keys of the user. When an Enter sends a line that starts with `sudo`, it writes the mark `.dispatch/run-settings/sudo/<terminal id>.typed`. The mark holds the time and not the words.
- Claude Code then runs the hook `dispatch-host --sudo-hook` (`UserPromptSubmit`). The hook uses the mark once and writes the switch `<session id>.on` in the same folder. It takes no mark that is older than one hour.
- A text of Dispatch, of another chat or of a timer has no mark, so it frees nothing. The terminal then says that sudo is not on.
- A worker (`DISPATCH_WORKER`) is never free: the hook, the script and `dispatch-host` each refuse it first.
- `dispatch-host --approve`, `--merge` and `--ticket` look at the switch again, so a chat cannot go past the script.

Known gaps:

- A chat can write files of the project and can clear its own variables. A chat that wants to break the rule can therefore write the switch file itself. The rule stops a mistake, not an attack.
- A mark whose message never reaches Claude (a line that the user deleted in the queue) stays up to one hour. The next text in that terminal that starts with `sudo` then uses it, also a text of Dispatch.
- The window sees the keys and not the text box of Claude Code. A line that the user fetches with the arrow key, or a line after a leftover character in the box, gives no mark. The user types the line again.
- A message from the phone or from a terminal outside Dispatch does not count (user decision 1).

## Which rules still change a result

Ticket measure-which-worker-rules-still-change. The test `measure_worker_rules` (`src-tauri/src/core/claude/rule_measure.rs`) runs real `claude -p` sessions on four small tasks in a scratch project: once with all rules, once without the whole section, and once without each group. Fixed code checks each run and writes `.dispatch/proof/shorten-or-remove-the-worker-rules-that/` by itself: `runs.jsonl` with one line per run, `table.md` with the table, and the files of each run. The 96 runs with the longer rules are in `.dispatch/proof/measure-which-worker-rules-still-change/`, with their table in `result.md`. Git ignores both folders.

`RULES_MEASURE=<mode> cargo test --manifest-path src-tauri/Cargo.toml --lib measure_worker_rules -- --ignored --nocapture`

- `dry` shows the groups, their characters and the planned runs, and starts no session.
- `pilot` runs all rules once per task and multiplies the tokens. `run` makes every open run: it costs tokens. A new start skips the runs in `runs.jsonl`.
- `table` writes `table.md` again from `runs.jsonl`.
- `again` runs all rules only, 24 times, and compares them with the runs with the longer rules. It costs tokens, writes `result.md` and fails when the shorter rules are worse. Its limit is in the code: one bad run more than the old rate gives, and no run that fails a check for a shortened rule.

The groups are in `GROUPS` of that file: each rule line of the section is in exactly one, and a unit test fails for a new line without a group. Besides the section, the brief (all but its title and the user's words) is a group. The help text of the worker script was one until it went away. Who starts a run, approval, the archive path and the tickets of a chat are not measured.

The user's answers of 2026-12-24 (ticket shorten-or-remove-the-worker-rules-that): the lines on the work run, the refused commands and a long command got shorter; the help text of the worker script and the fixed sentences of the brief went away; every other group stays. The section fell from 9,069 to 8,447 characters, and the head of the script from 9,713 to 87. The mode `again` of 2026-12-25 gave 12 of 12 good plan runs (before: 5 of 6) and 12 of 12 good work runs (before: 6 of 6).

The limits of the measurement:

- Each line of the table stands on 6 runs, and each line of `again` on 12. Six good runs of six still permit a failure rate of up to 39 % (95 % limit), so only a large difference shows.
- The prompt of a run repeats some rules: commit by name, no status loop, the facts of the report. "Without the group" then means "only in the prompt".
- The user's own `CLAUDE.md` loads in each run and repeats a few rules too.
- A `claude -p` session gets no notification of a background command. The rule on long commands therefore has weak evidence.
- The check `facts` also fails when the options in the text of the report differ from the facts file. Dispatch then uses the facts file, so such a failure alone does no harm. A remark below the last option is no difference since 2026-12-25; the table of 2026-12-24 still counts it as one.
- A worker without a rule searches for the form in `.dispatch/worker.ps1`. In the runs of 2026-12-24 the help text of that script and the section could therefore stand in for each other, and no run left out both.
- The tasks are small. A rule for a case that no task has (a merge conflict, a missing permission, a wait for another task) shows no difference and can still matter.

## Known gaps

- A command inside another program is not seen: `bash -c "git push"`, `powershell -Command "git push"`, `cmd /c`, `xargs git add`, `find -exec`, a git alias, and a script file that runs git.
- A command inside `"$(...)"` within double quotes is one word for the guard and is not checked. A command in `$(...)` without quotes is checked.
- A Bash write into the work folder of another task is not refused.
- A Bash redirect into the tickets file (`echo x >> .dispatch/tickets.jsonl`) is not refused.
- `--git-dir` and `--work-tree` do not move the folder whose branch the merge rule reads; only `-C` does.
- `claude -p` (one answer, no session in the background) passes.
- The commit of a folder or a glob (`git commit src`, `git commit -- .`) passes: which files are the worker's own is a judgment.
