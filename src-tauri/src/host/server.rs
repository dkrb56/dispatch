//! The WebSocket service: one listener per address, one task per connection. A connection must
//! start with a hello that has this protocol and the key; then each call runs on the blocking pool
//! of tokio (the keys and the size of a terminal in their order, see `in_order`) and its reply goes back through the writer of the connection, which also carries the
//! events of the window's terminals in their order. A plain HTTP request on the same port gets the
//! phone page (`phone.rs`); the phone key opens a connection that may use only the phone calls, and
//! only after the PIN (`unlock.rs`).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::stream::SplitStream;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use dispatch_lib::core::{hostrun, phonepin, store, watch, Core};

use crate::calls::{self, Reply};
use crate::clients::{send_counted, Clients, Out, Sender};
use crate::load;
use crate::phone;
use crate::protocol::{self, Incoming};
use crate::sent;
use crate::unlock;

/// The first frame must come within this time.
const HELLO_WAIT: Duration = Duration::from_secs(10);
/// A wrong key waits this long before the host answers.
const WRONG_KEY_WAIT: Duration = Duration::from_secs(1);
/// `file_read` gives up to 50 MB; a frame may carry that and its header.
const MAX_FRAME: usize = 64 * 1024 * 1024;
/// The wait between two looks at a request head that is not complete yet.
const HEAD_POLL: Duration = Duration::from_millis(10);
/// The wait before the second look at the key and the PIN of a phone: a file that cannot be read for
/// a moment counts as no key or no PIN.
const SECOND_LOOK: Duration = Duration::from_millis(50);

pub struct Host {
    pub core: Arc<Core>,
    pub clients: Arc<Clients>,
    pub version: String,
    /// The name of this computer, sent in the hello reply; empty when it is not known.
    pub name: String,
    /// The data folder: it holds the phone key and the PIN file, which can change while the host runs.
    pub data_dir: PathBuf,
    /// The unlock tokens of the phones that entered the PIN.
    pub unlocks: unlock::Unlocks,
}

/// What the key of a connection allows.
#[derive(Clone)]
enum Role {
    /// The full key: every call.
    Window,
    /// The phone key: the calls of `phone::phone_call`, while this key is still the phone key, and
    /// after the PIN. `token` is the unlock token of this connection; the calls share it, because
    /// `start_call` clones the role per call.
    Phone { key: String, token: Arc<Mutex<Option<String>>> },
}

pub async fn serve(listener: TcpListener, host: Arc<Host>) {
    loop {
        match listener.accept().await {
            Ok((stream, peer)) => {
                tokio::spawn(connection(stream, peer, host.clone()));
            }
            Err(e) => {
                eprintln!("accept failed: {e}");
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

type Socket = WebSocketStream<TcpStream>;

/// Sends `refused` with the text, then the close frame, and waits a moment for the window's
/// answer, so that the window reads the close frame before the connection ends.
async fn refuse(mut socket: Socket, peer: SocketAddr, code: CloseCode, text: &str, close_reason: &str) {
    println!("{peer}: refused: {text}");
    let _ = socket.send(Message::text(protocol::refused(text))).await;
    let frame = CloseFrame { code, reason: close_reason.to_string().into() };
    let _ = socket.send(Message::Close(Some(frame))).await;
    let _ = tokio::time::timeout(Duration::from_secs(2), async { while let Some(Ok(_)) = socket.next().await {} }).await;
}

/// The request head of a new connection. It stays in the stream: a peek consumes nothing, so the
/// WebSocket handshake still reads all of it. `None` when the head does not fit into `MAX_HEAD`.
async fn peek_head(stream: &TcpStream) -> Option<Vec<u8>> {
    let mut buffer = vec![0u8; phone::MAX_HEAD];
    loop {
        let count = stream.peek(&mut buffer).await.ok()?;
        if count == 0 {
            return None;
        }
        if let Some(end) = phone::head_end(&buffer[..count]) {
            buffer.truncate(end);
            return Some(buffer);
        }
        if count == buffer.len() {
            return None;
        }
        tokio::time::sleep(HEAD_POLL).await;
    }
}

/// Answers a plain request. The head is read first: a close with unread bytes can reset the
/// connection and cut the page.
async fn plain_reply(stream: &mut TcpStream, head: &[u8]) -> std::io::Result<()> {
    let mut read = vec![0u8; head.len()];
    stream.read_exact(&mut read).await?;
    stream.write_all(&phone::reply(head)).await?;
    stream.shutdown().await
}

async fn connection(mut stream: TcpStream, peer: SocketAddr, host: Arc<Host>) {
    let head = match tokio::time::timeout(HELLO_WAIT, peek_head(&stream)).await {
        Ok(Some(head)) => head,
        Ok(None) | Err(_) => {
            println!("{peer}: no request head");
            return;
        }
    };
    if !phone::wants_websocket(&head) {
        if let Ok(Err(e)) = tokio::time::timeout(HELLO_WAIT, plain_reply(&mut stream, &head)).await {
            println!("{peer}: the page was not sent: {e}");
        }
        return;
    }
    let config = WebSocketConfig::default().max_message_size(Some(MAX_FRAME)).max_frame_size(Some(MAX_FRAME));
    let mut socket = match tokio_tungstenite::accept_async_with_config(stream, Some(config)).await {
        Ok(socket) => socket,
        Err(e) => {
            println!("{peer}: no WebSocket: {e}");
            return;
        }
    };

    let first = match tokio::time::timeout(HELLO_WAIT, socket.next()).await {
        Ok(Some(Ok(Message::Text(text)))) => protocol::parse(&text),
        Ok(Some(Ok(_))) | Err(_) => Err(protocol::BEFORE_HELLO.to_string()),
        Ok(None) | Ok(Some(Err(_))) => return,
    };
    let (protocol_version, window, key, deflate) = match first {
        Ok(Incoming::Hello { protocol, window, key, deflate, .. }) => (protocol, window, key, deflate),
        Ok(Incoming::Call { .. }) => {
            return refuse(socket, peer, CloseCode::Policy, protocol::BEFORE_HELLO, "hello first").await;
        }
        Err(text) => return refuse(socket, peer, CloseCode::Policy, &text, "hello first").await,
    };
    if protocol_version != protocol::PROTOCOL {
        let text = protocol::other_protocol(protocol_version);
        return refuse(socket, peer, CloseCode::Protocol, &text, &text).await;
    }
    let role = if host.clients.key_matches(&key) {
        Role::Window
    } else if hostrun::phone_key_ok(&host.data_dir, &key) {
        Role::Phone { key, token: Arc::new(Mutex::new(None)) }
    } else {
        tokio::time::sleep(WRONG_KEY_WAIT).await;
        return refuse(socket, peer, CloseCode::Policy, protocol::WRONG_KEY, protocol::WRONG_KEY).await;
    };
    if !protocol::valid_window(&window) {
        let text = "the window id must be 1 to 64 letters, digits and -";
        return refuse(socket, peer, CloseCode::Policy, text, "bad window id").await;
    }
    if matches!(role, Role::Phone { .. }) && !window.starts_with(phone::WINDOW_PREFIX) {
        let text = "the window id of a phone must start with phone-";
        return refuse(socket, peer, CloseCode::Policy, text, "bad window id").await;
    }

    // A window that asks gets its large text frames packed; a phone never (ticket
    // the-connection-to-a-host-is-compressed).
    let deflate = deflate && !matches!(role, Role::Phone { .. });
    let (mut write, read) = socket.split();
    let (tx, mut rx) = unbounded_channel::<Out>();
    let serial = host.clients.register(&window, tx.clone(), &host.version, &host.name);
    println!("{peer}: window {window} connected");
    let window_id = window.clone();
    let writer_host = host.clone();
    let writer_role = role.clone();
    let writer = tokio::spawn(async move {
        // The last frame was a piece of the terminal that the window typed in last.
        let mut typed_last = false;
        // One compressor for the life of the connection, only when the window unpacks.
        let mut compress = deflate.then(|| flate2::Compress::new(flate2::Compression::fast(), false));
        loop {
            // The terminal that the window types in goes first, every other frame: the replies and
            // the other terminals still take turns (ticket a-typed-key-does-not-wait-behind-old).
            let typed = if typed_last { None } else { writer_host.clients.take_typed(&window_id, serial) };
            typed_last = typed.is_some();
            let out = match typed {
                Some(text) => Out::Screen(text),
                None => match rx.recv().await {
                    None => break,
                    // The output of a terminal is framed only now, when the link is free.
                    Some(Out::Output(id, mark)) => match writer_host.clients.take_output(&window_id, serial, &id, mark) {
                        Some(text) => Out::Screen(text),
                        None => continue,
                    },
                    Some(out) => out,
                },
            };
            // A phone that sends nothing meets the gate here, before each terminal output (ticket
            // a-new-phone-key-or-a-new-pin-ends-the). The terminal keeps a dropped output.
            if let (Out::Screen(_), Role::Phone { key, token }) = (&out, &writer_role) {
                let (host, window, key, token) = (writer_host.clone(), window_id.clone(), key.clone(), token.clone());
                if !tokio::task::spawn_blocking(move || may_see(&host, &window, serial, &key, &token)).await.unwrap_or(false) {
                    continue;
                }
            }
            // The sent bytes record counts each frame that the writer sent (ticket
            // the-host-counts-the-bytes-it-sends-to), packed or not.
            let mut bytes = out.size();
            let sent = match out {
                Out::Text(text) | Out::Screen(text) => match compress.as_mut().and_then(|compress| protocol::pack(&text, compress)) {
                    Some(packed) => {
                        bytes = packed.len();
                        write.send(Message::binary(packed)).await
                    }
                    None => write.send(Message::text(text)).await,
                },
                Out::Binary(bytes) => write.send(Message::binary(bytes)).await,
                Out::Close(code, reason) => {
                    let _ = write.send(Message::Close(Some(CloseFrame { code, reason: reason.into() }))).await;
                    break;
                }
                Out::Output(..) => continue,
            };
            if sent.is_err() {
                break;
            }
            sent::written(&window_id, bytes);
        }
        // Sends the answer to the window's close frame, or a close frame of its own.
        let _ = write.close().await;
    });

    calls_loop(read, &host, &window, &role, &tx).await;

    // The late end of a replaced connection keeps the watches of the new one.
    if host.clients.unregister(&window, serial) {
        dispatch_lib::core::push::forget(&window);
    }
    drop(tx);
    let _ = writer.await;
    println!("{peer}: window {window} gone");
}

/// Reads the calls of a window until the connection ends.
async fn calls_loop(mut read: SplitStream<Socket>, host: &Arc<Host>, window: &str, role: &Role, tx: &Sender) {
    // `image_save` calls that wait for their binary frame.
    let mut waiting: HashMap<u32, Map<String, Value>> = HashMap::new();
    let lanes = Lanes::new();
    let is_phone = matches!(role, Role::Phone { .. });
    while let Some(Ok(message)) = read.next().await {
        match message {
            Message::Text(text) => match protocol::parse(&text) {
                Ok(Incoming::Call { id, command, .. }) if is_phone && !phone::phone_call(&command) => {
                    send_counted(tx, window, sent::REPLY, &command, protocol::reply_error(id, phone::NOT_ALLOWED));
                }
                Ok(Incoming::Call { id, command, args }) => {
                    let args = args.unwrap_or_default();
                    if command == "image_save" {
                        waiting.insert(id, args);
                    } else {
                        start_call(host, &lanes, window, role, tx, id, command, args, None);
                    }
                }
                Ok(Incoming::Hello { .. }) => {
                    send_counted(tx, window, sent::REFUSED, "-", protocol::refused("this connection already said hello"));
                }
                Err(text) => {
                    send_counted(tx, window, sent::REFUSED, "-", protocol::refused(&text));
                }
            },
            Message::Binary(_) if is_phone => {
                send_counted(tx, window, sent::REFUSED, "-", protocol::refused(phone::NO_BINARY));
            }
            Message::Binary(frame) => match protocol::split_binary(&frame) {
                Ok((id, body)) => match waiting.remove(&id) {
                    Some(args) => start_call(host, &lanes, window, role, tx, id, "image_save".into(), args, Some(body.to_vec())),
                    None => {
                        send_counted(tx, window, sent::REPLY, "image_save", protocol::reply_error(id, "no call waits for these bytes"));
                    }
                },
                Err(text) => {
                    send_counted(tx, window, sent::REFUSED, "-", protocol::refused(&text));
                }
            },
            Message::Close(_) => break,
            _ => {}
        }
    }
}

/// Whether the phone connection `serial` of `window` may still see terminal output: its phone key is
/// right and its token is alive. After the second no the token ends, so the next call of the page asks
/// for the PIN, and the connection leaves its terminals. The slot stays locked meanwhile: a phone that
/// enters the PIN now opens its terminal only after that.
fn may_see(host: &Host, window: &str, serial: u64, key: &str, slot: &Mutex<Option<String>>) -> bool {
    let alive = |token: Option<&str>| {
        hostrun::phone_key_ok(&host.data_dir, key)
            && token.is_some_and(|token| host.unlocks.alive_at(token, Instant::now(), phonepin::read(&host.data_dir).as_ref()))
    };
    if alive(slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_deref()) {
        return true;
    }
    std::thread::sleep(SECOND_LOOK);
    let slot = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if alive(slot.as_deref()) {
        return true;
    }
    if let Some(token) = slot.as_deref() {
        host.unlocks.forget(token);
    }
    host.clients.leave_connection(window, serial);
    false
}

fn start_call(
    host: &Arc<Host>,
    lanes: &Lanes,
    window: &str,
    role: &Role,
    tx: &Sender,
    id: u32,
    command: String,
    mut args: Map<String, Value>,
    body: Option<Vec<u8>>,
) {
    let host = host.clone();
    let window = window.to_string();
    let role = role.clone();
    let lane = command.clone();
    let counted = (window.clone(), command.clone());
    let mut job = move || {
        // A new phone key ends the old one at its next call, without a restart of the host.
        if let Role::Phone { key, token } = &role {
            if !hostrun::phone_key_ok(&host.data_dir, key) {
                host.clients.leave_all(&window);
                return Out::Text(protocol::reply_error(id, protocol::WRONG_KEY));
            }
            // The PIN gate (ticket a-pin-unlocks-the-phone-page): the host decides, never the page.
            if command == "phone_unlock" {
                return match unlock::unlock_call(&args, token, &host.unlocks, &host.data_dir) {
                    Ok(value) => Out::Text(protocol::reply_value(id, value)),
                    Err(text) => Out::Text(protocol::reply_error(id, &text)),
                };
            }
            let current = token.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
            if let Err(text) = unlock::gate(&command, &args, current.as_deref(), &host.unlocks, &host.data_dir) {
                // The unlock ended: the phone gets no more terminal output either.
                host.clients.leave_all(&window);
                return Out::Text(protocol::reply_error(id, text));
            }
            // The host itself keeps the phone key to the open projects of this computer.
            let open_root = |folder: &str| store::open_root(&host.core, &host.clients.live_windows(), folder).ok().flatten();
            if let Err(text) = phone::limit_to_open(&command, &mut args, open_root) {
                return Out::Text(protocol::reply_error(id, text));
            }
            // The phone types only into a project terminal that it shows.
            if command == "pty_write" {
                let terminal = args.get("id").and_then(Value::as_str).unwrap_or_default();
                if !host.clients.phone_may_write(&window, terminal) {
                    return Out::Text(protocol::reply_error(id, phone::NOT_ALLOWED));
                }
            }
        }
        // The call load record (ticket find-and-remove-the-load-bursts-of-the-2): the start now, the end
        // when the guard drops after the call. Off, it costs one atomic read.
        // A task read and a setup read also bring their project, the window and their caller (ticket
        // each-project-is-read-once-in-a-round-not).
        let _load = load::call(&host.data_dir, &command, || load::detail(&command, &window, &args));
        if !watch::log_on() {
            return reply_frame(id, calls::run(&host.core, &host.clients, &window, &command, &args, body.as_deref()));
        }
        // With DISPATCH_WATCH_LOG (ticket the-host-stays-under-2-percent-of-one): the wall and the
        // thread time of the call and of its frame, one line for each call.
        let start = (std::time::Instant::now(), thread_cpu());
        let result = calls::run(&host.core, &host.clients, &window, &command, &args, body.as_deref());
        let called = (std::time::Instant::now(), thread_cpu());
        let out = reply_frame(id, result);
        let framed = (std::time::Instant::now(), thread_cpu());
        let bytes = match &out {
            Out::Text(text) | Out::Screen(text) => text.len(),
            Out::Binary(data) => data.len(),
            Out::Close(..) | Out::Output(..) => 0,
        };
        let project = args.get("cwd").and_then(Value::as_str).unwrap_or("-");
        eprintln!(
            "watch: t={} reply command={command} call_ms={:.2} frame_ms={:.2} call_cpu_ms={} frame_cpu_ms={} bytes={bytes} project={project}",
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis()),
            (called.0 - start.0).as_secs_f64() * 1000.0,
            (framed.0 - called.0).as_secs_f64() * 1000.0,
            cpu_between(start.1, called.1),
            cpu_between(called.1, framed.1),
        );
        out
    };
    // The sent bytes record (ticket the-host-counts-the-bytes-it-sends-to): the reply frame, by command.
    lanes.run(&lane, id, tx, Box::new(move || {
        let out = job();
        sent::named(&counted.0, sent::REPLY, &counted.1, out.size());
        out
    }));
}

/// The frame of the reply of a call.
fn reply_frame(id: u32, result: Result<Reply, String>) -> Out {
    match result {
        Ok(Reply::Json(value)) => Out::Text(protocol::reply_value(id, value)),
        Ok(Reply::Text(text)) => Out::Text(protocol::reply_text(id, &text)),
        Ok(Reply::Bytes(bytes)) => Out::Binary(protocol::binary(id, &bytes)),
        Err(error) => Out::Text(protocol::reply_error(id, &error)),
    }
}

/// The processor time of the current thread so far, in 100 ns steps (kernel and user). It counts
/// in clock ticks of about 15.6 ms: only the sum over many calls is a measure.
#[cfg(windows)]
fn thread_cpu() -> Option<u64> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::{GetCurrentThread, GetThreadTimes};
    // SAFETY: the four FILETIME values live for the call; the handle of the current thread needs no close.
    unsafe {
        let mut times: [FILETIME; 4] = std::mem::zeroed();
        let [created, exited, kernel, user] = &mut times;
        if GetThreadTimes(GetCurrentThread(), created, exited, kernel, user) == 0 {
            return None;
        }
        let value = |time: &FILETIME| (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
        Some(value(&times[2]) + value(&times[3]))
    }
}

#[cfg(not(windows))]
fn thread_cpu() -> Option<u64> {
    None
}

/// The milliseconds of processor time between two readings of `thread_cpu`, or `-`.
fn cpu_between(from: Option<u64>, to: Option<u64>) -> String {
    match (from, to) {
        (Some(from), Some(to)) => format!("{:.2}", to.saturating_sub(from) as f64 / 10_000.0),
        _ => "-".to_string(),
    }
}

/// A call of a window on the blocking pool; it gives the frame of its reply.
type Job = Box<dyn FnOnce() -> Out + Send + 'static>;

/// The calls that type into a terminal or change its size. They run one after the other, in the
/// order of their frames, as the commands of the app do on its main thread (ticket
/// terminal-first-letter-stuck: one task per call let a Backspace overtake its letter). Two lists
/// of `pty_shown` keep their order too (ticket the-host-sends-live-output-only-for).
fn in_order(command: &str) -> bool {
    matches!(command, "pty_write" | "pty_resize" | "pty_shown")
}

/// Starts the calls of one connection on the blocking pool of tokio and sends each reply: the
/// calls of `in_order` one after the other through one queue, the other calls at once.
struct Lanes {
    ordered: UnboundedSender<(u32, Sender, Job)>,
}

impl Lanes {
    fn new() -> Self {
        let (ordered, mut queue) = unbounded_channel::<(u32, Sender, Job)>();
        // The queue ends when the connection drops its lanes, after the calls that still wait.
        tokio::spawn(async move {
            while let Some((id, tx, job)) = queue.recv().await {
                let _ = tx.send(finish(id, tokio::task::spawn_blocking(job).await));
            }
        });
        Lanes { ordered }
    }

    fn run(&self, command: &str, id: u32, tx: &Sender, job: Job) {
        if in_order(command) {
            let _ = self.ordered.send((id, tx.clone(), job));
            return;
        }
        let tx = tx.clone();
        tokio::spawn(async move {
            let _ = tx.send(finish(id, tokio::task::spawn_blocking(job).await));
        });
    }
}

/// The reply of a job, or the error of a job that panicked.
fn finish(id: u32, result: Result<Out, tokio::task::JoinError>) -> Out {
    result.unwrap_or_else(|e| Out::Text(protocol::reply_error(id, &format!("the call failed: {e}"))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    use dispatch_lib::core::{EventSink, PTY_EXIT, PTY_OUTPUT, TASK_PUSH};
    use serde_json::json;

    /// Ticket terminal-first-letter-stuck: keys that a window sends together (a letter, then
    /// Backspace) reach the terminal in the order of their frames. One task per call let a
    /// Backspace overtake its letter, and the letter stayed on the line.
    #[test]
    fn the_keys_of_a_window_run_in_their_order() {
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        runtime.block_on(async {
            let (tx, mut rx) = unbounded_channel::<Out>();
            let lanes = Lanes::new();
            for n in 0..200u32 {
                let seen = seen.clone();
                let command = if n % 10 == 9 { "pty_resize" } else { "pty_write" };
                lanes.run(command, n, &tx, Box::new(move || {
                    seen.lock().unwrap().push(n);
                    Out::Text(String::new())
                }));
            }
            for _ in 0..200 {
                rx.recv().await.unwrap();
            }
        });
        assert_eq!(*seen.lock().unwrap(), (0..200).collect::<Vec<u32>>());
    }

    fn frame_text(out: Out) -> String {
        match out {
            Out::Text(text) => text,
            _ => panic!("the reply is no text frame"),
        }
    }

    /// Ticket the-host-stays-under-2-percent-of-one: the frame of a kept text, on the path of a
    /// real call, equals the frame of the JSON tree of the old way, byte for byte.
    #[test]
    fn reply_frame_of_a_kept_text_is_the_old_frame() {
        let samples = [
            serde_json::json!({ "tasks": [{ "name": "t-1", "title": "Ein Bär — «quoted» \"x\"\n", "tokens": [1, 2.5, -3] }], "notWatched": null }),
            serde_json::json!({}),
            serde_json::json!({ "nested": [[[]], {}, [{ "deep": { "deeper": ["\u{7f}\u{0}"] } }]] }),
        ];
        for value in samples {
            let kept = dispatch_lib::core::shared::Shared::new(value.clone());
            let text = kept.text().unwrap();
            assert_eq!(frame_text(reply_frame(42, Ok(Reply::Text(text)))), frame_text(reply_frame(42, Ok(Reply::Json(value)))));
        }
        assert_eq!(frame_text(reply_frame(3, Err("no".into()))), protocol::reply_error(3, "no"));
    }

    /// The measure of ticket the-host-stays-under-2-percent-of-one: for each copy that
    /// `DISPATCH_LOAD_PROJECTS` names (folders with the file `.dispatch-load-copy` only), the task
    /// list of two requests gives the host frame and the app text of the old way, byte for byte.
    #[test]
    #[ignore]
    fn same_reply_of_each_copy() {
        let folders: Vec<String> = std::env::var("DISPATCH_LOAD_PROJECTS").unwrap_or_default().split(';').map(str::trim).filter(|folder| !folder.is_empty()).map(str::to_string).collect();
        if folders.is_empty() {
            println!("DISPATCH_LOAD_PROJECTS names no copy: nothing compared");
            return;
        }
        let mut unequal = Vec::new();
        for folder in &folders {
            let marker = std::path::Path::new(folder).join(".dispatch-load-copy");
            assert!(marker.is_file(), "{folder} has no file .dispatch-load-copy: the test reads only a copy of measure-host.ps1");
            let name = std::path::Path::new(folder).file_name().map_or_else(|| folder.clone(), |name| name.to_string_lossy().into_owned());
            let mut host = true;
            let mut app = true;
            let mut tasks = 0;
            let mut bytes = 0;
            for _ in 0..2 {
                let list = dispatch_lib::core::pipeline::task_list_shared(folder.clone()).unwrap();
                let text = list.text().unwrap();
                let tree = serde_json::to_value(&*list).unwrap();
                tasks = tree["tasks"].as_array().map_or(0, Vec::len);
                bytes = text.len();
                let new_frame = frame_text(reply_frame(9, Ok(Reply::Text(text.clone()))));
                let old_frame = protocol::reply_value(9, tree);
                host &= new_frame == old_frame;
                app &= *text == serde_json::to_string(&*list).unwrap();
            }
            let word = |equal: bool| if equal { "equal" } else { "different" };
            println!("same_reply: copy={name} tasks={tasks} bytes={bytes} host={} app={}", word(host), word(app));
            if !(host && app) {
                unequal.push(name);
            }
        }
        assert!(unequal.is_empty(), "the reply differs for {unequal:?}");
    }

    /// A phone that is connected to a real host and shows the terminal `t-1` of a desktop window
    /// (ticket a-new-phone-key-or-a-new-pin-ends-the).
    struct ScreenPhone {
        host: Arc<Host>,
        dir: PathBuf,
        socket: WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
        calls: u32,
    }

    const PHONE: &str = "phone-1";
    const PIN: &str = "123456";
    const NEW_PIN: &str = "654321";

    impl ScreenPhone {
        /// Says hello with the phone key, enters the PIN, joins the terminal and gets its live output.
        async fn start(name: &str) -> ScreenPhone {
            let dir = std::env::temp_dir().join(format!("dispatch-server-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            phonepin::set(&dir, PIN).unwrap();
            let key = hostrun::ensure_phone_key(&dir).unwrap();
            let clients = Arc::new(Clients::new("the key of the windows".into()));
            let core = Arc::new(Core::new(Ok(dir.clone()), Ok(dir.clone()), "0.0.0".into(), clients.clone()));
            let host = Arc::new(Host { core, clients, version: "0.0.0".into(), name: String::new(), data_dir: dir.clone(), unlocks: unlock::Unlocks::new() });
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            tokio::spawn(serve(listener, host.clone()));
            let (socket, _) = tokio_tungstenite::connect_async(format!("ws://{address}/")).await.unwrap();
            let mut phone = ScreenPhone { host, dir, socket, calls: 0 };
            phone.send(json!({ "type": "hello", "protocol": protocol::PROTOCOL, "window": PHONE, "key": key })).await;
            assert_eq!(phone.next().await["type"], "hello");
            phone.host.clients.register("w-1", unbounded_channel().0, "0.0.0", "");
            phone.host.clients.spawn("w-1", "t-1").unwrap();
            phone.enter(PIN).await;
            phone.host.clients.join(PHONE, "t-1").unwrap();
            phone.output("first");
            assert_eq!(phone.output_until_push().await, "first", "the phone shows the live output");
            phone
        }

        async fn send(&mut self, frame: Value) {
            self.socket.send(Message::text(frame.to_string())).await.unwrap();
        }

        async fn next(&mut self) -> Value {
            let message = tokio::time::timeout(Duration::from_secs(30), self.socket.next()).await.expect("a frame in time");
            serde_json::from_str(message.unwrap().unwrap().to_text().unwrap()).unwrap()
        }

        async fn enter(&mut self, pin: &str) {
            self.calls += 1;
            let id = self.calls;
            self.send(json!({ "type": "call", "id": id, "command": "phone_unlock", "args": { "pin": pin } })).await;
            let reply = self.next().await;
            assert_eq!(reply["id"], id, "{reply}");
            assert!(reply["value"]["token"].is_string(), "{reply}");
        }

        /// The terminal writes `data`.
        fn output(&self, data: &str) {
            self.host.clients.emit(PTY_OUTPUT, json!({ "id": "t-1", "data": data }));
        }

        /// The terminal output that the phone gets before a push that the host queues now. The frames
        /// keep their order, so output that the host sends at all comes before the push.
        async fn output_until_push(&mut self) -> String {
            self.host.clients.emit(TASK_PUSH, json!({ "windows": [PHONE], "seq": 1 }));
            let mut output = String::new();
            loop {
                let frame = self.next().await;
                if frame["event"] == TASK_PUSH {
                    return output;
                }
                if frame["event"] == PTY_OUTPUT {
                    output.push_str(frame["payload"]["data"].as_str().unwrap());
                }
            }
        }

        fn new_pin(&self) {
            phonepin::set(&self.dir, NEW_PIN).unwrap();
        }
    }

    impl Drop for ScreenPhone {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn run_async(test: impl std::future::Future<Output = ()>) {
        tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap().block_on(test);
    }

    #[test]
    fn phone_screen_a_silent_phone_gets_no_output_after_a_new_pin() {
        run_async(async {
            let mut phone = ScreenPhone::start("new-pin").await;
            phone.new_pin();
            phone.output("secret");
            assert_eq!(phone.output_until_push().await, "", "no output after a new PIN");
            phone.output(" later");
            assert_eq!(phone.output_until_push().await, "", "and none later");
            // The new PIN brings the picture back: the kept output, then the live output.
            phone.enter(NEW_PIN).await;
            phone.host.clients.join(PHONE, "t-1").unwrap();
            assert_eq!(phone.output_until_push().await, "firstsecret later", "the terminal kept the dropped output");
            phone.output("live");
            assert_eq!(phone.output_until_push().await, "live");
        });
    }

    /// A size and an exit put the output that waits into the channel as whole frames: these meet the
    /// check too.
    #[test]
    fn phone_screen_output_before_a_size_or_an_exit_is_dropped_too() {
        run_async(async {
            let mut phone = ScreenPhone::start("size-exit").await;
            phone.new_pin();
            phone.output("before the size");
            phone.host.clients.sized("t-1", 100, 30);
            phone.output("before the exit");
            phone.host.clients.emit(PTY_EXIT, json!("t-1"));
            assert_eq!(phone.output_until_push().await, "", "no output after a new PIN");
        });
    }

    #[test]
    fn phone_screen_a_silent_phone_gets_no_output_after_a_new_key() {
        run_async(async {
            let mut phone = ScreenPhone::start("new-key").await;
            std::fs::remove_file(phone.dir.join(hostrun::PHONE_KEY_FILE)).unwrap();
            hostrun::ensure_phone_key(&phone.dir).unwrap();
            phone.output("secret");
            assert_eq!(phone.output_until_push().await, "", "no output after a new phone key");
        });
    }

    #[test]
    fn phone_screen_a_silent_phone_gets_no_output_after_a_lock() {
        run_async(async {
            let mut phone = ScreenPhone::start("lock").await;
            for _ in 0..phonepin::MAX_WRONG {
                phonepin::verify(&phone.dir, "000000");
            }
            assert_eq!(phonepin::status(&phone.dir), (true, true), "the phone is locked");
            phone.output("secret");
            assert_eq!(phone.output_until_push().await, "", "no output after a lock");
        });
    }
}
