//! Each call of Claude Code by Dispatch, in one place (ticket one-module-owns-every-call-of-claude).
//!
//! Dispatch depends on commands, flags and file forms of Claude Code that can change with an
//! update. This module owns them, so that one search finds each dependence:
//!
//! - `cli`: each start of the `claude` program by the backend. No code outside this module makes
//!   that process; the test `only_this_module_starts_claude` holds it.
//! - `COMMANDS` and `FLAGS`: the one list of the commands and flags of Claude Code that Dispatch
//!   uses, with where Dispatch uses each and what it needs from it. Each flag of `cli` stands in the
//!   list; the test `the_list_names_each_flag_of_the_calls` holds it.
//! - The block `#region Claude Code calls` of the worker script (`pipeline::WORKER_SCRIPT`, ticket
//!   one-block-of-worker-ps1-owns-every-call): each start of `claude` by the script, the read of the
//!   job file and the start arguments of a run. The test `the_worker_script_calls_claude_only_in_its_block`
//!   holds it, and checks each flag of the block against `FLAGS`.
//!
//! The later parts of the ticket bring the rest here: the flags of the plan and work option files,
//! the lines that start Claude Code in a terminal, and the reads of the session files, job files and
//! transcripts.

pub(crate) mod cli;

/// The commands of Claude Code that Dispatch uses: the word, then where Dispatch uses it and what
/// it needs from it.
pub const COMMANDS: &[(&str, &str)] = &[
    ("agents", "cli::agents, with --json and --all: the list of the background sessions, also the ended ones, as JSON (the Workers list, the work run guard, the cleanup of archived tasks). Claude-Agents of the worker script block, the same. The window also types `claude agents --cwd` for the agent view."),
    ("stop", "cli::stop: ends one background session (End button of the old sessions). Claude-Stop of the worker script block: the verb stop."),
    ("rm", "cli::remove: takes one ended session out of the list of Claude Code (archived tasks)."),
    ("logs", "cli::logs: the output of one background session; Dispatch reads its tail for a permission prompt."),
    ("auth status", "cli::AUTH_STATUS: JSON with the login state and the email (the bar). Ends with code 1 when nobody is signed in, and still writes the JSON."),
    ("attach", "The terminal line that opens a running worker, and the refusal texts of the worker script."),
    ("update", "The line that the window gives the user to update Claude Code."),
    ("/context", "cli::context, in print mode: the context table of a session, as the result text of the JSON reply."),
    ("/usage", "cli::usage_args, in print mode: the weekly usage lines, as the result text of the JSON reply (the bar)."),
];

/// The flags of Claude Code that Dispatch uses: the flag, then each place that uses it and what it
/// needs from it.
pub const FLAGS: &[(&str, &str)] = &[
    ("-p", "cli::context, cli::print, cli::usage_args: print mode, one answer and then the end of the process."),
    ("--version", "cli::VERSION: the version of Claude Code (the bar); a missing program ends with an error code."),
    ("--json", "cli::agents, Claude-Agents of the worker script block: the list of the sessions as JSON."),
    ("--all", "cli::agents, Claude-Agents of the worker script block: the list also holds the ended sessions."),
    ("--resume", "cli::context: the session to read. Claude-Args of the worker script block resumes a run with it; a worker may not use it."),
    ("--fork-session", "cli::context: the read of /context does not change the session of the user."),
    ("--no-session-persistence", "cli::context, cli::print, cli::usage_args: no saved chat for the call."),
    ("--strict-mcp-config", "cli::context, cli::print, cli::usage_args: no MCP server starts for the call."),
    ("--output-format", "cli::context, cli::print, cli::usage_args: with json, one JSON reply with the result text and the turn count."),
    ("--settings", "cli::context, cli::print, cli::usage_args: a settings file that turns the hooks off."),
    ("--model", "cli::context, cli::print (the Rules popup, the commit message), cli::usage_args (haiku); the option files and the terminal lines."),
    ("--effort", "cli::print (the Rules popup, the pick of the checks); the option files and the terminal lines."),
    ("--tools", "cli::print: an empty value, so no tool runs. The option files: the tools of a plan run and a work run."),
    ("--bg", "Claude-Args of the worker script block: starts a run as a background session and prints its job id. A worker may not use it."),
    ("--name", "Claude-Args of the worker script block: the name of the run in the list of the sessions; Dispatch finds the run of a ticket by it."),
    ("--permission-mode", "Option files: the permission mode of a plan run and a work run."),
    ("--allowedTools", "Option files: the allowed tool rules of a plan run."),
    ("--disallowedTools", "Option files: the refused tools of a plan run and a work run."),
    ("--autocompact", "Option files: the context size at which a work run compacts. Run-Claude of the worker script block starts claude without CLAUDE_CODE_AUTO_COMPACT_WINDOW when the flag is there."),
    ("--append-system-prompt-file", "Terminal lines: the triage role file of a terminal."),
    ("--cwd", "Terminal lines: the folder of the agent view (claude agents --cwd)."),
    ("--continue", "Refused in a worker: a worker starts and resumes no session."),
    ("-r", "Refused in a worker: the short form of --resume."),
    ("-c", "Refused in a worker: the short form of --continue."),
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// The words of a source text that look like a flag of Claude Code: each word that starts with
    /// `--`, and `-p`.
    fn flag_words(text: &str) -> Vec<String> {
        let mut words: Vec<String> = text
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
            .filter(|word| (word.len() > 2 && word.starts_with("--") && !word.starts_with("---")) || *word == "-p")
            .map(str::to_string)
            .collect();
        words.sort();
        words.dedup();
        words
    }

    #[test]
    fn the_list_names_each_flag_of_the_calls() {
        let words = flag_words(include_str!("cli.rs"));
        assert!(words.contains(&"--json".to_string()) && words.contains(&"-p".to_string()), "the search finds no flag: {words:?}");
        let missing: Vec<&String> = words.iter().filter(|word| !FLAGS.iter().any(|(flag, _)| flag == word)).collect();
        assert!(missing.is_empty(), "cli.rs uses flags that FLAGS lacks: {missing:?}");
        for (word, use_) in FLAGS.iter().chain(COMMANDS) {
            assert!(!word.is_empty() && !use_.is_empty(), "an empty entry in the list: {word:?}");
        }
    }

    /// Each `.rs` file below `dir`, also in sub folders.
    fn rust_files(dir: &Path, files: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                rust_files(&path, files);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                files.push(path);
            }
        }
    }

    #[test]
    fn only_this_module_starts_claude() {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let own = src.join("core").join("claude");
        let mut files = Vec::new();
        rust_files(&src, &mut files);
        assert!(files.len() > 10, "the search finds no source files below {}", src.display());
        let patterns = ["claude_command", "Command::new(\"claude", "\"/C\", \"claude\""];
        let mut found = Vec::new();
        for file in files.iter().filter(|file| !file.starts_with(&own)) {
            let text = std::fs::read_to_string(file).unwrap();
            for (number, line) in text.lines().enumerate() {
                if patterns.iter().any(|pattern| line.contains(pattern)) {
                    found.push(format!("{}:{}: {}", file.display(), number + 1, line.trim()));
                }
            }
        }
        assert!(found.is_empty(), "code outside core/claude starts claude:\n{}", found.join("\n"));
    }

    #[test]
    fn the_worker_script_calls_claude_only_in_its_block() {
        let script = crate::core::pipeline::WORKER_SCRIPT;
        let lines: Vec<&str> = script.lines().collect();
        let marks = |mark: &str| lines.iter().enumerate().filter(|(_, line)| line.trim() == mark).map(|(number, _)| number).collect::<Vec<usize>>();
        let (begins, ends) = (marks("#region Claude Code calls"), marks("#endregion Claude Code calls"));
        assert!(begins.len() == 1 && ends.len() == 1, "the worker script needs each mark of the block once: begin at {begins:?}, end at {ends:?}");
        let (begin, end) = (begins[0], ends[0]);
        assert!(begin < end, "the mark #region Claude Code calls stands after its #endregion");
        let patterns = ["& claude", "'jobs'", "state.json"];
        let outside: Vec<String> = lines
            .iter()
            .enumerate()
            .filter(|(number, line)| (*number < begin || *number > end) && patterns.iter().any(|pattern| line.contains(pattern)))
            .map(|(number, line)| format!("script line {}: {}", number + 1, line.trim()))
            .collect();
        assert!(outside.is_empty(), "the worker script calls claude or reads the job file outside its block #region Claude Code calls:\n{}", outside.join("\n"));
        let block = lines[begin..=end].join("\n");
        let calls = block.matches("& claude").count();
        assert!(calls >= 3, "the block holds {calls} calls `& claude`, fewer than 3: the search finds not every call");
        assert!(block.contains("'jobs'"), "the block holds no read of the job file ('jobs')");
        let words = flag_words(&block);
        assert!(words.contains(&"--bg".to_string()) && words.contains(&"--resume".to_string()), "the search finds no flag in the block: {words:?}");
        let missing: Vec<&String> = words.iter().filter(|word| !FLAGS.iter().any(|(flag, _)| flag == word)).collect();
        assert!(missing.is_empty(), "the block of the worker script uses flags that FLAGS lacks: {missing:?}");
    }
}
