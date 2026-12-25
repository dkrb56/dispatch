//! The work of Dispatch without a window: the terminals, the side panel, the chats, the tasks,
//! the rules and the status bar. Nothing here knows the window or the program around it. The
//! program builds one `Core` with the folders of this computer, the version of the app and an
//! event sink, and hands each call of the page to the function of the same name. Today the app
//! (`lib.rs`, `commands.rs`) is that program; the headless host of docs/remote-client.md
//! (task 3, `remote-host`) is the second one.

pub mod actions;
pub mod archive;
pub mod builds;
pub mod commandtimes;
pub mod claude;
pub mod context;
pub mod endlog;
pub mod gitfiles;
pub mod hostrun;
pub mod phonepin;
pub mod pictures;
pub mod info;
pub mod pipeline;
pub mod plandescriptions;
pub mod plangroups;
pub mod power;
pub mod pty;
pub mod push;
pub mod rules;
pub mod rules_check;
pub mod shared;
pub mod status;
pub mod store;
pub mod sudo;
pub mod testfind;
pub mod tickets;
pub mod decisioncount;
pub mod tokens;
pub mod update;
pub mod voice;
pub mod watch;
pub use claude::{chats, flow};

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value;

/// The event with new text of a terminal. Its payload is `{ id, data }`.
pub const PTY_OUTPUT: &str = "pty-output";
/// The event of a terminal whose shell ended. Its payload is the id of the terminal.
pub const PTY_EXIT: &str = "pty-exit";
/// The event with the changed tasks of a project (ticket the-host-tells-the-window-what-changed).
/// Its payload is described in `push.rs`; the host sends it to the windows in its field `windows`.
pub const TASK_PUSH: &str = "task-push";

/// Where the core sends its events: to the window in the app, to the connected windows in the
/// host. An event is its name and a JSON payload.
pub trait EventSink: Send + Sync {
    fn emit(&self, event: &str, payload: Value);
}

pub(crate) fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// The state of the work: the terminals, the three caches, the folders and the version.
pub struct Core {
    pub(crate) sessions: Arc<pty::Sessions>,
    pub(crate) transcripts: claude::session::Transcripts,
    pub(crate) git_cache: info::GitCache,
    pub(crate) chat_cache: chats::ChatCache,
    /// The data folder of the program, or why it is not known.
    data_dir: Result<PathBuf, String>,
    /// The home folder of the user, or why it is not known.
    home_dir: Result<PathBuf, String>,
    version: String,
    pub(crate) sink: Arc<dyn EventSink>,
}

impl Core {
    /// A core with the data folder, the home folder, the version of the app and the event sink.
    /// It makes the folder of the screen texts and names the folder of the pasted images.
    pub fn new(
        data_dir: Result<PathBuf, String>,
        home_dir: Result<PathBuf, String>,
        version: String,
        sink: Arc<dyn EventSink>,
    ) -> Self {
        // The same folder as `image_save` uses. Setup pipeline lets each session read it.
        if let Ok(dir) = &data_dir {
            let _ = pipeline::PASTED_DIR.set(dir.join("pasted"));
        }
        let core = Core {
            sessions: Arc::default(),
            transcripts: claude::session::Transcripts::default(),
            git_cache: info::GitCache::default(),
            chat_cache: chats::ChatCache::default(),
            data_dir,
            home_dir,
            version,
            sink,
        };
        let _ = core.data_dir();
        core
    }

    /// The data folder, with its folder `screens`.
    pub(crate) fn data_dir(&self) -> Result<PathBuf, String> {
        let dir = self.app_data_dir()?;
        fs::create_dir_all(dir.join("screens")).map_err(err)?;
        Ok(dir)
    }

    /// The data folder as it is.
    pub(crate) fn app_data_dir(&self) -> Result<PathBuf, String> {
        self.data_dir.clone()
    }

    /// The home folder of the user.
    pub(crate) fn home_dir(&self) -> Result<PathBuf, String> {
        self.home_dir.clone()
    }

    /// The version of the app.
    pub(crate) fn version(&self) -> String {
        self.version.clone()
    }
}

/// The size of one list that the program keeps in memory (ticket
/// measure-the-memory-of-the-host-and-name): its name, its entries and an estimate of its bytes.
/// `note` says what the estimate leaves out or what else the list counts.
#[derive(Debug, Clone, PartialEq)]
pub struct KeptSize {
    pub name: &'static str,
    pub entries: usize,
    pub bytes: usize,
    pub note: String,
}

/// The sizes of the kept lists of the core, one lock at a time. The memory record of the host
/// asks for them once a minute while its switch is on.
pub fn kept_sizes() -> Vec<KeptSize> {
    let mut sizes = flow::kept_sizes();
    sizes.extend(pipeline::kept_sizes());
    sizes.extend(chats::kept_sizes());
    sizes.extend(gitfiles::kept_sizes());
    sizes
}

/// The estimate helpers of `KeptSize`: the reserved room of a value on the heap, not what the
/// allocator adds to it.
pub mod size {
    use std::collections::{BTreeMap, HashMap, HashSet};
    use std::mem::size_of;
    use std::path::PathBuf;

    pub fn text(value: &String) -> usize {
        value.capacity()
    }

    pub fn path(value: &PathBuf) -> usize {
        value.capacity()
    }

    pub fn maybe_text(value: &Option<String>) -> usize {
        value.as_ref().map_or(0, String::capacity)
    }

    /// The room of the elements of a list, without what they hold on the heap.
    pub fn list<T>(value: &Vec<T>) -> usize {
        value.capacity() * size_of::<T>()
    }

    /// The room of the slots of a hash map, with the one control byte of each slot.
    pub fn map<K, V, S>(value: &HashMap<K, V, S>) -> usize {
        value.capacity() * (size_of::<(K, V)>() + 1)
    }

    pub fn set<K, S>(value: &HashSet<K, S>) -> usize {
        value.capacity() * (size_of::<K>() + 1)
    }

    /// A B-tree holds its entries in nodes of 11 slots; the estimate takes them half full.
    pub fn tree<K, V>(value: &BTreeMap<K, V>) -> usize {
        value.len() * 2 * size_of::<(K, V)>()
    }
}
