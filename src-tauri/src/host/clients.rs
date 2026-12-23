//! The windows that are connected and the terminals that each window owns
//! (docs/remote-client.md, "The mode switch and the lifetime").
//!
//! A terminal belongs to the window that started it. When that window is gone, the terminal keeps
//! running and the host keeps its last output (`REPLAY_LIMIT`). When the window comes back with
//! the same window id, its `pty_spawn` for that terminal attaches: the host sends the kept output
//! as one `pty-output` and starts no new shell. A terminal that ended while its window was away is
//! reported as `pty-exit` right after the next hello of that window.
//!
//! Another window can join a terminal (ticket why-are-there-two-chats, user decision 1): one triage
//! chat per project, shown in each window. A window that joins gets the last output of the terminal
//! (`REPLAY_LIMIT`) and its size, then each output and the exit. It may type into the terminal; the
//! size and the end stay with the owner. When the owner window goes, the terminal keeps running and
//! the windows that joined keep it. A window that disconnects leaves the terminals that it joined;
//! its page joins them again after the reconnect.
//!
//! A window tells the host which of its terminals show on its screen (`pty_shown`, ticket
//! the-host-sends-live-output-only-for). The host sends live output only for those. It keeps the
//! output of a hidden terminal (`REPLAY_LIMIT`: the owner in `replay`, a window that joined in its
//! own buffer) and sends it as one `pty-output` when the terminal shows again, with `cut: true`
//! when the kept output lost its oldest part. A window that never sends a list, as the phone page
//! and a window of an older version, gets all output. A new connection starts without a list; a
//! terminal that the window starts or joins is live until its next list.
//!
//! One window at a time is the driver (docs/remote-client.md, "One window drives the automatic
//! actions"): only it writes the lines of Dispatch into the triage chats, approves plans by itself
//! and sends the New tickets. The driver is the window that the user used last: a window takes
//! the lease with a key or a click, and a window without a driver, or whose driver left or did not
//! report for `DRIVER_STALE`, takes it at its next report.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedSender;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

use dispatch_lib::core::{EventSink, PTY_EXIT, PTY_OUTPUT, TASK_PUSH};

use crate::protocol;
use crate::sent;

/// The output that the host keeps of a terminal while nobody watches it.
pub const REPLAY_LIMIT: usize = 256 * 1024;
/// A driver that did not report for this long loses the lease to the next window that reports.
pub const DRIVER_STALE: Duration = Duration::from_secs(30);
/// A connected window that did not report for this long no longer counts as open for the phone: a
/// computer that sleeps or loses its network sends no close. A report can wait for another host
/// that hangs, so this limit is much longer than `DRIVER_STALE`.
pub const WINDOW_SILENT: Duration = Duration::from_secs(180);

/// What the writer of a connection sends.
#[derive(Debug, PartialEq)]
pub enum Out {
    Text(String),
    /// A text frame with terminal output: the writer of a phone checks its key and its token before
    /// it sends the frame (ticket a-new-phone-key-or-a-new-pin-ends-the).
    Screen(String),
    Binary(Vec<u8>),
    /// Ends the connection with a close code and a reason.
    Close(CloseCode, String),
    /// The terminal `id` has output that waits in the connection, with this mark (ticket
    /// a-typed-key-does-not-wait-behind-old). The writer takes it with `Clients::take_output` when
    /// the link is free; a marker whose output went another way finds nothing.
    Output(String, u64),
}

impl Out {
    /// The bytes of the frame body; a close frame counts nothing.
    pub fn size(&self) -> usize {
        match self {
            Out::Text(text) | Out::Screen(text) => text.len(),
            Out::Binary(bytes) => bytes.len(),
            Out::Close(..) | Out::Output(..) => 0,
        }
    }
}

pub type Sender = UnboundedSender<Out>;

/// Counts a text frame in the sent bytes record (ticket the-host-counts-the-bytes-it-sends-to), then
/// queues it for `window`. Off, the count costs one atomic read.
pub fn send_counted(tx: &Sender, window: &str, kind: &str, name: &str, text: String) {
    sent::named(window, kind, name, text.len());
    let output = kind == sent::PTY_OUTPUT || kind == sent::PTY_REPLAY;
    let _ = tx.send(if output { Out::Screen(text) } else { Out::Text(text) });
}

/// The largest output frame that the writer sends at once: at 32 KB/s a piece on the link delays a
/// typed key by about 0.5 s.
pub const PIECE: usize = 16 * 1024;

/// The marks of `Out::Output`, unique in the host.
static MARKS: AtomicU64 = AtomicU64::new(0);

struct Window {
    /// Tells this connection from a later one with the same window id.
    serial: u64,
    tx: Sender,
    /// The last `driver_state` call of this window, or its hello.
    seen: Instant,
    /// The output of each terminal that waits for the link, merged; its marker is in the channel.
    pending: HashMap<String, Pending>,
    /// The terminal of the last `pty_write` of this window: its output goes first.
    typed: Option<String>,
    /// Terminals that have another frame in the channel: their next output waits for its marker.
    fenced: HashSet<String>,
    /// The terminals that show on the screen of the window, from its last `pty_shown`; `None`
    /// before the first list: all output goes out.
    shown: Option<HashSet<String>>,
}

/// The output of one terminal that waits for the link of one window.
struct Pending {
    /// The mark of its `Out::Output`.
    mark: u64,
    /// The newest `REPLAY_LIMIT` bytes.
    text: String,
    /// No other frame of the terminal waits before it: `take_typed` may send it at once.
    free: bool,
}

impl Window {
    fn new(serial: u64, tx: Sender) -> Self {
        Window { serial, tx, seen: Instant::now(), pending: HashMap::new(), typed: None, fenced: HashSet::new(), shown: None }
    }

    /// The terminal `id` shows on the screen of the window, or the window sent no list.
    fn shows(&self, id: &str) -> bool {
        self.shown.as_ref().is_none_or(|ids| ids.contains(id))
    }

    /// The terminal `id` is live until the next list of the window.
    fn show(&mut self, id: &str) {
        if let Some(ids) = &mut self.shown {
            ids.insert(id.to_string());
        }
    }

    /// Adds output of the terminal `id` to the output that waits; a new wait queues its marker.
    fn add_output(&mut self, id: &str, data: &str) {
        if let Some(pending) = self.pending.get_mut(id) {
            pending.text.push_str(data);
            trim(&mut pending.text);
            return;
        }
        let mark = MARKS.fetch_add(1, Ordering::Relaxed) + 1;
        let mut text = data.to_string();
        trim(&mut text);
        let free = !self.fenced.remove(id);
        self.pending.insert(id.to_string(), Pending { mark, text, free });
        let _ = self.tx.send(Out::Output(id.to_string(), mark));
    }

    /// Queues the output of `id` that waits, in pieces, before another frame of `id` to this window:
    /// the output of a terminal keeps its order before its exit, its size and its replay.
    fn flush(&mut self, window: &str, id: &str) {
        self.fenced.insert(id.to_string());
        let Some(mut pending) = self.pending.remove(id) else { return };
        while !pending.text.is_empty() {
            let data = cut_piece(&mut pending.text);
            send_counted(&self.tx, window, sent::PTY_OUTPUT, id, output_frame(id, &data));
        }
    }

    /// The frame of the next piece of the output of `id` that waits, counted, and whether more waits.
    fn piece(&mut self, window: &str, id: &str) -> Option<(String, bool)> {
        let pending = self.pending.get_mut(id)?;
        let data = cut_piece(&mut pending.text);
        let rest = !pending.text.is_empty();
        if !rest {
            self.pending.remove(id);
        }
        let frame = output_frame(id, &data);
        sent::named(window, sent::PTY_OUTPUT, id, frame.len());
        Some((frame, rest))
    }
}

struct Terminal {
    owner: String,
    /// Its output goes to the owner. False while the owner is away and after a reconnect, until the
    /// owner's `pty_spawn` attaches again.
    attached: bool,
    /// `pty_kill` ended it; its exit comes later.
    killed: bool,
    /// Its shell ended while the owner was away.
    ended: bool,
    replay: String,
    /// `replay` lost its oldest bytes since it went out last.
    replay_cut: bool,
    /// The output that each window that joined did not get while the terminal was hidden in it,
    /// by window id.
    held: HashMap<String, Held>,
    /// The windows that joined the terminal (viewers): they get its output and its exit.
    viewers: HashSet<String>,
    /// The last output, for a window that joins.
    tail: String,
    /// The size of the pseudo console: columns and rows.
    size: (u16, u16),
    /// The name that the page gave the terminal at its start (`pty_spawn` with `label`), for
    /// example the Open terminal of a project; another window finds it with `pty_find`.
    label: Option<String>,
}

/// The output of a terminal that one window that joined it did not get while it was hidden there.
#[derive(Default)]
struct Held {
    text: String,
    /// The text lost its oldest bytes.
    cut: bool,
}

#[derive(Default)]
struct Inner {
    windows: HashMap<String, Window>,
    terminals: HashMap<String, Terminal>,
    serial: u64,
    /// The window id that drives the automatic actions.
    driver: Option<String>,
}

impl Inner {
    fn leave_all(&mut self, window: &str) {
        for terminal in self.terminals.values_mut() {
            if terminal.owner == window {
                terminal.attached = false;
            }
            terminal.viewers.remove(window);
            terminal.held.remove(window);
        }
        if let Some(known) = self.windows.get_mut(window) {
            known.pending.clear();
        }
    }
}

/// What `pty_spawn` does with a terminal id.
#[derive(Debug, PartialEq)]
pub enum Spawn {
    /// Start a new shell; the terminal is registered for the caller.
    New,
    /// The caller's shell still runs; its kept output went to the caller.
    Attached,
}

pub struct Clients {
    key: String,
    inner: Mutex<Inner>,
}

impl Clients {
    pub fn new(key: String) -> Self {
        Clients { key, inner: Mutex::default() }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Compares in time that does not depend on the first differing byte.
    pub fn key_matches(&self, key: &str) -> bool {
        let (a, b) = (self.key.as_bytes(), key.as_bytes());
        a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
    }

    /// Registers a connection for `window` and sends it the hello reply, then one `pty-exit` for
    /// each of its terminals that ended while it was away. An earlier connection with the same
    /// window id gets `REPLACED` and ends. Gives the serial of this connection.
    pub fn register(&self, window: &str, tx: Sender, app: &str, name: &str) -> u64 {
        let mut inner = self.lock();
        inner.serial += 1;
        let serial = inner.serial;
        if let Some(old) = inner.windows.remove(window) {
            send_counted(&old.tx, window, sent::REFUSED, "-", protocol::refused(protocol::REPLACED));
            let _ = old.tx.send(Out::Close(CloseCode::Policy, protocol::REPLACED.into()));
        }
        let mut alive: Vec<String> = Vec::new();
        let mut ended: Vec<String> = Vec::new();
        for (id, terminal) in inner.terminals.iter_mut().filter(|(_, terminal)| terminal.owner == window) {
            // A new connection has no terminal on its page yet: the output waits for the attach.
            terminal.attached = false;
            if terminal.ended {
                ended.push(id.clone());
            } else if !terminal.killed {
                alive.push(id.clone());
            }
        }
        alive.sort();
        ended.sort();
        send_counted(&tx, window, sent::HELLO, "-", protocol::hello(app, &alive, name));
        for id in ended {
            inner.terminals.remove(&id);
            send_counted(&tx, window, sent::PTY_EXIT, &id, protocol::event(PTY_EXIT, &Value::String(id.clone())));
        }
        // A new connection of the driver keeps the lease: the lease belongs to the window id.
        inner.windows.insert(window.to_string(), Window::new(serial, tx));
        serial
    }

    /// The connection `serial` of `window` ended. Its terminals keep running and keep their output.
    /// Gives whether it removed the window: false for a connection that a newer one replaced.
    pub fn unregister(&self, window: &str, serial: u64) -> bool {
        let mut inner = self.lock();
        if inner.windows.get(window).is_none_or(|known| known.serial != serial) {
            return false;
        }
        inner.windows.remove(window);
        for terminal in inner.terminals.values_mut() {
            if terminal.owner == window {
                terminal.attached = false;
            }
            // The page of the window joins again after its reconnect.
            terminal.viewers.remove(window);
            terminal.held.remove(window);
        }
        if inner.driver.as_deref() == Some(window) {
            // The next report of another window takes the lease.
            inner.driver = None;
        }
        true
    }

    /// The unlock of the phone `window` ended (ticket a-pin-unlocks-the-phone-page): it gets no more
    /// terminal output. Its own terminals detach, as after a disconnect, and it leaves the joined ones.
    /// The output that waits for the link goes too. The connection stays; after the PIN the page asks
    /// for its terminal again.
    pub fn leave_all(&self, window: &str) {
        self.lock().leave_all(window);
    }

    /// `leave_all` for the connection `serial` of `window`: a late old connection does not stop the
    /// picture of the new one.
    pub fn leave_connection(&self, window: &str, serial: u64) {
        let mut inner = self.lock();
        if inner.windows.get(window).is_some_and(|known| known.serial == serial) {
            inner.leave_all(window);
        }
    }

    /// The writer of the connection `serial` of `window` sends the marker `Out::Output(id, mark)`:
    /// the frame of the next piece of that output. The marker goes to the tail again when more
    /// waits. `None` for another connection or a marker whose output went another way.
    pub fn take_output(&self, window: &str, serial: u64, id: &str, mark: u64) -> Option<String> {
        let mut inner = self.lock();
        let known = inner.windows.get_mut(window).filter(|known| known.serial == serial)?;
        if known.pending.get(id)?.mark != mark {
            return None;
        }
        let (frame, rest) = known.piece(window, id)?;
        if let (true, Some(pending)) = (rest, known.pending.get_mut(id)) {
            // The frames before its marker went out: from now on it may go first.
            pending.free = true;
            let _ = known.tx.send(Out::Output(id.to_string(), mark));
        }
        Some(frame)
    }

    /// The frame of the next piece of the output of the terminal that the connection `serial` of
    /// `window` typed in last, when that output may go first. Its marker stays in the channel.
    pub fn take_typed(&self, window: &str, serial: u64) -> Option<String> {
        let mut inner = self.lock();
        let known = inner.windows.get_mut(window).filter(|known| known.serial == serial)?;
        let id = known.typed.clone()?;
        if !known.pending.get(&id)?.free {
            return None;
        }
        known.piece(window, &id).map(|(frame, _)| frame)
    }

    /// `pty_write` of `window` into the terminal `id`: its output goes first to `window`.
    pub fn typed(&self, window: &str, id: &str) {
        if let Some(known) = self.lock().windows.get_mut(window) {
            if known.typed.as_deref() != Some(id) {
                known.typed = Some(id.to_string());
            }
        }
    }

    /// The report of `window` at each worker poll; `active` is true when the user used it since
    /// its last report. Gives whether `window` drives the automatic actions now.
    pub fn driver_state(&self, window: &str, active: bool) -> bool {
        self.driver_state_at(window, active, Instant::now())
    }

    fn driver_state_at(&self, window: &str, active: bool, now: Instant) -> bool {
        let mut guard = self.lock();
        let inner = &mut *guard;
        if let Some(known) = inner.windows.get_mut(window) {
            known.seen = now;
        }
        let driver_alive = inner
            .driver
            .as_ref()
            .and_then(|driver| inner.windows.get(driver))
            .is_some_and(|known| now.saturating_duration_since(known.seen) < DRIVER_STALE);
        if (active || !driver_alive) && inner.driver.as_deref() != Some(window) {
            println!("window {window} drives");
            inner.driver = Some(window.to_string());
        }
        inner.driver.as_deref() == Some(window)
    }

    /// The ids of the connected windows that reported within `WINDOW_SILENT`.
    pub fn live_windows(&self) -> HashSet<String> {
        self.live_windows_at(Instant::now())
    }

    fn live_windows_at(&self, now: Instant) -> HashSet<String> {
        let inner = self.lock();
        inner
            .windows
            .iter()
            .filter(|(_, known)| now.saturating_duration_since(known.seen) < WINDOW_SILENT)
            .map(|(window, _)| window.clone())
            .collect()
    }

    /// `pty_spawn` of `window` for the terminal `id`.
    pub fn spawn(&self, window: &str, id: &str) -> Result<Spawn, String> {
        let mut inner = self.lock();
        let Inner { windows, terminals, .. } = &mut *inner;
        match terminals.get_mut(id) {
            Some(terminal) if terminal.owner != window => Err(OTHER_WINDOW.into()),
            Some(terminal) if !terminal.killed && !terminal.ended => {
                terminal.attached = true;
                // A terminal that does not show keeps its output until it shows (`shown`).
                if windows.get(window).is_none_or(|known| known.shows(id)) {
                    let replay = std::mem::take(&mut terminal.replay);
                    terminal.replay_cut = false;
                    if let (Some(known), false) = (windows.get_mut(window), replay.is_empty()) {
                        known.flush(window, id);
                        send_counted(&known.tx, window, sent::PTY_REPLAY, id, protocol::event(PTY_OUTPUT, &json!({ "id": id, "data": replay })));
                    }
                }
                Ok(Spawn::Attached)
            }
            _ => {
                let terminal = Terminal {
                    owner: window.to_string(),
                    attached: true,
                    killed: false,
                    ended: false,
                    replay: String::new(),
                    replay_cut: false,
                    held: HashMap::new(),
                    viewers: HashSet::new(),
                    tail: String::new(),
                    size: (0, 0),
                    label: None,
                };
                terminals.insert(id.to_string(), terminal);
                // ConPTY asks the window for the cursor position at its start: the terminal is live.
                if let Some(known) = windows.get_mut(window) {
                    known.show(id);
                }
                Ok(Spawn::New)
            }
        }
    }

    /// The shell of a new terminal did not start.
    pub fn spawn_failed(&self, id: &str) {
        self.lock().terminals.remove(id);
    }

    /// The page started the terminal `id` with the name `label`.
    pub fn label(&self, id: &str, label: &str) {
        if let Some(terminal) = self.lock().terminals.get_mut(id) {
            terminal.label = Some(label.to_string());
        }
    }

    /// `pty_find` of `window`: the running terminal of another window with the name `label`, to
    /// join; the smallest id when there are several.
    pub fn find(&self, window: &str, label: &str) -> Option<String> {
        let inner = self.lock();
        inner
            .terminals
            .iter()
            .filter(|(_, terminal)| {
                terminal.owner != window && !terminal.killed && !terminal.ended && terminal.label.as_deref() == Some(label)
            })
            .map(|(id, _)| id.clone())
            .min()
    }

    /// `phone_terminal` of `window`: the running terminal with the name `label`, its own first,
    /// else the smallest id. Sends `window` the size and the last output as `pty-size` and one
    /// `pty-output`, so a new view draws the whole screen. Its own terminal attaches again; the
    /// terminal of another window gets `window` as a viewer, as `join` does. Gives the id, the size,
    /// and whether `window` owns the terminal: the owner answers the queries of the program.
    pub fn open_labeled(&self, window: &str, label: &str) -> Option<(String, (u16, u16), bool)> {
        let mut inner = self.lock();
        let Inner { windows, terminals, .. } = &mut *inner;
        let tx = windows.get(window).map(|known| known.tx.clone())?;
        let running = |terminal: &Terminal| !terminal.killed && !terminal.ended && terminal.label.as_deref() == Some(label);
        let own = terminals.iter().filter(|(_, terminal)| terminal.owner == window && running(terminal)).map(|(id, _)| id.clone()).min();
        let id = own.clone().or_else(|| terminals.iter().filter(|(_, terminal)| running(terminal)).map(|(id, _)| id.clone()).min())?;
        let terminal = terminals.get_mut(&id)?;
        if own.is_some() {
            // The tail holds the kept output too: the view starts empty and gets the whole screen.
            terminal.attached = true;
            terminal.replay.clear();
            terminal.replay_cut = false;
        } else {
            terminal.viewers.insert(window.to_string());
            terminal.held.remove(window);
        }
        if let Some(known) = windows.get_mut(window) {
            known.show(&id);
            known.flush(window, &id);
        }
        let (cols, rows) = terminal.size;
        if cols > 0 && rows > 0 {
            send_counted(&tx, window, sent::PTY_SIZE, &id, protocol::event(PTY_SIZE, &json!({ "id": id, "cols": cols, "rows": rows })));
        }
        if !terminal.tail.is_empty() {
            send_counted(&tx, window, sent::PTY_REPLAY, &id, protocol::event(PTY_OUTPUT, &json!({ "id": id, "data": terminal.tail })));
        }
        Some((id, (cols, rows), own.is_some()))
    }

    /// `pty_write` of a phone: only into a running project terminal that `window` owns or joined.
    /// An unknown id is refused, other than `check_writer` does.
    pub fn phone_may_write(&self, window: &str, id: &str) -> bool {
        self.lock().terminals.get(id).is_some_and(|terminal| {
            !terminal.killed
                && !terminal.ended
                && terminal.label.as_deref().is_some_and(|label| label.starts_with(PROJECT_TERMINAL))
                && (terminal.owner == window || terminal.viewers.contains(window))
        })
    }

    /// A call of `window` for the terminal `id`: an error when another window owns it.
    pub fn check_owner(&self, window: &str, id: &str) -> Result<(), String> {
        match self.lock().terminals.get(id) {
            Some(terminal) if terminal.owner != window => Err(OTHER_WINDOW.into()),
            _ => Ok(()),
        }
    }

    /// `pty_write` of `window`: the owner and each window that joined the terminal may type.
    pub fn check_writer(&self, window: &str, id: &str) -> Result<(), String> {
        match self.lock().terminals.get(id) {
            Some(terminal) if terminal.owner != window && !terminal.viewers.contains(window) => Err(OTHER_WINDOW.into()),
            _ => Ok(()),
        }
    }

    /// The size that the terminal `id` has now: `None` when the host does not know the terminal or
    /// its size. A re-attach gives it to the page, which resizes when its pane has another size.
    pub fn size_of(&self, id: &str) -> Option<(u16, u16)> {
        self.lock().terminals.get(id).map(|terminal| terminal.size).filter(|&size| size != (0, 0))
    }

    /// The size of the terminal `id` at its start or after a `pty_resize` of its owner. The windows
    /// that joined it get the new size as `pty-size`.
    pub fn sized(&self, id: &str, cols: u16, rows: u16) {
        let mut inner = self.lock();
        let Inner { windows, terminals, .. } = &mut *inner;
        let Some(terminal) = terminals.get_mut(id) else { return };
        if terminal.size == (cols, rows) {
            return;
        }
        terminal.size = (cols, rows);
        let payload = json!({ "id": id, "cols": cols, "rows": rows });
        for viewer in &terminal.viewers {
            if let Some(known) = windows.get_mut(viewer) {
                known.flush(viewer, id);
                send_counted(&known.tx, viewer, sent::PTY_SIZE, id, protocol::event(PTY_SIZE, &payload));
            }
        }
    }

    /// `pty_join` of `window` for the terminal `id` of another window: sends the last output of the
    /// terminal to `window` as one `pty-output` and gives the size of the terminal.
    pub fn join(&self, window: &str, id: &str) -> Result<(u16, u16), String> {
        let mut inner = self.lock();
        let Inner { windows, terminals, .. } = &mut *inner;
        let known = windows.get_mut(window).ok_or("the window is not connected")?;
        let terminal = terminals.get_mut(id).filter(|terminal| !terminal.killed && !terminal.ended).ok_or(NO_TERMINAL)?;
        if terminal.owner == window {
            return Err(OWN_TERMINAL.into());
        }
        terminal.viewers.insert(window.to_string());
        // The tail holds the kept output too.
        terminal.held.remove(window);
        known.show(id);
        known.flush(window, id);
        let tx = &known.tx;
        // The size first: the page draws the last output at the size of the terminal.
        let (cols, rows) = terminal.size;
        if cols > 0 && rows > 0 {
            send_counted(tx, window, sent::PTY_SIZE, id, protocol::event(PTY_SIZE, &json!({ "id": id, "cols": cols, "rows": rows })));
        }
        if !terminal.tail.is_empty() {
            send_counted(tx, window, sent::PTY_REPLAY, id, protocol::event(PTY_OUTPUT, &json!({ "id": id, "data": terminal.tail })));
        }
        Ok(terminal.size)
    }

    /// `pty_leave` of `window`: it no longer shows the terminal `id`. The terminal keeps running.
    pub fn leave(&self, window: &str, id: &str) {
        if let Some(terminal) = self.lock().terminals.get_mut(id) {
            terminal.viewers.remove(window);
            terminal.held.remove(window);
        }
    }

    /// `pty_shown` of `window`: the terminals that show on its screen now (ticket
    /// the-host-sends-live-output-only-for). Each terminal that shows again gets the output that the
    /// host kept while it was hidden as one `pty-output`, with `cut: true` when that output lost its
    /// oldest part. Under the lock of `emit`: no live output overtakes it.
    pub fn shown(&self, window: &str, ids: &[String]) {
        let mut inner = self.lock();
        let Inner { windows, terminals, .. } = &mut *inner;
        let Some(known) = windows.get_mut(window) else { return };
        let ids: HashSet<String> = ids.iter().cloned().collect();
        let mut again: Vec<String> = match &known.shown {
            // Without a list every terminal was live: none kept output.
            None => Vec::new(),
            Some(before) => ids.difference(before).cloned().collect(),
        };
        again.sort();
        known.shown = Some(ids);
        for id in again {
            let Some(terminal) = terminals.get_mut(&id) else { continue };
            let (text, cut) = if terminal.owner == window {
                // A terminal that waits for its attach gets its output from `spawn`.
                if !terminal.attached {
                    continue;
                }
                (std::mem::take(&mut terminal.replay), std::mem::replace(&mut terminal.replay_cut, false))
            } else {
                let Some(held) = terminal.held.remove(window) else { continue };
                (held.text, held.cut)
            };
            if text.is_empty() {
                continue;
            }
            known.flush(window, &id);
            let mut payload = json!({ "id": id, "data": text });
            if cut {
                payload["cut"] = Value::Bool(true);
            }
            send_counted(&known.tx, window, sent::PTY_REPLAY, &id, protocol::event(PTY_OUTPUT, &payload));
        }
    }

    /// `pty_kill` ended the terminal: it is no longer alive, its exit still goes to the owner.
    pub fn killed(&self, id: &str) {
        if let Some(terminal) = self.lock().terminals.get_mut(id) {
            terminal.killed = true;
        }
    }

    /// The terminals of the other windows.
    pub fn foreign_terminals(&self, window: &str) -> HashSet<String> {
        let inner = self.lock();
        inner.terminals.iter().filter(|(_, terminal)| terminal.owner != window).map(|(id, _)| id.clone()).collect()
    }
}

const OTHER_WINDOW: &str = "the terminal belongs to another window";
const NO_TERMINAL: &str = "the terminal does not run";
const OWN_TERMINAL: &str = "the terminal belongs to this window";
/// The label of the Terminal of a project starts with this; the path key of its folder follows.
pub const PROJECT_TERMINAL: &str = "project-terminal:";
/// The event of a new size of a terminal, for the windows that joined it.
pub const PTY_SIZE: &str = "pty-size";

/// Keeps the last `REPLAY_LIMIT` bytes of `replay`, cut at a character boundary. Gives whether it
/// dropped bytes.
fn trim(replay: &mut String) -> bool {
    if replay.len() <= REPLAY_LIMIT {
        return false;
    }
    let mut cut = replay.len() - REPLAY_LIMIT;
    while !replay.is_char_boundary(cut) {
        cut += 1;
    }
    replay.drain(..cut);
    true
}

/// Takes the first `PIECE` bytes of `text`, cut at a character boundary, or all of it.
fn cut_piece(text: &mut String) -> String {
    if text.len() <= PIECE {
        return std::mem::take(text);
    }
    let mut cut = PIECE;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    let rest = text.split_off(cut);
    std::mem::replace(text, rest)
}

/// The `pty-output` frame of `data` of the terminal `id`.
fn output_frame(id: &str, data: &str) -> String {
    protocol::event(PTY_OUTPUT, &json!({ "id": id, "data": data }))
}

/// The event sink of the core in the host: each event goes to the window that owns its terminal.
/// A `task-push` goes to the windows of its field `windows` (ticket
/// the-host-tells-the-window-what-changed), without that field.
impl EventSink for Clients {
    fn emit(&self, event: &str, mut payload: Value) {
        let mut inner = self.lock();
        let Inner { windows, terminals, .. } = &mut *inner;
        match event {
            TASK_PUSH => {
                let Some(names) = payload.as_object_mut().and_then(|payload| payload.remove("windows")) else { return };
                let text = protocol::event(event, &payload);
                for name in names.as_array().into_iter().flatten().filter_map(Value::as_str) {
                    if let Some(known) = windows.get(name) {
                        send_counted(&known.tx, name, sent::TASK_PUSH, "-", text.clone());
                    }
                }
            }
            PTY_OUTPUT => {
                let Some(id) = payload.get("id").and_then(Value::as_str) else { return };
                let Some(terminal) = terminals.get_mut(id) else { return };
                let data = payload.get("data").and_then(Value::as_str).unwrap_or_default();
                terminal.tail.push_str(data);
                trim(&mut terminal.tail);
                // The output waits merged in each connection, the newest `REPLAY_LIMIT` bytes (ticket
                // a-typed-key-does-not-wait-behind-old); the writer frames it when the link is free.
                // A window whose list hides the terminal gets nothing now: the host keeps the output
                // until it shows (ticket the-host-sends-live-output-only-for).
                for viewer in &terminal.viewers {
                    match windows.get_mut(viewer) {
                        Some(known) if known.shows(id) => known.add_output(id, data),
                        Some(_) => {
                            let held = terminal.held.entry(viewer.clone()).or_default();
                            held.text.push_str(data);
                            held.cut |= trim(&mut held.text);
                        }
                        None => {}
                    }
                }
                match windows.get_mut(&terminal.owner).filter(|_| terminal.attached) {
                    Some(known) if known.shows(id) => known.add_output(id, data),
                    _ => {
                        terminal.replay.push_str(data);
                        terminal.replay_cut |= trim(&mut terminal.replay);
                    }
                }
            }
            PTY_EXIT => {
                let Some(id) = payload.as_str() else { return };
                let Some(terminal) = terminals.get_mut(id) else { return };
                terminal.held.clear();
                for viewer in std::mem::take(&mut terminal.viewers) {
                    if let Some(known) = windows.get_mut(&viewer) {
                        known.flush(&viewer, id);
                        send_counted(&known.tx, &viewer, sent::PTY_EXIT, id, protocol::event(event, &payload));
                    }
                }
                terminal.tail.clear();
                match windows.get_mut(&terminal.owner) {
                    Some(known) => {
                        known.flush(&terminal.owner, id);
                        send_counted(&known.tx, &terminal.owner, sent::PTY_EXIT, id, protocol::event(event, &payload));
                        terminals.remove(id);
                    }
                    None if terminal.killed => {
                        terminals.remove(id);
                    }
                    None => {
                        terminal.ended = true;
                        terminal.replay.clear();
                        terminal.replay_cut = false;
                    }
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

    impl Clients {
        /// The window and the connection whose output waits with the mark `mark`.
        fn marked(&self, id: &str, mark: u64) -> Option<(String, u64)> {
            let inner = self.lock();
            let (window, known) = inner.windows.iter().find(|(_, known)| known.pending.get(id).is_some_and(|pending| pending.mark == mark))?;
            Some((window.clone(), known.serial))
        }
    }

    /// The text frames in the channel, as the writer sends them: a marker gives the frame of its
    /// output through `take_output`, a marker whose output went another way gives nothing.
    fn texts(clients: &Clients, rx: &mut UnboundedReceiver<Out>) -> Vec<String> {
        let mut out = Vec::new();
        loop {
            match rx.try_recv() {
                Ok(Out::Text(text) | Out::Screen(text)) => out.push(text),
                Ok(Out::Output(id, mark)) => {
                    let found = clients.marked(&id, mark);
                    out.extend(found.and_then(|(window, serial)| clients.take_output(&window, serial, &id, mark)));
                }
                _ => return out,
            }
        }
    }

    /// The terminal id and the data of a `pty-output` frame.
    fn data_of(frame: &str) -> (String, String) {
        let frame: Value = serde_json::from_str(frame).unwrap();
        assert_eq!(frame["event"], PTY_OUTPUT, "{frame}");
        (frame["payload"]["id"].as_str().unwrap().into(), frame["payload"]["data"].as_str().unwrap().into())
    }

    fn output(id: &str, data: &str) -> Value {
        json!({ "id": id, "data": data })
    }

    /// Ticket the-host-tells-the-window-what-changed: a `task-push` goes only to the windows that
    /// it names, without the field `windows`.
    #[test]
    fn clients_a_task_push_goes_only_to_the_windows_that_it_names() {
        let clients = Clients::new("k".into());
        let (tx1, mut rx1) = unbounded_channel();
        let (tx2, mut rx2) = unbounded_channel();
        let (tx3, mut rx3) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        clients.register("w-2", tx2, "0.0.0", "");
        clients.register("w-3", tx3, "0.0.0", "");
        for rx in [&mut rx1, &mut rx2, &mut rx3] {
            texts(&clients, rx);
        }
        clients.emit(TASK_PUSH, json!({ "windows": ["w-1", "w-3", "gone"], "cwd": "d:/p", "seq": 1 }));
        for rx in [&mut rx1, &mut rx3] {
            let got = texts(&clients, rx);
            assert_eq!(got.len(), 1, "{got:?}");
            let frame: Value = serde_json::from_str(&got[0]).unwrap();
            assert_eq!(frame["event"], TASK_PUSH);
            assert_eq!(frame["payload"], json!({ "cwd": "d:/p", "seq": 1 }));
        }
        assert!(texts(&clients, &mut rx2).is_empty(), "a window that it does not name gets nothing");
        clients.emit(TASK_PUSH, json!({ "cwd": "d:/p" }));
        assert!(texts(&clients, &mut rx1).is_empty(), "a push without windows goes nowhere");
    }

    /// Ticket the-host-tells-the-window-what-changed: the late end of a replaced connection does
    /// not remove the window, so the host keeps the watches of the new connection.
    #[test]
    fn clients_a_late_end_of_an_old_connection_removes_nothing() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let old = clients.register("w-1", tx1, "0.0.0", "");
        let (tx2, mut rx2) = unbounded_channel();
        let new = clients.register("w-1", tx2, "0.0.0", "");
        texts(&clients, &mut rx2);
        assert!(!clients.unregister("w-1", old), "the old connection removes nothing");
        clients.emit(TASK_PUSH, json!({ "windows": ["w-1"], "seq": 2 }));
        assert_eq!(texts(&clients, &mut rx2).len(), 1, "the new connection still gets its pushes");
        assert!(clients.unregister("w-1", new));
        assert!(!clients.unregister("w-1", new), "a second end removes nothing");
    }

    #[test]
    fn the_buffer_keeps_the_last_256_kb_at_a_character_boundary() {
        let mut replay = "a".repeat(REPLAY_LIMIT - 1);
        replay.push('é'); // 2 bytes: the buffer is one byte over the limit.
        replay.push('b');
        trim(&mut replay);
        assert!(replay.len() <= REPLAY_LIMIT);
        assert!(replay.ends_with("éb"));
        let mut cut_inside = String::from("é");
        cut_inside.push_str(&"x".repeat(REPLAY_LIMIT - 1));
        trim(&mut cut_inside);
        assert_eq!(cut_inside.len(), REPLAY_LIMIT - 1, "the cut moves past the 2-byte character");
    }

    #[test]
    fn the_output_of_a_window_that_is_away_waits_for_the_attach() {
        let clients = Clients::new("k".into());
        let (tx, mut rx) = unbounded_channel();
        let serial = clients.register("w-1", tx, "0.0.0", "");
        assert_eq!(texts(&clients, &mut rx).len(), 1, "the hello reply");
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::New));
        clients.emit(PTY_OUTPUT, output("t-1", "live"));
        assert!(texts(&clients, &mut rx)[0].contains("live"));
        clients.unregister("w-1", serial);
        clients.emit(PTY_OUTPUT, output("t-1", "kept-1 "));
        clients.emit(PTY_OUTPUT, output("t-1", "kept-2"));

        let (tx, mut rx) = unbounded_channel();
        clients.register("w-1", tx, "0.0.0", "");
        let hello = texts(&clients, &mut rx);
        assert!(hello[0].contains(r#""terminals":["t-1"]"#), "{hello:?}");
        clients.emit(PTY_OUTPUT, output("t-1", " before-attach"));
        assert!(texts(&clients, &mut rx).is_empty(), "no output before the attach");
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::Attached));
        let replay = texts(&clients, &mut rx);
        assert_eq!(replay.len(), 1);
        assert!(replay[0].contains("kept-1 kept-2 before-attach"), "{replay:?}");
    }

    #[test]
    fn a_reattach_knows_the_size_that_the_terminal_kept() {
        let clients = Clients::new("k".into());
        let (tx, _rx) = unbounded_channel();
        let serial = clients.register("w-1", tx, "0.0.0", "");
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::New));
        assert_eq!(clients.size_of("t-1"), None, "a new terminal has no size before `sized`");
        clients.sized("t-1", 46, 34);
        clients.unregister("w-1", serial);

        let (tx, _rx) = unbounded_channel();
        clients.register("w-1", tx, "0.0.0", "");
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::Attached));
        assert_eq!(clients.size_of("t-1"), Some((46, 34)), "the page compares this size with its pane");
        assert_eq!(clients.size_of("t-2"), None);
    }

    #[test]
    fn an_exit_while_the_window_is_away_comes_after_the_next_hello() {
        let clients = Clients::new("k".into());
        let (tx, _rx) = unbounded_channel();
        let serial = clients.register("w-1", tx, "0.0.0", "");
        clients.spawn("w-1", "t-1").unwrap();
        clients.unregister("w-1", serial);
        clients.emit(PTY_EXIT, Value::String("t-1".into()));
        let (tx, mut rx) = unbounded_channel();
        clients.register("w-1", tx, "0.0.0", "");
        let frames = texts(&clients, &mut rx);
        assert!(frames[0].contains(r#""terminals":[]"#), "{frames:?}");
        assert!(frames[1].contains("pty-exit") && frames[1].contains("t-1"), "{frames:?}");
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::New), "the id is free again");
    }

    #[test]
    fn a_labelled_terminal_is_found_by_another_window_only() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, _rx2) = unbounded_channel();
        let serial = clients.register("w-1", tx1, "0.0.0", "");
        clients.register("w-2", tx2, "0.0.0", "");
        clients.spawn("w-1", "t-1").unwrap();
        assert_eq!(clients.find("w-2", "project-terminal:a"), None, "no label yet");
        clients.label("t-1", "project-terminal:a");
        assert_eq!(clients.find("w-2", "project-terminal:a"), Some("t-1".into()));
        assert_eq!(clients.find("w-1", "project-terminal:a"), None, "not the own terminal");
        assert_eq!(clients.find("w-2", "project-terminal:b"), None, "another label");
        clients.killed("t-1");
        assert_eq!(clients.find("w-2", "project-terminal:a"), None, "a killed terminal");

        clients.spawn("w-1", "t-2").unwrap();
        clients.label("t-2", "project-terminal:a");
        assert_eq!(clients.find("w-2", "project-terminal:a"), Some("t-2".into()));
        clients.unregister("w-1", serial);
        clients.emit(PTY_EXIT, Value::String("t-2".into()));
        assert_eq!(clients.find("w-2", "project-terminal:a"), None, "an ended terminal");
    }

    #[test]
    fn a_claim_by_another_window_fails() {
        let clients = Clients::new("k".into());
        let (tx, _rx) = unbounded_channel();
        clients.register("w-1", tx, "0.0.0", "");
        clients.spawn("w-1", "t-1").unwrap();
        assert_eq!(clients.spawn("w-2", "t-1"), Err(OTHER_WINDOW.into()));
        assert_eq!(clients.check_owner("w-2", "t-1"), Err(OTHER_WINDOW.into()));
        assert_eq!(clients.check_owner("w-1", "t-1"), Ok(()));
        assert_eq!(clients.foreign_terminals("w-2"), HashSet::from(["t-1".to_string()]));
    }

    #[test]
    fn a_joined_window_gets_the_tail_the_size_the_output_and_the_exit_and_may_type() {
        let clients = Clients::new("k".into());
        let (tx1, mut rx1) = unbounded_channel();
        let (tx2, mut rx2) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        clients.register("w-2", tx2, "0.0.0", "");
        texts(&clients, &mut rx1);
        texts(&clients, &mut rx2);
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::New));
        clients.sized("t-1", 120, 40);
        clients.emit(PTY_OUTPUT, output("t-1", "before-join"));
        assert_eq!(clients.check_writer("w-2", "t-1"), Err(OTHER_WINDOW.into()), "no write before the join");

        assert_eq!(clients.join("w-2", "t-1"), Ok((120, 40)));
        let joined = texts(&clients, &mut rx2);
        assert_eq!(joined.len(), 2, "{joined:?}");
        assert!(joined[0].contains(PTY_SIZE) && joined[0].contains("120"), "the size first: {joined:?}");
        assert!(joined[1].contains("before-join"), "then the tail: {joined:?}");
        clients.emit(PTY_OUTPUT, output("t-1", "shared"));
        assert!(texts(&clients, &mut rx1).iter().any(|text| text.contains("shared")), "the owner");
        assert!(texts(&clients, &mut rx2).iter().any(|text| text.contains("shared")), "the window that joined");
        assert_eq!(clients.check_writer("w-2", "t-1"), Ok(()), "the window that joined may type");
        assert_eq!(clients.check_owner("w-2", "t-1"), Err(OTHER_WINDOW.into()), "size and end stay with the owner");
        assert_eq!(clients.foreign_terminals("w-2"), HashSet::from(["t-1".to_string()]), "chat_list still gives no pane");

        clients.sized("t-1", 100, 30);
        let sizes = texts(&clients, &mut rx2);
        assert!(sizes.iter().any(|text| text.contains(PTY_SIZE) && text.contains("100") && text.contains("30")), "{sizes:?}");
        assert!(texts(&clients, &mut rx1).is_empty(), "the owner set the size itself");

        clients.emit(PTY_EXIT, Value::String("t-1".into()));
        assert!(texts(&clients, &mut rx1).iter().any(|text| text.contains("pty-exit")));
        assert!(texts(&clients, &mut rx2).iter().any(|text| text.contains("pty-exit")));
        assert_eq!(clients.join("w-2", "t-1"), Err(NO_TERMINAL.into()), "the terminal is gone");
    }

    #[test]
    fn the_terminal_stays_with_the_joined_window_when_the_owner_goes() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, mut rx2) = unbounded_channel();
        let serial1 = clients.register("w-1", tx1, "0.0.0", "");
        clients.register("w-2", tx2, "0.0.0", "");
        clients.spawn("w-1", "t-1").unwrap();
        clients.join("w-2", "t-1").unwrap();
        texts(&clients, &mut rx2);
        clients.unregister("w-1", serial1);
        clients.emit(PTY_OUTPUT, output("t-1", "after-the-owner"));
        assert!(texts(&clients, &mut rx2).iter().any(|text| text.contains("after-the-owner")));
        assert_eq!(clients.check_writer("w-2", "t-1"), Ok(()));
        // The owner comes back: its terminal is still there, and it attaches with the kept output.
        let (tx1, mut rx1) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        assert!(texts(&clients, &mut rx1)[0].contains(r#""terminals":["t-1"]"#));
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::Attached));
        assert!(texts(&clients, &mut rx1).iter().any(|text| text.contains("after-the-owner")));
    }

    #[test]
    fn a_window_that_leaves_or_disconnects_gets_no_more_output() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, mut rx2) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        let serial2 = clients.register("w-2", tx2, "0.0.0", "");
        clients.spawn("w-1", "t-1").unwrap();
        assert_eq!(clients.join("w-1", "t-1"), Err(OWN_TERMINAL.into()));
        assert_eq!(clients.join("w-2", "t-2"), Err(NO_TERMINAL.into()));
        clients.join("w-2", "t-1").unwrap();
        clients.leave("w-2", "t-1");
        texts(&clients, &mut rx2);
        clients.emit(PTY_OUTPUT, output("t-1", "after-leave"));
        assert!(texts(&clients, &mut rx2).is_empty());
        assert_eq!(clients.check_writer("w-2", "t-1"), Err(OTHER_WINDOW.into()));
        clients.join("w-2", "t-1").unwrap();
        clients.unregister("w-2", serial2);
        assert_eq!(clients.check_writer("w-2", "t-1"), Err(OTHER_WINDOW.into()), "a reconnect joins again");
    }

    #[test]
    fn a_phone_opens_the_project_terminal_of_a_label() {
        let clients = Clients::new("k".into());
        let (tx1, mut rx1) = unbounded_channel();
        let (tx2, mut rx2) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        let serial = clients.register("phone-1", tx2, "0.0.0", "");
        texts(&clients, &mut rx1);
        texts(&clients, &mut rx2);
        assert_eq!(clients.open_labeled("phone-1", "project-terminal:d:\\a"), None, "no terminal yet");
        clients.spawn("w-1", "t-1").unwrap();
        clients.sized("t-1", 120, 40);
        clients.emit(PTY_OUTPUT, output("t-1", "desk"));
        assert_eq!(clients.open_labeled("phone-1", "project-terminal:d:\\a"), None, "no label yet");
        clients.label("t-1", "project-terminal:d:\\a");
        assert_eq!(clients.open_labeled("phone-1", "project-terminal:d:\\a"), Some(("t-1".into(), (120, 40), false)));
        let joined = texts(&clients, &mut rx2);
        assert!(joined[0].contains(PTY_SIZE) && joined[1].contains("desk"), "{joined:?}");
        clients.emit(PTY_OUTPUT, output("t-1", "more"));
        assert!(texts(&clients, &mut rx2).iter().any(|text| text.contains("more")), "the phone is a viewer");
        assert!(clients.phone_may_write("phone-1", "t-1"));
        assert_eq!(clients.check_owner("phone-1", "t-1"), Err(OTHER_WINDOW.into()), "size and end stay with the owner");

        // The terminal of the phone itself: after a reconnect it attaches again with the whole tail.
        clients.spawn("phone-1", "p-1").unwrap();
        clients.sized("p-1", 120, 40);
        clients.label("p-1", "project-terminal:d:\\b");
        clients.emit(PTY_OUTPUT, output("p-1", "first "));
        clients.unregister("phone-1", serial);
        clients.emit(PTY_OUTPUT, output("p-1", "away"));
        let (tx2, mut rx2) = unbounded_channel();
        clients.register("phone-1", tx2, "0.0.0", "");
        texts(&clients, &mut rx2);
        assert_eq!(clients.open_labeled("phone-1", "project-terminal:d:\\b"), Some(("p-1".into(), (120, 40), true)));
        let attached = texts(&clients, &mut rx2);
        assert!(attached.iter().any(|text| text.contains("first away")), "{attached:?}");
        clients.emit(PTY_OUTPUT, output("p-1", "live"));
        assert_eq!(texts(&clients, &mut rx2).iter().filter(|text| text.contains("live")).count(), 1, "once, as the owner");
        assert!(clients.phone_may_write("phone-1", "p-1"));
        assert!(!clients.phone_may_write("phone-1", "t-1"), "the reconnect left t-1");
        assert_eq!(clients.open_labeled("phone-2", "project-terminal:d:\\b"), None, "a window that is not connected");
    }

    #[test]
    fn a_phone_writes_only_into_a_project_terminal_that_it_shows() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, _rx2) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        clients.register("phone-1", tx2, "0.0.0", "");
        assert!(!clients.phone_may_write("phone-1", "nothing"), "an unknown id");
        clients.spawn("w-1", "chat").unwrap();
        clients.label("chat", "triage:d:\\a");
        clients.join("phone-1", "chat").unwrap();
        assert!(!clients.phone_may_write("phone-1", "chat"), "not a project terminal");
        clients.spawn("w-1", "t-1").unwrap();
        clients.label("t-1", "project-terminal:d:\\a");
        assert!(!clients.phone_may_write("phone-1", "t-1"), "not joined");
        clients.join("phone-1", "t-1").unwrap();
        assert!(clients.phone_may_write("phone-1", "t-1"));
        clients.leave("phone-1", "t-1");
        assert!(!clients.phone_may_write("phone-1", "t-1"), "left");
        clients.join("phone-1", "t-1").unwrap();
        clients.killed("t-1");
        assert!(!clients.phone_may_write("phone-1", "t-1"), "killed");
    }

    #[test]
    fn a_phone_whose_unlock_ended_gets_no_more_output() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, mut rx2) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        clients.register("phone-1", tx2, "0.0.0", "");
        texts(&clients, &mut rx2);
        clients.spawn("w-1", "t-1").unwrap();
        clients.label("t-1", "project-terminal:d:\\a");
        clients.join("phone-1", "t-1").unwrap();
        clients.spawn("phone-1", "p-1").unwrap();
        clients.label("p-1", "project-terminal:d:\\b");
        texts(&clients, &mut rx2);
        clients.leave_all("phone-1");
        clients.emit(PTY_OUTPUT, output("t-1", "joined"));
        clients.emit(PTY_OUTPUT, output("p-1", "own"));
        assert!(texts(&clients, &mut rx2).is_empty(), "no output of the joined or the own terminal");
        assert!(!clients.phone_may_write("phone-1", "t-1"), "left");
        assert!(clients.live_windows().contains("phone-1"), "the connection stays");
        // After the PIN the page opens its terminal again and gets the kept output.
        assert_eq!(clients.open_labeled("phone-1", "project-terminal:d:\\b").map(|(id, _, own)| (id, own)), Some(("p-1".into(), true)));
        assert!(texts(&clients, &mut rx2).iter().any(|text| text.contains("own")), "the kept output comes with the attach");
    }

    #[test]
    fn the_first_window_drives_and_a_used_window_takes_the_lease() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, _rx2) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        clients.register("w-2", tx2, "0.0.0", "");
        assert!(clients.driver_state("w-1", false), "no driver yet: the first report takes the lease");
        assert!(!clients.driver_state("w-2", false), "a live driver keeps the lease");
        assert!(clients.driver_state("w-2", true), "a key or a click takes the lease");
        assert!(!clients.driver_state("w-1", false));
        assert!(clients.driver_state("w-1", true));
    }

    #[test]
    fn the_lease_moves_when_the_driver_leaves_not_when_another_window_leaves() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, _rx2) = unbounded_channel();
        let (tx3, _rx3) = unbounded_channel();
        let serial1 = clients.register("w-1", tx1, "0.0.0", "");
        let serial2 = clients.register("w-2", tx2, "0.0.0", "");
        clients.register("w-3", tx3, "0.0.0", "");
        assert!(clients.driver_state("w-1", true));
        clients.unregister("w-2", serial2);
        assert!(!clients.driver_state("w-3", false), "another window left: w-1 still drives");
        assert!(clients.driver_state("w-1", false));
        // A new connection of the driver keeps the lease.
        let (tx1b, _rx1b) = unbounded_channel();
        let serial1b = clients.register("w-1", tx1b, "0.0.0", "");
        clients.unregister("w-1", serial1);
        assert!(!clients.driver_state("w-3", false), "the old connection of w-1 ended, w-1 is still here");
        clients.unregister("w-1", serial1b);
        assert!(clients.driver_state("w-3", false), "the driver left: the next report takes the lease");
    }

    #[test]
    fn a_driver_that_stops_reporting_loses_the_lease() {
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, _rx2) = unbounded_channel();
        clients.register("w-1", tx1, "0.0.0", "");
        clients.register("w-2", tx2, "0.0.0", "");
        let start = Instant::now();
        assert!(clients.driver_state_at("w-1", true, start));
        let soon = start + DRIVER_STALE - Duration::from_secs(1);
        assert!(!clients.driver_state_at("w-2", false, soon), "w-1 reported less than DRIVER_STALE ago");
        let late = start + DRIVER_STALE + Duration::from_secs(1);
        assert!(clients.driver_state_at("w-2", false, late), "w-1 did not report for DRIVER_STALE");
        assert!(!clients.driver_state_at("w-1", false, late), "w-1 comes back without input: w-2 keeps the lease");
    }

    #[test]
    fn a_window_counts_while_it_is_connected_and_reports() {
        let ids = |windows: &[&str]| windows.iter().map(|window| window.to_string()).collect::<HashSet<String>>();
        let clients = Clients::new("k".into());
        let (tx1, _rx1) = unbounded_channel();
        let (tx2, _rx2) = unbounded_channel();
        let serial1 = clients.register("w-1", tx1, "0.0.0", "");
        clients.register("w-2", tx2, "0.0.0", "");
        let start = Instant::now();
        assert_eq!(clients.live_windows_at(start), ids(&["w-1", "w-2"]), "a hello counts as a report");
        let soon = start + WINDOW_SILENT - Duration::from_secs(2);
        assert_eq!(clients.live_windows_at(soon), ids(&["w-1", "w-2"]), "a short silence changes nothing");
        clients.driver_state_at("w-1", false, soon);
        let late = start + WINDOW_SILENT + Duration::from_secs(1);
        assert_eq!(clients.live_windows_at(late), ids(&["w-1"]), "w-2 did not report for WINDOW_SILENT");
        clients.driver_state_at("w-2", false, late);
        assert_eq!(clients.live_windows_at(late), ids(&["w-1", "w-2"]), "the next report brings w-2 back");
        clients.unregister("w-1", serial1);
        assert_eq!(clients.live_windows_at(late), ids(&["w-2"]), "a closed connection leaves at once");
    }

    /// A connection of `w-1` with the terminal `t-1`, its hello read.
    fn one_window() -> (Clients, UnboundedReceiver<Out>, u64) {
        let clients = Clients::new("k".into());
        let (tx, mut rx) = unbounded_channel();
        let serial = clients.register("w-1", tx, "0.0.0", "");
        texts(&clients, &mut rx);
        clients.spawn("w-1", "t-1").unwrap();
        (clients, rx, serial)
    }

    /// The marker at the head of the channel.
    fn marker(rx: &mut UnboundedReceiver<Out>) -> (String, u64) {
        match rx.try_recv() {
            Ok(Out::Output(id, mark)) => (id, mark),
            other => panic!("no marker: {other:?}"),
        }
    }

    /// Ticket a-typed-key-does-not-wait-behind-old: output that waits merges into one frame.
    #[test]
    fn outputs_that_wait_merge_into_one_frame_in_their_order() {
        let (clients, mut rx, _) = one_window();
        for part in ["one ", "two ", "three"] {
            clients.emit(PTY_OUTPUT, output("t-1", part));
        }
        let frames = texts(&clients, &mut rx);
        assert_eq!(frames.len(), 1, "{frames:?}");
        assert_eq!(data_of(&frames[0]), ("t-1".into(), "one two three".into()));
    }

    /// Ticket a-typed-key-does-not-wait-behind-old, user decision 1: the output that waits keeps the
    /// newest `REPLAY_LIMIT` bytes.
    #[test]
    fn the_output_that_waits_keeps_the_newest_256_kb() {
        let (clients, mut rx, _) = one_window();
        clients.emit(PTY_OUTPUT, output("t-1", &"old".repeat(REPLAY_LIMIT)));
        clients.emit(PTY_OUTPUT, output("t-1", &"n".repeat(REPLAY_LIMIT - 3)));
        clients.emit(PTY_OUTPUT, output("t-1", "end"));
        let data: String = texts(&clients, &mut rx).iter().map(|frame| data_of(frame).1).collect();
        assert_eq!(data.len(), REPLAY_LIMIT);
        assert!(data.ends_with("end") && !data.contains('o'), "only the newest output");
    }

    /// Ticket a-typed-key-does-not-wait-behind-old, user decision 2: the output of the terminal that
    /// the window typed in last goes before the output of another terminal that waits.
    #[test]
    fn the_typed_terminal_goes_first() {
        let (clients, mut rx, serial) = one_window();
        clients.spawn("w-1", "t-2").unwrap();
        clients.emit(PTY_OUTPUT, output("t-1", &"x".repeat(3 * PIECE)));
        assert_eq!(clients.take_typed("w-1", serial), None, "no typed terminal yet");
        clients.typed("w-1", "t-2");
        assert_eq!(clients.take_typed("w-1", serial), None, "the typed terminal has no output");
        clients.emit(PTY_OUTPUT, output("t-2", "echo"));
        assert_eq!(clients.take_typed("w-1", serial + 1), None, "another connection");
        let first = clients.take_typed("w-1", serial).expect("the typed output");
        assert_eq!(data_of(&first), ("t-2".into(), "echo".into()));
        assert_eq!(clients.take_typed("w-1", serial), None, "nothing more waits");
        let rest = texts(&clients, &mut rx);
        assert_eq!(rest.len(), 3, "t-1 in pieces, the marker of t-2 gives nothing: {rest:?}");
        assert!(rest.iter().all(|frame| data_of(frame).0 == "t-1"));
    }

    /// Ticket a-typed-key-does-not-wait-behind-old: a long output goes in pieces of at most `PIECE`
    /// bytes, in its order, cut at a character boundary; the marker goes to the tail again.
    #[test]
    fn a_long_output_goes_in_pieces_in_its_order() {
        let (clients, mut rx, serial) = one_window();
        let whole = format!("a{}", "é".repeat(PIECE));
        clients.emit(PTY_OUTPUT, output("t-1", &whole));
        let (id, mark) = marker(&mut rx);
        let first = data_of(&clients.take_output("w-1", serial, &id, mark).unwrap()).1;
        assert_eq!(first.len(), PIECE - 1, "the cut moves before the 2-byte character");
        assert_eq!(marker(&mut rx), (id.clone(), mark), "the marker is at the tail again");
        clients.emit(PTY_OUTPUT, output("t-1", "z"));
        let mut rest = vec![data_of(&clients.take_output("w-1", serial, &id, mark).unwrap()).1];
        rest.extend(texts(&clients, &mut rx).iter().map(|frame| data_of(frame).1));
        assert_eq!(rest.len(), 2, "{}", rest.len());
        assert!(rest.iter().all(|data| data.len() <= PIECE));
        assert_eq!(format!("{first}{}", rest.concat()), format!("{whole}z"));
    }

    /// Ticket a-typed-key-does-not-wait-behind-old: the output of a terminal comes before its exit,
    /// also when its marker went to the tail after a piece.
    #[test]
    fn the_output_comes_before_the_exit_after_a_piece() {
        let (clients, mut rx, serial) = one_window();
        let whole = "y".repeat(PIECE + 100);
        clients.emit(PTY_OUTPUT, output("t-1", &whole));
        let (id, mark) = marker(&mut rx);
        let first = data_of(&clients.take_output("w-1", serial, &id, mark).unwrap()).1;
        clients.emit(PTY_EXIT, Value::String("t-1".into()));
        let frames = texts(&clients, &mut rx);
        assert_eq!(frames.len(), 2, "{frames:?}");
        assert_eq!(format!("{first}{}", data_of(&frames[0]).1), whole);
        assert!(frames[1].contains("pty-exit"), "{frames:?}");
    }

    /// Ticket a-typed-key-does-not-wait-behind-old: a marker of a replaced connection gives nothing.
    #[test]
    fn a_marker_of_a_replaced_connection_gives_nothing() {
        let (clients, mut rx, serial) = one_window();
        clients.emit(PTY_OUTPUT, output("t-1", "old"));
        let (id, mark) = marker(&mut rx);
        let (tx, _rx) = unbounded_channel();
        let new = clients.register("w-1", tx, "0.0.0", "");
        assert_eq!(clients.take_output("w-1", serial, &id, mark), None, "the old connection");
        assert_eq!(clients.take_output("w-1", new, &id, mark), None, "the new connection has no such output");
    }

    /// Ticket a-typed-key-does-not-wait-behind-old: the output of the typed terminal that comes after
    /// another frame of that terminal waits for that frame.
    #[test]
    fn the_typed_output_does_not_pass_a_size_of_its_terminal() {
        let (clients, mut rx1, _) = one_window();
        let (tx2, mut rx2) = unbounded_channel();
        let serial2 = clients.register("w-2", tx2, "0.0.0", "");
        texts(&clients, &mut rx2);
        clients.join("w-2", "t-1").unwrap();
        clients.typed("w-2", "t-1");
        // The join fences the terminal: the first output after it waits for its marker.
        clients.emit(PTY_OUTPUT, output("t-1", "joined"));
        assert_eq!(clients.take_typed("w-2", serial2), None);
        assert_eq!(texts(&clients, &mut rx2).len(), 1);
        clients.emit(PTY_OUTPUT, output("t-1", "before"));
        assert!(clients.take_typed("w-2", serial2).is_some_and(|frame| data_of(&frame).1 == "before"));
        clients.sized("t-1", 90, 20);
        clients.emit(PTY_OUTPUT, output("t-1", "after"));
        assert_eq!(clients.take_typed("w-2", serial2), None, "the size frame waits in the channel");
        let frames = texts(&clients, &mut rx2);
        assert!(frames[0].contains(PTY_SIZE) && data_of(&frames[1]).1 == "after", "{frames:?}");
        clients.emit(PTY_OUTPUT, output("t-1", "free"));
        assert!(clients.take_typed("w-2", serial2).is_some_and(|frame| data_of(&frame).1 == "free"));
        texts(&clients, &mut rx1);
    }

    /// The ids as `pty_shown` gives them.
    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|id| id.to_string()).collect()
    }

    /// The payload of a `pty-output` frame.
    fn payload_of(frame: &str) -> Value {
        let frame: Value = serde_json::from_str(frame).unwrap();
        assert_eq!(frame["event"], PTY_OUTPUT, "{frame}");
        frame["payload"].clone()
    }

    /// Ticket the-host-sends-live-output-only-for: a hidden terminal sends nothing; when it shows,
    /// its kept output comes as one frame in its order, then the output is live again.
    #[test]
    fn a_hidden_terminal_sends_nothing_until_it_shows() {
        let (clients, mut rx, _) = one_window();
        clients.shown("w-1", &ids(&[]));
        for part in ["one ", "two ", "three"] {
            clients.emit(PTY_OUTPUT, output("t-1", part));
        }
        assert!(texts(&clients, &mut rx).is_empty(), "no frame while hidden");
        clients.shown("w-1", &ids(&["t-1"]));
        let shown = texts(&clients, &mut rx);
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert_eq!(payload_of(&shown[0]), json!({ "id": "t-1", "data": "one two three" }), "no cut field");
        clients.emit(PTY_OUTPUT, output("t-1", "live"));
        assert_eq!(texts(&clients, &mut rx).iter().map(|frame| data_of(frame).1).collect::<Vec<_>>(), ["live"]);
        clients.shown("w-1", &ids(&["t-1"]));
        assert!(texts(&clients, &mut rx).is_empty(), "the same list sends nothing");
    }

    /// Ticket the-host-sends-live-output-only-for: a window that joined and hides the terminal keeps
    /// its own output; the owner that shows it gets each output live.
    #[test]
    fn a_hidden_viewer_keeps_its_own_output() {
        let (clients, mut rx1, _) = one_window();
        let (tx2, mut rx2) = unbounded_channel();
        clients.register("w-2", tx2, "0.0.0", "");
        clients.join("w-2", "t-1").unwrap();
        texts(&clients, &mut rx2);
        clients.shown("w-1", &ids(&["t-1"]));
        clients.shown("w-2", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-1", "a"));
        clients.emit(PTY_OUTPUT, output("t-1", "b"));
        assert_eq!(texts(&clients, &mut rx1).iter().map(|frame| data_of(frame).1).collect::<String>(), "ab", "the owner shows it");
        assert!(texts(&clients, &mut rx2).is_empty(), "the viewer hides it");
        clients.shown("w-2", &ids(&["t-1"]));
        let shown = texts(&clients, &mut rx2);
        assert_eq!(shown.len(), 1, "{shown:?}");
        assert_eq!(data_of(&shown[0]), ("t-1".into(), "ab".into()));
        assert!(texts(&clients, &mut rx1).is_empty(), "the owner gets nothing again");
    }

    /// Ticket the-host-sends-live-output-only-for: a window without a list (the phone page, an older
    /// window) gets each output, as before.
    #[test]
    fn a_window_without_a_list_gets_all_output() {
        let (clients, mut rx, _) = one_window();
        clients.spawn("w-1", "t-2").unwrap();
        clients.emit(PTY_OUTPUT, output("t-1", "one"));
        clients.emit(PTY_OUTPUT, output("t-2", "two"));
        let mut got: Vec<(String, String)> = texts(&clients, &mut rx).iter().map(|frame| data_of(frame)).collect();
        got.sort();
        assert_eq!(got, [("t-1".to_string(), "one".to_string()), ("t-2".to_string(), "two".to_string())]);
    }

    /// Ticket the-host-sends-live-output-only-for, user decision 2: kept output over `REPLAY_LIMIT`
    /// says so at the show, with the newest `REPLAY_LIMIT` bytes at most; the next show is not cut.
    #[test]
    fn a_cut_buffer_says_so_at_the_show() {
        let (clients, mut rx, _) = one_window();
        clients.shown("w-1", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-1", &"o".repeat(REPLAY_LIMIT)));
        clients.emit(PTY_OUTPUT, output("t-1", "end"));
        clients.shown("w-1", &ids(&["t-1"]));
        let shown = texts(&clients, &mut rx);
        assert_eq!(shown.len(), 1);
        let payload = payload_of(&shown[0]);
        assert_eq!(payload["cut"], true);
        let data = payload["data"].as_str().unwrap();
        assert!(data.len() <= REPLAY_LIMIT && data.ends_with("end"), "{}", data.len());
        clients.shown("w-1", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-1", "small"));
        clients.shown("w-1", &ids(&["t-1"]));
        let shown = texts(&clients, &mut rx);
        assert_eq!(payload_of(&shown[0]), json!({ "id": "t-1", "data": "small" }), "the cut went with the last show");
    }

    /// Ticket the-host-sends-live-output-only-for: a terminal that the window starts or joins is live
    /// until the next list of the window.
    #[test]
    fn a_new_or_joined_terminal_is_live_until_the_next_list() {
        let (clients, mut rx1, _) = one_window();
        let (tx2, mut rx2) = unbounded_channel();
        clients.register("w-2", tx2, "0.0.0", "");
        texts(&clients, &mut rx2);
        clients.shown("w-1", &ids(&[]));
        clients.shown("w-2", &ids(&[]));
        clients.spawn("w-1", "t-2").unwrap();
        clients.join("w-2", "t-1").unwrap();
        texts(&clients, &mut rx2);
        clients.emit(PTY_OUTPUT, output("t-2", "cursor?"));
        clients.emit(PTY_OUTPUT, output("t-1", "joined"));
        assert_eq!(texts(&clients, &mut rx1).iter().map(|frame| data_of(frame)).collect::<Vec<_>>(), [("t-2".to_string(), "cursor?".to_string())], "t-1 stays hidden in w-1");
        assert_eq!(texts(&clients, &mut rx2).iter().map(|frame| data_of(frame).1).collect::<Vec<_>>(), ["joined"]);
        clients.shown("w-1", &ids(&[]));
        clients.shown("w-2", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-2", "hidden"));
        clients.emit(PTY_OUTPUT, output("t-1", "hidden"));
        assert!(texts(&clients, &mut rx1).is_empty());
        assert!(texts(&clients, &mut rx2).is_empty());
    }

    /// Ticket the-host-sends-live-output-only-for: after a reconnect the window has no list and gets
    /// all output; the attach of a terminal that its list hides keeps the output until it shows.
    #[test]
    fn an_attach_of_a_hidden_terminal_keeps_its_output() {
        let (clients, _rx, serial) = one_window();
        clients.shown("w-1", &ids(&[]));
        clients.unregister("w-1", serial);
        clients.emit(PTY_OUTPUT, output("t-1", "away "));
        let (tx, mut rx) = unbounded_channel();
        clients.register("w-1", tx, "0.0.0", "");
        texts(&clients, &mut rx);
        clients.shown("w-1", &ids(&[]));
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::Attached));
        clients.emit(PTY_OUTPUT, output("t-1", "hidden"));
        assert!(texts(&clients, &mut rx).is_empty(), "the attach of a hidden terminal sends nothing");
        clients.shown("w-1", &ids(&["t-1"]));
        let shown = texts(&clients, &mut rx);
        assert_eq!(shown.iter().map(|frame| data_of(frame).1).collect::<Vec<_>>(), ["away hidden"]);

        // A reconnect starts without a list: the attach sends the kept output and all output is live.
        clients.shown("w-1", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-1", "kept"));
        let (tx, mut rx) = unbounded_channel();
        clients.register("w-1", tx, "0.0.0", "");
        texts(&clients, &mut rx);
        assert_eq!(clients.spawn("w-1", "t-1"), Ok(Spawn::Attached));
        clients.emit(PTY_OUTPUT, output("t-1", " live"));
        assert_eq!(texts(&clients, &mut rx).iter().map(|frame| data_of(frame).1).collect::<String>(), "kept live");
    }

    /// Ticket the-host-sends-live-output-only-for: a window that leaves or disconnects drops the
    /// output that it kept of a joined terminal.
    #[test]
    fn leave_and_unregister_drop_the_kept_output_of_a_viewer() {
        let (clients, _rx1, _) = one_window();
        let (tx2, mut rx2) = unbounded_channel();
        let serial2 = clients.register("w-2", tx2, "0.0.0", "");
        let held = |clients: &Clients| clients.lock().terminals["t-1"].held.contains_key("w-2");
        clients.join("w-2", "t-1").unwrap();
        clients.shown("w-2", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-1", "kept"));
        assert!(held(&clients));
        clients.leave("w-2", "t-1");
        assert!(!held(&clients), "leave");
        clients.join("w-2", "t-1").unwrap();
        clients.shown("w-2", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-1", "kept"));
        assert!(held(&clients));
        clients.unregister("w-2", serial2);
        assert!(!held(&clients), "unregister");
        let (tx2, mut rx2b) = unbounded_channel();
        clients.register("w-2", tx2, "0.0.0", "");
        clients.join("w-2", "t-1").unwrap();
        clients.shown("w-2", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-1", "kept"));
        clients.leave_all("w-2");
        assert!(!held(&clients), "leave_all");
        clients.join("w-2", "t-1").unwrap();
        clients.shown("w-2", &ids(&[]));
        clients.emit(PTY_OUTPUT, output("t-1", "kept"));
        clients.emit(PTY_EXIT, Value::String("t-1".into()));
        assert!(clients.lock().terminals.get("t-1").is_none_or(|terminal| terminal.held.is_empty()), "exit");
        texts(&clients, &mut rx2);
        texts(&clients, &mut rx2b);
    }

    #[test]
    fn the_key_must_match_exactly() {
        let clients = Clients::new("abc".into());
        assert!(clients.key_matches("abc"));
        assert!(!clients.key_matches("abd"));
        assert!(!clients.key_matches("ab"));
        assert!(!clients.key_matches(""));
    }
}
