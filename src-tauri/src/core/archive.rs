// The archive of a project (ticket finished-tasks-move-to-an-archive): a finished old task moves with
// its files and its ticket lines out of the live folders of `.dispatch` into `.dispatch/archive/`,
// and back. `docs/archive.md` describes the layout and the rules. The path of a file comes only
// from the name of its task, so it is the same on each computer:
//   archive/tasks/<task>/<old path below .dispatch>   the files of the task that git saves
//   archive/local/<task>/<old path below .dispatch>   the files that stay on this computer
//   archive/tickets/<year-month>.jsonl                 the ticket lines, by the month of the opening
//   archive/actions/<run>.json                         the old run files of the actions, same name
// A move never overwrites and never drops a file: a file at the target with other bytes goes aside
// into `.replaced/<time>/` of the archive folder of the task first. A move in writes the month file
// first, then moves the files, then takes the lines out of the live file, so a stop half way leaves
// the ticket live and the same move runs again. The call `archive_old` of `pipeline.rs` (ticket
// dispatch-finds-the-tasks-that-are-old) starts a move in for each unit that `choose` gives; no
// button and no timer starts that call yet. A move in and a move back mark the archive before the
// first file operation and at each exit (`ArchiveMark`), so the next save of the task files walks it.
// The one delete: `drop_waste` removes each folder `EBWebView` below a proof in `archive/tasks/`,
// the browser data of a test copy (ticket browser-data-of-test-copies-leaves-the).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use crate::core::info::FileEntry;
use crate::core::pipeline::{check_ticket, ArchiveMark, Project, TASK_FILE_KINDS};
use crate::core::tickets::{self, Ticket};

/// The folder of the archive in the task folder.
pub(crate) fn archive_dir(project: &Project) -> PathBuf {
    project.reports.join("archive")
}

/// The archive folder of the files of a task that git saves.
pub(crate) fn task_dir(project: &Project, task: &str) -> PathBuf {
    archive_dir(project).join("tasks").join(task)
}

/// The folder of the local files of all archived tasks; its `.gitignore` holds `*`.
fn local_root(project: &Project) -> PathBuf {
    archive_dir(project).join("local")
}

/// The archive folder of the files of a task that stay on this computer.
pub(crate) fn local_dir(project: &Project, task: &str) -> PathBuf {
    local_root(project).join(task)
}

/// The folder of the old run files of the actions (ticket old-runs-of-the-actions-move-to-the).
pub(crate) fn actions_dir(project: &Project) -> PathBuf {
    archive_dir(project).join("actions")
}

/// The folder of the month files.
fn months_dir(project: &Project) -> PathBuf {
    archive_dir(project).join("tickets")
}

/// The month of an opening time: the first 7 characters of its UTC time, `1970-01` for none.
pub(crate) fn month_of(created: u64) -> String {
    tickets::iso(created)[..7].to_string()
}

/// The month file of a ticket: the month in which it was opened.
pub(crate) fn month_file(project: &Project, ticket: &Ticket) -> PathBuf {
    months_dir(project).join(format!("{}.jsonl", month_of(ticket.created)))
}

/// One file or folder of a task: its path below `.dispatch` with `/`, and whether it stays on this
/// computer.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TaskPath {
    pub(crate) rel: String,
    pub(crate) local: bool,
}

/// The path below `.dispatch` of a path in it, with `/`.
fn rel_of(project: &Project, path: &Path) -> String {
    path.strip_prefix(&project.reports).map(|rel| rel.to_string_lossy().replace('\\', "/")).unwrap_or_default()
}

/// The paths of the task `task` that exist in the live folders, in the order of a move in: the
/// proof folder and the logs first, the report and the state file last. Exact names only: the
/// files of `<task>-other` are not in the list.
pub(crate) fn task_paths(project: &Project, task: &str) -> Vec<TaskPath> {
    let mut paths: Vec<(PathBuf, bool)> = vec![(project.reports.join("proof").join(task), false), (project.log_file(task), false)];
    // The files of this computer.
    paths.push((project.measure_dir().join(task), true));
    paths.push((project.checks_dir().join(task), true));
    paths.push((project.work_dir().join(format!("{task}.setup-error")), true));
    let settings = project.reports.join("run-settings");
    for name in [format!("{task}.plan.json"), format!("{task}.json"), format!("{task}.repeat.json"), format!("{task}.reads.md")] {
        paths.push((settings.join(name), true));
    }
    for kind in ["log", "gated", "aborted", "judge", "click"] {
        paths.push((project.merge_dir().join(format!("{task}.{kind}")), true));
    }
    paths.extend(gate_logs(project, task).into_iter().map(|path| (path, true)));
    // The files that git saves, the report and the state file last.
    paths.push((project.plans().join(format!("{task}.md")), false));
    paths.push((project.briefs().join(format!("{task}.md")), false));
    let kinds = TASK_FILE_KINDS.iter().copied().filter(|kind| *kind != "md" && *kind != "state").chain(["reply", "md", "state"]);
    paths.extend(kinds.map(|kind| (project.reports.join(format!("{task}.{kind}")), false)));
    paths.into_iter().filter(|(path, _)| path.symlink_metadata().is_ok()).map(|(path, local)| TaskPath { rel: rel_of(project, &path), local }).collect()
}

/// The task of a live path that git saves, below `.dispatch` with `/` (ticket
/// two-computers-the-archive-joins-like-the): `<t>.<kind>` for the kinds of `TASK_FILE_KINDS` and
/// `reply`, `plans/<t>.md`, `briefs/<t>.md`, `logs/<t>.md` and `proof/<t>/…`; none for each other
/// path. The reverse of the saved paths of `task_paths`.
pub(crate) fn live_task_of(rel: &str) -> Option<String> {
    let task = if let Some(rest) = rel.strip_prefix("proof/") {
        rest.split_once('/').map(|(task, _)| task)
    } else if let Some((dir, name)) = rel.split_once('/') {
        if !matches!(dir, "plans" | "briefs" | "logs") || name.contains('/') {
            return None;
        }
        name.strip_suffix(".md")
    } else {
        let (task, kind) = rel.rsplit_once('.')?;
        (TASK_FILE_KINDS.contains(&kind) || kind == "reply").then_some(task)
    }?;
    (!task.is_empty() && check_ticket(task).is_ok()).then(|| task.to_string())
}

/// The gate logs `merge/<task>-<digits>.log` of a task. Such a name is also the gate log of a task
/// `<task>-<digits>`: it belongs to `task` only when no task of that name has a file.
fn gate_logs(project: &Project, task: &str) -> Vec<PathBuf> {
    let mut logs = Vec::new();
    for entry in fs::read_dir(project.merge_dir()).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(digits) = name.strip_prefix(task).and_then(|rest| rest.strip_prefix('-')).and_then(|rest| rest.strip_suffix(".log")) else { continue };
        if digits.is_empty() || !digits.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let other = format!("{task}-{digits}");
        if !has_task_files(project, &other) {
            logs.push(entry.path());
        }
    }
    logs.sort();
    logs
}

/// Whether the task `task` has a file, live or archived, apart from its gate logs.
fn has_task_files(project: &Project, task: &str) -> bool {
    let live = TASK_FILE_KINDS.iter().chain(&["reply"]).any(|kind| project.reports.join(format!("{task}.{kind}")).exists())
        || [project.plans().join(format!("{task}.md")), project.briefs().join(format!("{task}.md")), project.log_file(task), project.reports.join("proof").join(task)].iter().any(|path| path.exists())
        || ["gated", "aborted", "judge", "click"].iter().any(|kind| project.merge_dir().join(format!("{task}.{kind}")).exists());
    live || task_dir(project, task).exists() || local_dir(project, task).exists()
}

/// What a move did.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Moved {
    /// The files and folders that moved (a folder that moved in one step counts once).
    pub(crate) paths: usize,
    /// The ticket lines that left or entered the live file.
    pub(crate) lines: usize,
    /// The files that went aside into `.replaced`.
    pub(crate) replaced: usize,
}

/// The UTC time of the folder `.replaced/<time>` of a move.
pub(crate) fn replaced_name() -> String {
    let now = SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64);
    let digits: String = tickets::iso(now).chars().filter(char::is_ascii_digit).take(17).collect();
    format!("{}-{}", &digits[..8], &digits[8..])
}

/// Moves `from` to `to` and never overwrites: a missing target takes the whole file or folder in one
/// step; two folders join entry by entry; a target file with the same bytes stays and the source
/// goes; a target with other bytes goes to `aside` first. `aside` is the folder `.replaced/<time>` and
/// `rel` the path below it. With `keep_target` the target with other bytes stays and the moved file
/// goes to `aside` instead: the settle of a join keeps the live file (ticket
/// two-computers-the-archive-joins-like-the).
fn move_path(from: &Path, to: &Path, aside: &Path, rel: &Path, keep_target: bool, moved: &mut Moved) -> Result<(), String> {
    let Ok(source) = from.symlink_metadata() else { return Ok(()) };
    let error = |path: &Path, e: std::io::Error| format!("{}: {e}", path.display());
    let Ok(target) = to.symlink_metadata() else {
        if let Some(parent) = to.parent() {
            fs::create_dir_all(parent).map_err(|e| error(parent, e))?;
        }
        fs::rename(from, to).map_err(|e| format!("{} → {}: {e}", from.display(), to.display()))?;
        moved.paths += 1;
        return Ok(());
    };
    if source.is_dir() && target.is_dir() {
        let mut entries: Vec<_> = fs::read_dir(from).map_err(|e| error(from, e))?.flatten().map(|entry| entry.file_name()).collect();
        entries.sort();
        for name in entries {
            move_path(&from.join(&name), &to.join(&name), aside, &rel.join(&name), keep_target, moved)?;
        }
        return fs::remove_dir(from).map_err(|e| error(from, e));
    }
    if source.is_file() && target.is_file() && fs::read(from).ok().is_some_and(|bytes| fs::read(to).ok().is_some_and(|other| other == bytes)) {
        return fs::remove_file(from).map_err(|e| error(from, e));
    }
    let put = aside.join(rel);
    if let Some(parent) = put.parent() {
        fs::create_dir_all(parent).map_err(|e| error(parent, e))?;
    }
    if keep_target {
        fs::rename(from, &put).map_err(|e| format!("{} → {}: {e}", from.display(), put.display()))?;
        moved.replaced += 1;
        return Ok(());
    }
    fs::rename(to, &put).map_err(|e| format!("{} → {}: {e}", to.display(), put.display()))?;
    moved.replaced += 1;
    fs::rename(from, to).map_err(|e| format!("{} → {}: {e}", from.display(), to.display()))?;
    moved.paths += 1;
    Ok(())
}

/// Writes `archive/local/.gitignore` with the line `*`, when it is missing.
fn ignore_local(project: &Project) -> Result<(), String> {
    let path = local_root(project).join(".gitignore");
    if path.is_file() {
        return Ok(());
    }
    crate::core::pipeline::write_file(&path, "*\n")
}

/// Adds the lines to a month file; a line that the file already holds is not added again (a move
/// that runs a second time). The file only grows.
fn add_to_month(path: &Path, lines: &[String]) -> Result<(), String> {
    let old = fs::read_to_string(path).unwrap_or_default();
    let known: HashSet<&str> = old.lines().map(str::trim_end).collect();
    let mut text = String::new();
    if !old.is_empty() && !old.ends_with('\n') {
        text.push('\n');
    }
    let mut added = 0;
    for line in lines.iter().filter(|line| !known.contains(line.trim_end())) {
        text.push_str(line);
        text.push('\n');
        added += 1;
    }
    if added == 0 {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    let mut file = fs::OpenOptions::new().create(true).append(true).open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    file.write_all(text.as_bytes()).map_err(|e| format!("{}: {e}", path.display()))
}

/// Moves one unit into the archive: a ticket of the live file with the files of its task, or a task
/// without a ticket. `name` is the id of the ticket, the name of its task, or the name of a task
/// without a ticket. A ticket that is not in Done or Canceled is refused, and nothing moves.
pub(crate) fn move_in(project: &Project, name: &str) -> Result<Moved, String> {
    check_ticket(name)?;
    let live = tickets::read(project);
    let ticket = live.iter().find(|ticket| ticket.id == name).or_else(|| live.iter().find(|ticket| ticket.task_name() == name)).cloned();
    if let Some(ticket) = &ticket {
        if ticket.status != tickets::DONE && ticket.status != tickets::CANCELED {
            return Err(format!("the ticket {} is in {}, not in Done or Canceled", ticket.id, ticket.status));
        }
    }
    let task = ticket.as_ref().map_or(name, Ticket::task_name).to_string();
    check_ticket(&task)?;
    let paths = task_paths(project, &task);
    if ticket.is_none() && paths.is_empty() {
        return Err(format!("no ticket and no task files of {name}"));
    }
    let _mark = ArchiveMark::new(project);
    let mut moved = Moved::default();
    // First the lines into the month file, so a stop leaves no line only in the live file.
    let month = ticket.as_ref().map(|ticket| month_file(project, ticket));
    if let (Some(ticket), Some(month)) = (&ticket, &month) {
        add_to_month(month, &tickets::lines_of(project, &ticket.id))?;
    }
    // Then the files.
    let aside_name = replaced_name();
    if paths.iter().any(|path| path.local) {
        ignore_local(project)?;
    }
    for path in &paths {
        let base = if path.local { local_dir(project, &task) } else { task_dir(project, &task) };
        let aside = base.join(".replaced").join(&aside_name);
        move_path(&project.reports.join(&path.rel), &base.join(&path.rel), &aside, Path::new(&path.rel), false, &mut moved)?;
    }
    // Last the live file loses the lines; a line written since the first step goes into the month
    // file under the lock.
    if let (Some(ticket), Some(month)) = (&ticket, &month) {
        let taken = tickets::take_lines(project, std::slice::from_ref(&ticket.id), |lines| add_to_month(month, lines))?;
        moved.lines = taken.len();
    }
    Ok(moved)
}

/// Moves the run files `names` (`<run>.json`) of `actions/` to `archive/actions/` with the same
/// names (ticket old-runs-of-the-actions-move-to-the). Never overwrites: a target with other bytes
/// goes aside into `archive/actions/.replaced/<time>/` first. Gives the count of the moved files.
pub(crate) fn move_runs(project: &Project, names: &[String]) -> Result<usize, String> {
    if names.is_empty() {
        return Ok(0);
    }
    let _mark = ArchiveMark::new(project);
    let target = actions_dir(project);
    let aside = target.join(".replaced").join(replaced_name());
    let mut moved = Moved::default();
    for name in names {
        move_path(&project.actions_dir().join(name), &target.join(name), &aside, Path::new(name), false, &mut moved)?;
    }
    Ok(moved.paths)
}

/// The files that `drop_waste` deleted: their count and their bytes, and the error text of the
/// files that failed to go.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Waste {
    pub(crate) files: usize,
    pub(crate) bytes: u64,
    pub(crate) error: Option<String>,
}

/// Deletes the agreed waste of the archive (ticket browser-data-of-test-copies-leaves-the): each
/// folder with the exact name `EBWebView` with a path part `proof` above it, inside
/// `archive/tasks/<task>/`, the data of a browser of a test copy. Every other file stays, also the
/// backup copies of the settings. The walk never enters a symlink or a junction: it removes such a
/// link as a link. A file that fails to go stays, the walk goes on, and the error names it; the
/// counts still hold what went. It marks the archive only at the first delete.
pub(crate) fn drop_waste(project: &Project) -> Waste {
    struct Walk<'a> {
        project: &'a Project,
        mark: Option<ArchiveMark<'a>>,
        waste: Waste,
        errors: Vec<String>,
    }
    impl<'a> Walk<'a> {
        fn mark(&mut self) {
            if self.mark.is_none() {
                self.mark = Some(ArchiveMark::new(self.project));
            }
        }
        /// Looks for waste folders below `dir`; `in_proof` is true below a path part `proof`.
        fn find(&mut self, dir: &Path, in_proof: bool) {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                let Ok(kind) = entry.file_type() else { continue };
                if !kind.is_dir() || kind.is_symlink() {
                    continue;
                }
                let name = entry.file_name();
                if in_proof && name == "EBWebView" {
                    self.drop_dir(&entry.path());
                } else {
                    self.find(&entry.path(), in_proof || name == "proof");
                }
            }
        }
        /// Deletes each file below `dir` and then the emptied folders, bottom-up.
        fn drop_dir(&mut self, dir: &Path) {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                let path = entry.path();
                let Ok(kind) = entry.file_type() else { continue };
                if kind.is_dir() {
                    self.drop_dir(&path);
                    continue;
                }
                // A file, a symlink or a junction: its own length, never the target.
                let bytes = fs::symlink_metadata(&path).map_or(0, |meta| meta.len());
                self.mark();
                // A link to a folder is removed with `remove_dir` on Windows.
                match fs::remove_file(&path).or_else(|error| fs::remove_dir(&path).map_err(|_| error)) {
                    Ok(()) => {
                        self.waste.files += 1;
                        self.waste.bytes += bytes;
                    }
                    Err(error) => self.errors.push(format!("{}: {error}", path.display())),
                }
            }
            // A folder that still holds a failed file stays.
            if fs::remove_dir(dir).is_ok() {
                self.mark();
            }
        }
    }
    let mut walk = Walk { project, mark: None, waste: Waste::default(), errors: Vec::new() };
    for entry in fs::read_dir(archive_dir(project).join("tasks")).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() && !kind.is_symlink() {
            walk.find(&entry.path(), false);
        }
    }
    let Walk { mut waste, errors, .. } = walk;
    if !errors.is_empty() {
        waste.error = Some(format!("{} files of the browser data stayed: {}", errors.len(), errors.join("; ")));
    }
    waste
}

/// The month files of the archive, in name order.
fn month_files(project: &Project) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(months_dir(project)).into_iter().flatten().flatten().map(|entry| entry.path()).filter(|path| path.extension().is_some_and(|ext| ext == "jsonl")).collect();
    files.sort();
    files
}

/// The tickets of one month file (the fold of its lines).
pub(crate) fn month_tickets(path: &Path) -> Vec<Ticket> {
    tickets::fold(&fs::read_to_string(path).unwrap_or_default())
}

// ---- The reads of the window Archive (ticket the-archive-list-in-the-window) ----

/// The most tickets in one reply of `archive_tickets`.
pub(crate) const TICKET_LIMIT: usize = 200;
/// The most proof files in one reply of `archive_task`.
pub(crate) const PROOF_LIMIT: usize = 300;

/// The rule "archived": the tickets of a month file without the ids that the live file names with
/// an open line or a delete line (`live`, from `tickets::live_ids`). A month file keeps the lines of
/// a ticket after the way back, and live wins. The fold gives a ticket whose lines stand twice once.
fn archived_of(path: &Path, live: &HashSet<String>) -> Vec<Ticket> {
    month_tickets(path).into_iter().filter(|ticket| !live.contains(&ticket.id)).collect()
}

/// A month name is four digits, `-`, two digits: it becomes a file name.
fn is_month(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 7 && bytes.iter().enumerate().all(|(at, byte)| if at == 4 { *byte == b'-' } else { byte.is_ascii_digit() })
}

/// The month files with a month name, in name order, each with its month.
fn months_of(project: &Project) -> Vec<(String, PathBuf)> {
    month_files(project).into_iter().filter_map(|path| Some((path.file_stem()?.to_str().filter(|name| is_month(name))?.to_string(), path))).collect()
}

/// The archived tickets of all months, oldest month first.
fn all_archived(project: &Project, live: &HashSet<String>) -> Vec<Ticket> {
    months_of(project).iter().flat_map(|(_, path)| archived_of(path, live)).collect()
}

/// The names of the archived tasks that no ticket of `archived` names, sorted: the folders of
/// `archive/tasks` and `archive/local`. A folder that holds nothing, or only `.replaced` (the way
/// back leaves such a folder), is no task.
fn loose_tasks(project: &Project, archived: &[Ticket]) -> Vec<String> {
    let named: HashSet<&str> = archived.iter().map(Ticket::task_name).collect();
    let mut tasks = BTreeSet::new();
    for dir in [archive_dir(project).join("tasks"), local_root(project)] {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let holds = fs::read_dir(entry.path()).is_ok_and(|inner| inner.flatten().any(|inner| inner.file_name() != ".replaced"));
            if holds && !named.contains(name.as_str()) {
                tasks.insert(name);
            }
        }
    }
    tasks.into_iter().collect()
}

/// One month of the reply of `archive_months`.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveMonth {
    /// The month as `2026-11`.
    month: String,
    /// The number of its archived tickets.
    count: usize,
}

/// The reply of the `archive_months` command.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveMonths {
    /// The months that hold an archived ticket, newest first.
    months: Vec<ArchiveMonth>,
    /// The names of the archived tasks without a ticket, sorted.
    tasks: Vec<String>,
}

/// The months of the archive of the project of a folder, and its tasks without a ticket: the first
/// read of the window Archive.
pub fn months(cwd: String) -> Result<ArchiveMonths, String> {
    Ok(months_in(&Project::find(&cwd)?))
}

fn months_in(project: &Project) -> ArchiveMonths {
    let live = tickets::live_ids(project);
    let mut months = Vec::new();
    let mut archived = Vec::new();
    for (month, path) in months_of(project) {
        let of_month = archived_of(&path, &live);
        if !of_month.is_empty() {
            months.push(ArchiveMonth { month, count: of_month.len() });
        }
        archived.extend(of_month);
    }
    months.reverse();
    ArchiveMonths { months, tasks: loose_tasks(project, &archived) }
}

/// The reply of the `archive_tickets` command.
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveTickets {
    /// The tickets, newest opening first: `TICKET_LIMIT` at most.
    tickets: Vec<Ticket>,
    /// How many more tickets the limit left out.
    more: usize,
}

/// The archived tickets of one month, or with a search text those of all months that agree with it,
/// newest opening first.
pub fn month_list(cwd: String, month: String, search: String) -> Result<ArchiveTickets, String> {
    tickets_in(&Project::find(&cwd)?, &month, &search, TICKET_LIMIT)
}

/// A ticket agrees with the search words (lower case): each word is in its title, its words, its id
/// or its type. The same rule as `ticketMatches` of the page.
fn agrees(ticket: &Ticket, words: &[String]) -> bool {
    let text = format!("{}\n{}\n{}\n{}", ticket.title, ticket.summary, ticket.id, ticket.kind).to_lowercase();
    words.iter().all(|word| text.contains(word.as_str()))
}

fn tickets_in(project: &Project, month: &str, search: &str, limit: usize) -> Result<ArchiveTickets, String> {
    let words: Vec<String> = search.to_lowercase().split_whitespace().map(str::to_string).collect();
    let live = tickets::live_ids(project);
    let mut found = if words.is_empty() {
        if !is_month(month) {
            return Err(format!("invalid month: {month}"));
        }
        archived_of(&months_dir(project).join(format!("{month}.jsonl")), &live)
    } else {
        all_archived(project, &live).into_iter().filter(|ticket| agrees(ticket, &words)).collect()
    };
    found.sort_by(|one, two| two.created.cmp(&one.created).then_with(|| one.id.cmp(&two.id)));
    let more = found.len().saturating_sub(limit);
    found.truncate(limit);
    Ok(ArchiveTickets { tickets: found, more })
}

/// The reply of the `archive_task` command: one archived task for the details of the window.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveTask {
    /// The name of the task.
    task: String,
    /// Its archived ticket; none for a task without a ticket.
    ticket: Option<Ticket>,
    /// The tickets of the family of the ticket, itself among them: its parent, the parts of its
    /// parent and its own parts, from the live file and the month files. The page counts the part
    /// line from them.
    family: Vec<Ticket>,
    /// The files of the task in the archive; none for a file that is not there.
    brief: Option<FileEntry>,
    plan: Option<FileEntry>,
    report: Option<FileEntry>,
    log: Option<FileEntry>,
    /// The proof folder of the task in the archive: the page makes the short names from it.
    proof_dir: String,
    /// The files of the proof folder in path order, `PROOF_LIMIT` at most, without the browser data.
    proof: Vec<FileEntry>,
    /// How many more proof files the limit left out.
    proof_more: usize,
}

/// One archived task of the project of a folder. `name` is the id of an archived ticket, the name of
/// its task, or the name of an archived task without a ticket.
pub fn task_view(cwd: String, name: String) -> Result<ArchiveTask, String> {
    task_in(&Project::find(&cwd)?, &name, PROOF_LIMIT)
}

fn task_in(project: &Project, name: &str, limit: usize) -> Result<ArchiveTask, String> {
    check_ticket(name)?;
    let live_ids = tickets::live_ids(project);
    let archived = all_archived(project, &live_ids);
    let ticket = archived.iter().find(|ticket| ticket.id == name).or_else(|| archived.iter().find(|ticket| ticket.task_name() == name)).cloned();
    let task = ticket.as_ref().map_or(name, Ticket::task_name).to_string();
    check_ticket(&task)?;
    let base = task_dir(project, &task);
    if ticket.is_none() && !base.exists() && !local_dir(project, &task).exists() {
        return Err(format!("no archived ticket and no archived task of {name}"));
    }
    let family = match &ticket {
        Some(own) => {
            let kin = |other: &Ticket| other.id == own.id || other.id == own.parent || other.parent == own.id || (!own.parent.is_empty() && other.parent == own.parent);
            tickets::read(project).into_iter().chain(archived).filter(kin).collect()
        }
        None => Vec::new(),
    };
    // The archive path of a live path: the same path below `.dispatch`, below the folder of the task.
    // The separators stay those of the system: the page cuts the short names with them.
    let place = |live: PathBuf| live.strip_prefix(&project.reports).map_or_else(|_| base.clone(), |rel| base.join(rel));
    let entry = |live: PathBuf| crate::core::info::file_entry(&place(live));
    let proof_dir = place(project.reports.join("proof").join(&task));
    let mut files = Vec::new();
    proof_files(&proof_dir, &mut files);
    files.sort();
    let proof_more = files.len().saturating_sub(limit);
    files.truncate(limit);
    Ok(ArchiveTask {
        ticket,
        family,
        brief: entry(project.briefs().join(format!("{task}.md"))),
        plan: entry(project.plans().join(format!("{task}.md"))),
        report: entry(project.reports.join(format!("{task}.md"))),
        log: entry(project.log_file(&task)),
        proof_dir: proof_dir.to_string_lossy().into_owned(),
        proof: files.iter().filter_map(|path| crate::core::info::file_entry(path)).collect(),
        proof_more,
        task,
    })
}

/// The files below a proof folder. A folder `EBWebView` is the data of a browser of a test copy,
/// with thousands of files: the walk leaves it out. `archive_old` deletes these folders in the
/// archive (`drop_waste`); the walk keeps its skip for a folder that a join of another computer
/// brought back before the next call.
pub(crate) fn proof_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            if entry.file_name() != "EBWebView" {
                proof_files(&entry.path(), out);
            }
        } else if kind.is_file() {
            out.push(entry.path());
        }
    }
}

/// The archived ticket with the id `name`, else the one whose task has the name `name`, with its
/// month file.
fn archived_ticket(project: &Project, name: &str) -> Option<(Ticket, PathBuf)> {
    let all: Vec<(Ticket, PathBuf)> = month_files(project).into_iter().flat_map(|path| month_tickets(&path).into_iter().map(move |ticket| (ticket, path.clone()))).collect();
    let by_id = all.iter().position(|(ticket, _)| ticket.id == name);
    let at = by_id.or_else(|| all.iter().position(|(ticket, _)| ticket.task_name() == name))?;
    all.into_iter().nth(at)
}

/// The unit `name` of a move back, as `move_back` takes it: the name of its task, and the id of its
/// ticket in the month files, if any.
pub(crate) fn back_unit(project: &Project, name: &str) -> (String, Option<String>) {
    match archived_ticket(project, name) {
        Some((ticket, _)) => (ticket.task_name().to_string(), Some(ticket.id)),
        None => (name.to_string(), None),
    }
}

/// Moves one unit back: the files of the task to their old paths, then the lines of the ticket into
/// the live file (at the end, or in front of the first line of the ticket that is still there).
/// `name` is the id of an archived ticket or the name of an archived task. The month file keeps its
/// lines. Live wins: a live file with an open line or a delete line of the ticket gets no line.
pub(crate) fn move_back(project: &Project, name: &str) -> Result<Moved, String> {
    check_ticket(name)?;
    let archived = archived_ticket(project, name);
    let task = archived.as_ref().map_or(name, |(ticket, _)| ticket.task_name()).to_string();
    check_ticket(&task)?;
    let bases = [task_dir(project, &task), local_dir(project, &task)];
    if archived.is_none() && !bases.iter().any(|base| base.exists()) {
        return Err(format!("no archived ticket and no archived task of {name}"));
    }
    let _mark = ArchiveMark::new(project);
    let mut moved = Moved::default();
    let aside_name = replaced_name();
    for base in &bases {
        let mut entries: Vec<_> = fs::read_dir(base).into_iter().flatten().flatten().map(|entry| entry.file_name()).filter(|name| name != ".replaced").collect();
        entries.sort();
        let aside = base.join(".replaced").join(&aside_name);
        for entry in entries {
            move_path(&base.join(&entry), &project.reports.join(&entry), &aside, Path::new(&entry), false, &mut moved)?;
        }
        // The empty folder of the task goes; a folder with replaced files stays.
        let _ = fs::remove_dir(base);
    }
    if let Some((ticket, month)) = archived {
        let text = fs::read_to_string(&month).unwrap_or_default();
        let lines: Vec<String> = text.lines().filter(|line| names(line, &ticket.id)).map(str::to_string).collect();
        if tickets::put_lines_back(project, &ticket.id, &lines)? {
            moved.lines = lines.len();
        }
    }
    Ok(moved)
}

/// Whether a ticket line names the ticket `id`: the id of an open line, else its `ref` or `id`.
fn names(line: &str, id: &str) -> bool {
    let Ok(serde_json::Value::Object(event)) = serde_json::from_str::<serde_json::Value>(line.trim()) else { return false };
    let text_of = |key: &str| event.get(key).and_then(serde_json::Value::as_str).map(str::trim);
    let of = if text_of("op") == Some("open") { text_of("id") } else { text_of("ref").or_else(|| text_of("id")) };
    of == Some(id)
}

// ---- The settle of a join of two computers (ticket two-computers-the-archive-joins-like-the) ----

/// The ticket that a line names: the id of an open line, else its `ref` or `id`.
fn line_id(line: &str) -> Option<String> {
    let Ok(serde_json::Value::Object(event)) = serde_json::from_str::<serde_json::Value>(line.trim().trim_start_matches('\u{feff}')) else { return None };
    let text_of = |key: &str| event.get(key).and_then(serde_json::Value::as_str).map(str::trim).map(str::to_string);
    if text_of("op").as_deref() == Some("open") { text_of("id") } else { text_of("ref").or_else(|| text_of("id")) }
}

/// What the settle of a join did.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Settled {
    /// The tasks whose move in the settle finished.
    pub(crate) went_in: Vec<String>,
    /// The tasks that came back: the other computer changed them after the move.
    pub(crate) came_back: Vec<String>,
    /// The tasks whose settle failed, with the error. They stay as they are.
    pub(crate) failed: Vec<(String, String)>,
}

/// The month files, read once for a settle: the lines of each ticket (once each, in their order,
/// without line breaks) and the ticket with the fold of its month file.
#[derive(Default)]
struct Months {
    lines: HashMap<String, Vec<String>>,
    tickets: HashMap<String, Ticket>,
}

fn read_months(project: &Project) -> Months {
    let mut months = Months::default();
    for path in month_files(project) {
        let text = fs::read_to_string(&path).unwrap_or_default();
        for ticket in tickets::fold(&text) {
            months.tickets.entry(ticket.id.clone()).or_insert(ticket);
        }
        for line in text.lines().map(|line| line.trim_end().trim_start_matches('\u{feff}')) {
            let Some(id) = line_id(line) else { continue };
            let list = months.lines.entry(id).or_default();
            if !list.iter().any(|known| known == line) {
                list.push(line.to_string());
            }
        }
    }
    months
}

/// Whether a folder holds a file below it; the folder `.replaced` directly in `dir` does not count.
fn holds_files(dir: &Path, top: bool) -> bool {
    fs::read_dir(dir).into_iter().flatten().flatten().any(|entry| {
        if top && entry.file_name() == ".replaced" {
            return false;
        }
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => holds_files(&entry.path(), false),
            Ok(_) => true,
            Err(_) => false,
        }
    })
}

/// Whether a live file, or a file below a live folder, has no file with the same bytes at its
/// archive path.
fn differs(live: &Path, archived: &Path) -> bool {
    let Ok(meta) = live.symlink_metadata() else { return false };
    if meta.is_dir() {
        return fs::read_dir(live).into_iter().flatten().flatten().any(|entry| differs(&entry.path(), &archived.join(entry.file_name())));
    }
    !archived.is_file() || fs::read(live).ok() != fs::read(archived).ok()
}

/// Finishes the units of a join of two computers. `tasks` are the tasks of the paths that the join
/// changed; with `tickets_changed` (the join changed the tickets file or a month file), each ticket
/// that the live file and a month file both name is a unit too. A unit is a task with each archived
/// ticket that names it. It is archived when its archive folder holds a file outside `.replaced`
/// or a month file holds one of its tickets; else it stays as it is.
///
/// Changed after the move: the live file holds a line of the ticket that no month file holds, or a
/// saved live path of the task has no file with the same bytes at its archive path. Then the task
/// comes back with the live file first: each archive file goes to its old path, and where a live
/// file with other bytes is, the live file stays and the archive file goes into `.replaced/<time>/`;
/// the local files come back from `archive/local`; the ticket lines join through
/// `tickets::join_lines_back`. Else the move in is finished: live copies with the same bytes go, the
/// local files move to `archive/local/<task>`, and the live lines of the ticket leave the live file.
/// It calls no task read: the join runs under the read lock.
pub(crate) fn settle(project: &Project, tasks: &BTreeSet<String>, tickets_changed: bool) -> Settled {
    let mut settled = Settled::default();
    if tasks.is_empty() && !tickets_changed {
        return settled;
    }
    let months = read_months(project);
    let mut units: BTreeMap<String, BTreeSet<String>> = tasks.iter().map(|task| (task.clone(), BTreeSet::new())).collect();
    if tickets_changed && !months.tickets.is_empty() {
        for id in tickets::named_ids(project) {
            if let Some(ticket) = months.tickets.get(&id) {
                units.entry(ticket.task_name().to_string()).or_default();
            }
        }
    }
    for (id, ticket) in &months.tickets {
        if let Some(ids) = units.get_mut(ticket.task_name()) {
            ids.insert(id.clone());
        }
    }
    let aside_name = replaced_name();
    for (task, ids) in units {
        match settle_unit(project, &task, &ids, &months, &aside_name) {
            Ok(Some(true)) => settled.came_back.push(task),
            Ok(Some(false)) => settled.went_in.push(task),
            Ok(None) => {}
            Err(error) => settled.failed.push((task, error)),
        }
    }
    settled
}

/// One unit of `settle`: gives whether it came back (true) or went in (false), none when nothing
/// moved.
fn settle_unit(project: &Project, task: &str, ids: &BTreeSet<String>, months: &Months, aside_name: &str) -> Result<Option<bool>, String> {
    check_ticket(task)?;
    let base = task_dir(project, task);
    if ids.is_empty() && !holds_files(&base, true) {
        return Ok(None);
    }
    let no_lines = Vec::new();
    let archived_lines = |id: &str| months.lines.get(id).unwrap_or(&no_lines);
    let live_lines: Vec<(&String, Vec<String>)> = ids.iter().map(|id| (id, tickets::lines_of(project, id))).collect();
    let new_line = live_lines.iter().any(|(id, lines)| lines.iter().any(|line| !archived_lines(id).iter().any(|known| known == line.trim_end())));
    let paths = task_paths(project, task);
    let new_file = paths.iter().filter(|path| !path.local).any(|path| differs(&project.reports.join(&path.rel), &base.join(&path.rel)));
    let mut moved = Moved::default();
    if new_line || new_file {
        // The way back, the live file first.
        for dir in [base.clone(), local_dir(project, task)] {
            let mut entries: Vec<_> = fs::read_dir(&dir).into_iter().flatten().flatten().map(|entry| entry.file_name()).filter(|name| name != ".replaced").collect();
            if entries.is_empty() {
                continue;
            }
            entries.sort();
            let _mark = ArchiveMark::new(project);
            let aside = dir.join(".replaced").join(aside_name);
            for entry in entries {
                move_path(&dir.join(&entry), &project.reports.join(&entry), &aside, Path::new(&entry), true, &mut moved)?;
            }
            // The empty folder of the task goes; a folder with replaced files stays.
            let _ = fs::remove_dir(&dir);
        }
        for (id, live) in &live_lines {
            let archived = archived_lines(id);
            if archived.iter().any(|line| !live.iter().any(|known| known.trim_end() == line)) && tickets::join_lines_back(project, id, archived)? {
                moved.lines += 1;
            }
        }
        return Ok((moved != Moved::default()).then_some(true));
    }
    // The move in is finished: the file loop of `move_in`, then the lines.
    let live_any = live_lines.iter().any(|(_, lines)| !lines.is_empty());
    if paths.is_empty() && !live_any {
        return Ok(None);
    }
    let _mark = ArchiveMark::new(project);
    if paths.iter().any(|path| path.local) {
        ignore_local(project)?;
    }
    for path in &paths {
        let dir = if path.local { local_dir(project, task) } else { base.clone() };
        let aside = dir.join(".replaced").join(aside_name);
        move_path(&project.reports.join(&path.rel), &dir.join(&path.rel), &aside, Path::new(&path.rel), false, &mut moved)?;
    }
    for (id, lines) in &live_lines {
        if lines.is_empty() {
            continue;
        }
        let Some(ticket) = months.tickets.get(id.as_str()) else { continue };
        let month = month_file(project, ticket);
        moved.lines += tickets::take_lines(project, std::slice::from_ref(id), |lines| add_to_month(&month, lines))?.len();
    }
    Ok((moved != Moved::default()).then_some(false))
}

/// The names of each month file, kept while its modified time and its length stay (a month file
/// only grows). The only state of this module for the whole process.
type KeptNames = HashMap<PathBuf, (Option<SystemTime>, u64, HashSet<String>)>;
static KEPT: Mutex<Option<KeptNames>> = Mutex::new(None);

/// The names that stay taken: the folder names of `archive/tasks/` and `archive/local/`, and the
/// ids and the task names of the tickets of the month files.
pub(crate) fn taken_names(project: &Project) -> HashSet<String> {
    let mut names = HashSet::new();
    for dir in [archive_dir(project).join("tasks"), local_root(project)] {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                names.insert(entry.file_name().to_string_lossy().into_owned());
            }
        }
    }
    let files = month_files(project);
    if files.is_empty() {
        return names;
    }
    let mut kept = KEPT.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let kept = kept.get_or_insert_with(HashMap::new);
    for path in files {
        let Ok(meta) = path.metadata() else { continue };
        let stamp = (meta.modified().ok(), meta.len());
        let fresh = kept.get(&path).is_some_and(|(modified, len, _)| (*modified, *len) == stamp);
        if !fresh {
            let of_file: HashSet<String> = month_tickets(&path).iter().flat_map(|ticket| [ticket.id.clone(), ticket.task_name().to_string()]).collect();
            kept.insert(path.clone(), (stamp.0, stamp.1, of_file));
        }
        if let Some((_, _, of_file)) = kept.get(&path) {
            names.extend(of_file.iter().cloned());
        }
    }
    names
}

/// A finished task moves into the archive this long after its last change: 14 days (decision 1 of
/// the plan of ticket finished-tasks-move-to-an-archive). It is the age of a project at the start:
/// the setting `archiveAgeDays` of `options.json` replaces it (ticket
/// the-archive-runs-by-itself-with-the), and `archive_old` and `archive_daily` of `pipeline.rs`
/// take the age from there.
pub(crate) const OLD_AGE_MS: u64 = 14 * 24 * 3600 * 1000;

/// What the choice of the old tasks knows of one task (ticket dispatch-finds-the-tasks-that-are-old).
/// `archive_old` of `pipeline.rs` builds it from the task read.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TaskAge {
    pub(crate) name: String,
    /// The rule `task_finished` of the task read: no run can be going on, and the task ended.
    pub(crate) finished: bool,
    /// The task waits: for an answer, a permission, the merge of other tasks, the Merge click or
    /// its checks.
    pub(crate) waits: bool,
    /// The newest change time of its live files (`newest_change`), in milliseconds since the Unix
    /// epoch. `u64::MAX` for a task that stays for another reason: nobody asks its files.
    pub(crate) newest: u64,
}

/// The newest change time of the live paths of a task (`task_paths`), in milliseconds since the Unix
/// epoch: the time of each path itself, with no walk into a folder. 0 without a path; a path whose
/// time cannot be read counts as changed now.
pub(crate) fn newest_change(project: &Project, task: &str) -> u64 {
    let millis = |rel: &str| {
        let modified = project.reports.join(rel).symlink_metadata().and_then(|meta| meta.modified()).ok()?;
        modified.duration_since(std::time::UNIX_EPOCH).ok().map(|time| time.as_millis() as u64)
    };
    task_paths(project, task).iter().map(|path| millis(&path.rel).unwrap_or(u64::MAX)).max().unwrap_or(0)
}

/// The ended workers of archived tasks in the list of Claude Code (ticket
/// the-workers-of-an-archived-task-leave; `docs/archive.md`, section "The workers of an archived
/// task"): the ids that `workers_leave` of `pipeline.rs` removes with `claude rm`. `sessions` is
/// the parsed list of `claude agents --json --all`. `root` and `work` are the project folder and
/// its folder of the work folders as the `cwd` of the entries names them: a copy of a project
/// gives the folders of its source. No command and no clock of its own. An entry is chosen when:
/// - it is a background session with a valid id and a `cwd`;
/// - its `cwd` is `root`, or a folder with a name of digits directly in `work` (compared as in
///   `running_worker_in`: no case, `/` for `\`, no prefix `//?/`);
/// - its name is `<t> [plan]` or `<t> [work]`, or the bare `<t>` whose session id stands in the
///   archived session file `archive/tasks/<t>/<t>.session`;
/// - `<t>` is archived (its archive folder holds a file outside `.replaced`) and not live: no path
///   of `task_paths`, and no open ticket with `<t>` as its id or its task name;
/// - it ended (`done`, `failed` or `stopped`) and has no process (`pid`);
/// - it started `age` milliseconds before `now` or earlier.
pub(crate) fn old_workers(sessions: &[serde_json::Value], project: &Project, root: &Path, work: &Path, now: u64, age: u64) -> Vec<String> {
    use crate::core::chats::check_session_id;
    let folder = |path: &str| {
        let path = path.replace('\\', "/").to_lowercase();
        let path = path.strip_prefix("//?/").unwrap_or(&path);
        path.trim_end_matches('/').to_string()
    };
    let root = folder(&root.to_string_lossy());
    let work = folder(&work.to_string_lossy());
    let mut open: HashSet<String> = HashSet::new();
    for ticket in tickets::read(project) {
        if ticket.status != tickets::DONE && ticket.status != tickets::CANCELED {
            open.insert(ticket.task_name().to_string());
            open.insert(ticket.id);
        }
    }
    // The answer of each task, asked once.
    let mut gone: HashMap<String, bool> = HashMap::new();
    let mut chosen = Vec::new();
    for session in sessions {
        let text = |key: &str| session.get(key).and_then(serde_json::Value::as_str);
        let (Some(id), Some(cwd), Some(name)) = (text("id"), text("cwd"), text("name")) else { continue };
        if text("kind") != Some("background") || check_session_id(id).is_err() {
            continue;
        }
        let cwd = folder(cwd);
        let in_work = cwd.strip_prefix(&work).and_then(|rest| rest.strip_prefix('/')).is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()));
        if cwd != root && !in_work {
            continue;
        }
        if !matches!(text("state"), Some("done" | "failed" | "stopped")) || session.get("pid").is_some_and(|pid| !pid.is_null()) {
            continue;
        }
        let Some(started) = session.get("startedAt").and_then(serde_json::Value::as_u64) else { continue };
        if now.saturating_sub(started) < age {
            continue;
        }
        let (task, bare) = match name.strip_suffix(" [plan]").or_else(|| name.strip_suffix(" [work]")) {
            Some(task) => (task, false),
            None => (name, true),
        };
        if check_ticket(task).is_err() {
            continue;
        }
        let archived = *gone.entry(task.to_string()).or_insert_with(|| {
            (holds_files(&task_dir(project, task), true) || holds_files(&local_dir(project, task), true)) && task_paths(project, task).is_empty() && !open.contains(task)
        });
        if !archived {
            continue;
        }
        if bare {
            let Some(session_id) = text("sessionId") else { continue };
            let file = fs::read_to_string(task_dir(project, task).join(format!("{task}.session"))).unwrap_or_default();
            if !file.split_whitespace().any(|word| word == session_id) {
                continue;
            }
        }
        chosen.push(id.to_string());
    }
    chosen
}

/// One unit of a move in: `name` is what `move_in` gets, the id of a ticket or the name of a task
/// without a ticket; `task` is the name of its task.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Unit {
    pub(crate) name: String,
    pub(crate) task: String,
    /// The unit is a ticket of the live file.
    pub(crate) ticket: bool,
}

/// How many units stay, by the first reason that keeps each: a ticket with its task counts once.
#[derive(serde::Serialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct Stayed {
    /// The ticket is not in Done or Canceled, or a run of the task can be going on.
    pub(crate) open: usize,
    /// The task waits for an answer, a permission, a merge or its checks.
    pub(crate) waits: usize,
    /// The last change is younger than the age.
    pub(crate) young: usize,
    /// The unit could move, but a ticket that stays holds it: a member of its family, a ticket
    /// that comes after it, or a ticket with the same task or with the name of the task as its id.
    pub(crate) linked: usize,
}

/// The result of `choose`: the units in the order of the moves, and what stays.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Choice {
    pub(crate) units: Vec<Unit>,
    pub(crate) stayed: Stayed,
}

/// The choice of the old tasks (ticket dispatch-finds-the-tasks-that-are-old), with no look at the
/// disk. `tickets` are the tickets of the live file, `tasks` the facts of the tasks, `now` and `age`
/// are in milliseconds, and `kept` holds the unit names that cannot move (a move of them failed):
/// they count in no reason.
///
/// A unit is a ticket in Done or Canceled with the task that it names, or a finished task that no
/// ticket names. It can move when its task, if it has one, is finished and waits for nothing, and
/// the newest of the last ticket line and the task files is `age` old or older. A closed ticket
/// without a task moves too (user decision 1), and no topic group keeps a ticket (user decision 2).
///
/// The links, repeated until nothing changes: a parent and its parts move only together, as the
/// tickets of one task do; a ticket stays while a ticket that stays comes after it, so the fold of
/// the live file drops no arrow. A task without a ticket stays when a ticket has its name as id:
/// `move_in` would take that ticket.
///
/// The order: a ticket before each ticket that it comes after, a part before its parent, else the
/// order of the file; the tasks without a ticket last.
pub(crate) fn choose(tickets: &[Ticket], tasks: &[TaskAge], now: u64, age: u64, kept: &HashSet<String>) -> Choice {
    let task_of: HashMap<&str, &TaskAge> = tasks.iter().map(|task| (task.name.as_str(), task)).collect();
    let old = |newest: u64| now.saturating_sub(newest) >= age;
    let mut stayed = Stayed::default();
    // The own tests of each ticket.
    let mut chosen: Vec<bool> = Vec::with_capacity(tickets.len());
    for ticket in tickets {
        let task = task_of.get(ticket.task_name());
        let closed = ticket.status == tickets::DONE || ticket.status == tickets::CANCELED;
        let moves = if kept.contains(&ticket.id) {
            false
        } else if !closed || task.is_some_and(|task| !task.finished) {
            stayed.open += 1;
            false
        } else if task.is_some_and(|task| task.waits) {
            stayed.waits += 1;
            false
        } else if !old(ticket.updated.max(task.map_or(0, |task| task.newest))) {
            stayed.young += 1;
            false
        } else {
            true
        };
        chosen.push(moves);
    }
    // The links: the groups that move only together, and the arrows.
    let at_of: HashMap<&str, usize> = tickets.iter().enumerate().map(|(at, ticket)| (ticket.id.as_str(), at)).collect();
    let mut families: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut of_task: HashMap<&str, Vec<usize>> = HashMap::new();
    for (at, ticket) in tickets.iter().enumerate() {
        of_task.entry(ticket.task_name()).or_default().push(at);
        if !ticket.parent.is_empty() {
            let family = families.entry(ticket.parent.as_str()).or_default();
            if family.is_empty() {
                family.extend(at_of.get(ticket.parent.as_str()).copied());
            }
            family.push(at);
        }
    }
    let groups: Vec<&Vec<usize>> = families.values().chain(of_task.values().filter(|group| group.len() > 1)).collect();
    loop {
        let mut changed = false;
        for group in &groups {
            if group.iter().all(|at| chosen[*at]) {
                continue;
            }
            for at in group.iter().filter(|at| chosen[**at]).copied().collect::<Vec<_>>() {
                chosen[at] = false;
                stayed.linked += 1;
                changed = true;
            }
        }
        for other in 0..tickets.len() {
            if chosen[other] {
                continue;
            }
            for id in &tickets[other].after {
                let Some(at) = at_of.get(id.as_str()).copied() else { continue };
                if chosen[at] {
                    chosen[at] = false;
                    stayed.linked += 1;
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    // The order of the tickets: `next[x]` holds the tickets that move after `x`.
    let mut next: Vec<Vec<usize>> = vec![Vec::new(); tickets.len()];
    let mut waits: Vec<usize> = vec![0; tickets.len()];
    for (at, ticket) in tickets.iter().enumerate().filter(|(at, _)| chosen[*at]) {
        let parent = (!ticket.parent.is_empty()).then_some(ticket.parent.as_str());
        for id in ticket.after.iter().map(String::as_str).chain(parent) {
            let Some(later) = at_of.get(id).copied().filter(|later| chosen[*later] && *later != at) else { continue };
            if !next[at].contains(&later) {
                next[at].push(later);
                waits[later] += 1;
            }
        }
    }
    let mut left: BTreeSet<usize> = (0..tickets.len()).filter(|at| chosen[*at]).collect();
    let mut ready: BTreeSet<usize> = left.iter().copied().filter(|at| waits[*at] == 0).collect();
    let mut units = Vec::new();
    // A loop of arrows leaves no ticket ready: the first of the file goes then.
    while let Some(at) = ready.pop_first().or_else(|| left.first().copied()) {
        if !left.remove(&at) {
            continue;
        }
        units.push(Unit { name: tickets[at].id.clone(), task: tickets[at].task_name().to_string(), ticket: true });
        for later in &next[at] {
            waits[*later] = waits[*later].saturating_sub(1);
            if waits[*later] == 0 && left.contains(later) {
                ready.insert(*later);
            }
        }
    }
    // The tasks without a ticket, last.
    for task in tasks {
        if of_task.contains_key(task.name.as_str()) || kept.contains(&task.name) {
            continue;
        }
        if !task.finished {
            stayed.open += 1;
        } else if task.waits {
            stayed.waits += 1;
        } else if !old(task.newest) {
            stayed.young += 1;
        } else if at_of.contains_key(task.name.as_str()) {
            stayed.linked += 1;
        } else {
            units.push(Unit { name: task.name.clone(), task: task.name.clone(), ticket: false });
        }
    }
    Choice { units, stayed }
}

/// The note of the setup time: the oldest creation time of the state files that moved into the
/// archive, in milliseconds since the Unix epoch. `setup_time` of the task read takes it, so the
/// setup time of the project stays when its oldest state files leave the live folder. The folder
/// `work` stays on this computer, and the look of the task read lists it.
pub(crate) fn setup_note(project: &Project) -> PathBuf {
    project.work_dir().join("archive-setup.txt")
}

/// The time of the text of the setup note; none for a text that is no number.
pub(crate) fn setup_note_of(text: &str) -> Option<u64> {
    text.trim_start_matches('\u{feff}').trim().parse().ok()
}

/// Before the state files of `tasks` move: writes the oldest of their creation times into the setup
/// note, when it is older than the note. Nothing where the file system gives no creation time.
pub(crate) fn keep_setup_time<'a>(project: &Project, tasks: impl Iterator<Item = &'a str>) -> Result<(), String> {
    let created = |task: &str| {
        let created = fs::metadata(project.reports.join(format!("{task}.state"))).and_then(|meta| meta.created()).ok()?;
        created.duration_since(std::time::UNIX_EPOCH).ok().map(|time| time.as_millis() as u64)
    };
    let Some(oldest) = tasks.filter_map(created).min() else { return Ok(()) };
    let path = setup_note(project);
    if fs::read_to_string(&path).ok().and_then(|text| setup_note_of(&text)).is_some_and(|note| note <= oldest) {
        return Ok(());
    }
    crate::core::pipeline::write_file(&path, &format!("{oldest}\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::pipeline::write_file;
    use std::collections::BTreeMap;

    /// A scratch project in the temp folder, in no git repository, with its task folder.
    fn scratch(name: &str) -> (Project, PathBuf) {
        let nanos = SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let base = std::env::temp_dir().join(format!("dispatch-archive-{name}-{nanos}"));
        let root = base.join("proj");
        fs::create_dir_all(root.join(".dispatch")).unwrap();
        (Project::scratch(root.clone(), root.join(".dispatch")), base)
    }

    fn open_line(id: &str, ts: &str, status: &str) -> String {
        format!(r#"{{"op":"open","id":"{id}","ts":"{ts}","title":"Title of {id}","type":"feature","summary":"words of {id}","tags":[],"status":"{status}","order":1}}"#)
    }

    fn close_line(id: &str, ts: &str, resolution: &str) -> String {
        format!(r#"{{"op":"close","ref":"{id}","ts":"{ts}","resolution":"{resolution}"}}"#)
    }

    /// The live file of the tests: `t-1` done (opened in November), `t-1-other` done, `t-open` in
    /// progress, `t-gone` canceled (opened in October); the lines of the tickets mix.
    fn ticket_lines() -> Vec<String> {
        vec![
            open_line("t-1", "2026-11-03T10:00:00.000Z", "new"),
            open_line("t-1-other", "2026-11-04T10:00:00.000Z", "new"),
            r#"{"op":"status","ref":"t-1","ts":"2026-11-05T10:00:00.000Z","status":"in_progress"}"#.to_string(),
            open_line("t-open", "2026-11-06T10:00:00.000Z", "in_progress"),
            close_line("t-1-other", "2026-11-07T10:00:00.000Z", "done"),
            close_line("t-1", "2026-11-08T10:00:00.000Z", "done"),
            open_line("t-gone", "2026-10-01T10:00:00.000Z", "new"),
            close_line("t-gone", "2026-10-02T10:00:00.000Z", "canceled"),
        ]
    }

    /// The task files of `task`: each kind of file in git and on this computer.
    fn task_files(project: &Project, task: &str) {
        let r = &project.reports;
        for kind in TASK_FILE_KINDS.iter().chain(&["reply"]) {
            write_file(&r.join(format!("{task}.{kind}")), &format!("{kind} of {task}\n")).unwrap();
        }
        for dir in ["plans", "briefs", "logs"] {
            write_file(&r.join(dir).join(format!("{task}.md")), &format!("{dir} of {task}\n")).unwrap();
        }
        write_file(&r.join("proof").join(task).join("run.mjs"), "run\n").unwrap();
        write_file(&r.join("proof").join(task).join("scripts").join("a").join("b.txt"), "deep\n").unwrap();
        write_file(&r.join("checks").join(task).join("1.log"), "check\n").unwrap();
        write_file(&r.join("measure").join(task).join("out.txt"), "measure\n").unwrap();
        write_file(&r.join("merge").join(format!("{task}.log")), "gate\n").unwrap();
        write_file(&r.join("merge").join(format!("{task}-1.log")), "gate 1\n").unwrap();
        write_file(&r.join("run-settings").join(format!("{task}.json")), "{}\n").unwrap();
        write_file(&r.join("run-settings").join(format!("{task}.reads.md")), "reads\n").unwrap();
        write_file(&r.join("work").join(format!("{task}.setup-error")), "error\n").unwrap();
    }

    /// Each file below `.dispatch` with its bytes, by its path below `.dispatch`.
    fn tree(project: &Project) -> BTreeMap<String, Vec<u8>> {
        fn walk(dir: &Path, project: &Project, out: &mut BTreeMap<String, Vec<u8>>) {
            for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, project, out);
                } else {
                    out.insert(rel_of(project, &path), fs::read(&path).unwrap());
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(&project.reports, project, &mut out);
        out
    }

    /// The tree with each archive path turned back into its old path, without the ticket files and
    /// the ignore file of the local archive.
    fn old_paths(project: &Project) -> BTreeMap<String, Vec<u8>> {
        tree(project)
            .into_iter()
            .filter(|(rel, _)| rel != "tickets.jsonl" && !rel.starts_with("archive/tickets/") && rel != "archive/local/.gitignore")
            .map(|(rel, bytes)| {
                let back = ["archive/tasks/", "archive/local/"].iter().find_map(|base| rel.strip_prefix(base).and_then(|rest| rest.split_once('/')).map(|(_, rest)| rest.to_string()));
                (back.unwrap_or(rel), bytes)
            })
            .collect()
    }

    fn by_id(mut list: Vec<Ticket>) -> Vec<Ticket> {
        list.sort_by(|one, two| one.id.cmp(&two.id));
        list
    }

    fn live_text(project: &Project) -> String {
        fs::read_to_string(project.tickets_file()).unwrap()
    }

    fn set_up(name: &str) -> (Project, PathBuf) {
        let (project, base) = scratch(name);
        write_file(&project.tickets_file(), &format!("{}\n", ticket_lines().join("\n"))).unwrap();
        for task in ["t-1", "t-1-other", "t-open"] {
            task_files(&project, task);
        }
        (project, base)
    }

    #[test]
    fn archive_a_move_loses_no_file_and_no_line() {
        let (project, base) = set_up("lose-nothing");
        let files_before = old_paths(&project);
        let tickets_before = by_id(tickets::read(&project));
        let text_before = live_text(&project);
        let moved = move_in(&project, "t-1").unwrap();
        assert_eq!(moved.lines, 3, "{moved:?}");
        assert_eq!(moved.replaced, 0, "{moved:?}");
        // No file is lost, and only the files of t-1 moved.
        assert_eq!(old_paths(&project), files_before);
        let after = tree(&project);
        for (rel, _) in &after {
            if rel.starts_with("archive/") {
                assert!(rel.starts_with("archive/tasks/t-1/") || rel.starts_with("archive/local/t-1/") || rel.starts_with("archive/tickets/") || rel == "archive/local/.gitignore", "{rel}");
            } else {
                assert!(!rel.contains("t-1.") && !rel.contains("t-1/") && rel != "merge/t-1-1.log", "a file of t-1 stayed live: {rel}");
            }
        }
        for rel in ["t-1-other.md", "t-1-other.state", "plans/t-1-other.md", "proof/t-1-other/run.mjs", "t-open.state", "merge/t-1-other.log"] {
            assert!(after.contains_key(rel), "{rel} moved");
        }
        for rel in ["archive/tasks/t-1/plans/t-1.md", "archive/tasks/t-1/t-1.md", "archive/tasks/t-1/proof/t-1/run.mjs", "archive/tasks/t-1/logs/t-1.md", "archive/tasks/t-1/t-1.reply"] {
            assert!(after.contains_key(rel), "{rel} missing");
        }
        // The ticket lines: the live file loses exactly the lines of t-1, every other line stays.
        let expected: String = text_before.split_inclusive('\n').filter(|line| !names(line, "t-1")).collect();
        assert_eq!(live_text(&project), expected);
        let month = fs::read_to_string(project.reports.join("archive").join("tickets").join("2026-11.jsonl")).unwrap();
        let of_ticket: Vec<&str> = text_before.lines().filter(|line| names(line, "t-1")).collect();
        assert_eq!(month.lines().collect::<Vec<_>>(), of_ticket);
        let mut together = tickets::read(&project);
        together.extend(month_tickets(&project.reports.join("archive").join("tickets").join("2026-11.jsonl")));
        assert_eq!(by_id(together), tickets_before);
        // A second move of the same name finds no ticket and no file.
        assert!(move_in(&project, "t-1").is_err());
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn archive_a_move_and_the_way_back_give_the_same_tree() {
        let (project, base) = set_up("way-back");
        let files_before: BTreeMap<String, Vec<u8>> = tree(&project).into_iter().filter(|(rel, _)| rel != "tickets.jsonl").collect();
        let tickets_before = by_id(tickets::read(&project));
        move_in(&project, "t-1").unwrap();
        move_in(&project, "t-gone").unwrap();
        let month = project.reports.join("archive").join("tickets").join("2026-11.jsonl");
        let month_before = fs::read_to_string(&month).unwrap();
        let back = move_back(&project, "t-1").unwrap();
        assert_eq!(back.lines, 3, "{back:?}");
        move_back(&project, "t-gone").unwrap();
        let files_after: BTreeMap<String, Vec<u8>> = tree(&project).into_iter().filter(|(rel, _)| rel != "tickets.jsonl" && !rel.starts_with("archive/")).collect();
        assert_eq!(files_after, files_before);
        assert!(!project.reports.join("archive").join("tasks").join("t-1").exists(), "the empty folder of the task stayed");
        assert_eq!(by_id(tickets::read(&project)), tickets_before);
        // The month file keeps its lines.
        assert_eq!(fs::read_to_string(&month).unwrap(), month_before);
        // Live wins: a second way back puts no line in again.
        let text = live_text(&project);
        assert!(move_back(&project, "t-1").unwrap().lines == 0);
        assert_eq!(live_text(&project), text);
        // A second move in after the way back adds no double line to the month file.
        move_in(&project, "t-1").unwrap();
        assert_eq!(fs::read_to_string(&month).unwrap(), month_before);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn archive_a_second_move_finishes_a_move_that_stopped_half_way() {
        let (project, base) = set_up("half-way");
        let r = project.reports.clone();
        let files_before = old_paths(&project);
        // The half state, built by hand: the month file has the lines, a part of the proof and of the
        // logs moved, and the archive has an older plan with other bytes.
        let month = r.join("archive").join("tickets").join("2026-11.jsonl");
        let lines: Vec<String> = live_text(&project).lines().filter(|line| names(line, "t-1")).map(str::to_string).collect();
        write_file(&month, &format!("{}\n", lines.join("\n"))).unwrap();
        let archived = task_dir(&project, "t-1");
        fs::create_dir_all(archived.join("proof").join("t-1")).unwrap();
        fs::rename(r.join("proof").join("t-1").join("run.mjs"), archived.join("proof").join("t-1").join("run.mjs")).unwrap();
        write_file(&archived.join("logs").join("t-1.md"), "logs of t-1\n").unwrap();
        write_file(&archived.join("plans").join("t-1.md"), "an older plan\n").unwrap();
        let moved = move_in(&project, "t-1").unwrap();
        assert_eq!(moved.replaced, 1, "{moved:?}");
        // The older plan is in `.replaced/<time>/`, and the archive has the live plan.
        let replaced: Vec<PathBuf> = fs::read_dir(archived.join(".replaced")).unwrap().flatten().map(|entry| entry.path()).collect();
        assert_eq!(replaced.len(), 1);
        assert_eq!(fs::read_to_string(replaced[0].join("plans").join("t-1.md")).unwrap(), "an older plan\n");
        assert_eq!(fs::read_to_string(archived.join("plans").join("t-1.md")).unwrap(), "plans of t-1\n");
        // No file is lost: apart from the replaced plan, the tree is the tree before.
        let after: BTreeMap<String, Vec<u8>> = old_paths(&project).into_iter().filter(|(rel, _)| !rel.starts_with(".replaced/")).collect();
        assert_eq!(after, files_before);
        assert!(!r.join("proof").join("t-1").exists() && !r.join("logs").join("t-1.md").exists());
        // The month file holds each line once, and the live file has none of t-1.
        assert_eq!(fs::read_to_string(&month).unwrap().lines().collect::<Vec<_>>(), lines);
        assert!(!live_text(&project).lines().any(|line| names(line, "t-1")));
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn archive_the_way_back_puts_the_lines_in_front_of_a_stray_line() {
        let (project, base) = set_up("stray");
        move_in(&project, "t-1").unwrap();
        // A join of another computer left a status line of t-1 and no open line of it.
        let stray = r#"{"op":"status","ref":"t-1","ts":"2026-12-01T10:00:00.000Z","status":"backlog"}"#;
        let mut text = live_text(&project);
        text.push_str(stray);
        text.push('\n');
        write_file(&project.tickets_file(), &text).unwrap();
        assert!(!tickets::read(&project).iter().any(|ticket| ticket.id == "t-1"), "the fold drops a stray line");
        move_back(&project, "t-1").unwrap();
        let lines: Vec<String> = live_text(&project).lines().map(str::to_string).collect();
        let at = lines.iter().position(|line| line == stray).unwrap();
        assert_eq!(lines[at - 3..at].iter().filter(|line| names(line, "t-1")).count(), 3, "{lines:?}");
        let ticket = tickets::read(&project).into_iter().find(|ticket| ticket.id == "t-1").unwrap();
        assert_eq!(ticket.status, tickets::BACKLOG);
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn archive_the_names_stay_taken() {
        let (project, base) = scratch("taken");
        let cwd = project.root.to_string_lossy().into_owned();
        // A ticket whose task has another name: an update line gives the task.
        let lines = [
            open_line("one", "2026-11-03T10:00:00.000Z", "new"),
            open_line("two", "2026-11-04T10:00:00.000Z", "new"),
            r#"{"op":"update","ref":"two","ts":"2026-11-04T11:00:00.000Z","task":"two-task"}"#.to_string(),
            close_line("one", "2026-11-05T10:00:00.000Z", "done"),
            close_line("two", "2026-11-05T10:00:00.000Z", "done"),
        ];
        write_file(&project.tickets_file(), &format!("{}\n", lines.join("\n"))).unwrap();
        task_files(&project, "one");
        move_in(&project, "one").unwrap();
        move_in(&project, "two").unwrap();
        assert!(tickets::read(&project).is_empty());
        let names = taken_names(&project);
        assert!(names.contains("one") && names.contains("two") && names.contains("two-task"), "{names:?}");
        let again = tickets::ticket_add(cwd.clone(), "one".into(), None, None, None).unwrap();
        assert_eq!(again.id, "one-2");
        let task = tickets::ticket_add(cwd.clone(), "two task".into(), None, None, None).unwrap();
        assert_eq!(task.id, "two-task-2");
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn archive_a_ticket_that_is_not_done_or_canceled_is_refused() {
        let (project, base) = set_up("refused");
        let before = tree(&project);
        let error = move_in(&project, "t-open").unwrap_err();
        assert!(error.contains("not in Done or Canceled"), "{error}");
        assert_eq!(tree(&project), before, "a file or a line moved");
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn archive_the_local_files_go_below_archive_local() {
        let (project, base) = set_up("local");
        move_in(&project, "t-1").unwrap();
        let local = local_dir(&project, "t-1");
        for rel in ["checks/t-1/1.log", "merge/t-1.log", "merge/t-1-1.log", "measure/t-1/out.txt", "run-settings/t-1.json", "run-settings/t-1.reads.md", "work/t-1.setup-error"] {
            assert!(local.join(rel).is_file(), "{rel} is not below archive/local/t-1");
            assert!(!task_dir(&project, "t-1").join(rel).exists(), "{rel} is below archive/tasks/t-1");
        }
        assert_eq!(fs::read_to_string(project.reports.join("archive").join("local").join(".gitignore")).unwrap(), "*\n");
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn archive_a_gate_log_of_another_task_stays() {
        let (project, base) = set_up("gate-log");
        // The task t-1-2 has a state file: merge/t-1-2.log is its gate log.
        write_file(&project.reports.join("t-1-2.state"), "done\n").unwrap();
        write_file(&project.merge_dir().join("t-1-2.log"), "gate of t-1-2\n").unwrap();
        move_in(&project, "t-1").unwrap();
        assert!(project.merge_dir().join("t-1-2.log").is_file());
        assert!(local_dir(&project, "t-1").join("merge").join("t-1-1.log").is_file());
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn archive_the_month_comes_from_the_opening_time() {
        assert_eq!(month_of(0), "1970-01");
        let ticket = tickets::fold(&open_line("x", "2026-02-28T23:59:59.000Z", "new")).remove(0);
        assert_eq!(month_of(ticket.created), "2026-02");
    }

    // The choice of the old tasks (ticket dispatch-finds-the-tasks-that-are-old).
    const DAY: u64 = 24 * 3600 * 1000;
    /// The time of the choice in these tests, and its age.
    const NOW: u64 = 100 * DAY;
    const AGE: u64 = 14 * DAY;
    /// A change that is exactly the age old, and one that is one minute younger.
    const OLD: u64 = NOW - AGE;
    const YOUNG: u64 = OLD + 60_000;

    /// A ticket in Done whose last line has the time `updated`.
    fn done(id: &str, updated: u64) -> Ticket {
        let lines = [format!(r#"{{"op":"open","id":"{id}","ts":1,"title":"T","status":"in_progress"}}"#), format!(r#"{{"op":"close","ref":"{id}","ts":{updated},"resolution":"done"}}"#)];
        tickets::fold(&lines.join("\n")).remove(0)
    }

    /// A ticket In progress, opened long ago.
    fn open(id: &str) -> Ticket {
        tickets::fold(&format!(r#"{{"op":"open","id":"{id}","ts":1,"title":"T","status":"in_progress"}}"#)).remove(0)
    }

    /// A finished task that waits for nothing, with the newest change of its files.
    fn task(name: &str, newest: u64) -> TaskAge {
        TaskAge { name: name.to_string(), finished: true, waits: false, newest }
    }

    fn pick(tickets: &[Ticket], tasks: &[TaskAge]) -> Choice {
        choose(tickets, tasks, NOW, AGE, &HashSet::new())
    }

    fn unit_names(choice: &Choice) -> Vec<&str> {
        choice.units.iter().map(|unit| unit.name.as_str()).collect()
    }

    /// The age, the closed ticket, the run and the wait; a ticket without a task (user decision 1)
    /// and a task without a ticket move too, the task last.
    #[test]
    fn archive_the_choice_takes_only_the_old_finished_units() {
        let tickets = [done("t-old", OLD), done("t-minute", YOUNG), done("t-line", OLD), done("t-files", YOUNG), open("t-open"), done("t-run", OLD), done("t-ask", OLD), done("t-bare", OLD)];
        let tasks = [
            task("loose-old", OLD),
            task("t-old", OLD),
            task("t-minute", YOUNG),
            task("t-line", YOUNG),
            task("t-files", 1),
            task("t-open", 1),
            TaskAge { finished: false, ..task("t-run", 1) },
            TaskAge { waits: true, ..task("t-ask", 1) },
            TaskAge { finished: false, ..task("loose-run", 1) },
            TaskAge { waits: true, ..task("loose-ask", 1) },
            task("loose-young", YOUNG),
        ];
        let choice = pick(&tickets, &tasks);
        assert_eq!(unit_names(&choice), ["t-old", "t-bare", "loose-old"]);
        assert_eq!(choice.units[0], Unit { name: "t-old".into(), task: "t-old".into(), ticket: true });
        assert_eq!(choice.units[2], Unit { name: "loose-old".into(), task: "loose-old".into(), ticket: false });
        assert_eq!(choice.stayed, Stayed { open: 3, waits: 2, young: 4, linked: 0 });
        // One millisecond before the age a unit stays; a time that nobody asked is young.
        assert!(choose(&tickets[..1], &tasks[1..2], NOW - 1, AGE, &HashSet::new()).units.is_empty());
        assert!(pick(&[], &[task("loose", u64::MAX)]).units.is_empty());
        // A ticket with another task name takes the facts of that task.
        let named = Ticket { task: "other-name".into(), ..done("t-named", OLD) };
        assert_eq!(pick(std::slice::from_ref(&named), &[task("other-name", YOUNG)]).stayed.young, 1);
        assert_eq!(pick(&[named], &[task("other-name", OLD)]).units, [Unit { name: "t-named".into(), task: "other-name".into(), ticket: true }]);
    }

    /// A parent and its parts move together, the parts first, or not at all.
    #[test]
    fn archive_the_choice_moves_a_family_together_or_not_at_all() {
        let part = |id: &str, updated: u64| Ticket { parent: "p".into(), ..done(id, updated) };
        let family = |last: Ticket| [done("p", OLD), part("p-1", OLD), last];
        assert_eq!(unit_names(&pick(&family(part("p-2", OLD)), &[])), ["p-1", "p-2", "p"]);
        let young = pick(&family(part("p-2", YOUNG)), &[]);
        assert_eq!((unit_names(&young), young.stayed), (vec![], Stayed { young: 1, linked: 2, ..Stayed::default() }));
        let open_part = pick(&family(Ticket { parent: "p".into(), ..open("p-2") }), &[]);
        assert_eq!((unit_names(&open_part), open_part.stayed), (vec![], Stayed { open: 1, linked: 2, ..Stayed::default() }));
        // A parent that waits In progress for its parts keeps them.
        let waiting = pick(&[open("p"), part("p-1", OLD), part("p-2", OLD)], &[]);
        assert_eq!((unit_names(&waiting), waiting.stayed), (vec![], Stayed { open: 1, linked: 2, ..Stayed::default() }));
        // The parts of a parent that is not in the live file are a family too.
        assert_eq!(unit_names(&pick(&[part("p-1", OLD), part("p-2", OLD)], &[])), ["p-1", "p-2"]);
        assert!(pick(&[part("p-1", OLD), part("p-2", YOUNG)], &[]).units.is_empty());
        // Another old ticket of the file moves beside a family that stays.
        assert_eq!(unit_names(&pick(&[done("p", OLD), part("p-1", YOUNG), done("alone", OLD)], &[])), ["alone"]);
    }

    /// A ticket stays while a ticket that stays comes after it; two tickets that move keep their
    /// arrow, and the one that comes after moves first.
    #[test]
    fn archive_the_choice_drops_no_arrow_of_a_live_ticket() {
        let after = |ticket: Ticket, ids: &[&str]| Ticket { after: ids.iter().map(|id| id.to_string()).collect(), ..ticket };
        let held = pick(&[done("b", OLD), after(open("x"), &["b"])], &[]);
        assert_eq!((unit_names(&held), held.stayed), (vec![], Stayed { open: 1, linked: 1, ..Stayed::default() }));
        let by_young = pick(&[done("d", OLD), after(done("c", YOUNG), &["d"])], &[]);
        assert_eq!((unit_names(&by_young), by_young.stayed), (vec![], Stayed { young: 1, linked: 1, ..Stayed::default() }));
        assert_eq!(unit_names(&pick(&[done("f", OLD), after(done("e", OLD), &["f"])], &[])), ["e", "f"]);
        // A chain: the open ticket keeps `g`, and `g` keeps `h`.
        let chain = pick(&[done("h", OLD), after(done("g", OLD), &["h"]), after(open("x"), &["g"])], &[]);
        assert_eq!((unit_names(&chain), chain.stayed), (vec![], Stayed { open: 1, linked: 2, ..Stayed::default() }));
        // The order: `c` comes after `b`, `b` after `a`; a ticket without an arrow keeps its place.
        let order = pick(&[done("a", OLD), done("b-free", OLD), after(done("b", OLD), &["a"]), after(done("c", OLD), &["b"])], &[]);
        assert_eq!(unit_names(&order), ["b-free", "c", "b", "a"]);
        // A loop of arrows moves in the order of the file.
        assert_eq!(unit_names(&pick(&[after(done("a", OLD), &["b"]), after(done("b", OLD), &["a"])], &[])), ["a", "b"]);
        // An arrow to a part: the part moves before its parent, and after the ticket that comes after it.
        let part = Ticket { parent: "p".into(), ..done("p-1", OLD) };
        assert_eq!(unit_names(&pick(&[done("p", OLD), part, after(done("z", OLD), &["p-1"])], &[])), ["z", "p-1", "p"]);
    }

    /// A task without a ticket stays when a ticket has its name as id, and the tickets of one task
    /// move only together.
    #[test]
    fn archive_the_choice_takes_no_ticket_or_task_of_another_name() {
        let other = |ticket: Ticket, task: &str| Ticket { task: task.to_string(), ..ticket };
        let clash = pick(&[other(open("x"), "y")], &[task("x", OLD), task("y", OLD)]);
        assert_eq!((unit_names(&clash), clash.stayed), (vec![], Stayed { open: 1, linked: 1, ..Stayed::default() }));
        let shared = pick(&[other(done("a", OLD), "shared"), other(open("b"), "shared")], &[task("shared", OLD)]);
        assert_eq!((unit_names(&shared), shared.stayed), (vec![], Stayed { open: 1, linked: 1, ..Stayed::default() }));
        assert_eq!(unit_names(&pick(&[other(done("a", OLD), "shared"), other(done("b", OLD), "shared")], &[task("shared", OLD)])), ["a", "b"]);
    }

    /// A unit whose move failed counts as not movable and in no reason; the links hold for it.
    #[test]
    fn archive_the_choice_leaves_a_unit_whose_move_failed() {
        let tickets = [done("b", OLD), Ticket { after: vec!["b".into()], ..done("a", OLD) }, done("c", OLD)];
        let tasks = [task("loose", OLD)];
        let kept = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<HashSet<String>>();
        assert_eq!(unit_names(&pick(&tickets, &tasks)), ["a", "b", "c", "loose"]);
        let failed = choose(&tickets, &tasks, NOW, AGE, &kept(&["a"]));
        assert_eq!((unit_names(&failed), failed.stayed), (vec!["c", "loose"], Stayed { linked: 1, ..Stayed::default() }));
        // The ticket `a` takes its arrow with it: `b` stays and loses nothing.
        let later = choose(&tickets, &tasks, NOW, AGE, &kept(&["b", "loose"]));
        assert_eq!((unit_names(&later), later.stayed), (vec!["a", "c"], Stayed::default()));
    }

    /// The newest change of a task: the largest time of its live paths, the path itself.
    #[test]
    fn archive_the_newest_change_is_the_time_of_the_paths_themselves() {
        let (project, base) = scratch("newest");
        let set = |path: &Path, millis: u64| fs::OpenOptions::new().write(true).open(path).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_millis(millis)).unwrap();
        assert_eq!(newest_change(&project, "t-1"), 0);
        let (state, report, plan) = (project.reports.join("t-1.state"), project.reports.join("t-1.md"), project.plans().join("t-1.md"));
        for (path, millis) in [(&state, 5_000), (&report, 9_000), (&plan, 7_000)] {
            write_file(path, "x\n").unwrap();
            set(path, millis);
        }
        // The file of another task does not count.
        write_file(&project.reports.join("t-1-other.md"), "x\n").unwrap();
        assert_eq!(newest_change(&project, "t-1"), 9_000);
        // A folder counts with its own time: no walk into it.
        let inner = project.reports.join("proof").join("t-1").join("run.mjs");
        write_file(&inner, "run\n").unwrap();
        set(&inner, 9_000_000_000_000);
        let folder = fs::metadata(project.reports.join("proof").join("t-1")).unwrap().modified().unwrap().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        assert_eq!(newest_change(&project, "t-1"), folder);
        let _ = fs::remove_dir_all(base);
    }

    /// The setup note keeps the oldest creation time of the state files that move.
    #[test]
    fn archive_the_setup_note_keeps_the_oldest_state_file() {
        assert_eq!((setup_note_of("\u{feff}1234\n"), setup_note_of("soon"), setup_note_of("")), (Some(1234), None, None));
        let (project, base) = scratch("setup-note");
        let note = setup_note(&project);
        assert_eq!(note, project.reports.join("work").join("archive-setup.txt"));
        // No state file: no note.
        keep_setup_time(&project, ["t-none"].into_iter()).unwrap();
        assert!(!note.exists());
        let state = project.reports.join("t-1.state");
        write_file(&state, "working\n").unwrap();
        // A file system without creation times writes no note.
        let Some(created) = fs::metadata(&state).and_then(|meta| meta.created()).ok().and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()).map(|time| time.as_millis() as u64) else {
            keep_setup_time(&project, ["t-1"].into_iter()).unwrap();
            assert!(!note.exists());
            let _ = fs::remove_dir_all(base);
            return;
        };
        keep_setup_time(&project, ["t-none", "t-1"].into_iter()).unwrap();
        assert_eq!(setup_note_of(&fs::read_to_string(&note).unwrap()), Some(created));
        // An older note stays; a younger or a broken one is replaced.
        write_file(&note, &format!("{}\n", created - 1000)).unwrap();
        keep_setup_time(&project, ["t-1"].into_iter()).unwrap();
        assert_eq!(setup_note_of(&fs::read_to_string(&note).unwrap()), Some(created - 1000));
        for text in [format!("{}\n", created + 1000), "soon\n".to_string()] {
            write_file(&note, &text).unwrap();
            keep_setup_time(&project, ["t-1"].into_iter()).unwrap();
            assert_eq!(setup_note_of(&fs::read_to_string(&note).unwrap()), Some(created));
        }
        let _ = fs::remove_dir_all(base);
    }

    // The reads of the window Archive (ticket the-archive-list-in-the-window).

    /// The open line of a ticket with its title, its words and its type, and its close line as done.
    fn closed(id: &str, opened: &str, title: &str, words: &str, kind: &str, extra: &str) -> Vec<String> {
        vec![
            format!(r#"{{"op":"open","id":"{id}","ts":"{opened}","title":"{title}","type":"{kind}","summary":"{words}","tags":[],"status":"new"{extra}}}"#),
            close_line(id, &format!("{}T23:00:00.000Z", &opened[..10]), "done"),
        ]
    }

    fn write_month(project: &Project, month: &str, lines: &[String]) {
        write_file(&months_dir(project).join(format!("{month}.jsonl")), &format!("{}\n", lines.join("\n"))).unwrap();
    }

    fn ids(list: &[Ticket]) -> Vec<&str> {
        list.iter().map(|ticket| ticket.id.as_str()).collect()
    }

    /// An archive of two months: November holds `n-1` (its lines twice) and `n-2`; October holds
    /// `o-1`, `o-back` (live again) and `o-gone` (a delete line in the live file). September holds
    /// only a ticket that is live again. The live file has one more ticket.
    fn window_set_up(name: &str) -> (Project, PathBuf) {
        let (project, base) = scratch(name);
        let n1 = closed("n-1", "2026-11-03T10:00:00.000Z", "Lamp of the hall", "the green switch", "feature", "");
        let n2 = closed("n-2", "2026-11-09T10:00:00.000Z", "Door of the shed", "a red lock", "refactor", "");
        let o1 = closed("o-1", "2026-10-05T10:00:00.000Z", "Lamp of the yard", "the blue cable", "fix", "");
        let back = closed("o-back", "2026-10-07T10:00:00.000Z", "Lamp that came back", "live again", "feature", "");
        let gone = closed("o-gone", "2026-10-08T10:00:00.000Z", "Lamp that was deleted", "deleted", "feature", "");
        let september = closed("s-back", "2026-09-01T10:00:00.000Z", "Lamp of September", "live again", "feature", "");
        write_month(&project, "2026-11", &[n1.clone(), n2, n1].concat());
        write_month(&project, "2026-10", &[o1, back.clone(), gone].concat());
        write_month(&project, "2026-09", &september);
        let live = [back, september, vec![open_line("t-live", "2026-12-01T10:00:00.000Z", "new"), r#"{"op":"delete","ref":"o-gone","ts":"2026-12-02T10:00:00.000Z"}"#.to_string()]].concat();
        write_file(&project.tickets_file(), &format!("{}\n", live.join("\n"))).unwrap();
        (project, base)
    }

    /// Two month files give two months, newest first, with their counts. A ticket whose lines stand
    /// twice counts once; a ticket that is live again and a ticket with a delete line in the live
    /// file are in no month; a month without an archived ticket and a file with another name are
    /// not in the list.
    #[test]
    fn archive_the_months_come_newest_first_with_their_counts() {
        let (project, base) = window_set_up("months");
        write_file(&months_dir(&project).join("notes.jsonl"), &format!("{}\n", closed("x-1", "2026-08-01T10:00:00.000Z", "Stray", "", "fix", "").join("\n"))).unwrap();
        let reply = months_in(&project);
        let month = |month: &str, count: usize| ArchiveMonth { month: month.to_string(), count };
        assert_eq!(reply, ArchiveMonths { months: vec![month("2026-11", 2), month("2026-10", 1)], tasks: vec![] });
        assert_eq!(serde_json::to_value(&reply).unwrap(), serde_json::json!({ "months": [{ "month": "2026-11", "count": 2 }, { "month": "2026-10", "count": 1 }], "tasks": [] }));
        // An empty project has no month.
        let (empty, empty_base) = scratch("months-empty");
        assert_eq!(months_in(&empty), ArchiveMonths { months: vec![], tasks: vec![] });
        let _ = fs::remove_dir_all(base);
        let _ = fs::remove_dir_all(empty_base);
    }

    /// The tickets of one month: each ticket once, with the fields of its last line, newest opening
    /// first. A month name that is not four digits, `-`, two digits is refused.
    #[test]
    fn archive_the_tickets_of_a_month_come_once_newest_first() {
        let (project, base) = window_set_up("month");
        let month = months_dir(&project).join("2026-11.jsonl");
        let mut text = fs::read_to_string(&month).unwrap();
        text.push_str("{\"op\":\"update\",\"ref\":\"n-1\",\"ts\":\"2026-11-20T10:00:00.000Z\",\"title\":\"Lamp with a new name\"}\n");
        write_file(&month, &text).unwrap();
        let november = tickets_in(&project, "2026-11", "", TICKET_LIMIT).unwrap();
        assert_eq!((ids(&november.tickets), november.more), (vec!["n-2", "n-1"], 0));
        assert_eq!((november.tickets[1].title.as_str(), november.tickets[1].status.as_str(), november.tickets[1].kind.as_str()), ("Lamp with a new name", tickets::DONE, "feature"));
        assert_eq!(month_of(november.tickets[1].created), "2026-11");
        // October has one archived ticket: the two others are live or deleted.
        assert_eq!(ids(&tickets_in(&project, "2026-10", "", TICKET_LIMIT).unwrap().tickets), ["o-1"]);
        // A month without a file is empty; a search of blanks is no search.
        assert_eq!(tickets_in(&project, "2025-01", "  ", TICKET_LIMIT).unwrap(), ArchiveTickets { tickets: vec![], more: 0 });
        for bad in ["", "2026-1", "2026-111", "abcd-ef", "2026_11", "../2026-11", "2026-11.jsonl", "٢٠٢٦-11"] {
            assert_eq!(tickets_in(&project, bad, "", TICKET_LIMIT), Err(format!("invalid month: {bad}")), "{bad}");
        }
        let _ = fs::remove_dir_all(base);
    }

    /// A task folder of the archive that no archived ticket names is a task without a ticket, below
    /// `archive/tasks` or `archive/local`. A folder that holds only `.replaced`, an empty folder and
    /// the folder of the task of an archived ticket are not.
    #[test]
    fn archive_the_tasks_without_a_ticket_are_listed() {
        let (project, base) = window_set_up("loose");
        write_month(&project, "2026-08", &closed("a-1", "2026-08-02T10:00:00.000Z", "Other name", "", "fix", r#","task":"named-task""#));
        write_file(&task_dir(&project, "loose").join("loose.md"), "report\n").unwrap();
        write_file(&local_dir(&project, "loose-local").join("checks").join("loose-local").join("1.log"), "check\n").unwrap();
        write_file(&local_root(&project).join(".gitignore"), "*\n").unwrap();
        write_file(&task_dir(&project, "n-1").join("n-1.md"), "report\n").unwrap();
        write_file(&task_dir(&project, "named-task").join("named-task.md"), "report\n").unwrap();
        write_file(&task_dir(&project, "only-replaced").join(".replaced").join("20261101-100000000").join("x.md"), "aside\n").unwrap();
        fs::create_dir_all(task_dir(&project, "empty")).unwrap();
        // The ticket of this folder is live again: no archived ticket names it.
        write_file(&task_dir(&project, "o-back").join("o-back.md"), "report\n").unwrap();
        assert_eq!(months_in(&project).tasks, ["loose", "loose-local", "o-back"]);
        let _ = fs::remove_dir_all(base);
    }

    /// The search: a word of the title, of the words, of the id or of the type finds a ticket of
    /// each month, without case. Two words must both match. More than 200 matches give 200 and the
    /// count of the rest. A ticket that is live again is not found.
    #[test]
    fn archive_the_search_finds_a_ticket_of_each_month() {
        let (project, base) = window_set_up("search");
        let search = |text: &str| tickets_in(&project, "", text, TICKET_LIMIT).unwrap();
        // The title, newest opening first; the month name plays no part.
        assert_eq!(ids(&search("LAMP").tickets), ["n-1", "o-1"]);
        assert_eq!(ids(&tickets_in(&project, "2026-11", "lamp", TICKET_LIMIT).unwrap().tickets), ["n-1", "o-1"]);
        // The words, the id and the type.
        assert_eq!(ids(&search("cable").tickets), ["o-1"]);
        assert_eq!(ids(&search("N-2").tickets), ["n-2"]);
        assert_eq!(ids(&search("refactor").tickets), ["n-2"]);
        assert_eq!(ids(&search("fix").tickets), ["o-1"]);
        // Both words must match, in any field.
        assert_eq!(ids(&search("  lamp   green ").tickets), ["n-1"]);
        assert_eq!(ids(&search("lamp red").tickets), Vec::<&str>::new());
        assert_eq!(ids(&search("came back").tickets), Vec::<&str>::new());
        // 205 matches: the 200 newest and the count of the rest.
        let bulk: Vec<String> = (1..=205).flat_map(|at| closed(&format!("b-{at:03}"), &format!("2026-07-{:02}T10:{:02}:00.000Z", 1 + at / 60, at % 60), "Bulk ticket", "", "content", "")).collect();
        write_month(&project, "2026-07", &bulk);
        let many = search("bulk");
        assert_eq!((many.tickets.len(), many.more), (200, 5));
        assert_eq!((many.tickets[0].id.as_str(), many.tickets[199].id.as_str()), ("b-205", "b-006"));
        assert_eq!(serde_json::to_value(&many).unwrap()["more"], 5);
        let _ = fs::remove_dir_all(base);
    }

    /// The files of one task: the entries of the brief, the plan, the report and the log have their
    /// archive paths. The proof files come in path order, without the files below a folder
    /// `EBWebView`; more than 300 give 300 and the count of the rest. The family of a part holds
    /// its parent and the other parts, live or archived.
    #[test]
    fn archive_the_files_of_a_task_have_their_archive_paths() {
        let (project, base) = window_set_up("files");
        let part = |parent: &str, at: u32| format!(r#","parent":"{parent}","part":{at}"#);
        let family = [
            closed("p", "2026-06-01T10:00:00.000Z", "Parent", "", "feature", ""),
            closed("p-1", "2026-06-02T10:00:00.000Z", "Part one", "", "feature", &part("p", 1)),
            closed("p-other", "2026-06-03T10:00:00.000Z", "Part of another", "", "feature", &part("q", 1)),
            closed("tk", "2026-06-04T10:00:00.000Z", "Other task name", "", "feature", r#","task":"named""#),
        ]
        .concat();
        write_month(&project, "2026-06", &family);
        let mut live = fs::read_to_string(project.tickets_file()).unwrap();
        live.push_str(&format!("{}\n", closed("p-2", "2026-06-05T10:00:00.000Z", "Part two", "", "feature", &part("p", 2)).join("\n")));
        write_file(&project.tickets_file(), &live).unwrap();
        let dir = task_dir(&project, "p-1");
        let text = |path: &Path| path.to_string_lossy().into_owned();
        for rel in ["briefs/p-1.md", "plans/p-1.md", "p-1.md", "logs/p-1.md", "p-1.state", "proof/p-1/shot.png", "proof/p-1/a/run.mjs", "proof/p-1/EBWebView/Default/data.bin", "proof/p-1/profile/EBWebView/x.txt", "proof/p-1-other/no.txt"] {
            write_file(&dir.join(rel), "x\n").unwrap();
        }
        let view = serde_json::to_value(task_in(&project, "p-1", PROOF_LIMIT).unwrap()).unwrap();
        assert_eq!((view["task"].as_str(), view["ticket"]["id"].as_str(), view["ticket"]["title"].as_str()), (Some("p-1"), Some("p-1"), Some("Part one")));
        for (key, file, kind) in [("brief", dir.join("briefs").join("p-1.md"), "markdown"), ("plan", dir.join("plans").join("p-1.md"), "markdown"), ("report", dir.join("p-1.md"), "markdown"), ("log", dir.join("logs").join("p-1.md"), "markdown")] {
            assert_eq!((view[key]["path"].as_str(), view[key]["kind"].as_str()), (Some(text(&file).as_str()), Some(kind)), "{key}");
        }
        let proof_dir = dir.join("proof").join("p-1");
        assert_eq!(view["proofDir"].as_str(), Some(text(&proof_dir).as_str()));
        let proof: Vec<&str> = view["proof"].as_array().unwrap().iter().map(|entry| entry["path"].as_str().unwrap()).collect();
        assert_eq!(proof, [text(&proof_dir.join("a").join("run.mjs")), text(&proof_dir.join("shot.png"))]);
        assert_eq!((view["proof"][1]["kind"].as_str(), view["proofMore"].as_u64()), (Some("image"), Some(0)));
        // The family: the parent and both parts, the live part too; no ticket of another parent.
        let mut kin: Vec<&str> = view["family"].as_array().unwrap().iter().map(|ticket| ticket["id"].as_str().unwrap()).collect();
        kin.sort();
        assert_eq!(kin, ["p", "p-1", "p-2"]);
        // The parent has its parts as its family.
        let parent = serde_json::to_value(task_in(&project, "p", PROOF_LIMIT).unwrap()).unwrap();
        assert_eq!(parent["family"].as_array().unwrap().len(), 3);
        assert!(parent["brief"].is_null() && parent["report"].is_null() && parent["proof"].as_array().unwrap().is_empty());

        // 305 proof files: 300 in path order and the count of the rest.
        for at in 0..303 {
            write_file(&proof_dir.join(format!("f-{at:03}.txt")), "x\n").unwrap();
        }
        let many = serde_json::to_value(task_in(&project, "p-1", PROOF_LIMIT).unwrap()).unwrap();
        let paths: Vec<&str> = many["proof"].as_array().unwrap().iter().map(|entry| entry["path"].as_str().unwrap()).collect();
        assert_eq!((paths.len(), many["proofMore"].as_u64()), (300, Some(5)));
        assert_eq!((paths[0], paths[1], paths[299]), (text(&proof_dir.join("a").join("run.mjs")).as_str(), text(&proof_dir.join("f-000.txt")).as_str(), text(&proof_dir.join("f-298.txt")).as_str()));
        assert!(!paths.iter().any(|path| path.contains("EBWebView")));

        // A ticket whose task has another name: the files below the folder of the task, by the id
        // of the ticket or the name of the task.
        write_file(&task_dir(&project, "named").join("plans").join("named.md"), "plan\n").unwrap();
        for name in ["tk", "named"] {
            let named = serde_json::to_value(task_in(&project, name, PROOF_LIMIT).unwrap()).unwrap();
            assert_eq!((named["task"].as_str(), named["ticket"]["id"].as_str()), (Some("named"), Some("tk")), "{name}");
            assert_eq!(named["plan"]["path"].as_str(), Some(text(&task_dir(&project, "named").join("plans").join("named.md")).as_str()));
        }
        // A task without a ticket: its files, no ticket and no family.
        write_file(&task_dir(&project, "loose").join("loose.md"), "report\n").unwrap();
        let loose = serde_json::to_value(task_in(&project, "loose", PROOF_LIMIT).unwrap()).unwrap();
        assert!(loose["ticket"].is_null() && loose["family"].as_array().unwrap().is_empty());
        assert_eq!(loose["report"]["path"].as_str(), Some(text(&task_dir(&project, "loose").join("loose.md")).as_str()));
        // A ticket that is live again, a name without an archive and a bad name are refused.
        for name in ["o-back", "t-live", "nobody"] {
            assert_eq!(task_in(&project, name, PROOF_LIMIT).err(), Some(format!("no archived ticket and no archived task of {name}")));
        }
        assert!(task_in(&project, "../p-1", PROOF_LIMIT).is_err());
        let _ = fs::remove_dir_all(base);
    }

    /// Ticket two-computers-the-archive-joins-like-the: the task of a saved live path, and none for a
    /// path of this computer, of the archive or of no task.
    #[test]
    fn archive_two_computers_the_task_of_a_live_path() {
        let cases = [
            ("t-1.md", Some("t-1")),
            ("t-1.state", Some("t-1")),
            ("t-1.reply", Some("t-1")),
            ("a.b.cost", Some("a.b")),
            ("plans/t-1.md", Some("t-1")),
            ("briefs/t-1.md", Some("t-1")),
            ("logs/t-1.md", Some("t-1")),
            ("proof/t-1/run.mjs", Some("t-1")),
            ("proof/t-1/scripts/a/b.txt", Some("t-1")),
            ("proof/t-1", None),
            ("plans/t-1.txt", None),
            ("plans/x/t-1.md", None),
            ("tickets.jsonl", None),
            (".gitattributes", None),
            ("checks.txt", None),
            ("t-1.json", None),
            ("checks/t-1/1.log", None),
            ("run-settings/t-1.json", None),
            ("archive/tasks/t-1/t-1.md", None),
            ("archive/tickets/2026-11.jsonl", None),
        ];
        for (rel, task) in cases {
            assert_eq!(live_task_of(rel).as_deref(), task, "{rel}");
        }
    }

    /// Ticket two-computers-the-archive-joins-like-the: the settle finishes a move that a join
    /// brought half (the other computer moved the task), and brings a task back that this computer
    /// changed after the move. The half states are built by hand, with no git.
    #[test]
    fn archive_two_computers_settle_finishes_a_move_or_brings_the_task_back() {
        // A finished move: the state of a move in on this computer.
        let (project, base) = set_up("settle-in");
        let r = project.reports.clone();
        move_in(&project, "t-1").unwrap();
        let done = tree(&project);
        // The half state of a join: the local files are still live, the archive/local folder is not
        // there, a copy of the report with the same bytes is live, and the union put the last line of
        // the ticket back.
        for (rel, bytes) in &done {
            if let Some(rel) = rel.strip_prefix("archive/local/t-1/") {
                write_file(&r.join(rel), &String::from_utf8(bytes.clone()).unwrap()).unwrap();
            }
        }
        fs::remove_dir_all(local_root(&project)).unwrap();
        fs::copy(task_dir(&project, "t-1").join("t-1.md"), r.join("t-1.md")).unwrap();
        let last = ticket_lines()[5].clone();
        write_file(&project.tickets_file(), &format!("{}{last}\n", live_text(&project))).unwrap();
        assert!(!tickets::read(&project).iter().any(|ticket| ticket.id == "t-1"), "the fold drops the stray line");
        let units: BTreeSet<String> = ["t-1", "t-open"].iter().map(|name| name.to_string()).collect();
        let settled = settle(&project, &units, true);
        assert_eq!(settled, Settled { went_in: vec!["t-1".into()], ..Settled::default() });
        // The files of the run settings and the gate logs moved too: the tree is that of the move.
        let after = tree(&project);
        let missing: Vec<&String> = done.keys().filter(|rel| !after.contains_key(*rel)).collect();
        let more: Vec<&String> = after.keys().filter(|rel| !done.contains_key(*rel)).collect();
        assert!(missing.is_empty() && more.is_empty(), "missing {missing:?}, more {more:?}");
        assert_eq!(after, done);
        // A second settle changes nothing.
        assert_eq!(settle(&project, &units, true), Settled::default());
        assert_eq!(tree(&project), done);
        let _ = fs::remove_dir_all(base);

        // A task that this computer changed after the move of the other computer: a new report, a new
        // proof file and a new ticket line.
        let (project, base) = set_up("settle-back");
        let r = project.reports.clone();
        let before = old_paths(&project);
        move_in(&project, "t-1").unwrap();
        let month = fs::read_to_string(r.join("archive").join("tickets").join("2026-11.jsonl")).unwrap();
        write_file(&r.join("t-1.md"), "the new report of the other computer\n").unwrap();
        write_file(&r.join("proof").join("t-1").join("new.txt"), "new\n").unwrap();
        let reopen = r#"{"op":"status","ref":"t-1","ts":"2026-12-10T10:00:00.000Z","status":"in_progress"}"#;
        write_file(&project.tickets_file(), &format!("{}{reopen}\n", live_text(&project))).unwrap();
        let units: BTreeSet<String> = ["t-1".to_string()].into_iter().collect();
        let settled = settle(&project, &units, true);
        assert_eq!(settled, Settled { came_back: vec!["t-1".into()], ..Settled::default() });
        // The newer report is live, the older one is in `.replaced/<time>/` of the task, and each other
        // file is back at its old path; the new proof file stays.
        let after = old_paths(&project);
        assert_eq!(after["t-1.md"], b"the new report of the other computer\n");
        assert_eq!(after["proof/t-1/new.txt"], b"new\n");
        let replaced: Vec<PathBuf> = fs::read_dir(task_dir(&project, "t-1").join(".replaced")).unwrap().flatten().map(|entry| entry.path()).collect();
        assert_eq!(replaced.len(), 1);
        assert_eq!(fs::read_to_string(replaced[0].join("t-1.md")).unwrap(), "md of t-1\n");
        assert!(!holds_files(&task_dir(&project, "t-1"), true), "a file stayed in the archive");
        assert!(!local_dir(&project, "t-1").exists(), "the local files stayed in the archive");
        for (rel, bytes) in &before {
            if rel != "t-1.md" {
                assert_eq!(after.get(rel), Some(bytes), "{rel}");
            }
        }
        // The ticket is open with all its lines and the new one; the month file keeps its lines.
        let text = live_text(&project);
        let of_ticket: Vec<&str> = text.lines().filter(|line| names(line, "t-1")).collect();
        let mut expected: Vec<&str> = month.lines().collect();
        expected.push(reopen);
        assert_eq!(of_ticket, expected);
        let ticket = tickets::read(&project).into_iter().find(|ticket| ticket.id == "t-1").unwrap();
        assert_eq!(ticket.status, tickets::IN_PROGRESS);
        assert_eq!(fs::read_to_string(r.join("archive").join("tickets").join("2026-11.jsonl")).unwrap(), month);
        // A second settle changes nothing.
        let again = tree(&project);
        assert_eq!(settle(&project, &units, true), Settled::default());
        assert_eq!(tree(&project), again);
        let _ = fs::remove_dir_all(base);
    }

    /// Ticket browser-data-of-test-copies-leaves-the: `drop_waste` deletes each folder `EBWebView`
    /// below a proof in `archive/tasks/`, also in `.replaced`, and nothing else; the counts are the
    /// count and the bytes of the deleted files; a second call gives 0 and 0.
    #[test]
    fn archive_waste_drops_only_the_browser_data() {
        let (project, base) = scratch("waste");
        let r = &project.reports;
        let t = task_dir(&project, "t-1");
        let waste = [
            "proof/t-1/scripts/x/profile/AppData/Local/id/EBWebView/Default/a.bin",
            "proof/t-1/scripts/x/profile/AppData/Local/id/EBWebView/Local State",
            "proof/t-1/scripts/x-backup/data1/EBWebView/b.bin",
            ".replaced/1/proof/t-1/scripts/y/EBWebView/c.bin",
        ];
        for (index, rel) in waste.iter().enumerate() {
            write_file(&t.join(rel), &"w".repeat(10 + index)).unwrap();
        }
        let kept = [
            "proof/t-1/run.mjs",
            "proof/t-1/shot.png",
            "proof/t-1/result.txt",
            "proof/t-1/scripts/x-backup/settings.json",
            "proof/t-1/scripts/x/profile/AppData/Local/id/other.txt",
            // A folder `EBWebView` with no `proof` above it stays.
            "plans/EBWebView/keep.md",
        ];
        for rel in kept {
            write_file(&t.join(rel), "keep
").unwrap();
        }
        // A live proof and the local part of the archive stay.
        write_file(&r.join("proof").join("t-2").join("EBWebView").join("live.bin"), "live
").unwrap();
        write_file(&local_root(&project).join("t-1").join("proof").join("t-1").join("EBWebView").join("l.bin"), "local
").unwrap();
        let before = tree(&project);
        let gone: Vec<String> = waste.iter().map(|rel| rel_of(&project, &t.join(rel))).collect();
        let bytes: u64 = gone.iter().map(|rel| before[rel].len() as u64).sum();

        let first = drop_waste(&project);
        assert_eq!(first, Waste { files: waste.len(), bytes, error: None });
        let mut expected = before.clone();
        for rel in &gone {
            expected.remove(rel);
        }
        assert_eq!(tree(&project), expected);
        assert!(!t.join("proof/t-1/scripts/x-backup/data1/EBWebView").exists());
        assert!(!t.join("proof/t-1/scripts/x/profile/AppData/Local/id/EBWebView").exists());
        assert!(t.join("proof/t-1/scripts/x-backup/data1").is_dir());
        assert_eq!(drop_waste(&project), Waste::default());
        assert_eq!(tree(&project), expected);
        let _ = fs::remove_dir_all(base);
    }
}
