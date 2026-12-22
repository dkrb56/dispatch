//! The pictures that a worker report names (ticket show-the-pictures-that-a-report-names-on). The
//! task read gives their names with a pure text parse; the call `report_pictures` finds each one in
//! the project folder, in a work folder or on the task branch, and copies a picture from outside the
//! project folder into the data folder of Dispatch, where the viewer reads it.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;

use crate::core::archive::proof_files;
use crate::core::info::{file_entry, FileEntry, NoWindow};
use crate::core::pipeline::{check_ticket, read_branch_file, Project, MAX_WORK_FOLDERS};
use crate::core::{gitfiles, Core};

/// The most pictures that one report gives.
const MAX_PICTURES: usize = 30;
/// The depth below a folder at which a bare name is searched.
const BARE_DEPTH: usize = 3;
const PICTURE_EXTENSIONS: [&str; 9] = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "mp4", "webm"];

/// The names of the pictures of a report and the folders for its bare names.
#[derive(Debug, PartialEq, Default)]
pub(crate) struct ReportPictures {
    /// Paths and bare names in the order of the report, each once, with `/` between the parts.
    pub(crate) names: Vec<String>,
    /// The folders in which a bare name is searched, each once, without an end slash.
    pub(crate) folders: Vec<String>,
}

/// A picture that Dispatch found: the name of the report, where it came from (`project`,
/// `work folder <n>` or `branch <branch>`) and the file that the viewer reads.
#[derive(Serialize, Clone)]
pub struct FoundPicture {
    name: String,
    from: String,
    file: FileEntry,
}

/// The reply of `report_pictures`.
#[derive(Serialize)]
pub struct PicturesReply {
    found: Vec<FoundPicture>,
    missing: Vec<String>,
    /// Names whose Git LFS object is not in the local LFS store.
    unavailable: Vec<String>,
}

/// A token of the report text ends at these characters, besides white space.
fn is_split(c: char) -> bool {
    c.is_whitespace() || "`[](){}<>\"',;|".contains(c)
}

fn has_picture_extension(token: &str) -> bool {
    let Some((stem, extension)) = token.rsplit_once('.') else { return false };
    let stem_name = stem.rsplit('/').next().unwrap_or_default();
    !stem_name.is_empty() && PICTURE_EXTENSIONS.iter().any(|known| extension.eq_ignore_ascii_case(known))
}

/// The last part of a path.
fn last_part(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Finds the pictures that a report text names: tokens with a picture extension (no URL), a path
/// with `…` or `...` as its bare name, and a bare name that a path with a folder also names left
/// out. The folders for bare names (and for paths with a slash below a named folder) are those of
/// the found paths, the tokens that end in a slash, and the proof folder of the ticket. Pure text work: the task read runs it on each poll.
pub(crate) fn report_pictures(text: &str, ticket: &str) -> ReportPictures {
    let mut names: Vec<String> = Vec::new();
    let mut folders: Vec<String> = Vec::new();
    let add_folder = |folders: &mut Vec<String>, folder: &str| {
        let folder = folder.trim_end_matches('/');
        if !folder.is_empty() && folder != "." && !folders.iter().any(|known| known == folder) {
            folders.push(folder.to_string());
        }
    };
    for raw in text.split(is_split) {
        let token = raw.trim_start_matches('*').trim_end_matches(|c: char| ".:!?*".contains(c)).replace('\\', "/");
        let token = token.strip_prefix("./").unwrap_or(&token);
        if token.is_empty() || token.contains("://") || token.starts_with("data:") {
            continue;
        }
        if token.ends_with('/') && !token.contains('…') && !token.contains("...") && token.len() > 1 {
            add_folder(&mut folders, token);
            continue;
        }
        if !has_picture_extension(token) {
            continue;
        }
        let name = if token.contains('…') || token.contains("...") { last_part(token) } else { token };
        if name.is_empty() || names.iter().any(|known| known == name) {
            continue;
        }
        if names.len() < MAX_PICTURES {
            names.push(name.to_string());
        }
    }
    for name in &names {
        if let Some((folder, _)) = name.rsplit_once('/') {
            add_folder(&mut folders, folder);
        }
    }
    add_folder(&mut folders, &format!(".dispatch/proof/{ticket}"));
    // A bare name goes when a path with a folder names the same file.
    let paths: Vec<String> = names.iter().filter(|name| name.contains('/')).map(|name| last_part(name).to_ascii_lowercase()).collect();
    names.retain(|name| name.contains('/') || !paths.contains(&name.to_ascii_lowercase()));
    ReportPictures { names, folders }
}

/// A relative path with only normal parts, or none: no `..`, no root, no drive.
fn safe_relative(path: &str) -> Option<PathBuf> {
    let path = Path::new(path);
    let normal = path.components().all(|part| matches!(part, Component::Normal(_) | Component::CurDir));
    (normal && path.components().next().is_some()).then(|| path.to_path_buf())
}

/// The size below which a file can be a Git LFS pointer.
const LFS_POINTER_MAX: usize = 1024;

/// The facts of a Git LFS pointer: the object id (64 hex characters) and the size of the real file,
/// or none when the bytes are no pointer.
fn lfs_pointer(bytes: &[u8]) -> Option<(String, u64)> {
    if bytes.len() >= LFS_POINTER_MAX {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let mut lines = text.lines();
    if lines.next()?.trim_end() != "version https://git-lfs.github.com/spec/v1" {
        return None;
    }
    let mut oid = None;
    let mut size = None;
    for line in lines {
        if let Some(hex) = line.strip_prefix("oid sha256:") {
            let hex = hex.trim();
            if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                oid = Some(hex.to_ascii_lowercase());
            }
        } else if let Some(number) = line.strip_prefix("size ") {
            size = number.trim().parse::<u64>().ok();
        }
    }
    Some((oid?, size?))
}

/// Where a picture can be: a folder on the disk with its label, or the task branch.
enum Place {
    Folder(PathBuf, String),
    Branch(String),
}

/// The result of a look at one place.
enum At {
    Found(FileEntry),
    /// The file is a Git LFS pointer and the real file is not in the local LFS store.
    NotLocal,
    Absent,
}

/// The result of the search for one name.
enum Hit {
    Found(String, FileEntry),
    NotLocal,
    Missing,
}

/// The searches of one call: the project folder, the copy folder, and the file list of the branch
/// per folder, read once.
struct Search<'a> {
    root: &'a Path,
    copies: &'a Path,
    /// The common git folder of the project, which holds the LFS store.
    common_dir: Option<PathBuf>,
    branch_lists: HashMap<String, Vec<String>>,
}

/// Runs git in the project folder and gives its output as bytes, or none when git fails.
fn git_bytes(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let output = gitfiles::git_program()
        .command()
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(root)
        .args(args)
        .stdin(Stdio::null())
        .no_window()
        .output()
        .ok()?;
    output.status.success().then_some(output.stdout)
}

impl Search<'_> {
    /// Copies bytes into the copy folder under the relative path and gives the copy.
    fn keep(&self, rel: &Path, bytes: &[u8]) -> Option<FileEntry> {
        let target = self.copies.join(rel);
        fs::create_dir_all(target.parent()?).ok()?;
        fs::write(&target, bytes).ok()?;
        file_entry(&target)
    }

    /// The real bytes of a Git LFS pointer from the local LFS store, or none when the object is
    /// not there or its size differs.
    fn lfs_bytes(&self, oid: &str, size: u64) -> Option<Vec<u8>> {
        let object = self.common_dir.as_ref()?.join("lfs").join("objects").join(&oid[0..2]).join(&oid[2..4]).join(oid);
        let bytes = fs::read(object).ok()?;
        (bytes.len() as u64 == size).then_some(bytes)
    }

    /// Copies bytes that may be an LFS pointer: the real bytes when the pointer is known.
    fn keep_bytes(&self, path: &Path, bytes: &[u8]) -> At {
        let bytes = match lfs_pointer(bytes) {
            Some((oid, size)) => match self.lfs_bytes(&oid, size) {
                Some(real) => real,
                None => return At::NotLocal,
            },
            None => bytes.to_vec(),
        };
        self.keep(path, &bytes).map_or(At::Absent, At::Found)
    }

    /// The picture at a relative path in one place: the file itself in the project folder, a copy
    /// from elsewhere (or from the LFS store when the file is a pointer).
    fn at(&self, place: &Place, rel: &str) -> At {
        let Some(path) = safe_relative(rel) else { return At::Absent };
        match place {
            Place::Folder(folder, _) => {
                let full = folder.join(&path);
                if !full.is_file() {
                    return At::Absent;
                }
                let small = fs::metadata(&full).is_ok_and(|meta| meta.len() < LFS_POINTER_MAX as u64);
                if small {
                    let Ok(bytes) = fs::read(&full) else { return At::Absent };
                    if lfs_pointer(&bytes).is_some() {
                        return self.keep_bytes(&path, &bytes);
                    }
                }
                if folder.as_path() == self.root {
                    return file_entry(&full).map_or(At::Absent, At::Found);
                }
                let Ok(bytes) = fs::read(&full) else { return At::Absent };
                self.keep(&path, &bytes).map_or(At::Absent, At::Found)
            }
            Place::Branch(branch) => {
                let Some(bytes) = git_bytes(self.root, &["cat-file", "blob", &format!("{branch}:{rel}")]) else { return At::Absent };
                self.keep_bytes(&path, &bytes)
            }
        }
    }

    /// The relative paths of the files named `name` in a folder of one place, at most
    /// `BARE_DEPTH` levels below it, sorted.
    fn bare(&mut self, place: &Place, folder: &str, name: &str) -> Vec<String> {
        let Some(rel_folder) = safe_relative(folder) else { return Vec::new() };
        match place {
            Place::Folder(base, _) => {
                let mut found = Vec::new();
                walk(&base.join(&rel_folder), folder, name, 0, &mut found);
                found.sort();
                found
            }
            Place::Branch(branch) => {
                let key = format!("{branch}\n{folder}");
                if !self.branch_lists.contains_key(&key) {
                    let text = git_bytes(self.root, &["ls-tree", "-r", "--name-only", branch, "--", folder]).unwrap_or_default();
                    let list = String::from_utf8_lossy(&text).lines().map(str::to_string).collect();
                    self.branch_lists.insert(key.clone(), list);
                }
                let prefix = format!("{folder}/");
                self.branch_lists[&key]
                    .iter()
                    .filter(|path| {
                        let Some(rest) = path.strip_prefix(&prefix) else { return false };
                        last_part(rest).eq_ignore_ascii_case(name) && rest.matches('/').count() <= BARE_DEPTH
                    })
                    .cloned()
                    .collect()
            }
        }
    }
}

/// Collects the paths of the files named `name` below `dir` (whose relative path is `rel`), down to
/// `BARE_DEPTH` levels.
fn walk(dir: &Path, rel: &str, name: &str, depth: usize, found: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.filter_map(Result::ok) {
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_file() && file_name.eq_ignore_ascii_case(name) {
            found.push(format!("{rel}/{file_name}"));
        } else if kind.is_dir() && depth < BARE_DEPTH {
            walk(&entry.path(), &format!("{rel}/{file_name}"), name, depth + 1, found);
        }
    }
}

/// The folders that the wide search skips by their name: they hold no picture of a worker.
const WIDE_SKIP: [&str; 4] = [".git", "node_modules", "target", "EBWebView"];

/// The files below `base` whose names are in `names` (lower case), level by level with no depth
/// limit: for each name the relative paths, the newest first. The folder `skip` and the folders of
/// `WIDE_SKIP` stay out, and a link is not followed. None when `stopped` says so before a folder.
fn wide_walk(base: &Path, skip: &Path, names: &HashSet<String>, stopped: &dyn Fn() -> bool) -> Option<HashMap<String, Vec<String>>> {
    let mut hits: HashMap<String, Vec<(SystemTime, String)>> = HashMap::new();
    let mut folders = VecDeque::from([(base.to_path_buf(), String::new())]);
    while let Some((dir, rel)) = folders.pop_front() {
        if stopped() {
            return None;
        }
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.filter_map(Result::ok) {
            let file_name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else { continue };
            let path = if rel.is_empty() { file_name.clone() } else { format!("{rel}/{file_name}") };
            if kind.is_file() {
                let key = file_name.to_ascii_lowercase();
                if names.contains(&key) {
                    let modified = entry.metadata().and_then(|meta| meta.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
                    hits.entry(key).or_default().push((modified, path));
                }
            } else if kind.is_dir() && !WIDE_SKIP.iter().any(|name| file_name.eq_ignore_ascii_case(name)) && entry.path() != skip {
                folders.push_back((entry.path(), path));
            }
        }
    }
    let newest_first = |mut list: Vec<(SystemTime, String)>| {
        list.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        list.into_iter().map(|(_, path)| path).collect()
    };
    Some(hits.into_iter().map(|(name, list)| (name, newest_first(list))).collect())
}

/// The files of a branch whose names are in `names` (lower case), in the order of git.
fn branch_files(root: &Path, branch: &str, names: &HashSet<String>) -> HashMap<String, Vec<String>> {
    let mut hits: HashMap<String, Vec<String>> = HashMap::new();
    let list = git_bytes(root, &["ls-tree", "-r", "-z", "--name-only", branch]).unwrap_or_default();
    for path in String::from_utf8_lossy(&list).split('\0') {
        let key = last_part(path).to_ascii_lowercase();
        if names.contains(&key) {
            hits.entry(key).or_default().push(path.to_string());
        }
    }
    hits
}

/// Looks for bare names in each folder of the places of the task, one place after the other. The
/// newest file of the first place with a match wins (user decision 2 of ticket
/// why-is-image-not-found-starminer-project). `found` gets each picture when its place is read.
/// Gives the names of which only a Git LFS pointer without its object is there, or none when
/// `stopped` ended the search.
fn wide_search(project: &Project, ticket: &str, copies: &Path, names: &[String], stopped: &dyn Fn() -> bool, found: &dyn Fn(FoundPicture)) -> Option<HashSet<String>> {
    let (places, _) = places_of(project, ticket);
    let search = search_in(project, copies);
    let work_dir = project.work_dir();
    let mut open = names.to_vec();
    let mut not_local: HashSet<String> = HashSet::new();
    for place in &places {
        if open.is_empty() {
            break;
        }
        if stopped() {
            return None;
        }
        let wanted: HashSet<String> = open.iter().map(|name| name.to_ascii_lowercase()).collect();
        let hits = match place {
            Place::Folder(folder, _) => wide_walk(folder, &work_dir, &wanted, stopped)?,
            Place::Branch(branch) => branch_files(&project.root, branch, &wanted),
        };
        open.retain(|name| {
            for rel in hits.get(&name.to_ascii_lowercase()).into_iter().flatten() {
                match search.at(place, rel) {
                    At::Found(file) => {
                        let from = match rel.rsplit_once('/') {
                            Some((folder, _)) => format!("{} · {folder}", label(place)),
                            None => label(place),
                        };
                        not_local.remove(name);
                        found(FoundPicture { name: name.clone(), from, file });
                        return false;
                    }
                    At::NotLocal => {
                        not_local.insert(name.clone());
                    }
                    At::Absent => {}
                }
            }
            true
        });
    }
    Some(not_local)
}

/// The label of a place for the page.
fn label(place: &Place) -> String {
    match place {
        Place::Folder(_, label) => label.clone(),
        Place::Branch(branch) => format!("branch {branch}"),
    }
}

/// The work folders of the project, `.dispatch/work/<n>`, by number. The merge folder has a higher number:
/// no run works there, so no picture comes from it (ticket a-work-folder-that-only-merges).
fn work_folders(project: &Project) -> Vec<(u8, PathBuf)> {
    let mut list: Vec<(u8, PathBuf)> = fs::read_dir(project.work_dir())
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| Some((entry.file_name().to_str()?.parse::<u8>().ok()?, entry.path())))
        .filter(|(number, _)| *number <= MAX_WORK_FOLDERS)
        .collect();
    list.sort();
    list
}

/// Empties the copy folder of a call, so no copy of an older call stays.
fn empty_copies(copies: &Path) -> Result<(), String> {
    match fs::remove_dir_all(copies) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(format!("{}: {error}", copies.display())),
        _ => Ok(()),
    }
}

/// The places of the pictures of a task, in the order of the search: the project folder, the work
/// folder whose record names the ticket, the task branch, the other work folders. Also gives the
/// own work folder with its number.
fn places_of(project: &Project, ticket: &str) -> (Vec<Place>, Option<(u8, PathBuf)>) {
    let folders = work_folders(project);
    let mut places = vec![Place::Folder(project.root.clone(), "project".to_string())];
    let own = folders.iter().find(|(n, _)| project.folder_user(*n).as_deref() == Some(ticket)).cloned();
    if let Some((n, path)) = &own {
        places.push(Place::Folder(path.clone(), format!("work folder {n}")));
    }
    if let Some(branch) = read_branch_file(&project.branch_file(ticket)) {
        places.push(Place::Branch(branch.name));
    }
    for (n, path) in &folders {
        if own.as_ref().is_none_or(|(own, _)| own != n) {
            places.push(Place::Folder(path.clone(), format!("work folder {n}")));
        }
    }
    (places, own)
}

/// The search of one call, which copies into `copies`.
fn search_in<'a>(project: &'a Project, copies: &'a Path) -> Search<'a> {
    let common_dir = gitfiles::Repo::find(&project.root).map(|repo| repo.common_dir);
    Search { root: &project.root, copies, common_dir, branch_lists: HashMap::new() }
}

/// Finds each name of a text in the places.
fn search_names(search: &mut Search, places: &[Place], project: &Project, data_dir: Option<&Path>, pictures: &ReportPictures) -> PicturesReply {
    let mut found = Vec::new();
    let mut missing = Vec::new();
    let mut unavailable = Vec::new();
    for name in &pictures.names {
        let hit = find(search, places, project, data_dir, name, &pictures.folders);
        match hit {
            Hit::Found(from, file) => found.push(FoundPicture { name: name.clone(), from, file }),
            Hit::NotLocal => unavailable.push(name.clone()),
            Hit::Missing => missing.push(name.clone()),
        }
    }
    PicturesReply { found, missing, unavailable }
}

/// Finds the pictures of a report text in the places of the task (`places_of`). The copy folder is
/// emptied first.
fn resolve(project: &Project, ticket: &str, text: &str, copies: &Path, data_dir: Option<&Path>) -> Result<PicturesReply, String> {
    empty_copies(copies)?;
    let (places, _) = places_of(project, ticket);
    let mut search = search_in(project, copies);
    Ok(search_names(&mut search, &places, project, data_dir, &report_pictures(text, ticket)))
}

/// The most pictures of the proof folder that one task gives. A guess against a proof folder with
/// many shots (ticket i-need-to-see-images-or-videos-ticket).
const MAX_PROOF_PICTURES: usize = 100;

/// The reply of `task_pictures`: the pictures of the plan run and those of the work run.
#[derive(Serialize)]
pub struct TaskPicturesReply {
    plan: PicturesReply,
    work: PicturesReply,
}

/// A path for a compare: `/` between the parts, lower case.
fn path_key(path: &str) -> String {
    path.replace('\\', "/").to_lowercase()
}

/// The pictures of a task in two groups: `plan` with the names of the plan text; `work` with the
/// names of the report text, then the pictures of the proof folder of the task (in the project and
/// in the own work folder) that no group has yet, in path order, at most `MAX_PROOF_PICTURES`.
/// The copy folder is emptied once.
fn task_pictures(project: &Project, ticket: &str, plan: &str, report: &str, copies: &Path, data_dir: Option<&Path>) -> Result<TaskPicturesReply, String> {
    empty_copies(copies)?;
    let (places, own) = places_of(project, ticket);
    let mut search = search_in(project, copies);
    let plan = search_names(&mut search, &places, project, data_dir, &report_pictures(plan, ticket));
    let mut work = search_names(&mut search, &places, project, data_dir, &report_pictures(report, ticket));
    let mut seen: HashSet<String> = plan.found.iter().chain(&work.found).map(|found| path_key(&found.file.path)).collect();
    let reports = project.reports.strip_prefix(&project.root).map_or_else(|_| ".dispatch".to_string(), |rel| rel.to_string_lossy().replace('\\', "/"));
    let proof_rel = format!("{reports}/proof/{ticket}");
    let mut bases = vec![Place::Folder(project.root.clone(), "project".to_string())];
    if let Some((n, path)) = own {
        bases.push(Place::Folder(path, format!("work folder {n}")));
    }
    // The pictures below each proof folder: the path below it, then the place. A path of the project
    // goes before the same path of the work folder.
    let mut listed: Vec<(String, usize)> = Vec::new();
    for (at, base) in bases.iter().enumerate() {
        let Place::Folder(folder, _) = base else { continue };
        let dir = folder.join(&proof_rel);
        let mut files = Vec::new();
        proof_files(&dir, &mut files);
        for file in files {
            let Ok(rel) = file.strip_prefix(&dir) else { continue };
            let rel = rel.to_string_lossy().replace('\\', "/");
            if has_picture_extension(&rel) {
                listed.push((rel, at));
            }
        }
    }
    listed.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()).then(a.1.cmp(&b.1)));
    listed.dedup_by(|b, a| a.0.eq_ignore_ascii_case(&b.0));
    listed.truncate(MAX_PROOF_PICTURES);
    for (rel, at) in listed {
        match search.at(&bases[at], &format!("{proof_rel}/{rel}")) {
            At::Found(file) => {
                if seen.insert(path_key(&file.path)) {
                    work.found.push(FoundPicture { name: rel, from: "proof folder".to_string(), file });
                }
            }
            At::NotLocal => work.unavailable.push(rel),
            At::Absent => {}
        }
    }
    Ok(TaskPicturesReply { plan, work })
}

/// The paths of a name with a slash below one folder: the plain join, then the join that drops the
/// parts of the folder end that the name starts with (longest overlap first), each once.
fn below_folder(folder: &str, name: &str) -> Vec<String> {
    let mut out = vec![format!("{folder}/{name}")];
    let folder_parts: Vec<&str> = folder.split('/').collect();
    let name_parts: Vec<&str> = name.split('/').collect();
    for overlap in (1..=folder_parts.len().min(name_parts.len() - 1)).rev() {
        if folder_parts[folder_parts.len() - overlap..] == name_parts[..overlap] {
            let rel = format!("{folder}/{}", name_parts[overlap..].join("/"));
            if !out.contains(&rel) {
                out.push(rel);
            }
        }
    }
    out
}

/// Finds one name: a path in each place in order, then below each folder; a bare name in each
/// folder of each place.
fn find(search: &mut Search, places: &[Place], project: &Project, data_dir: Option<&Path>, name: &str, folders: &[String]) -> Hit {
    let path = Path::new(name);
    if path.is_absolute() {
        // An absolute path counts in the project folder (with its work folders) and in the data folder.
        if let Ok(rel) = path.strip_prefix(&project.root) {
            let rel = rel.to_string_lossy().replace('\\', "/");
            return find(search, places, project, data_dir, &rel, folders);
        }
        let inside_data = data_dir.is_some_and(|dir| path.strip_prefix(dir).is_ok_and(|rel| safe_relative(&rel.to_string_lossy()).is_some()));
        return match file_entry(path) {
            Some(file) if inside_data => Hit::Found("data folder".to_string(), file),
            _ => Hit::Missing,
        };
    }
    // A place that holds only a pointer without its object does not stop the search.
    let mut not_local = false;
    if name.contains('/') {
        for place in places {
            match search.at(place, name) {
                At::Found(file) => return Hit::Found(label(place), file),
                At::NotLocal => not_local = true,
                At::Absent => {}
            }
        }
        // A path that the report gives relative to a folder that it named.
        for place in places {
            for folder in folders {
                for rel in below_folder(folder, name) {
                    match search.at(place, &rel) {
                        At::Found(file) => return Hit::Found(label(place), file),
                        At::NotLocal => not_local = true,
                        At::Absent => {}
                    }
                }
            }
        }
        return if not_local { Hit::NotLocal } else { Hit::Missing };
    }
    for place in places {
        for folder in folders {
            for rel in search.bare(place, folder, name) {
                match search.at(place, &rel) {
                    At::Found(file) => return Hit::Found(label(place), file),
                    At::NotLocal => not_local = true,
                    At::Absent => {}
                }
            }
        }
    }
    if not_local { Hit::NotLocal } else { Hit::Missing }
}

/// The pictures that the report of a ticket names, found in the project folder, in a work folder
/// or on the task branch. A picture from outside the project folder is copied into
/// `<data folder>/report-pictures/<project folder name>-<ticket>`.
pub fn report_pictures_call(core: &Core, cwd: String, id: String) -> Result<PicturesReply, String> {
    check_ticket(&id)?;
    let project = Project::find(&cwd)?;
    let report = project.reports.join(format!("{id}.md"));
    let text = fs::read_to_string(&report).map_err(|error| format!("{}: {error}", report.display()))?;
    let data_dir = core.data_dir()?;
    let folder_name = project.root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "project".to_string());
    let copies = data_dir.join("report-pictures").join(format!("{folder_name}-{id}"));
    resolve(&project, &id, &text, &copies, Some(&data_dir))
}

/// The pictures of a task for Ticket details (ticket i-need-to-see-images-or-videos-ticket): those
/// that the plan names, those that the report names, and those of the proof folder. The plan and the
/// report are optional. A picture from outside the project folder is copied into
/// `<data folder>/task-pictures/<project folder name>-<ticket>`, apart from the copies of
/// `report_pictures`, so the two windows do not empty the copies of each other.
pub fn task_pictures_call(core: &Core, cwd: String, id: String) -> Result<TaskPicturesReply, String> {
    check_ticket(&id)?;
    let project = Project::find(&cwd)?;
    let plan = fs::read_to_string(project.plans().join(format!("{id}.md"))).unwrap_or_default();
    let report = fs::read_to_string(project.reports.join(format!("{id}.md"))).unwrap_or_default();
    let data_dir = core.data_dir()?;
    let folder_name = project.root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "project".to_string());
    let copies = data_dir.join("task-pictures").join(format!("{folder_name}-{id}"));
    task_pictures(&project, &id, &plan, &report, &copies, Some(&data_dir))
}

/// Finds one picture name of a report link in the places of the task, with the folders of the report
/// for a bare name (ticket a-picture-name-in-a-report-opens-its). A name without a picture extension
/// is missing. The copy folder is not emptied: the Pictures window may show copies from it.
fn find_picture(project: &Project, ticket: &str, report: &str, name: &str, copies: &Path, data_dir: Option<&Path>) -> PicturesReply {
    let name = name.replace('\\', "/");
    let name = name.strip_prefix("./").unwrap_or(&name).to_string();
    if !has_picture_extension(&name) {
        return PicturesReply { found: Vec::new(), missing: vec![name], unavailable: Vec::new() };
    }
    let pictures = ReportPictures { names: vec![name], folders: report_pictures(report, ticket).folders };
    let (places, _) = places_of(project, ticket);
    let mut search = search_in(project, copies);
    search_names(&mut search, &places, project, data_dir, &pictures)
}

/// The reply of `picture_search`: the state of the search now. `missing` holds the names that the
/// search did not find so far; they are nowhere only when `done` is true.
#[derive(Serialize, Clone)]
pub struct PictureSearchReply {
    found: Vec<FoundPicture>,
    missing: Vec<String>,
    /// Names whose Git LFS object is not in the local LFS store.
    unavailable: Vec<String>,
    done: bool,
}

/// The time without a call after which a search ends: its window crashed or lost its host. It is
/// longer than a minute, because the web view can slow the timers of a minimized window to one call
/// per minute.
const SEARCH_WAIT: Duration = Duration::from_secs(90);

struct SearchState {
    reply: PictureSearchReply,
    stop: bool,
    last_call: Instant,
}

/// One search that a window started.
struct RunningSearch {
    state: Mutex<SearchState>,
    wait: Duration,
}

impl RunningSearch {
    /// True when the window stopped the search or did not call for the wait time. A search that
    /// ended this way does not start again.
    fn stopped(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        state.stop = state.stop || state.last_call.elapsed() >= self.wait;
        state.stop
    }

    /// Looks for the names and keeps the state for the calls of the window. A stopped search leaves
    /// the list here, a done one with its last reply.
    fn run(self: &Arc<Self>, key: &str, project: &Project, ticket: &str, copies: &Path, names: &[String]) {
        let found = |picture: FoundPicture| {
            let mut state = self.state.lock().unwrap();
            state.reply.missing.retain(|name| *name != picture.name);
            state.reply.found.push(picture);
        };
        if let Some(not_local) = wide_search(project, ticket, copies, names, &|| self.stopped(), &found) {
            let mut state = self.state.lock().unwrap();
            let (unavailable, missing) = std::mem::take(&mut state.reply.missing).into_iter().partition(|name| not_local.contains(name));
            state.reply.unavailable = unavailable;
            state.reply.missing = missing;
            state.reply.done = true;
            return;
        }
        let mut list = searches().lock().unwrap();
        if list.get(key).is_some_and(|one| Arc::ptr_eq(one, self)) {
            list.remove(key);
        }
    }
}

/// The searches of the open windows by the key that the page gave them.
fn searches() -> &'static Mutex<HashMap<String, Arc<RunningSearch>>> {
    static SEARCHES: OnceLock<Mutex<HashMap<String, Arc<RunningSearch>>>> = OnceLock::new();
    SEARCHES.get_or_init(Mutex::default)
}

/// One call of a window for its search `key`: the first call starts the search and returns at once,
/// a later one gives the state so far, and `stop` ends it. Only bare picture names count, at most
/// `MAX_PICTURES`.
fn picture_search(project: Project, ticket: &str, key: &str, names: Vec<String>, copies: PathBuf, stop: bool, wait: Duration) -> Result<PictureSearchReply, String> {
    let mut list = searches().lock().unwrap();
    if stop {
        let stopped = list.remove(key);
        drop(list);
        let reply = stopped.map(|search| {
            let mut state = search.state.lock().unwrap();
            state.stop = true;
            state.reply.clone()
        });
        return Ok(reply.unwrap_or(PictureSearchReply { found: Vec::new(), missing: names, unavailable: Vec::new(), done: false }));
    }
    // A done search whose window never asked again goes here; a running one ends itself.
    list.retain(|_, search| !search.stopped());
    if let Some(search) = list.get(key).cloned() {
        let mut state = search.state.lock().unwrap();
        state.last_call = Instant::now();
        if state.reply.done {
            list.remove(key);
        }
        return Ok(state.reply.clone());
    }
    let names: Vec<String> = names.into_iter().filter(|name| !name.contains(['/', '\\']) && has_picture_extension(name)).take(MAX_PICTURES).collect();
    let reply = PictureSearchReply { found: Vec::new(), missing: names.clone(), unavailable: Vec::new(), done: false };
    let search = Arc::new(RunningSearch { state: Mutex::new(SearchState { reply: reply.clone(), stop: false, last_call: Instant::now() }), wait });
    let (own, own_key, ticket) = (search.clone(), key.to_string(), ticket.to_string());
    std::thread::Builder::new()
        .name("picture-search".to_string())
        .spawn(move || own.run(&own_key, &project, &ticket, &copies, &names))
        .map_err(|error| format!("the picture search did not start: {error}"))?;
    list.insert(key.to_string(), search);
    Ok(reply)
}

/// The search for bare picture names in the whole project, its work folders and the task branch
/// (ticket why-is-image-not-found-starminer-project). It has no time limit: it runs in its own
/// thread until it has read each folder, the window sends `stop`, or no call came for
/// `SEARCH_WAIT`. A copy goes into the copy folder of `task_pictures_call` with `details`, else
/// into that of `report_pictures_call`; the folder is not emptied.
pub fn picture_search_call(core: &Core, cwd: String, id: String, search: String, names: Vec<String>, details: bool, stop: bool) -> Result<PictureSearchReply, String> {
    check_ticket(&id)?;
    let project = Project::find(&cwd)?;
    let folder_name = project.root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "project".to_string());
    let copies = core.data_dir()?.join(if details { "task-pictures" } else { "report-pictures" }).join(format!("{folder_name}-{id}"));
    picture_search(project, &id, &search, names, copies, stop, SEARCH_WAIT)
}

/// One picture name that the report of a ticket names as a link, found as the Pictures window finds
/// it. A copy goes into the copy folder of `report_pictures_call`. The report is optional.
pub fn find_picture_call(core: &Core, cwd: String, id: String, name: String) -> Result<PicturesReply, String> {
    check_ticket(&id)?;
    let project = Project::find(&cwd)?;
    let report = fs::read_to_string(project.reports.join(format!("{id}.md"))).unwrap_or_default();
    let data_dir = core.data_dir()?;
    let folder_name = project.root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| "project".to_string());
    let copies = data_dir.join("report-pictures").join(format!("{folder_name}-{id}"));
    Ok(find_picture(&project, &id, &report, &name, &copies, Some(&data_dir)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// The path of a file of the reply.
    fn path_of(file: &FileEntry) -> PathBuf {
        PathBuf::from(serde_json::to_value(file).unwrap()["path"].as_str().unwrap())
    }

    fn names(text: &str) -> Vec<String> {
        report_pictures(text, "t1").names
    }

    #[test]
    fn pictures_parser_finds_paths_bare_names_and_links() {
        let text = "Saw `logs/run/shots/a.png`, and ![b](docs/b.JPG). See c.webp in the proof folder.\n\
                    Link [a.png](logs/run/shots/a.png); https://example.com/x.png is a URL.\n\
                    Also logs/…/shots/compare-menu-rock.png and .\\shots\\d.gif: done.";
        assert_eq!(names(text), vec!["logs/run/shots/a.png", "docs/b.JPG", "c.webp", "compare-menu-rock.png", "shots/d.gif"]);
    }

    #[test]
    fn pictures_parser_gives_the_folders_for_bare_names() {
        let found = report_pictures("Shots are in `.dispatch/proof/other/` and logs/x/y.png; card.png too.", "t1");
        assert_eq!(found.names, vec!["logs/x/y.png", "card.png"]);
        assert_eq!(found.folders, vec![".dispatch/proof/other", "logs/x", ".dispatch/proof/t1"]);
    }

    #[test]
    fn pictures_parser_skips_other_files_and_keeps_thirty() {
        assert!(names("notes.md, a.pngx, .png, picture.png.txt").is_empty());
        let many: String = (0..40).map(|n| format!("p{n}.png ")).collect();
        assert_eq!(names(&many).len(), MAX_PICTURES);
        assert_eq!(names("**a.png** a.png! A.png?"), vec!["a.png", "A.png"]);
    }

    fn git(root: &Path, args: &[&str]) {
        let status = Command::new("git").arg("-C").arg(root).args(args).output().unwrap();
        assert!(status.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&status.stderr));
    }

    fn scratch(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("dispatch-pictures-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn pictures_resolve_in_project_work_folder_and_branch() {
        let root = scratch("resolve");
        git(&root, &["init", "-q"]);
        let config = root.join(".git").join("config");
        let mut text = fs::read_to_string(&config).unwrap();
        text.push_str("[user]\n\tname = Dispatch test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[core]\n\texcludesFile = no-such-ignore-file\n");
        fs::write(&config, text).unwrap();
        fs::write(root.join("readme.txt"), "x").unwrap();
        git(&root, &["add", "readme.txt"]);
        git(&root, &["commit", "-q", "-m", "base"]);
        // A picture only in a commit of the task branch.
        git(&root, &["checkout", "-q", "-b", "task/t1"]);
        fs::create_dir_all(root.join("shots")).unwrap();
        fs::write(root.join("shots").join("branch.png"), b"branch bytes").unwrap();
        fs::create_dir_all(root.join(".dispatch/proof/t1/deep")).unwrap();
        fs::write(root.join(".dispatch/proof/t1/deep/bare-branch.png"), b"bare bytes").unwrap();
        git(&root, &["add", "shots/branch.png", ".dispatch/proof/t1/deep/bare-branch.png"]);
        git(&root, &["commit", "-q", "-m", "shots"]);
        git(&root, &["checkout", "-q", "-"]);
        assert!(!root.join("shots").join("branch.png").exists());
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        fs::create_dir_all(&project.reports).unwrap();
        fs::write(project.branch_file("t1"), "branch: task/t1\nbase: master\n").unwrap();
        // A picture in the project folder, and one only in the work folder of the task.
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs").join("here.png"), b"here").unwrap();
        let work = root.join(".dispatch").join("work");
        fs::create_dir_all(work.join("1").join("logs")).unwrap();
        fs::write(work.join("1.record"), "ticket: t1\n").unwrap();
        fs::write(work.join("1").join("logs").join("work.png"), b"work bytes").unwrap();
        // The merge folder is no work folder: a picture there stays missing.
        fs::create_dir_all(work.join("5").join("gone")).unwrap();
        fs::write(work.join("5").join("gone").join("none.png"), b"merge bytes").unwrap();
        let copies = root.join("copies");
        fs::create_dir_all(&copies).unwrap();
        fs::write(copies.join("old.png"), b"old").unwrap();
        let report = "Shots: docs/here.png, logs/work.png, shots/branch.png, bare-branch.png and gone/none.png.";
        let reply = resolve(&project, "t1", report, &copies, None).unwrap();
        assert!(!copies.join("old.png").exists(), "the call empties the copy folder");
        let got: Vec<(&str, &str)> = reply.found.iter().map(|found| (found.name.as_str(), found.from.as_str())).collect();
        assert_eq!(got, vec![("docs/here.png", "project"), ("logs/work.png", "work folder 1"), ("shots/branch.png", "branch task/t1"), ("bare-branch.png", "branch task/t1")]);
        assert_eq!(reply.missing, vec!["gone/none.png"]);
        assert_eq!(path_of(&reply.found[0].file), root.join("docs").join("here.png"));
        for (at, rel, bytes) in [(1, "logs/work.png", "work bytes"), (2, "shots/branch.png", "branch bytes"), (3, ".dispatch/proof/t1/deep/bare-branch.png", "bare bytes")] {
            assert_eq!(path_of(&reply.found[at].file), copies.join(rel), "a copy outside the project folder");
            assert_eq!(fs::read_to_string(copies.join(rel)).unwrap(), bytes);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn task_pictures_group_plan_report_and_proof() {
        let root = scratch("task");
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        let proof = root.join(".dispatch").join("proof").join("t1");
        fs::create_dir_all(proof.join("EBWebView")).unwrap();
        for name in ["a.png", "b.png", "c.png", "notes.txt", "EBWebView/d.png"] {
            fs::write(proof.join(name), name).unwrap();
        }
        let copies = root.join("copies");
        let reply = task_pictures(&project, "t1", "The plan shot is a.png.", "Done; see b.png and gone.png.", &copies, None).unwrap();
        let got = |group: &PicturesReply| group.found.iter().map(|found| (found.name.clone(), found.from.clone())).collect::<Vec<_>>();
        let pair = |name: &str, from: &str| (name.to_string(), from.to_string());
        assert_eq!(got(&reply.plan), vec![pair("a.png", "project")]);
        assert_eq!(got(&reply.work), vec![pair("b.png", "project"), pair("c.png", "proof folder")], "a.png stays in the plan group; no text file, no EBWebView");
        assert_eq!(reply.work.missing, vec!["gone.png"]);
        assert_eq!(path_of(&reply.work.found[1].file), proof.join("c.png"));
        // No plan and no report: the proof folder alone.
        let reply = task_pictures(&project, "t1", "", "", &copies, None).unwrap();
        assert!(reply.plan.found.is_empty());
        assert_eq!(reply.work.found.iter().map(|found| found.name.as_str()).collect::<Vec<_>>(), vec!["a.png", "b.png", "c.png"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pictures_take_videos_from_the_text_and_the_proof_folder() {
        assert_eq!(names("see demo.mp4 and clip.WEBM, not x.mov"), vec!["demo.mp4", "clip.WEBM"]);
        let root = scratch("video");
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        let proof = root.join(".dispatch").join("proof").join("t1");
        fs::create_dir_all(&proof).unwrap();
        for name in ["a.png", "b.mp4", "c.webm", "d.mov"] {
            fs::write(proof.join(name), name).unwrap();
        }
        let reply = task_pictures(&project, "t1", "", "", &root.join("copies"), None).unwrap();
        let got = reply
            .work
            .found
            .iter()
            .map(|found| (found.name.clone(), serde_json::to_value(&found.file).unwrap()["kind"].as_str().unwrap().to_string()))
            .collect::<Vec<_>>();
        let pair = |name: &str, kind: &str| (name.to_string(), kind.to_string());
        assert_eq!(got, vec![pair("a.png", "image"), pair("b.mp4", "video"), pair("c.webm", "video")], "no .mov");
        let _ = fs::remove_dir_all(&root);
    }

    fn pointer(oid: &str, size: usize) -> String {
        format!("version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize {size}\n")
    }

    #[test]
    fn pictures_lfs_pointer_parse() {
        let oid = "a".repeat(64);
        assert_eq!(lfs_pointer(pointer(&oid, 12).as_bytes()), Some((oid.clone(), 12)));
        assert_eq!(lfs_pointer(b"just text"), None);
        assert_eq!(lfs_pointer(&vec![b'x'; 2000]), None);
        assert_eq!(lfs_pointer(pointer("abc", 1).as_bytes()), None, "a short oid is no pointer");
    }

    #[test]
    fn pictures_resolve_lfs_pointers() {
        let root = scratch("lfs");
        git(&root, &["init", "-q"]);
        let config = root.join(".git").join("config");
        let mut text = fs::read_to_string(&config).unwrap();
        text.push_str("[user]\n\tname = Dispatch test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[core]\n\texcludesFile = no-such-ignore-file\n");
        fs::write(&config, text).unwrap();
        fs::write(root.join("readme.txt"), "x").unwrap();
        git(&root, &["add", "readme.txt"]);
        git(&root, &["commit", "-q", "-m", "base"]);
        let real = b"real picture bytes";
        let oid = "b".repeat(64);
        let object = root.join(".git/lfs/objects").join(&oid[0..2]).join(&oid[2..4]);
        fs::create_dir_all(&object).unwrap();
        fs::write(object.join(&oid), real).unwrap();
        git(&root, &["checkout", "-q", "-b", "task/t1"]);
        fs::create_dir_all(root.join("shots")).unwrap();
        fs::write(root.join("shots/lfs.png"), pointer(&oid, real.len())).unwrap();
        fs::write(root.join("shots/gone.png"), pointer(&"c".repeat(64), 99)).unwrap();
        git(&root, &["add", "shots/lfs.png", "shots/gone.png"]);
        git(&root, &["commit", "-q", "-m", "shots"]);
        git(&root, &["checkout", "-q", "-"]);
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        fs::create_dir_all(&project.reports).unwrap();
        fs::write(project.branch_file("t1"), "branch: task/t1\nbase: master\n").unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::write(root.join("docs/pointer.png"), pointer(&oid, real.len())).unwrap();
        let copies = root.join("copies");
        let reply = resolve(&project, "t1", "Pictures: shots/lfs.png, docs/pointer.png, shots/gone.png.", &copies, None).unwrap();
        let got: Vec<(&str, &str)> = reply.found.iter().map(|found| (found.name.as_str(), found.from.as_str())).collect();
        assert_eq!(got, vec![("shots/lfs.png", "branch task/t1"), ("docs/pointer.png", "project")]);
        assert_eq!(fs::read(copies.join("shots/lfs.png")).unwrap(), real);
        assert_eq!(path_of(&reply.found[1].file), copies.join("docs/pointer.png"));
        assert_eq!(fs::read(copies.join("docs/pointer.png")).unwrap(), real);
        assert_eq!(reply.unavailable, vec!["shots/gone.png"]);
        assert!(reply.missing.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pictures_resolve_paths_below_named_folders() {
        let root = scratch("below");
        git(&root, &["init", "-q"]);
        let config = root.join(".git").join("config");
        let mut text = fs::read_to_string(&config).unwrap();
        text.push_str("[user]\n\tname = Dispatch test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[core]\n\texcludesFile = no-such-ignore-file\n");
        fs::write(&config, text).unwrap();
        fs::write(root.join("readme.txt"), "x").unwrap();
        git(&root, &["add", "readme.txt"]);
        git(&root, &["commit", "-q", "-m", "base"]);
        git(&root, &["checkout", "-q", "-b", "task/t1"]);
        fs::create_dir_all(root.join("logs/run/shots/before")).unwrap();
        fs::create_dir_all(root.join("logs/run/other")).unwrap();
        fs::write(root.join("logs/run/shots/before/a.png"), b"a bytes").unwrap();
        fs::write(root.join("logs/run/other/b.png"), b"b bytes").unwrap();
        git(&root, &["add", "logs/run/shots/before/a.png", "logs/run/other/b.png"]);
        git(&root, &["commit", "-q", "-m", "shots"]);
        git(&root, &["checkout", "-q", "-"]);
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        fs::create_dir_all(&project.reports).unwrap();
        fs::write(project.branch_file("t1"), "branch: task/t1\nbase: master\n").unwrap();
        let copies = root.join("copies");
        fs::create_dir_all(&copies).unwrap();
        let report = "Pictures are in logs/run/shots/ and logs/run/. Files: shots/before/a.png and other/b.png.";
        let reply = resolve(&project, "t1", report, &copies, None).unwrap();
        let got: Vec<(&str, &str)> = reply.found.iter().map(|found| (found.name.as_str(), found.from.as_str())).collect();
        assert_eq!(got, vec![("shots/before/a.png", "branch task/t1"), ("other/b.png", "branch task/t1")]);
        assert!(reply.missing.is_empty());
        assert_eq!(path_of(&reply.found[0].file), copies.join("logs/run/shots/before/a.png"));
        assert_eq!(path_of(&reply.found[1].file), copies.join("logs/run/other/b.png"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pictures_skip_paths_outside_the_project() {
        let root = scratch("outside");
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        let outside = scratch("outside-file");
        fs::write(outside.join("x.png"), b"x").unwrap();
        let report = format!("{} and ../outside/x.png", outside.join("x.png").display());
        let reply = resolve(&project, "t1", &report, &root.join("copies"), None).unwrap();
        assert!(reply.found.is_empty());
        assert_eq!(reply.missing.len(), 2);
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn pictures_find_one_name_for_a_report_link() {
        let root = scratch("one");
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        let proof = root.join(".dispatch").join("proof").join("t1");
        fs::create_dir_all(&proof).unwrap();
        fs::write(proof.join("shot.png"), b"shot bytes").unwrap();
        let work = root.join(".dispatch").join("work");
        let work_proof = work.join("1").join(".dispatch").join("proof").join("t1");
        fs::create_dir_all(&work_proof).unwrap();
        fs::write(work.join("1.record"), "ticket: t1\n").unwrap();
        fs::write(work_proof.join("work-shot.png"), b"work bytes").unwrap();
        let copies = root.join("copies");
        fs::create_dir_all(&copies).unwrap();
        fs::write(copies.join("old.png"), b"old").unwrap();
        let report = "Done. The shots are in the proof folder.";
        let one = |name: &str| find_picture(&project, "t1", report, name, &copies, None);
        let reply = one("shot.png");
        assert_eq!(reply.found.iter().map(|found| (found.name.as_str(), found.from.as_str())).collect::<Vec<_>>(), vec![("shot.png", "project")]);
        assert_eq!(path_of(&reply.found[0].file), proof.join("shot.png"));
        let reply = one("work-shot.png");
        assert_eq!(reply.found.iter().map(|found| (found.name.as_str(), found.from.as_str())).collect::<Vec<_>>(), vec![("work-shot.png", "work folder 1")]);
        let copy = copies.join(".dispatch/proof/t1/work-shot.png");
        assert_eq!(path_of(&reply.found[0].file), copy, "a copy in the copy folder");
        assert_eq!(fs::read_to_string(&copy).unwrap(), "work bytes");
        let reply = one(".\\shot.png");
        assert_eq!(reply.found.len(), 1, "a leading ./ goes");
        assert_eq!(reply.found[0].name, "shot.png");
        assert_eq!(one("gone.png").missing, vec!["gone.png"]);
        let reply = one("notes.md");
        assert!(reply.found.is_empty());
        assert_eq!(reply.missing, vec!["notes.md"]);
        assert!(copies.join("old.png").exists(), "the call does not empty the copy folder");
        let _ = fs::remove_dir_all(&root);
    }

    /// A scratch project in a git repository with one commit.
    fn scratch_repo(tag: &str) -> Project {
        let root = scratch(tag);
        git(&root, &["init", "-q"]);
        let config = root.join(".git").join("config");
        let mut text = fs::read_to_string(&config).unwrap();
        text.push_str("[user]\n\tname = Dispatch test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[core]\n\texcludesFile = no-such-ignore-file\n");
        fs::write(&config, text).unwrap();
        fs::write(root.join("readme.txt"), "x").unwrap();
        git(&root, &["add", "readme.txt"]);
        git(&root, &["commit", "-q", "-m", "base"]);
        let project = Project::scratch(root.clone(), root.join(".dispatch"));
        fs::create_dir_all(&project.reports).unwrap();
        project
    }

    /// Writes a file with its folders.
    fn put(path: PathBuf, bytes: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn pictures_find_a_bare_name_in_the_whole_project() {
        let project = scratch_repo("wide");
        let root = project.root.clone();
        put(root.join("Saved/Auto/Run/Deep/Shots/smoke.png"), b"deep bytes");
        // Two files with one name: the newest wins, also when its path is the later one.
        put(root.join("Saved/A/twice.png"), b"old bytes");
        put(root.join("Saved/B/twice.png"), b"new bytes");
        let old = fs::File::options().write(true).open(root.join("Saved/A/twice.png")).unwrap();
        old.set_modified(SystemTime::now() - Duration::from_secs(3600)).unwrap();
        drop(old);
        // One only in the work folder of the task, one only on the task branch.
        let work = root.join(".dispatch").join("work");
        put(work.join("1/logs/a/b/c/d/work.png"), b"work bytes");
        fs::write(work.join("1.record"), "ticket: t1\n").unwrap();
        git(&root, &["checkout", "-q", "-b", "task/t1"]);
        put(root.join("shots/a/b/c/d/Branch.png"), b"branch bytes");
        git(&root, &["add", "shots/a/b/c/d/Branch.png"]);
        git(&root, &["commit", "-q", "-m", "shots"]);
        git(&root, &["checkout", "-q", "-"]);
        fs::write(project.branch_file("t1"), "branch: task/t1\nbase: master\n").unwrap();
        // No picture comes from the merge folder and from a folder of a tool.
        put(work.join("5/gone.png"), b"merge bytes");
        put(root.join("node_modules/pack/gone.png"), b"pack bytes");
        let copies = root.join("copies");
        let text = "Shots: smoke.png, twice.png, work.png, branch.png and gone.png.";
        let usual = resolve(&project, "t1", text, &copies, None).unwrap();
        assert!(usual.found.is_empty(), "the usual folders have none of them");
        let mut names = usual.missing;
        assert_eq!(names.len(), 5);
        names.extend(["shots/path.png".to_string(), "notes.md".to_string()]);
        let ask = || picture_search(project.clone(), "t1", "wide-key", names.clone(), copies.clone(), false, SEARCH_WAIT).unwrap();
        let mut reply = ask();
        assert!(!reply.done && reply.found.is_empty(), "the first call returns at once");
        assert_eq!(reply.missing.len(), 5, "only bare picture names count");
        let start = Instant::now();
        while !reply.done {
            assert!(start.elapsed() < Duration::from_secs(60), "the search did not end");
            std::thread::sleep(Duration::from_millis(20));
            reply = ask();
        }
        let got: Vec<(&str, &str)> = reply.found.iter().map(|found| (found.name.as_str(), found.from.as_str())).collect();
        assert_eq!(
            got,
            vec![
                ("smoke.png", "project · Saved/Auto/Run/Deep/Shots"),
                ("twice.png", "project · Saved/B"),
                ("work.png", "work folder 1 · logs/a/b/c/d"),
                ("branch.png", "branch task/t1 · shots/a/b/c/d"),
            ]
        );
        assert_eq!(reply.missing, vec!["gone.png"]);
        assert!(reply.unavailable.is_empty());
        assert_eq!(path_of(&reply.found[0].file), root.join("Saved/Auto/Run/Deep/Shots/smoke.png"));
        assert_eq!(fs::read(path_of(&reply.found[1].file)).unwrap(), b"new bytes");
        assert_eq!(path_of(&reply.found[2].file), copies.join("logs/a/b/c/d/work.png"));
        assert_eq!(fs::read(path_of(&reply.found[3].file)).unwrap(), b"branch bytes");
        assert!(!searches().lock().unwrap().contains_key("wide-key"), "a done search leaves the list with its last reply");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn pictures_wide_search_stops_with_its_window() {
        let project = scratch_repo("stop");
        let root = project.root.clone();
        put(root.join("a/b/c/d/deep.png"), b"deep bytes");
        let names = HashSet::from(["deep.png".to_string()]);
        // The stop ends the walk before the next folder.
        let asked = std::cell::Cell::new(0);
        let stop_at = |last: usize| {
            asked.set(0);
            wide_walk(&root, &project.work_dir(), &names, &|| {
                asked.set(asked.get() + 1);
                asked.get() > last
            })
        };
        assert!(stop_at(2).is_none());
        assert_eq!(asked.get(), 3, "no folder is read after the stop");
        assert_eq!(stop_at(usize::MAX).unwrap()["deep.png"], vec!["a/b/c/d/deep.png"]);

        let copies = root.join("copies");
        let search = |key: &str, stop: bool| picture_search(project.clone(), "t1", key, vec!["deep.png".to_string()], copies.clone(), stop, SEARCH_WAIT).unwrap();
        let listed = |key: &str| searches().lock().unwrap().get(key).cloned();
        // The stop call of the window marks the search and takes it out of the list.
        search("stop-key", false);
        let running = listed("stop-key").expect("the search is in the list");
        search("stop-key", true);
        assert!(running.stopped());
        assert!(listed("stop-key").is_none());
        // A stop without a search does nothing.
        assert!(!search("stop-key", true).done);

        // A search with no call for its wait time ends without a result and leaves the list.
        let reply = PictureSearchReply { found: Vec::new(), missing: vec!["deep.png".to_string()], unavailable: Vec::new(), done: false };
        let state = SearchState { reply, stop: false, last_call: Instant::now() };
        let late = Arc::new(RunningSearch { state: Mutex::new(state), wait: Duration::from_millis(500) });
        assert!(!late.stopped(), "it runs while the window calls");
        searches().lock().unwrap().insert("late-key".to_string(), late.clone());
        std::thread::sleep(Duration::from_millis(600));
        late.run("late-key", &project, "t1", &copies, &["deep.png".to_string()]);
        let state = late.state.lock().unwrap();
        assert!(state.stop && !state.reply.done && state.reply.found.is_empty());
        drop(state);
        assert!(listed("late-key").is_none());
        let _ = fs::remove_dir_all(&root);
    }
}
