//! The files of the window in the data folder: the layout (`state.json`) and the screen text of
//! each terminal (`screens/<id>.txt`). Also the state that every window of this data folder shares
//! (`shared.json`, ticket remote-shared-state): the Nightmode switch of each project and the
//! board. In the mode "Use a host" the host reads and writes that file in its data folder. The
//! switch also drives the power request of the program that owns the file (`power`).

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Map, Value};

use crate::core::{err, power, Core};

fn screen_path(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("invalid tab id: {id}"));
    }
    Ok(dir.join("screens").join(format!("{id}.txt")))
}

fn write_atomic(path: &Path, data: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, data).map_err(err)?;
    fs::rename(&tmp, path).map_err(err)
}

pub fn state_load(core: &Core) -> Result<Value, String> {
    let dir = core.data_dir()?;
    Ok(fs::read(dir.join("state.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null))
}

/// The frontend owns the layout format. `pane_ids` lists the open terminals.
pub fn state_save(core: &Core, state: Value, pane_ids: Vec<String>) -> Result<(), String> {
    let dir = core.data_dir()?;
    let json = serde_json::to_vec_pretty(&state).map_err(err)?;
    write_atomic(&dir.join("state.json"), &json)?;

    // Remove the screen text of closed terminals.
    if let Ok(entries) = fs::read_dir(dir.join("screens")) {
        for path in entries.flatten().map(|entry| entry.path()) {
            let open = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .is_some_and(|stem| pane_ids.iter().any(|id| id == stem));
            if !open {
                let _ = fs::remove_file(path);
            }
        }
    }
    Ok(())
}

pub fn screen_save(core: &Core, id: String, data: String) -> Result<(), String> {
    let dir = core.data_dir()?;
    write_atomic(&screen_path(&dir, &id)?, data.as_bytes())
}

pub fn screen_load(core: &Core, id: String) -> Result<Option<String>, String> {
    let dir = core.data_dir()?;
    Ok(fs::read_to_string(screen_path(&dir, &id)?).ok())
}

/// The folder of the records of the menu reads of the Chat view (ticket menu-read-recorder).
pub const MENU_RECORDS_DIR: &str = "menu-reads";
/// Each write keeps the newest records up to this number and removes the older ones.
pub const MENU_RECORDS_KEPT: usize = 50;

/// A record name: `menu-` and letters, digits and `-`, then `.json`. The page makes it from the time
/// and the pane id, so the order of the names is the order of the times.
fn menu_record_name(name: &str) -> Result<&str, String> {
    let stem = name.strip_prefix("menu-").and_then(|rest| rest.strip_suffix(".json"));
    match stem {
        Some(stem) if !stem.is_empty() && stem.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') => Ok(name),
        _ => Err(format!("invalid menu record name: {name}")),
    }
}

/// Writes the record `name` into `menu-reads` of the folder `dir`, then removes the oldest records
/// until `MENU_RECORDS_KEPT` remain. Other files in the folder stay.
fn save_menu_record_in(dir: &Path, name: &str, data: &str) -> Result<(), String> {
    let name = menu_record_name(name)?;
    let folder = dir.join(MENU_RECORDS_DIR);
    fs::create_dir_all(&folder).map_err(err)?;
    write_atomic(&folder.join(name), data.as_bytes())?;
    let mut records: Vec<String> = fs::read_dir(&folder)
        .map_err(err)?
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|file| menu_record_name(file).is_ok())
        .collect();
    records.sort();
    let extra = records.len().saturating_sub(MENU_RECORDS_KEPT);
    for old in &records[..extra] {
        let _ = fs::remove_file(folder.join(old));
    }
    Ok(())
}

/// Writes a record of the menu reads of the Chat view into the data folder of the window.
pub fn menu_record_save(core: &Core, name: String, data: String) -> Result<(), String> {
    save_menu_record_in(&core.data_dir()?, &name, &data)
}

/// The folder of the records of the Meeting room (ticket meeting-room-two-chats-talk-to-each): one
/// file for each meeting, in the data folder of the window.
pub const MEETINGS_DIR: &str = "meetings";

/// The name of a meeting or of one of its messages becomes a part of a file name: letters, digits
/// and `-` only.
fn meeting_name(name: &str) -> Result<&str, String> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("invalid meeting name: {name}"));
    }
    Ok(name)
}

fn write_meeting_file(dir: &Path, folder: &str, file: &str, text: &str) -> Result<PathBuf, String> {
    let folder = dir.join(folder);
    fs::create_dir_all(&folder).map_err(err)?;
    let path = folder.join(file);
    write_atomic(&path, text.as_bytes())?;
    Ok(path)
}

fn meeting_note_in(dir: &Path, name: &str, text: &str) -> Result<PathBuf, String> {
    write_meeting_file(dir, "pasted", &format!("meeting-{}.md", meeting_name(name)?), text)
}

fn meeting_save_in(dir: &Path, name: &str, data: &str) -> Result<PathBuf, String> {
    write_meeting_file(dir, MEETINGS_DIR, &format!("{}.json", meeting_name(name)?), data)
}

/// Writes a message of a meeting as a file into the folder `pasted` and gives its path. Setup pipeline
/// lets the chats of a project read that folder. The other chat reads the message from this file.
pub fn meeting_note(core: &Core, name: String, text: String) -> Result<String, String> {
    Ok(meeting_note_in(&core.data_dir()?, &name, &text)?.to_string_lossy().into_owned())
}

/// Writes the record of a meeting into the data folder of the window; an earlier record of it goes.
pub fn meeting_save(core: &Core, name: String, data: String) -> Result<(), String> {
    meeting_save_in(&core.data_dir()?, &name, &data).map(|_| ())
}

fn meeting_path(dir: &Path, name: &str) -> Result<PathBuf, String> {
    Ok(dir.join(MEETINGS_DIR).join(format!("{}.json", meeting_name(name)?)))
}

/// The fields of a record, or `None` when the file cannot be read or holds something else.
fn meeting_record(path: &Path) -> Option<Map<String, Value>> {
    fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok())
}

fn meeting_list_in(dir: &Path) -> Result<Vec<Value>, String> {
    let entries = match fs::read_dir(dir.join(MEETINGS_DIR)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(err(error)),
    };
    let mut list = Vec::new();
    for path in entries.flatten().map(|entry| entry.path()) {
        if path.extension().is_none_or(|extension| extension != "json") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|stem| stem.to_str()).filter(|id| meeting_name(id).is_ok()) else { continue };
        let record = meeting_record(&path).map(|mut record| {
            let count = record.remove("messages").and_then(|messages| messages.as_array().map(Vec::len)).unwrap_or(0);
            record.insert("messageCount".into(), count.into());
            record
        });
        let mut record = record.unwrap_or_default();
        // The name of the file is the id: `meeting_read` and `meeting_delete` go by it.
        record.insert("id".into(), id.into());
        list.push(Value::Object(record));
    }
    Ok(list)
}

fn meeting_read_in(dir: &Path, name: &str) -> Result<Value, String> {
    let mut record = meeting_record(&meeting_path(dir, name)?).ok_or("The file of this meeting cannot be read.")?;
    record.insert("id".into(), name.into());
    Ok(Value::Object(record))
}

fn meeting_delete_in(dir: &Path, name: &str) -> Result<(), String> {
    match fs::remove_file(meeting_path(dir, name)?) {
        // Another window of this computer can have deleted it before.
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(err(error)),
        _ => Ok(()),
    }
}

/// Each saved meeting without its messages, with their number. A broken file gives its id only.
pub fn meeting_list(core: &Core) -> Result<Vec<Value>, String> {
    meeting_list_in(&core.data_dir()?)
}

/// One whole record.
pub fn meeting_read(core: &Core, name: String) -> Result<Value, String> {
    meeting_read_in(&core.data_dir()?, &name)
}

/// Removes one record. The copies of its messages in the folder `pasted` stay.
pub fn meeting_delete(core: &Core, name: String) -> Result<(), String> {
    meeting_delete_in(&core.data_dir()?, &name)
}

const SHARED_FILE: &str = "shared.json";
/// Two windows can change `shared.json` at the same time (the host runs each call on its own
/// thread): a read and its write happen under this lock, so no change is lost.
static SHARED_LOCK: Mutex<()> = Mutex::new(());

/// `nights` as an object of project keys with the value `true` (night mode of each project, ticket
/// i-need-per-project-nightmode-option); a missing or broken field takes `{}`, and an entry that is not
/// `true` is dropped, as is a field that this version does not know. The old switch `night` of the
/// whole data folder no longer counts: it stays `false`, so that an older window reads it as off.
/// `autonomous` has the same form as `nights`: the switch "Fully autonomous" of each project (ticket
/// add-a-fully-autonomous-switch-right-to). `board` goes through `clean_board`.
fn clean_shared(value: &Value) -> Value {
    json!({ "night": false, "nights": clean_switches(value.get("nights")), "autonomous": clean_switches(value.get("autonomous")), "board": clean_board(value.get("board")) })
}

/// A switch of each project: only the entries with the value `true` stay.
fn clean_switches(value: Option<&Value>) -> Map<String, Value> {
    let entries = value.and_then(Value::as_object).into_iter().flatten();
    entries.filter(|(_, on)| on.as_bool() == Some(true)).map(|(key, on)| (key.clone(), on.clone())).collect()
}

/// The board keeps this number of entries of each kind of a project: the newest by `at`.
const BOARD_KEEP: usize = 200;

/// The facts that decide the cards of every window (ticket every-window-shows-the-same-cards): project
/// key → kind → key of the entry (a task name) → an object with the time `at`. A level that is no
/// object and an entry without a number `at` are dropped, and so is a level without entries. The
/// windows know the kinds and check the other fields.
fn clean_board(value: Option<&Value>) -> Map<String, Value> {
    let mut board = Map::new();
    for (project, kinds) in value.and_then(Value::as_object).into_iter().flatten() {
        let mut kept = Map::new();
        for (kind, entries) in kinds.as_object().into_iter().flatten() {
            let mut list: Vec<(f64, &String, &Value)> =
                entries.as_object().into_iter().flatten().filter_map(|(key, entry)| Some((entry.get("at")?.as_f64()?, key, entry))).collect();
            if list.len() > BOARD_KEEP {
                list.sort_by(|a, b| b.0.total_cmp(&a.0));
                list.truncate(BOARD_KEEP);
            }
            if !list.is_empty() {
                kept.insert(kind.clone(), Value::Object(list.into_iter().map(|(_, key, entry)| (key.clone(), entry.clone())).collect()));
            }
        }
        if !kept.is_empty() {
            board.insert(project.clone(), Value::Object(kept));
        }
    }
    board
}

/// The object at `key`; a value that is no object becomes one.
fn object_at<'a>(map: &'a mut Map<String, Value>, key: &str) -> &'a mut Map<String, Value> {
    let value = map.entry(key).or_insert(Value::Null);
    if !value.is_object() {
        *value = json!({});
    }
    value.as_object_mut().expect("an object since the line above")
}

/// Puts each entry of `patch` (the shape of the board) into `board`; `null` removes the entry. Every
/// other entry stays, so two windows that write at the same time lose nothing.
fn patch_board(board: &mut Map<String, Value>, patch: Map<String, Value>) {
    for (project, kinds) in patch {
        let Value::Object(kinds) = kinds else { continue };
        for (kind, entries) in kinds {
            let Value::Object(entries) = entries else { continue };
            let stored = object_at(object_at(board, &project), &kind);
            for (key, entry) in entries {
                if entry.is_null() {
                    stored.remove(&key);
                } else {
                    stored.insert(key, entry);
                }
            }
        }
    }
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// The shared state of the data folder `dir`. Without `shared.json` it writes an empty one.
fn load_in(dir: &Path) -> Result<Value, String> {
    let path = dir.join(SHARED_FILE);
    if let Some(saved) = read_json(&path) {
        return Ok(clean_shared(&saved));
    }
    let shared = clean_shared(&Value::Null);
    write_atomic(&path, &serde_json::to_vec_pretty(&shared).map_err(err)?)?;
    Ok(shared)
}

/// Puts each entry of `nights` and of `autonomous` (`true` turns the switch of the project on, `false` or
/// `null` turns it off) and each entry of `board`.
fn set_in(dir: &Path, nights: Option<Map<String, Value>>, autonomous: Option<Map<String, Value>>, board: Option<Map<String, Value>>) -> Result<Value, String> {
    let _guard = SHARED_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut shared = load_in(dir)?;
    for (field, changes) in [("nights", nights), ("autonomous", autonomous)] {
        let entries = shared[field].as_object_mut().expect("clean_shared gives an object");
        for (key, on) in changes.unwrap_or_default() {
            if on.as_bool() == Some(true) {
                entries.insert(key, Value::Bool(true));
            } else {
                entries.remove(&key);
            }
        }
    }
    patch_board(object_at(shared.as_object_mut().expect("clean_shared gives an object"), "board"), board.unwrap_or_default());
    let shared = clean_shared(&shared);
    write_atomic(&dir.join(SHARED_FILE), &serde_json::to_vec_pretty(&shared).map_err(err)?)?;
    Ok(shared)
}

/// The computer stays awake while at least one project of this data folder has night mode or "Fully
/// autonomous" on.
fn awake_wanted(shared: &Value) -> bool {
    ["nights", "autonomous"].iter().any(|field| shared[field].as_object().is_some_and(|on| !on.is_empty()))
}

/// The program keeps the computer awake while a project has one of the two switches on (ticket night-keep-awake).
/// A failure goes to stderr: the switch must still reach the file.
fn follow_night(shared: &Value) {
    let on = awake_wanted(shared);
    if let Err(error) = power::keep_awake(on) {
        eprintln!("keep awake ({on}) failed: {error}");
    }
}

/// The two switches of each project and the board that every window of this data folder shares.
pub fn shared_load(core: &Core) -> Result<Value, String> {
    let dir = core.data_dir()?;
    let shared = {
        let _guard = SHARED_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        load_in(&dir)?
    };
    follow_night(&shared);
    Ok(shared)
}

/// The merge numbers of the project `cwd` on the board (ticket the-phone-shows-the-merge-number-of-each): task
/// name → entry, or an empty object. The phone gets this and not `shared_load`, which also holds the
/// answers.
pub fn merge_numbers(core: &Core, cwd: &str) -> Result<Value, String> {
    merge_numbers_in(&core.data_dir()?, cwd)
}

fn merge_numbers_in(dir: &Path, cwd: &str) -> Result<Value, String> {
    let shared = {
        let _guard = SHARED_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        load_in(dir)?
    };
    let numbers = shared["board"].get(root_key(cwd)).and_then(|kinds| kinds.get("numbers"));
    Ok(numbers.cloned().unwrap_or_else(|| Value::Object(Map::new())))
}

/// Changes the shared state and gives it back.
pub fn shared_set(core: &Core, nights: Option<Map<String, Value>>, autonomous: Option<Map<String, Value>>, board: Option<Map<String, Value>>) -> Result<Value, String> {
    let shared = set_in(&core.data_dir()?, nights, autonomous, board)?;
    follow_night(&shared);
    Ok(shared)
}

const WORKSPACES_FILE: &str = "workspaces.json";
/// A read and its write of `workspaces.json` happen under this lock, as for `shared.json`.
static WORKSPACES_LOCK: Mutex<()> = Mutex::new(());

/// The open projects by window id; a missing or broken file counts as none.
fn read_workspaces(dir: &Path) -> Map<String, Value> {
    read_json(&dir.join(WORKSPACES_FILE)).and_then(|value| value.as_object().cloned()).unwrap_or_default()
}

/// Keeps `roots` as the open projects of `window`. An empty list removes the window.
fn set_workspaces_in(dir: &Path, window: &str, roots: Vec<String>) -> Result<(), String> {
    let _guard = WORKSPACES_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut windows = read_workspaces(dir);
    if roots.is_empty() {
        windows.remove(window);
    } else {
        windows.insert(window.to_string(), json!(roots));
    }
    write_atomic(&dir.join(WORKSPACES_FILE), &serde_json::to_vec_pretty(&Value::Object(windows)).map_err(err)?)
}

/// One project has one key: its path in lower case, without a slash at the end.
fn root_key(root: &str) -> String {
    root.trim_end_matches(['\\', '/']).to_lowercase()
}

/// The open projects of the windows in `live` whose folder is on this computer: each project once
/// by its key, sorted by folder name. The file keeps the entries of closed windows, so that a window
/// that comes back counts again without sending its list.
fn get_workspaces_in(dir: &Path, live: &HashSet<String>) -> Vec<String> {
    let windows = {
        let _guard = WORKSPACES_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        read_workspaces(dir)
    };
    let mut seen = HashSet::new();
    let mut roots: Vec<(String, String, String)> = Vec::new();
    let open = windows.iter().filter(|(window, _)| live.contains(*window)).filter_map(|(_, roots)| roots.as_array());
    for root in open.flatten().filter_map(Value::as_str) {
        let key = root_key(root);
        if key.is_empty() || seen.contains(&key) || !Path::new(root).is_dir() {
            continue;
        }
        seen.insert(key.clone());
        let name = key.rsplit(['\\', '/']).next().unwrap_or_default().to_string();
        roots.push((name, key, root.to_string()));
    }
    roots.sort();
    roots.into_iter().map(|(_, _, root)| root).collect()
}

/// `window` tells the host which projects it has open.
pub fn workspaces_set(core: &Core, window: &str, roots: Vec<String>) -> Result<(), String> {
    set_workspaces_in(&core.data_dir()?, window, roots)
}

/// The projects on this computer that the windows in `live` have open.
pub fn workspaces_get(core: &Core, live: &HashSet<String>) -> Result<Vec<String>, String> {
    Ok(get_workspaces_in(&core.data_dir()?, live))
}

/// The saved spelling of the open project whose key is the key of `folder`. Only a whole key counts:
/// a subfolder or a path with `..` is no open project.
fn open_root_in(dir: &Path, live: &HashSet<String>, folder: &str) -> Option<String> {
    let key = root_key(folder);
    get_workspaces_in(dir, live).into_iter().find(|root| root_key(root) == key)
}

/// `open_root_in` for the data folder of the host: the rule of the phone key.
pub fn open_root(core: &Core, live: &HashSet<String>, folder: &str) -> Result<Option<String>, String> {
    Ok(open_root_in(&core.data_dir()?, live, folder))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live(windows: &[&str]) -> HashSet<String> {
        windows.iter().map(|window| window.to_string()).collect()
    }

    /// A real project folder below `dir`, as its path.
    fn project(dir: &Path, name: &str) -> String {
        let path = dir.join(name);
        fs::create_dir_all(&path).unwrap();
        path.to_string_lossy().into_owned()
    }

    /// Ticket meeting-room-two-chats-talk-to-each: the message file and the record.
    #[test]
    fn meeting_files_go_into_their_folders() {
        let dir = scratch("meeting-files");
        let note = meeting_note_in(&dir, "m-20261222-3", "a message").unwrap();
        assert_eq!(note, dir.join("pasted").join("meeting-m-20261222-3.md"));
        assert_eq!(fs::read_to_string(&note).unwrap(), "a message");
        let record = meeting_save_in(&dir, "m-20261222", "{}").unwrap();
        assert_eq!(record, dir.join(MEETINGS_DIR).join("m-20261222.json"));
        meeting_save_in(&dir, "m-20261222", "{\"end\":\"limit\"}").unwrap();
        assert_eq!(fs::read_to_string(&record).unwrap(), "{\"end\":\"limit\"}", "the last write stands");
        assert_eq!(fs::read_dir(dir.join(MEETINGS_DIR)).unwrap().count(), 1, "one file for each meeting");
    }

    /// Ticket the-list-of-old-meetings: the list has each record without its messages.
    #[test]
    fn meeting_list_gives_each_record_without_its_messages() {
        let dir = scratch("meeting-list");
        meeting_save_in(&dir, "m-1", r#"{"id":"m-1","subject":"Lamp","result":"Blue","messages":[{"text":"a"},{"text":"b"}]}"#).unwrap();
        meeting_save_in(&dir, "m-2", r#"{"id":"other","subject":"Door"}"#).unwrap();
        let mut list = meeting_list_in(&dir).unwrap();
        list.sort_by_key(|one| one["id"].as_str().unwrap().to_string());
        assert_eq!(list, vec![
            json!({"id": "m-1", "subject": "Lamp", "result": "Blue", "messageCount": 2}),
            json!({"id": "m-2", "subject": "Door", "messageCount": 0}),
        ], "the name of the file is the id");
        assert_eq!(meeting_read_in(&dir, "m-1").unwrap()["messages"][1]["text"], "b");
    }

    #[test]
    fn meeting_list_goes_on_after_a_broken_file() {
        let dir = scratch("meeting-broken");
        assert_eq!(meeting_list_in(&dir).unwrap(), Vec::<Value>::new(), "no folder yet");
        meeting_save_in(&dir, "m-1", r#"{"subject":"Lamp"}"#).unwrap();
        meeting_save_in(&dir, "m-2", "{\"subject\":").unwrap();
        meeting_save_in(&dir, "m-3", "[1]").unwrap();
        let folder = dir.join(MEETINGS_DIR);
        fs::write(folder.join("m-4.tmp"), "{}").unwrap();
        fs::write(folder.join("m 5.json"), "{}").unwrap();
        let mut list = meeting_list_in(&dir).unwrap();
        list.sort_by_key(|one| one["id"].as_str().unwrap().to_string());
        assert_eq!(list, vec![json!({"id": "m-1", "subject": "Lamp", "messageCount": 0}), json!({"id": "m-2"}), json!({"id": "m-3"})]);
        assert!(meeting_read_in(&dir, "m-2").unwrap_err().contains("cannot be read"));
        meeting_delete_in(&dir, "m-2").unwrap();
        assert_eq!(meeting_list_in(&dir).unwrap().len(), 2, "a broken file can be deleted");
    }

    #[test]
    fn meeting_delete_removes_only_the_named_record() {
        let dir = scratch("meeting-delete");
        let first = meeting_save_in(&dir, "m-1", "{}").unwrap();
        let second = meeting_save_in(&dir, "m-2", "{}").unwrap();
        let note = meeting_note_in(&dir, "m-1-1", "a message").unwrap();
        fs::write(dir.join("state.json"), "{}").unwrap();
        for name in ["", "..", "../state", "a/b", "a\\b", "m.1", "C:m"] {
            assert!(meeting_read_in(&dir, name).unwrap_err().contains("invalid meeting name"), "{name}");
            assert!(meeting_delete_in(&dir, name).unwrap_err().contains("invalid meeting name"), "{name}");
        }
        assert!(first.exists() && second.exists() && dir.join("state.json").exists());
        meeting_delete_in(&dir, "m-1").unwrap();
        assert!(!first.exists() && second.exists() && note.exists(), "the copies of the messages stay");
        meeting_delete_in(&dir, "m-1").unwrap();
    }

    #[test]
    fn meeting_names_that_are_wrong_write_nothing() {
        let dir = scratch("meeting-names");
        for name in ["", "..", "../m-1", "a/b", "a\\b", "m 1", "m.1", "C:m", "m-\u{e4}"] {
            assert!(meeting_note_in(&dir, name, "text").unwrap_err().contains("invalid meeting name"), "{name}");
            assert!(meeting_save_in(&dir, name, "{}").unwrap_err().contains("invalid meeting name"), "{name}");
        }
        assert!(!dir.join("pasted").exists() && !dir.join(MEETINGS_DIR).exists());
    }

    #[test]
    fn each_window_keeps_its_own_open_projects() {
        let dir = scratch("workspaces");
        let both = live(&["w-1", "w-2"]);
        assert!(get_workspaces_in(&dir, &both).is_empty(), "no file: no project");
        let (zeta, alpha, mid) = (project(&dir, "Zeta"), project(&dir, "alpha"), project(&dir, "Mid"));
        let zeta_slash = format!("{zeta}/");
        set_workspaces_in(&dir, "w-1", vec![zeta.clone(), alpha.clone()]).unwrap();
        set_workspaces_in(&dir, "w-2", vec![zeta_slash.clone(), mid.clone()]).unwrap();
        assert_eq!(get_workspaces_in(&dir, &both), [alpha.clone(), mid.clone(), zeta.clone()], "each project once, by folder name");
        set_workspaces_in(&dir, "w-1", vec![alpha.clone()]).unwrap();
        assert_eq!(get_workspaces_in(&dir, &both), [alpha.clone(), mid.clone(), zeta_slash.clone()], "w-2 keeps its list");

        assert_eq!(get_workspaces_in(&dir, &live(&["w-1"])), [alpha.clone()], "w-2 is not live");
        assert_eq!(get_workspaces_in(&dir, &live(&["w-2"])), [mid.clone(), zeta_slash.clone()], "w-1 is not live");
        assert!(get_workspaces_in(&dir, &live(&[])).is_empty(), "no live window: no project");
        assert!(read_workspaces(&dir).contains_key("w-2"), "the file keeps a window that is not live");

        let gone = dir.join("gone").to_string_lossy().into_owned();
        set_workspaces_in(&dir, "w-1", vec![alpha.clone(), gone]).unwrap();
        fs::remove_dir_all(&mid).unwrap();
        assert_eq!(get_workspaces_in(&dir, &both), [alpha.clone(), zeta_slash], "a folder that does not exist does not count");

        set_workspaces_in(&dir, "w-2", Vec::new()).unwrap();
        assert_eq!(get_workspaces_in(&dir, &both), [alpha], "an empty list removes the window");
        assert!(!read_workspaces(&dir).contains_key("w-2"));
        fs::write(dir.join(WORKSPACES_FILE), "{ broken").unwrap();
        assert!(get_workspaces_in(&dir, &both).is_empty(), "a broken file counts as none");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_open_project_is_found_with_its_saved_spelling() {
        let dir = scratch("open-root");
        let alpha = project(&dir, "Alpha");
        let sub = project(&dir, "Alpha/sub");
        let other = project(&dir, "Other");
        set_workspaces_in(&dir, "w-1", vec![alpha.clone()]).unwrap();
        let window = live(&["w-1"]);
        let found = |folder: &str| open_root_in(&dir, &window, folder);
        assert_eq!(found(&alpha), Some(alpha.clone()));
        assert_eq!(found(&format!("{}/", alpha.to_uppercase())), Some(alpha.clone()), "another case and a slash at the end give the saved spelling");
        for folder in [sub.clone(), format!("{sub}/.."), other, dir.to_string_lossy().into_owned(), String::new(), "/".to_string()] {
            assert_eq!(found(&folder), None, "{folder}");
        }
        assert_eq!(open_root_in(&dir, &live(&["w-2"]), &alpha), None, "the window is not live");
        fs::remove_dir_all(&dir).unwrap();
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dispatch-shared-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// `set_in` without a change of the switch "Fully autonomous".
    fn set_in(dir: &Path, nights: Option<Map<String, Value>>, board: Option<Map<String, Value>>) -> Result<Value, String> {
        super::set_in(dir, nights, None, board)
    }

    #[test]
    fn an_old_state_json_and_an_old_shared_file_load_without_the_old_chat_record() {
        let dir = scratch("migrate");
        let old = r#"{"tabs":[],"active":null,"night":true,"triage":{"d:\\p":{"chat":"X","role":"r1"},"d:\\q":{"chat":"Y"}}}"#;
        fs::write(dir.join("state.json"), old).unwrap();
        let shared = load_in(&dir).unwrap();
        assert_eq!(shared, json!({ "night": false, "nights": {}, "autonomous": {}, "board": {} }), "the old switch turns no project on");
        assert_eq!(read_json(&dir.join(SHARED_FILE)).unwrap(), shared, "the file is written");
        // A shared file of an older version: the rest loads, and the next write drops the old record.
        fs::write(dir.join(SHARED_FILE), r#"{"night":false,"nights":{"d:\\p":true},"triage":{"d:\\p":{"chat":"X","role":null}},"board":{"d:\\p":{"answered":{"t-1":{"at":1}}}}}"#).unwrap();
        let old = json!({ "night": false, "nights": { "d:\\p": true }, "autonomous": {}, "board": { "d:\\p": { "answered": { "t-1": { "at": 1 } } } } });
        assert_eq!(load_in(&dir).unwrap(), old);
        set_in(&dir, None, None).unwrap();
        assert_eq!(read_json(&dir.join(SHARED_FILE)).unwrap(), old);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn without_any_file_the_switch_is_off() {
        let dir = scratch("empty");
        assert_eq!(load_in(&dir).unwrap(), json!({ "night": false, "nights": {}, "autonomous": {}, "board": {} }));
        fs::write(dir.join(SHARED_FILE), "{ broken").unwrap();
        assert_eq!(load_in(&dir).unwrap(), json!({ "night": false, "nights": {}, "autonomous": {}, "board": {} }), "a broken file counts as none");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_change_of_one_project_keeps_the_other_field_and_the_other_projects() {
        let dir = scratch("merge");
        let records = |value: Value| value.as_object().cloned();
        // Two windows write one after the other: each keeps the entries of the other one.
        set_in(&dir, records(json!({ "a": true })), None).unwrap();
        set_in(&dir, None, entry("a", "answered", "t-1", json!({ "at": 1 }))).unwrap();
        let shared = set_in(&dir, records(json!({ "b": true })), None).unwrap();
        let board = json!({ "a": { "answered": { "t-1": { "at": 1 } } } });
        assert_eq!(shared, json!({ "night": false, "nights": { "a": true, "b": true }, "autonomous": {}, "board": board }));
        let shared = set_in(&dir, records(json!({ "a": false })), None).unwrap();
        assert_eq!(shared, json!({ "night": false, "nights": { "b": true }, "autonomous": {}, "board": board }));
        assert_eq!(load_in(&dir).unwrap(), shared);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn night_mode_is_set_and_removed_per_project() {
        let dir = scratch("nights");
        let entries = |value: Value| value.as_object().cloned();
        let shared = set_in(&dir, entries(json!({ "d:\\p": true, "d:\\q": true })), None).unwrap();
        assert_eq!(shared["nights"], json!({ "d:\\p": true, "d:\\q": true }));
        let shared = set_in(&dir, entries(json!({ "d:\\p": false })), None).unwrap();
        assert_eq!(shared["nights"], json!({ "d:\\q": true }), "false removes only that project");
        let shared = set_in(&dir, entries(json!({ "d:\\q": null, "d:\\r": "yes" })), None).unwrap();
        assert_eq!(shared["nights"], json!({}), "null removes a project and a value that is not true counts as off");
        fs::write(dir.join(SHARED_FILE), r#"{"night":true,"nights":{"a":true,"b":1,"c":false},"triage":{}}"#).unwrap();
        assert_eq!(load_in(&dir).unwrap(), json!({ "night": false, "nights": { "a": true }, "autonomous": {}, "board": {} }), "only true entries stay");
        fs::write(dir.join(SHARED_FILE), r#"{"night":true,"triage":{}}"#).unwrap();
        assert_eq!(load_in(&dir).unwrap()["nights"], json!({}), "an old file with the switch on turns no project on");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// A patch of the board with one entry.
    fn entry(project: &str, kind: &str, key: &str, value: Value) -> Option<Map<String, Value>> {
        json!({ project: { kind: { key: value } } }).as_object().cloned()
    }

    #[test]
    fn a_board_patch_changes_only_its_own_entries() {
        let dir = scratch("board");
        let records = |value: Value| value.as_object().cloned();
        set_in(&dir, records(json!({ "d:\\p": true })), None).unwrap();
        // Two windows write one after the other: each entry of the other window stays.
        set_in(&dir, None, entry("d:\\p", "answered", "t-1", json!({ "at": 1, "modified": 7 }))).unwrap();
        set_in(&dir, None, entry("d:\\p", "replies", "t-2", json!({ "at": 2, "text": "go" }))).unwrap();
        set_in(&dir, None, entry("d:\\p", "answered", "t-3", json!({ "at": 3 }))).unwrap();
        let shared = set_in(&dir, None, entry("d:\\p", "answered", "t-1", json!({ "at": 4, "modified": 8 }))).unwrap();
        let board = json!({ "d:\\p": { "answered": { "t-1": { "at": 4, "modified": 8 }, "t-3": { "at": 3 } }, "replies": { "t-2": { "at": 2, "text": "go" } } } });
        assert_eq!(shared["board"], board, "an entry replaces the one of its project, kind and key");
        assert_eq!(shared["nights"], json!({ "d:\\p": true }), "night mode stays");
        // A change of another field keeps the board, also over a new read of the file.
        assert_eq!(set_in(&dir, records(json!({ "d:\\q": true })), None).unwrap()["board"], board);
        assert_eq!(load_in(&dir).unwrap()["board"], board);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_null_entry_leaves_the_board() {
        let dir = scratch("board-null");
        set_in(&dir, None, entry("a", "replies", "t-1", json!({ "at": 1 }))).unwrap();
        set_in(&dir, None, entry("a", "replies", "t-2", json!({ "at": 2 }))).unwrap();
        let shared = set_in(&dir, None, entry("a", "replies", "t-1", Value::Null)).unwrap();
        assert_eq!(shared["board"], json!({ "a": { "replies": { "t-2": { "at": 2 } } } }));
        let shared = set_in(&dir, None, entry("a", "replies", "t-2", Value::Null)).unwrap();
        assert_eq!(shared["board"], json!({}), "a project without entries goes too");
        assert_eq!(set_in(&dir, None, entry("b", "sent", "t-9", Value::Null)).unwrap()["board"], json!({}), "an entry that is not there");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_merge_numbers_are_only_those_of_the_asked_project() {
        let dir = scratch("merge-numbers");
        let one = json!({ "number": 1, "waits": true, "at": 5 });
        let board = json!({
            "d:\\work\\alpha": { "numbers": { "t-1": one }, "replies": { "t-1": { "text": "secret", "at": 5 } } },
            "d:\\work\\beta": { "numbers": { "t-2": { "number": 2, "waits": false, "at": 5 } } },
            "d:\\work\\gamma": { "replies": { "t-3": { "text": "secret", "at": 5 } } },
        });
        set_in(&dir, None, board.as_object().cloned()).unwrap();
        assert_eq!(merge_numbers_in(&dir, "D:\\Work\\Alpha\\").unwrap(), json!({ "t-1": one }), "the folder of the call, in any spelling of its key");
        assert_eq!(merge_numbers_in(&dir, "D:\\Work\\Gamma").unwrap(), json!({}), "a project without numbers");
        assert_eq!(merge_numbers_in(&dir, "D:\\Work\\Other").unwrap(), json!({}), "a project that is not on the board");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_board_keeps_the_newest_200_entries_of_each_kind_of_a_project() {
        let dir = scratch("board-cap");
        let many = |from: usize| -> Value { Value::Object((from..from + 201).map(|n| (format!("t-{n}"), json!({ "at": n }))).collect()) };
        let patch = json!({ "a": { "answered": many(1), "sent": { "t-1": { "at": 1 } } }, "b": { "answered": many(500) } });
        let shared = set_in(&dir, None, patch.as_object().cloned()).unwrap();
        let kept = shared["board"]["a"]["answered"].as_object().unwrap();
        assert_eq!(kept.len(), 200);
        assert!(!kept.contains_key("t-1") && kept.contains_key("t-2") && kept.contains_key("t-201"), "the oldest goes");
        assert_eq!(shared["board"]["a"]["sent"], json!({ "t-1": { "at": 1 } }), "another kind has its own number");
        assert_eq!(shared["board"]["b"]["answered"].as_object().unwrap().len(), 200, "another project has its own number");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn broken_levels_of_the_board_are_dropped() {
        let dir = scratch("board-broken");
        let file = json!({ "nights": { "a": true }, "board": { "a": { "sent": { "good": { "at": 1.5 }, "no-at": {}, "text-at": { "at": "1" }, "text": "x", "null": null }, "answered": [1], "replies": 3 }, "b": "x", "c": null } });
        fs::write(dir.join(SHARED_FILE), file.to_string()).unwrap();
        let shared = load_in(&dir).unwrap();
        assert_eq!(shared["board"], json!({ "a": { "sent": { "good": { "at": 1.5 } } } }));
        assert_eq!(shared["nights"], json!({ "a": true }));
        // A patch over a broken level, and a patch with a broken level.
        fs::write(dir.join(SHARED_FILE), r#"{"board":{"a":7}}"#).unwrap();
        let patch = json!({ "a": { "sent": { "t": { "at": 2 }, "bad": { "at": null } }, "replies": "x" }, "b": 4 });
        assert_eq!(set_in(&dir, None, patch.as_object().cloned()).unwrap()["board"], json!({ "a": { "sent": { "t": { "at": 2 } } } }));
        fs::write(dir.join(SHARED_FILE), r#"{"board":[1]}"#).unwrap();
        assert_eq!(load_in(&dir).unwrap()["board"], json!({}));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_computer_stays_awake_while_one_project_has_night_mode() {
        assert!(awake_wanted(&json!({ "night": false, "nights": { "d:\\p": true } })));
        assert!(!awake_wanted(&json!({ "night": false, "nights": {} })));
        assert!(!awake_wanted(&clean_shared(&json!({ "night": true }))), "the old switch keeps no computer awake");
    }

    /// Ticket add-a-fully-autonomous-switch-right-to: the second switch of each project.
    #[test]
    fn fully_autonomous_is_set_and_removed_per_project_beside_night_mode() {
        let dir = scratch("autonomous");
        let entries = |value: Value| value.as_object().cloned();
        let board = set_in(&dir, entries(json!({ "d:\\p": true })), entry("d:\\p", "answered", "t-1", json!({ "at": 1 }))).unwrap()["board"].clone();
        let shared = super::set_in(&dir, None, entries(json!({ "d:\\p": true, "d:\\q": true })), None).unwrap();
        assert_eq!(shared["autonomous"], json!({ "d:\\p": true, "d:\\q": true }));
        assert_eq!(shared["nights"], json!({ "d:\\p": true }), "night mode stays");
        assert_eq!(shared["board"], board, "the board stays");
        assert_eq!(load_in(&dir).unwrap(), shared, "a restart keeps the switch");
        assert_eq!(set_in(&dir, entries(json!({ "d:\\p": false })), None).unwrap()["autonomous"], shared["autonomous"], "a change of night mode keeps it");
        let shared = super::set_in(&dir, None, entries(json!({ "d:\\p": false, "d:\\r": "yes" })), None).unwrap();
        assert_eq!(shared["autonomous"], json!({ "d:\\q": true }), "false removes only that project, and only true turns one on");
        assert!(shared["nights"] == json!({}) && awake_wanted(&shared), "this switch alone keeps the computer awake");
        let shared = super::set_in(&dir, None, entries(json!({ "d:\\q": null })), None).unwrap();
        assert!(shared["autonomous"] == json!({}) && !awake_wanted(&shared));
        fs::write(dir.join(SHARED_FILE), r#"{"autonomous":{"a":true,"b":1,"c":false}}"#).unwrap();
        assert_eq!(load_in(&dir).unwrap()["autonomous"], json!({ "a": true }), "only true entries stay");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_menu_record_name_must_be_menu_letters_digits_dashes_json() {
        let dir = scratch("record-names");
        for bad in ["menu-../x.json", "menu-a/b.json", "menu-a\\b.json", "menu-a.b.json", "menu-.json", "other-1.json", "menu-1.txt", "menu-1.json.tmp"] {
            assert!(save_menu_record_in(&dir, bad, "{}").is_err(), "{bad} is refused");
        }
        assert!(!dir.join(MENU_RECORDS_DIR).join("x.json").exists());
        save_menu_record_in(&dir, "menu-20261112-001705-042-0f3c9a2e-1b2c.json", "{\"reads\":[]}").unwrap();
        let written = fs::read_to_string(dir.join(MENU_RECORDS_DIR).join("menu-20261112-001705-042-0f3c9a2e-1b2c.json")).unwrap();
        assert_eq!(written, "{\"reads\":[]}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_menu_record_write_keeps_the_newest_fifty_and_other_files() {
        let dir = scratch("record-keep");
        fs::create_dir_all(dir.join(MENU_RECORDS_DIR)).unwrap();
        fs::write(dir.join(MENU_RECORDS_DIR).join("notes.txt"), "mine").unwrap();
        for index in 0..MENU_RECORDS_KEPT + 2 {
            save_menu_record_in(&dir, &format!("menu-20261112-0000{index:02}-000-p.json"), "{}").unwrap();
        }
        let mut names: Vec<String> =
            fs::read_dir(dir.join(MENU_RECORDS_DIR)).unwrap().flatten().map(|entry| entry.file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names.len(), MENU_RECORDS_KEPT + 1, "50 records and notes.txt");
        assert!(names.contains(&"notes.txt".to_string()));
        assert!(!names.contains(&"menu-20261112-000000-000-p.json".to_string()), "the oldest record is gone");
        assert!(!names.contains(&"menu-20261112-000001-000-p.json".to_string()), "the second oldest record is gone");
        assert!(names.contains(&"menu-20261112-000002-000-p.json".to_string()));
        assert!(names.contains(&format!("menu-20261112-0000{:02}-000-p.json", MENU_RECORDS_KEPT + 1)));
        fs::remove_dir_all(&dir).unwrap();
    }
}
