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

The rules of the section Background workers that say "never", "only", "no" or "always", and how each one is checked.

| Rule (who) | Kind | How |
|---|---|---|
| Never `git push` (work run) | checkable | guard hook: refuses each `git push` |
| Never merges (work run); the one merge of the base into the task branch after a conflict is allowed | checkable | guard hook: refuses `git merge` and `git pull` unless HEAD of the folder (`-C`, else the folder of the session) is on a `task/` branch; `--abort`, `--continue` and `--quit` always pass |
| Switches no branch (work run) | checkable | guard hook: refuses `git switch`, and `git checkout` without `--` |
| Never `git add -A`, `git add .` (work run) | checkable | guard hook: refuses `-A`, `--all`, `-u`, `--update`, `--no-ignore-removal`, a short option group with `A` or `u`, and the paths `.`, `./`, `:/`, `*` (also `git stage`) |
| Never `git commit -a` (work run) | checkable | guard hook: refuses `-a`, `--all`, and a short option group with `a` before a letter that takes a value (`-am` is refused, `-ma` is the message "a") |
| Leaves every other change as it is (work run) | judgment (whose change it is); the commands that throw away all changes are checkable | guard hook: refuses `git stash` (except `list` and `show`), `git reset --hard`, `git clean` (except a dry run), and `git restore` or `git checkout --` of the whole tree (except `git restore --staged`) |
| Workers do not edit `.dispatch/tickets.jsonl` | checkable for Edit and Write; judgment for a Bash redirect | guard hook on Edit and Write of that path (one hook for each tool) |
| A worker starts no session | checkable | `plan`, `approve`, `reply`, `resume` and `stop` of the worker script refuse a caller with `DISPATCH_WORKER`; the guard hook refuses `claude --bg`, `--resume`, `-r`, `--continue` and `-c` |
| Triage never runs approve; only the Merge button merges | checkable, existed before | deny rules of the local settings; the verb `merge` refuses a caller with `CLAUDECODE` (unchanged) |
| No question tool; no message to a chat | checkable, existed before | `--disallowedTools AskUserQuestion,SendMessage` (unchanged) |
| The plan run changes nothing outside `.dispatch/plans/` | checkable, existed before | permission mode `dontAsk` and the Edit allow rule; the guard hooks now also run in the plan run, so an allow rule of the user (for example `Bash(git push origin main)`) no longer lets a plan run push |
| One commit, with the ticket id in the message | judgment | a message can come from a file or from the merge |
| Commits only the files that it changed, each by name | judgment past the add rules | a folder name or a glob is not refused |
| Follows the plan; a deviation goes into the report | judgment | — |
| Report header and sections; the chosen checks run | checked by Dispatch after the run (existed before) | — |
| A rule of the project | checkable | a line of `.dispatch/worker-deny.txt` (see below) |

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

## Known gaps

- A command inside another program is not seen: `bash -c "git push"`, `powershell -Command "git push"`, `cmd /c`, `xargs git add`, `find -exec`, a git alias, and a script file that runs git.
- A command inside `"$(...)"` within double quotes is one word for the guard and is not checked. A command in `$(...)` without quotes is checked.
- A Bash redirect into the tickets file (`echo x >> .dispatch/tickets.jsonl`) is not refused.
- `--git-dir` and `--work-tree` do not move the folder whose branch the merge rule reads; only `-C` does.
- `claude -p` (one answer, no session in the background) passes.
- The commit of a folder or a glob (`git commit src`, `git commit -- .`) passes: which files are the worker's own is a judgment.
