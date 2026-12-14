# Mac watch fix: message for the Windows session

Mac test result for the watch (notify 9 / FSEvents): the cause is found, a fix is on branch mac-watch-fix (commit e959c03, 3 files). Please review it, check it on Windows, and report back. Do not merge or push; the user decides. This file is on the branch too and can be dropped before the merge.

## What was wrong (measured on an Apple Silicon Mac, macOS 27.2.1)
1. GitHub's `ulimit -n 256` runs in bash, which lowers the HARD limit too. Then raise_open_files cannot raise anything. zsh and the Finder lower only the soft limit, and there all 16 watch tests passed even before the fix.
2. The crash is a bug in notify 9.0.0. FSEvents opens every folder above a watched folder, so one watched folder costs (path parts + 2) open files: 7 at depth 4, 13 at depth 10, 17 at depth 14. This was measured with a small C program that uses only FSEvents. notify budgets a fixed soft/12 per folder, which is too little for deep paths. When the files run out, FSEventStreamCreate returns NULL, closes fd 0 and has ALREADY called the context release callback. notify's NULL branch in FsEventWatcher::run then calls release_context again, which is a double free (SIGSEGV/SIGBUS). The crash report backtrace confirms it: watch_new → update_paths → FsEventWatcher::run → release_context.
   Even at 10240 files it fails at 800 folders of depth 10, below notify's budget of 853.
3. The GitHub failures follow from this: each failing test passes alone. Together they exhaust the files, so projects get refused ("does not settle" after 30 s) and then the process crashes.

## The fix (branch mac-watch-fix)
- src-tauri/src/core/watch.rs: new short_of_files(watcher, ops), called inside with_watcher in watch_new, setup_built and claude_start before update_paths. On macOS it adds up the cost of the new folders (canonical path components + 2) on top of max(open fds from /dev/fd, cost of the folders already watched). If that plus a spare of min(soft/4, 1024) is more than the soft limit, the project is refused with "macOS lets Dispatch open N files at a time, and the watch needs more", using the normal not-watched fallback. On every system except macOS it is a stub that returns None, so Windows behaviour should be unchanged.
- src-tauri/tests/watch_limit.rs (new, #![cfg(target_os = "macos")]): sets the hard limit to 256 in-process and opens 12 projects. It asserts the first project is watched, the last is refused with the reason, fd 0 stays open, and changes still show. It crashed (SIGBUS) on the old code and passes now.
- .github/workflows/mac-tests.yml: `ulimit -S -n 256` (soft only, like the Finder) and `cargo test --test watch --test watch_limit`. release.yml is not touched.

## Proof on the Mac
- `ulimit -n 256 && DISPATCH_WATCH_LOG=1 cargo test --test watch -- --nocapture --test-threads=1`, 3 runs in a row: "test result: ok. 16 passed; 0 failed" each time (22.3–22.8 s).
- Without ulimit: 16 passed. The new workflow command in bash: 16 passed plus watch_limit 1 passed. `cargo test --lib watch`: 29 passed.
- With the hard limit locked at 256 (the old workflow): 12 of 16 fail with the refusal reason, but there is no crash. That is expected, because there is room for only about 21 deep folders.

## Please do on Windows
1. git fetch, then look at the commit: git show origin/mac-watch-fix (no branch switch is needed for the review).
2. Check that Windows behaviour is unchanged. The Mac could not run `cargo check --target x86_64-pc-windows-msvc` because the target is not installed there. Run `cargo test --test watch` and `cargo test --lib watch` on Windows against the branch's code, in a test copy or a worktree per your rules, and report the result lines.
3. Say whether you agree with the spare of a quarter of the limit (at most 1024) and with the cost formula, or what you would change.
4. Note for later, not this task: notify's double free should be reported upstream (FSEventStreamCreate releases the context before it returns NULL). The user decides about that report.

## Not tried on the Mac
An Intel Mac, Dispatch started from the Finder, a project on a network folder or iCloud Drive, sleep/wake, a real app near 10240 files with hundreds of watched folders, and the GitHub run of the new workflow (it runs after a push to main).
