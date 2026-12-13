//! The lines that start Claude Code in a terminal of Dispatch: a new chat, a chat that continues,
//! an opened background session and the agent view. The shell of the terminal gets the line as its
//! first command. Each flag of this file stands in `FLAGS` of the module.

use super::flags::session_flags;

/// The start line of a terminal, or an empty text for a plain shell.
///
/// `resume` is the id of a Claude Code chat. The shell then starts Claude Code with that chat.
/// `attach` is the id of a background session. The shell then opens that session.
/// `run` is one of two fixed commands: a new session, or the agent view.
#[allow(clippy::too_many_arguments)]
pub(crate) fn start_line(
    shell: &str,
    cwd: Option<&str>,
    resume: Option<String>,
    attach: Option<String>,
    run: Option<String>,
    triage: Option<bool>,
    named: Option<bool>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<String, String> {
    let start = match (resume, attach) {
        (None, None) => match run.as_deref() {
            None => String::new(),
            Some(command @ ("claude" | "claude agents")) => command.to_string(),
            Some(other) => return Err(format!("unknown start command: {other}")),
        },
        (Some(id), _) | (None, Some(id))
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') =>
        {
            return Err(format!("invalid chat id: {id}"));
        }
        (Some(id), _) => format!("claude --resume {id}"),
        (None, Some(id)) => format!("claude attach {id}"),
    };
    // The other parameters are for a new session and for a chat that continues.
    let mut start = start;
    if start == "claude" || start.starts_with("claude --resume ") {
        // `named` gives a new session the name that the chat list shows for triage.
        let name = if start == "claude" && named == Some(true) { " --name Triage" } else { "" };
        start.push_str(&session_flags(model.as_deref(), effort.as_deref())?);
        start.push_str(name);
        // `triage` gives the session the triage role from a file of the project.
        if triage == Some(true) {
            start.push_str(" --append-system-prompt-file .claude/triage.md");
        }
    }
    // The agent view lists the background sessions of all projects. With the folder of the
    // terminal, it lists only the sessions that started in that folder or below it.
    if start == "claude agents" {
        if let Some(dir) = cwd.filter(|dir| std::path::Path::new(dir).is_dir()) {
            let quoted = if shell == "cmd" { format!("\"{dir}\"") } else { format!("'{}'", dir.replace('\'', "''")) };
            start.push_str(&format!(" --cwd {quoted}"));
        }
    }
    Ok(start)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The start line for a chat: `resume`, `attach` or `run`, with the options of a new session.
    fn chat(resume: Option<&str>, attach: Option<&str>, run: Option<&str>, triage: bool, named: bool, model: &str, effort: &str) -> Result<String, String> {
        let text = |value: Option<&str>| value.map(str::to_string);
        start_line("powershell", None, text(resume), text(attach), text(run), Some(triage), Some(named), Some(model.to_string()), Some(effort.to_string()))
    }

    /// The start line of the agent view in `shell` for the folder `cwd`.
    fn agents(shell: &str, cwd: Option<&str>) -> Result<String, String> {
        start_line(shell, cwd, None, None, Some("claude agents".to_string()), None, None, None, None)
    }

    #[test]
    fn the_terminal_lines_keep_their_text() {
        // A plain shell.
        assert_eq!(start_line("cmd", None, None, None, None, None, None, None, None), Ok(String::new()));
        // A new chat, with and without name, role, model and effort.
        assert_eq!(chat(None, None, Some("claude"), false, false, "", ""), Ok("claude".to_string()));
        assert_eq!(chat(None, None, Some("claude"), false, true, "", ""), Ok("claude --name Triage".to_string()));
        assert_eq!(chat(None, None, Some("claude"), true, false, "", ""), Ok("claude --append-system-prompt-file .claude/triage.md".to_string()));
        assert_eq!(chat(None, None, Some("claude"), false, false, "opus", ""), Ok("claude --model opus".to_string()));
        assert_eq!(
            chat(None, None, Some("claude"), true, true, "opus", "high"),
            Ok("claude --model opus --effort high --name Triage --append-system-prompt-file .claude/triage.md".to_string())
        );
        // A resumed chat: the options, but never the name.
        assert_eq!(chat(Some("abc-123"), None, None, false, false, "", ""), Ok("claude --resume abc-123".to_string()));
        assert_eq!(
            chat(Some("abc-123"), None, Some("claude"), true, true, "sonnet", "max"),
            Ok("claude --resume abc-123 --model sonnet --effort max --append-system-prompt-file .claude/triage.md".to_string())
        );
        // An opened worker: no options.
        assert_eq!(chat(None, Some("job-7"), None, true, true, "opus", "high"), Ok("claude attach job-7".to_string()));
        // The agent view: the folder in the quotes of the shell, only when it exists.
        let root = std::env::temp_dir().join(format!("dispatch-terminal-lines-{}", std::process::id()));
        let quote = root.join("it's here");
        std::fs::create_dir_all(&quote).unwrap();
        let dir = root.to_str().unwrap();
        let quote_dir = quote.to_str().unwrap();
        assert_eq!(agents("cmd", Some(dir)), Ok(format!("claude agents --cwd \"{dir}\"")));
        assert_eq!(agents("powershell", Some(dir)), Ok(format!("claude agents --cwd '{dir}'")));
        assert_eq!(agents("powershell", Some(quote_dir)), Ok(format!("claude agents --cwd '{}'", quote_dir.replace('\'', "''"))));
        assert!(agents("powershell", Some(quote_dir)).unwrap().ends_with("it''s here'"));
        assert_eq!(agents("cmd", None), Ok("claude agents".to_string()));
        assert_eq!(agents("cmd", Some(root.join("missing").to_str().unwrap())), Ok("claude agents".to_string()));
        std::fs::remove_dir_all(&root).unwrap();
        // The errors.
        assert_eq!(chat(Some("a b"), None, None, false, false, "", ""), Err("invalid chat id: a b".to_string()));
        assert_eq!(chat(None, Some(""), None, false, false, "", ""), Err("invalid chat id: ".to_string()));
        assert_eq!(chat(None, None, Some("bash"), false, false, "", ""), Err("unknown start command: bash".to_string()));
        assert_eq!(chat(None, None, Some("claude"), false, false, "op us", ""), Err("invalid model: op us".to_string()));
        assert_eq!(chat(None, None, Some("claude"), false, false, "", "huge"), Err("invalid effort: huge".to_string()));
    }
}
