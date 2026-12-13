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
//! - `flags`: the flags of the plan and work option files and the model and effort options of a
//!   session (`session_flags`), ticket the-option-files-and-the-terminal-start.
//! - `terminal`: the lines that start Claude Code in a terminal of the backend (`start_line`).
//! - The window file `src/claude.ts`: the lines that the window types into a terminal and the
//!   update line of the bar.
//!
//! Each flag of `flags`, `terminal` and `src/claude.ts` stands in `FLAGS`. No code line outside
//! these places passes a flag of `FLAGS` as a literal; the test `no_flag_literal_outside_the_module`
//! holds it.
//!
//! The reads of the files of Claude Code stand here too (ticket the-files-of-claude-code-are-read-only):
//!
//! - `files`: the folders `.claude`, `.claude/projects` and `.claude/jobs` of a home folder, the
//!   folder name of a project in `projects`, and the list of the chat transcripts of a project.
//! - `session`: the session files `.claude/sessions/<pid>.json` and the transcript read of the side
//!   panel.
//! - `flow`: the transcripts `<session id>.jsonl`, the agent files `subagents/agent-<id>.jsonl` and
//!   their `.meta.json`, with the caches of the reads.
//! - `chats`: the chat list and chat view, and the worker list from the job files
//!   `.claude/jobs/<id>/state.json` and `timeline.jsonl`, the transcripts and the reports of Dispatch.
//!
//! No code line outside this module names one of these folders or files; the test
//! `the_files_of_claude_code_are_named_only_in_the_module` holds it.

pub mod chats;
pub(crate) mod cli;
pub(crate) mod files;
pub(crate) mod flags;
pub mod flow;
pub(crate) mod session;
pub(crate) mod terminal;

/// The commands of Claude Code that Dispatch uses: the word, then where Dispatch uses it and what
/// it needs from it.
pub const COMMANDS: &[(&str, &str)] = &[
    ("agents", "cli::agents, with --json and --all: the list of the background sessions, also the ended ones, as JSON (the Workers list, the work run guard, the cleanup of archived tasks). Claude-Agents of the worker script block, the same. terminal::start_line and agentViewLine of src/claude.ts: the agent view of a terminal, with --cwd."),
    ("stop", "cli::stop: ends one background session (End button of the old sessions). Claude-Stop of the worker script block: the verb stop."),
    ("rm", "cli::remove: takes one ended session out of the list of Claude Code (archived tasks)."),
    ("logs", "cli::logs: the output of one background session; Dispatch reads its tail for a permission prompt."),
    ("auth status", "cli::AUTH_STATUS: JSON with the login state and the email (the bar). Ends with code 1 when nobody is signed in, and still writes the JSON."),
    ("attach", "terminal::start_line: the terminal line that opens a running worker; the window gives the attach id to it (src/claude.ts names no attach line). The refusal texts of the worker script."),
    ("update", "CLAUDE_UPDATE_COMMAND of src/claude.ts: the line that the window gives the user to update Claude Code."),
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
    ("--resume", "cli::context: the session to read. Claude-Args of the worker script block resumes a run with it; a worker may not use it. The terminal lines: terminal::start_line and triageLine of src/claude.ts continue a chat with it."),
    ("--fork-session", "cli::context: the read of /context does not change the session of the user."),
    ("--no-session-persistence", "cli::context, cli::print, cli::usage_args: no saved chat for the call."),
    ("--strict-mcp-config", "cli::context, cli::print, cli::usage_args: no MCP server starts for the call."),
    ("--output-format", "cli::context, cli::print, cli::usage_args: with json, one JSON reply with the result text and the turn count."),
    ("--settings", "cli::context, cli::print, cli::usage_args: a settings file that turns the hooks off. flags::SETTINGS: the option files name the settings file of the workers."),
    ("--model", "cli::context, cli::print (the Rules popup, the commit message), cli::usage_args (haiku). flags::MODEL and flags::session_flags: the option files, the Rules popup and the terminal lines of terminal::start_line. choiceFlags of src/claude.ts: the terminal lines of the window."),
    ("--effort", "cli::print (the Rules popup, the pick of the checks). flags::EFFORT and flags::session_flags: the option files and the terminal lines of terminal::start_line. choiceFlags of src/claude.ts: the terminal lines of the window."),
    ("--tools", "cli::print: an empty value, so no tool runs. flags::TOOLS: the tools of a plan run and a work run in the option files."),
    ("--bg", "Claude-Args of the worker script block: starts a run as a background session and prints its job id. A worker may not use it."),
    ("--name", "Claude-Args of the worker script block: the name of the run in the list of the sessions; Dispatch finds the run of a ticket by it. The terminal lines: terminal::start_line and triageLine of src/claude.ts name a new triage chat Triage."),
    ("--permission-mode", "flags::PERMISSION_MODE, option files: the permission mode of a plan run and a work run."),
    ("--allowedTools", "flags::ALLOWED_TOOLS, option files: the allowed tool rules of a plan run."),
    ("--disallowedTools", "flags::DISALLOWED_TOOLS, option files: the refused tools of a plan run and a work run."),
    ("--autocompact", "flags::AUTOCOMPACT, option files: the context size at which a work run compacts. Run-Claude of the worker script block starts claude without CLAUDE_CODE_AUTO_COMPACT_WINDOW when the flag is there."),
    ("--append-system-prompt-file", "Terminal lines: terminal::start_line and triageLine of src/claude.ts give the triage role file to a terminal."),
    ("--cwd", "Terminal lines: terminal::start_line and agentViewLine of src/claude.ts, the folder of the agent view (claude agents --cwd)."),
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

    /// The window file of the module: the lines that the window types into a terminal.
    fn window_file() -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src").join("claude.ts");
        std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()))
    }

    #[test]
    fn the_list_names_each_flag_of_the_calls() {
        let words = flag_words(include_str!("cli.rs"));
        assert!(words.contains(&"--json".to_string()) && words.contains(&"-p".to_string()), "the search finds no flag: {words:?}");
        let window = window_file();
        let files = [("cli.rs", include_str!("cli.rs")), ("flags.rs", include_str!("flags.rs")), ("terminal.rs", include_str!("terminal.rs")), ("src/claude.ts", window.as_str())];
        for (name, text) in files {
            let words = flag_words(text);
            assert!(words.contains(&"--model".to_string()) || name == "cli.rs", "the search finds no flag in {name}: {words:?}");
            let missing: Vec<&String> = words.iter().filter(|word| !FLAGS.iter().any(|(flag, _)| flag == word)).collect();
            assert!(missing.is_empty(), "{name} uses flags that FLAGS lacks: {missing:?}");
        }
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

    /// The rule that a code line breaks when it names a file or folder of Claude Code, or `None`.
    /// Rule 1: a folder name as a literal. Rule 2: a path text into a folder. Rule 3: a name in a
    /// transcript or job folder. Rule 4: a transcript file, unless the line names a `.jsonl` file of
    /// Dispatch.
    fn claude_file_rule(line: &str) -> Option<u8> {
        let folders = ["projects", "sessions", "jobs"];
        if folders.iter().any(|folder| line.contains(&format!("\"{folder}\""))) {
            return Some(1);
        }
        if folders.iter().any(|folder| line.contains(&format!(".claude/{folder}")) || line.contains(&format!(".claude\\\\{folder}"))) {
            return Some(2);
        }
        if ["\"subagents\"", "\"agent-", "timeline.jsonl", "meta.json"].iter().any(|name| line.contains(name)) {
            return Some(3);
        }
        let own = ["tickets.jsonl", "archive/tickets/", "usage-history.jsonl", "months_dir("];
        if line.contains("jsonl") && !own.iter().any(|name| line.contains(name)) {
            return Some(4);
        }
        None
    }

    #[test]
    fn the_files_of_claude_code_are_named_only_in_the_module() {
        // The search finds the fail case: these lines name a file of Claude Code; the others do not.
        let hit = |line: &str| code_lines(line, true).iter().find_map(|(_, line)| claude_file_rule(line));
        assert_eq!(hit(r#"let dir = home.join(".claude").join("projects");"#), Some(1));
        assert_eq!(hit(r#"let jobs = format!("{home}/.claude/jobs/{id}");"#), Some(2));
        assert_eq!(hit(r#"let agents = folder.join(session).join("subagents");"#), Some(3));
        assert_eq!(hit(r#"let path = dir.join(format!("{session_id}.jsonl"));"#), Some(4));
        assert_eq!(hit(r#"if path.extension().is_none_or(|ext| ext != "jsonl") {"#), Some(4));
        assert_eq!(hit(r#"let tickets = root.join(".dispatch").join("tickets.jsonl");"#), None);
        assert_eq!(hit(r#"let file = months_dir(&root).join(format!("{month}.jsonl"));"#), None);
        assert_eq!(hit(r#"// home.join(".claude").join("projects") holds the transcripts."#), None);
        // The source files outside the module.
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let own = src.join("core").join("claude");
        let mut files = Vec::new();
        rust_files(&src, &mut files);
        assert!(files.len() > 10, "the search finds no source files below {}", src.display());
        let mut found = Vec::new();
        for file in files.iter().filter(|file| !file.starts_with(&own)) {
            let text = std::fs::read_to_string(file).unwrap();
            for (number, line) in code_lines(&text, true) {
                if let Some(rule) = claude_file_rule(line) {
                    found.push(format!("{}:{number}: rule {rule}: {}", file.display(), line.trim()));
                }
            }
        }
        assert!(found.is_empty(), "code outside core/claude names a file or folder of Claude Code:\n{}", found.join("\n"));
    }

    /// Words of `FLAGS` that git, the shell and yarn also use. A literal that is only one of these
    /// words is no hit (decision 1 of the plan of ticket the-option-files-and-the-terminal-start):
    /// the backend passes them to other programs in five files.
    const SHARED_WORDS: [&str; 5] = ["-p", "-r", "-c", "--all", "--cwd"];

    /// True when `flag` stands at byte `at` of `text` as a whole word: no letter, digit or `-` follows.
    fn whole_word_at(text: &str, at: usize, flag: &str) -> bool {
        text[at..].starts_with(flag) && !text[at + flag.len()..].chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '-')
    }

    /// The flags of `FLAGS` that a code line passes as a literal. (a) Rust only: the literal is the
    /// flag alone. (b) A quote, one space, the flag. (c) A literal that starts with `claude ` and holds
    /// the flag later. A Rust literal opens with a double quote; a window literal also with a single
    /// quote or a backtick.
    fn flag_literals(text: &str, rust: bool) -> Vec<String> {
        let quotes: &[char] = if rust { &['"'] } else { &['"', '\'', '`'] };
        let mut hits = Vec::new();
        for (flag, _) in FLAGS {
            let alone = rust && !SHARED_WORDS.contains(flag) && text.contains(&format!("\"{flag}\""));
            let in_literal = quotes.iter().any(|quote| {
                let open = format!("{quote} {flag}");
                let after_quote = text.match_indices(&open).any(|(at, _)| whole_word_at(text, at + 2, flag));
                let after_claude = text.match_indices(&format!("{quote}claude ")).any(|(at, _)| {
                    let body = &text[at + 1..];
                    let body = body.find(*quote).map_or(body, |end| &body[..end]);
                    body.match_indices(&format!(" {flag}")).any(|(at, _)| whole_word_at(body, at + 1, flag))
                });
                after_quote || after_claude
            });
            if alone || in_literal {
                hits.push(flag.to_string());
            }
        }
        hits
    }

    /// The code lines of a source file with their numbers from 1. A Rust file loses its comment
    /// lines, the worker script (its own test checks it) and the tests module at its end; a window
    /// file loses its comment lines.
    fn code_lines(text: &str, rust: bool) -> Vec<(usize, &str)> {
        let mut lines = Vec::new();
        let mut in_script = false;
        for (number, line) in text.lines().enumerate() {
            let trimmed = line.trim();
            if rust && trimmed.ends_with("mod tests {") {
                break;
            }
            if rust && trimmed.starts_with("pub(crate) const WORKER_SCRIPT") {
                in_script = true;
            }
            if in_script {
                in_script = trimmed != "\"##;";
                continue;
            }
            let comment = trimmed.starts_with("//") || (!rust && (trimmed.starts_with("/*") || trimmed.starts_with('*')));
            if !comment {
                lines.push((number + 1, line));
            }
        }
        lines
    }

    /// Each `.ts` file below `dir`, also in sub folders.
    fn window_files(dir: &Path, files: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                window_files(&path, files);
            } else if path.extension().is_some_and(|extension| extension == "ts") {
                files.push(path);
            }
        }
    }

    #[test]
    fn no_flag_literal_outside_the_module() {
        // The search finds the fail case: these lines pass a flag; the others do not.
        let hit = |line: &str, rust: bool| code_lines(line, rust).iter().flat_map(|(_, line)| flag_literals(line, rust)).collect::<Vec<String>>();
        assert_eq!(hit(r#"cmd.args(["--model", m]);"#, true), ["--model"]);
        assert_eq!(hit(r#"let name = " --name Triage";"#, true), ["--name"]);
        assert_eq!(hit(r#"format!("claude --resume {id}")"#, true), ["--resume"]);
        assert_eq!(hit("const line = `claude agents --cwd ${folder}`;", false), ["--cwd"]);
        assert!(hit(r#"git(root, &["log", "--all", "-p"]);"#, true).is_empty());
        assert!(hit(r#"// cmd.args(["--model", m]);"#, true).is_empty());
        assert!(hit(r#"  * `claude --resume ${id}` continues the chat."#, false).is_empty());
        assert!(hit(r#""Bash(claude agents --json --all)".to_string(),"#, true).is_empty());
        assert!(hit(r#"root.style.setProperty("--bg", color);"#, false).is_empty());
        // The source files outside the module.
        let backend = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let window = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("src");
        let (own, own_window) = (backend.join("core").join("claude"), window.join("claude.ts"));
        let mut files = Vec::new();
        rust_files(&backend, &mut files);
        let rust_count = files.len();
        window_files(&window, &mut files);
        assert!(rust_count > 10 && files.len() > rust_count + 10, "the search finds no source files below {} and {}", backend.display(), window.display());
        let mut found = Vec::new();
        for (index, file) in files.iter().enumerate().filter(|(_, file)| !file.starts_with(&own) && **file != own_window) {
            let rust = index < rust_count;
            let text = std::fs::read_to_string(file).unwrap();
            for (number, line) in code_lines(&text, rust) {
                let flags = flag_literals(line, rust);
                if !flags.is_empty() {
                    found.push(format!("{}:{number}: {}: {}", file.display(), flags.join(" "), line.trim()));
                }
            }
        }
        assert!(found.is_empty(), "code outside core/claude and src/claude.ts passes a flag of FLAGS as a literal:\n{}", found.join("\n"));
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
