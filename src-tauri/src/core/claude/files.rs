//! The folders of Claude Code in a home folder and the names in them
//! (ticket the-files-of-claude-code-are-read-only). Each path into `.claude/projects`,
//! `.claude/sessions` or `.claude/jobs` outside `chats`, `flow` and `session` starts here.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use super::flow::modified_millis;

/// The folder `.claude` of a home folder.
pub(crate) fn dir(home: &Path) -> PathBuf {
    home.join(".claude")
}

/// The folder of the transcripts of a home folder: `.claude/projects`.
pub(crate) fn projects_dir(home: &Path) -> PathBuf {
    dir(home).join("projects")
}

/// The folder of the background sessions of a home folder: `.claude/jobs`.
pub(crate) fn jobs_dir(home: &Path) -> PathBuf {
    dir(home).join("jobs")
}

/// The folder `.claude` of the home folder of the environment (`USERPROFILE`, else `HOME`).
pub(crate) fn home_dir() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    Some(dir(Path::new(&home)))
}

/// The folder of the transcripts in `home_dir`.
pub(crate) fn home_projects_dir() -> Option<PathBuf> {
    Some(home_dir()?.join("projects"))
}

/// The folder name that Claude Code makes from a start folder: each character that is no letter or
/// digit becomes `-` (the rule of `chats::is_project_of`).
pub(crate) fn folder_name(root: &Path) -> String {
    root.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// The chats of the project folder of `root` in `projects`: each transcript whose id is not in
/// `known` and that changed at `since` or later, with its creation time in milliseconds, in the
/// order of the folder walk. The change time is read only for an id that is new.
pub(crate) fn project_chats(projects: &Path, root: &Path, since: u64, known: &HashSet<String>) -> Vec<(String, Option<u64>)> {
    let folder = folder_name(root);
    let mut chats: Vec<(String, Option<u64>)> = Vec::new();
    for dir in fs::read_dir(projects).into_iter().flatten().flatten() {
        if !dir.file_name().to_string_lossy().eq_ignore_ascii_case(&folder) {
            continue;
        }
        for file in fs::read_dir(dir.path()).into_iter().flatten().flatten() {
            let path = file.path();
            if path.extension().is_none_or(|ext| ext != "jsonl") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|stem| stem.to_str()).map(str::to_string) else { continue };
            if known.contains(&id) || chats.iter().any(|(known, _)| known == &id) || modified_millis(&path).is_some_and(|modified| modified < since) {
                continue;
            }
            let created = fs::metadata(&path).and_then(|meta| meta.created()).ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_millis() as u64);
            chats.push((id, created));
        }
    }
    chats
}
