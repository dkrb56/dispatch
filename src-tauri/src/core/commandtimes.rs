//! How long the background commands of the workers took (ticket
//! the-task-card-shows-when-a-long-test-can): the file `.dispatch/work/command-times.json` of a
//! project, and the key by which a command finds its earlier runs. The folder `work` stays on this
//! computer: another one has other times.

use std::fs;
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::core::claude::session::is_jobs_folder;

/// The name of the file in the folder `work` of a project.
pub(crate) const TIMES_FILE: &str = "command-times.json";
/// A shorter command gives no time, and a card shows a command only from this age on.
pub(crate) const LONG_COMMAND_MS: u64 = 60_000;
/// The file keeps the newest runs.
const KEPT_TIMES: usize = 200;

/// One ended run of a background command.
#[derive(Serialize, Deserialize, Debug, Default, PartialEq, Clone)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct CommandTime {
    /// The id of the background task in Claude Code: one record per run, also when the app and a
    /// host both saw its end.
    pub(crate) task: String,
    /// `command_key` of the command.
    pub(crate) key: String,
    /// The running time in milliseconds.
    pub(crate) ms: u64,
    /// The end, in milliseconds since the Unix epoch.
    pub(crate) end: u64,
    /// It ended with an error, or something killed it: Claude Code does not tell them apart.
    pub(crate) failed: bool,
    /// The user stopped it in Dispatch: its time never counts.
    pub(crate) stopped: bool,
}

/// The kept times. A missing or damaged file counts as empty.
pub(crate) fn read_times(path: &Path) -> Vec<CommandTime> {
    fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

/// The time of the last run with this key: the newest that ended well, else the newest that ended
/// with an error. A run that the user stopped never counts.
pub(crate) fn last_time(times: &[CommandTime], key: &str) -> Option<u64> {
    let newest = |failed: bool| times.iter().filter(|time| !time.stopped && time.failed == failed && time.key == key).max_by_key(|time| time.end);
    if key.is_empty() {
        return None;
    }
    newest(false).or_else(|| newest(true)).map(|time| time.ms)
}

/// Adds a run and drops the oldest above `KEPT_TIMES`. False when its task has a record already or
/// when it was too short; the note of a stop has no time and always counts.
fn add_time(times: &mut Vec<CommandTime>, new: CommandTime) -> bool {
    if times.iter().any(|time| time.task == new.task) || (!new.stopped && new.ms < LONG_COMMAND_MS) {
        return false;
    }
    times.push(new);
    times.sort_by_key(|time| time.end);
    times.drain(..times.len().saturating_sub(KEPT_TIMES));
    true
}

/// Writes a run into the file, only when it is new.
pub(crate) fn record_time(path: &Path, new: CommandTime) -> Result<(), String> {
    static WRITES: Mutex<()> = Mutex::new(());
    let _one = WRITES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut times = read_times(path);
    if !add_time(&mut times, new) {
        return Ok(());
    }
    crate::core::pipeline::write_file(path, &format!("{}\n", serde_json::to_string(&times).map_err(crate::core::err)?))
}

/// Commands beside the real work: notes, folders, output and waits.
const HELPERS: [&str; 55] = [
    ":", ".", "[", "[[", "]]", "awk", "basename", "break", "cat", "cd", "clear", "continue", "cp", "cut", "cygpath", "date", "dirname", "echo", "egrep", "exit", "export", "false", "fgrep",
    "grep", "head", "local", "ls", "mkdir", "mv", "popd", "printf", "pushd", "pwd", "read", "return", "rg", "rm", "sed", "seq", "set", "shift", "sleep", "sort", "source", "tail", "tee", "test",
    "touch", "tr", "trap", "true", "uniq", "unset", "wait", "wc",
];
/// What a wait loop asks. Outside a loop these are commands as each other.
const PROBES: [&str; 8] = ["curl", "gh", "kill", "nc", "netstat", "ps", "tasklist", "wget"];
/// Programs that take a script from a here-document. Such a script edits a note or a file.
const SCRIPT_READERS: [&str; 9] = ["bash", "node", "perl", "powershell", "py", "python", "python3", "ruby", "sh"];
/// Words before a command that change nothing about it.
const PREFIXES: [&str; 14] = ["!", "{", "}", "builtin", "command", "elif", "else", "env", "exec", "fi", "if", "nohup", "then", "time"];

/// A command without its redirections; `here`: a here-document is its input.
#[derive(Default)]
struct Simple {
    words: Vec<String>,
    here: bool,
}

/// A loop while its commands are read. `from`: the number of commands kept before it.
struct Loop {
    from: usize,
    body: bool,
    sleeps: bool,
    /// The body has a command that is no helper and no probe.
    works: bool,
    /// The condition has a command that is no helper.
    asks: bool,
}

/// The key under which a command finds its earlier runs: its programs with their arguments, in
/// order. Notes, folders, output files, assignments and wait loops do not matter. The whole text
/// when nothing else is left.
pub(crate) fn command_key(command: &str) -> String {
    let mut kept: Vec<String> = Vec::new();
    let mut loops: Vec<Loop> = Vec::new();
    for Simple { words, here } in simple_commands(command) {
        let mut words = &words[..];
        while let Some(first) = words.first() {
            match first.as_str() {
                "while" | "until" | "for" => loops.push(Loop { from: kept.len(), body: false, sleeps: false, works: false, asks: false }),
                "do" => {
                    if let Some(top) = loops.last_mut() {
                        top.body = true;
                    }
                }
                "done" => {
                    if let Some(ended) = loops.pop() {
                        if !ended.works && (ended.sleeps || !ended.asks) {
                            kept.truncate(ended.from);
                        } else if let Some(outer) = loops.last_mut() {
                            (outer.works, outer.asks) = (outer.works || outer.body, outer.asks || !outer.body);
                        }
                    }
                }
                word if PREFIXES.contains(&word) || is_assignment(word) => {}
                _ => break,
            }
            words = &words[1..];
            // The list of a `for` loop is a setting of its commands.
            if first == "for" {
                kept.push(format!("for {}", joined(words)));
                words = &[];
            }
        }
        let Some(first) = words.first() else { continue };
        let program = program_name(first);
        if program == "sleep" {
            if let Some(top) = loops.last_mut() {
                top.sleeps = true;
            }
        }
        if first.starts_with('-') || HELPERS.contains(&program.as_str()) || (here && SCRIPT_READERS.contains(&program.as_str())) {
            continue;
        }
        if let Some(top) = loops.last_mut() {
            if !top.body {
                top.asks = true;
            } else if !PROBES.contains(&program.as_str()) {
                top.works = true;
            }
        }
        kept.push(joined(words));
    }
    if kept.is_empty() {
        return without_folders(&command.replace('\\', "/").split_whitespace().collect::<Vec<_>>().join(" "));
    }
    kept.join("\n")
}

/// `/usr/bin/Cat.exe` as `cat`.
fn program_name(word: &str) -> String {
    let name = word.rsplit('/').next().unwrap_or_default().to_ascii_lowercase();
    name.strip_suffix(".exe").map(str::to_string).unwrap_or(name)
}

fn is_assignment(word: &str) -> bool {
    word.split_once('=').is_some_and(|(name, _)| {
        let name = name.strip_suffix('+').unwrap_or(name);
        name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    })
}

/// The words as one line; a word with a space keeps quotes, so `a "b c"` is not `a b c`.
fn joined(words: &[String]) -> String {
    let word = |word: &String| {
        let text = without_folders(&word.split_whitespace().collect::<Vec<_>>().join(" "));
        if text.is_empty() || text.contains(' ') { format!("\"{text}\"") } else { text }
    };
    words.iter().map(word).collect::<Vec<_>>().join(" ")
}

/// The commands of a shell text in order: split at each operator and line end, with no comments, no
/// redirections and no text of here-documents. Each backslash of a path is a slash.
fn simple_commands(text: &str) -> Vec<Simple> {
    let chars: Vec<char> = text.replace("\r\n", "\n").chars().collect();
    let at = |i: usize| chars.get(i).copied().unwrap_or('\0');
    let mut found: Vec<Simple> = vec![Simple::default()];
    // The end words of the here-documents that start after this line.
    let mut documents: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        match at(i) {
            '\n' => {
                i += 1;
                for end in documents.drain(..) {
                    while i < chars.len() {
                        let line: String = chars[i..].iter().take_while(|c| **c != '\n').collect();
                        i += line.chars().count() + 1;
                        if line.trim() == end {
                            break;
                        }
                    }
                }
                found.push(Simple::default());
            }
            c if c.is_whitespace() => i += 1,
            '\\' if at(i + 1) == '\n' => i += 2,
            '#' => {
                while i < chars.len() && at(i) != '\n' {
                    i += 1;
                }
            }
            '<' | '>' if at(i + 1) == '(' => i += 1,
            c if matches!(c, '<' | '>') || (c == '&' && at(i + 1) == '>') => {
                let from = i;
                while matches!(at(i), '<' | '>' | '&' | '|') {
                    i += 1;
                }
                let document = chars[from..i] == ['<', '<'];
                if document && at(i) == '-' {
                    i += 1;
                }
                while matches!(at(i), ' ' | '\t') {
                    i += 1;
                }
                let (target, end) = read_word(&chars, i);
                i = end;
                if document {
                    documents.push(target);
                    if let Some(command) = found.last_mut() {
                        command.here = true;
                    }
                }
            }
            ';' | '|' | '&' | '(' | ')' => {
                i += 1;
                found.push(Simple::default());
            }
            _ => {
                let (word, end) = read_word(&chars, i);
                // `2>file`: the number belongs to the redirection.
                let stream = matches!(at(end), '<' | '>') && chars[i..end].iter().all(char::is_ascii_digit);
                i = end;
                if let (false, Some(command)) = (stream, found.last_mut()) {
                    command.words.push(word);
                }
            }
        }
    }
    found
}

/// One word from `i` on without its quotes, and the place after it. `$(...)` is a part of its word.
fn read_word(chars: &[char], mut i: usize) -> (String, usize) {
    let at = |i: usize| chars.get(i).copied().unwrap_or('\0');
    let mut word = String::new();
    let mut quote: Option<char> = None;
    while i < chars.len() {
        let c = at(i);
        match (quote, c) {
            (Some(open), _) if c == open => quote = None,
            (Some('\''), '\\') => word.push('/'),
            (Some('\''), _) => word.push(c),
            (None, '\'' | '"') => quote = Some(c),
            (_, '\\') => {
                let next = at(i + 1);
                match next {
                    '\n' => {}
                    '\\' | '\0' => word.push('/'),
                    '"' | '$' | '`' => word.push(next),
                    _ if quote.is_some() || next.is_alphanumeric() || matches!(next, '.' | '_' | '-') => {
                        word.push('/');
                        word.push(next);
                    }
                    _ => word.push(next),
                }
                i += 1;
            }
            (_, '$') if at(i + 1) == '(' => {
                let end = closing(chars, i + 1);
                word.extend(chars[i..end].iter().map(|c| if *c == '\\' { '/' } else { *c }));
                i = end;
                continue;
            }
            // The list of `a=(1 2)`.
            (None, '(') if word.ends_with('=') => {
                i = closing(chars, i);
                continue;
            }
            (None, _) if c.is_whitespace() || matches!(c, ';' | '|' | '&' | '(' | ')' | '<' | '>') => break,
            _ => word.push(c),
        }
        i += 1;
    }
    (word, i.min(chars.len()))
}

/// The place after the bracket that closes the one at `i`; brackets in quotes do not count.
fn closing(chars: &[char], mut i: usize) -> usize {
    let (mut depth, mut quote) = (0, None);
    while i < chars.len() {
        let c = chars[i];
        match quote {
            Some(open) if c == open => quote = None,
            Some('"') | None if c == '\\' => i += 1,
            Some(_) => {}
            None if c == '\'' || c == '"' => quote = Some(c),
            None if c == '(' => depth += 1,
            None if c == ')' => {
                depth -= 1;
                if depth == 0 {
                    return i + 1;
                }
            }
            None => {}
        }
        i += 1;
    }
    chars.len()
}

/// The text with its paths made equal: `/d/x` and `D:/x` as `d:/x`, a work folder of Dispatch as its
/// project, and the temp folder of a job without the id of the job or the session.
fn without_folders(text: &str) -> String {
    let edge = |text: &str| text.chars().next_back().is_none_or(|c| !(c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | '~' | '$' | '}' | ')' | '*' | ':')));
    // The rest of a part after `size` characters of an id, None when the name goes on.
    let after = |part: &str, size: usize| part.get(size..).filter(|rest| !rest.starts_with(|c: char| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'))).map(str::to_string);
    let parts: Vec<&str> = text.split('/').collect();
    let mut out: Vec<String> = Vec::new();
    // Text before a removed relative folder, for the next part.
    let mut before = String::new();
    for (i, part) in parts.iter().enumerate() {
        let more = i + 1 < parts.len();
        let above = |n: usize| out.len().checked_sub(n).map(|at| out[at].as_str()).unwrap_or_default();
        let digits = part.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 && above(1) == "work" && above(2).ends_with(".dispatch") {
            if let Some(rest) = after(part, digits) {
                out.pop();
                let head = out.pop().unwrap_or_default().trim_end_matches(".dispatch").to_string();
                match out.last_mut() {
                    _ if rest.is_empty() && more => before = head,
                    Some(last) if head.is_empty() => last.push_str(&rest),
                    _ => out.push(head + &rest),
                }
                continue;
            }
        }
        let id = if is_jobs_folder(above(2), above(1)) && part.bytes().take_while(u8::is_ascii_hexdigit).count() == 8 { 8 } else { uuid_length(part) };
        if let (true, Some(rest), Some(last)) = (id > 0, after(part, id), out.last_mut()) {
            last.push_str(&rest);
            continue;
        }
        if let (true, 1, Some(last)) = (more && part.starts_with(|c: char| c.is_ascii_alphabetic()), part.len(), out.last_mut()) {
            if out_is_root(last, i) && edge(last) {
                last.push_str(&format!("{}:", part.to_ascii_lowercase()));
                continue;
            }
        }
        let mut part = std::mem::take(&mut before) + part;
        // `D:` as `d:`.
        if more && part.ends_with(':') && part.len() >= 2 {
            let letter = part.len() - 2;
            if part.is_char_boundary(letter) && part.as_bytes()[letter].is_ascii_alphabetic() && edge(&part[..letter]) {
                part = part[..letter].to_string() + &part[letter..].to_ascii_lowercase();
            }
        }
        out.push(part);
    }
    out.join("/")
}

/// Whether the text before a slash ends where a path can start: nothing, or a space, a quote or `=`.
fn out_is_root(last: &str, part: usize) -> bool {
    (part == 1 && last.is_empty()) || last.ends_with([' ', '\'', '"', '=', ',', ';'])
}

/// 36 when the text starts with a session id (`c18aee8d-3231-43d9-bf89-55f1bcf543c6`), else 0.
fn uuid_length(text: &str) -> usize {
    let bytes = text.as_bytes();
    let is = bytes.len() >= 36 && bytes[..36].iter().enumerate().all(|(i, byte)| if matches!(i, 8 | 13 | 18 | 23) { *byte == b'-' } else { byte.is_ascii_hexdigit() });
    if is { 36 } else { 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: u64 = 60_000;
    /// The gate test of the Starminer jobs 07aae8f9 (work folder 2) and dd7359ac (work folder 1).
    const GATE: &str = "powershell -File scripts/nettest.ps1 -Gate > .claude/state/nettest-run.out 2>&1; node scripts/nettest-summary.mjs --out .claude/state/nettest-run.out";
    const GATE_KEY: &str = "powershell -File scripts/nettest.ps1 -Gate\nnode scripts/nettest-summary.mjs --out .claude/state/nettest-run.out";

    fn in_folder(n: u8) -> String {
        format!("cd \"D:/gamedev/git-repos/Starminer/.dispatch/work/{n}\" && {GATE}")
    }

    fn time(task: &str, key: &str, ms: u64, end: u64) -> CommandTime {
        CommandTime { task: task.into(), key: key.into(), ms, end, ..Default::default() }
    }

    #[test]
    fn command_times_the_two_real_runs_have_one_key() {
        assert_eq!(command_key(&in_folder(1)), GATE_KEY);
        assert_eq!(command_key(&in_folder(2)), GATE_KEY);
        assert_eq!(command_key(GATE), GATE_KEY);
    }

    #[test]
    fn command_times_a_note_or_a_folder_or_an_output_file_does_not_matter() {
        for text in [
            format!("cat >> logs/a.md <<'EOF'\n### Step 3; don't && \"stop\nEOF\n{GATE}"),
            format!("cat >> logs/a.md <<-EOF && {GATE}\n\tnote\n\tEOF\n"),
            format!("python - <<'PY'\np = 'logs/a.md'\nprint(p); run()\nPY\n{GATE}"),
            format!("printf '%s\\n' \"ok; 713 passed\" >> logs/a.md && mkdir -p out && {GATE}"),
            format!("echo \"start $(date +%H:%M) (a)\" | tee -a log.txt; {GATE} | tail -5; echo \"exit $?\"; grep -c \"a\\|b\" out.txt"),
            format!("# the gate\nLOG=\"$(cygpath -m $CLAUDE_JOB_DIR/tmp)\" FILES=(a b) nohup {GATE} &"),
            format!("until grep -q \"done; ok\" log.txt || [ $n -ge 46 ]; do sleep 5; n=$((n+1)); done; {GATE}"),
            format!("while ! curl -s localhost:3000; do sleep 1; done\n{GATE}"),
            format!("for i in 1 2 3; do if curl -s localhost; then break; fi; sleep 2; done; {GATE}"),
            GATE.replace("> .claude/state/nettest-run.out 2>&1", "&>> \"$CLAUDE_JOB_DIR/tmp/b.out\""),
            GATE.replace("scripts/nettest.ps1", "'scripts\\nettest.ps1'").replace("; node", "   2>/dev/null \\\n ; node"),
        ] {
            assert_eq!(command_key(&text), GATE_KEY, "{text}");
        }
    }

    #[test]
    fn command_times_other_arguments_are_another_command() {
        let keys = [
            GATE.to_string(),
            GATE.replace(" -Gate", ""),
            GATE.replace(" -Gate", " -Cases Fight"),
            GATE.replace(" -Gate", " -Cases \"Fight Base\""),
            GATE.replace(" -Gate", " -Cases Fight Base"),
            format!("npm run build && {GATE}"),
            format!("for run in 1 2; do {GATE}; sleep 5; done"),
            format!("for run in 1 2 3; do {GATE}; sleep 5; done"),
        ]
        .map(|text| command_key(&text));
        for (i, key) in keys.iter().enumerate() {
            assert!(!keys[..i].contains(key), "{key}");
        }
    }

    #[test]
    fn command_times_paths_of_work_folders_and_jobs_are_equal() {
        let key = "powershell -File d:/x/scripts/t.ps1";
        for path in ["D:/x/scripts/t.ps1", "/d/x/scripts/t.ps1", "\"D:\\x\\.dispatch\\work\\2\\scripts\\t.ps1\"", "'D:\\x\\scripts\\t.ps1'", "/d/x/.dispatch/work/14/scripts/t.ps1", "\"D:\\\\x\\\\scripts\\\\t.ps1\""] {
            assert_eq!(command_key(&format!("powershell -File {path}")), key, "{path}");
        }
        assert_eq!(command_key("node .dispatch/work/2/a.mjs"), "node a.mjs");
        assert_eq!(command_key("node .dispatch/work/2-old/a.mjs"), "node .dispatch/work/2-old/a.mjs", "no work folder");
        assert_eq!(command_key("powershell -Command \"Set-Location 'D:/x/.dispatch/work/2'; ./a.ps1\""), command_key("powershell -Command \"Set-Location 'D:/x'; ./a.ps1\""));
        let job = |id: &str| command_key(&format!("node C:/Users/a/.claude/jobs/{id}/tmp/run.mjs"));
        assert_eq!(job("c18aee8d"), "node c:/Users/a/.claude/jobs/tmp/run.mjs");
        assert_eq!(job("c18aee8d"), job("07aae8f9"));
        let session = |id: &str| command_key(&format!("node /c/Temp/claude/{id}/scratchpad/run.mjs"));
        assert_eq!(session("c18aee8d-3231-43d9-bf89-55f1bcf543c6"), session("07aae8f9-3231-43d9-bf89-55f1bcf543c6"));
        assert_eq!(command_key("curl https://a.b/c/d"), "curl https://a.b/c/d");
    }

    #[test]
    fn command_times_a_text_without_a_program_is_its_own_key() {
        assert_eq!(command_key("cd \"D:\\x\" &&  sleep 2400\n"), "cd \"d:/x\" && sleep 2400");
        assert_ne!(command_key("python - <<'E'\nrun(1)\nE"), command_key("python - <<'E'\nrun(2)\nE"));
        for text in ["", "\"", "$(", "a <<", "cat <<EOF\nno end", "done; fi; }", "a=(", "\\", "x 2>", "/", "é/ü/.dispatch/work/1é"] {
            command_key(text);
        }
    }

    #[test]
    fn command_times_the_last_time_prefers_a_run_that_ended_well() {
        // Job 07aae8f9 ended with an error, job dd7359ac ended well.
        let failed = CommandTime { failed: true, ..time("b71h1nh7s", GATE_KEY, 3_504_105, 1_797_861_005_694) };
        let good = time("be107wxdl", GATE_KEY, 3_523_829, 1_797_861_028_252);
        assert_eq!(last_time(&[], GATE_KEY), None);
        assert_eq!(last_time(&[failed.clone()], GATE_KEY), Some(3_504_105), "a test that always finds an error");
        let later = CommandTime { end: good.end + MIN, ..failed.clone() };
        assert_eq!(last_time(&[good.clone(), later], GATE_KEY), Some(3_523_829), "a good run beside a newer failed one");
        assert_eq!(last_time(&[good.clone(), time("b2", GATE_KEY, 2 * MIN, good.end + 1)], GATE_KEY), Some(2 * MIN), "the newest");
        let stopped = CommandTime { stopped: true, ..failed };
        assert_eq!(last_time(&[stopped], GATE_KEY), None, "the user stopped it");
        assert_eq!(last_time(&[good], "npm test"), None);
        assert_eq!(last_time(&[time("b3", "", MIN, 1)], ""), None, "a command that nobody knows");
    }

    #[test]
    fn command_times_the_file_keeps_each_run_once() {
        let dir = std::env::temp_dir().join(format!("dispatch-command-times-{}", std::process::id()));
        let path = dir.join("work").join(TIMES_FILE);
        assert_eq!(read_times(&path), vec![]);
        // The note of a stop comes before the end of the command: the end adds no time.
        record_time(&path, CommandTime { task: "s1".into(), end: 5, stopped: true, ..Default::default() }).unwrap();
        record_time(&path, time("s1", "npm test", 3 * MIN, 6)).unwrap();
        record_time(&path, time("short", "npm test", MIN - 1, 7)).unwrap();
        assert_eq!(last_time(&read_times(&path), "npm test"), None);
        record_time(&path, time("b1", "npm test", 2 * MIN, 8)).unwrap();
        record_time(&path, time("b1", "npm test", 9 * MIN, 9)).unwrap();
        assert_eq!(read_times(&path).len(), 2);
        assert_eq!(last_time(&read_times(&path), "npm test"), Some(2 * MIN));
        fs::write(&path, "[{\"task\":").unwrap();
        assert_eq!(read_times(&path), vec![], "a damaged file");
        record_time(&path, time("b2", "npm test", 4 * MIN, 10)).unwrap();
        assert_eq!(last_time(&read_times(&path), "npm test"), Some(4 * MIN));
        fs::remove_dir_all(&dir).unwrap();
        let mut many = Vec::new();
        for i in 0..KEPT_TIMES as u64 + 5 {
            assert!(add_time(&mut many, time(&format!("t{i}"), "a", MIN, i)));
        }
        assert_eq!((many.len(), many[0].end), (KEPT_TIMES, 5), "the oldest go");
    }
}
