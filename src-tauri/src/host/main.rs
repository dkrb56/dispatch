//! `dispatch-host`: the work of Dispatch without a window (docs/remote-client.md, task 3). It runs
//! the same core as the app and serves it to the Dispatch windows over a WebSocket on the
//! Tailscale address of this computer and on `127.0.0.1`. It never listens on all addresses.
//!
//! dispatch-host [--port <port>] [--address <ip>] [--data-dir <folder>] [--wait-address <seconds>]
//! dispatch-host --check-claude [--folder <folder>] [--data-dir <folder>]: the compatibility check of
//! Claude Code (ticket compatibility-test-for-a-new-claude-code), one line per step; no host starts.
//! The calls of a chat (`--queue-approval`, `--approve`, `--merge`, `--ticket`) and its hook
//! (`--sudo-hook`) start no host either.

mod calls;
mod clients;
mod load;
mod memory;
mod phone;
mod protocol;
mod sent;
mod server;
mod unlock;

use std::fs;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use dispatch_lib::core::{endlog, hostrun, pty, sudo, Core, EventSink};

use clients::Clients;
use server::Host;

/// The allocator of the host counts its heap bytes for the memory record (ticket
/// measure-the-memory-of-the-host-and-name, user decision 1).
#[global_allocator]
static ALLOCATOR: memory::Counting = memory::Counting;

const DEFAULT_PORT: u16 = 7470;
/// The identifier of the app (its config file): the host uses the data folder of the app, so the
/// rules switches and the pasted images are the same in both modes.
const IDENTIFIER: &str = "com.dkrb56.dispatch";
const KEY_FILE: &str = "host-key.txt";
const USAGE: &str = "dispatch-host [--port <port>] [--address <ip>] [--data-dir <folder>] [--wait-address <seconds>]\n       dispatch-host --check-claude [--folder <folder>] [--data-dir <folder>]\n       dispatch-host --queue-approval <ticket-id> --project <folder> [--answers <file>]\n       dispatch-host --approve <ticket-id> --project <folder> [--answers <file>]\n       dispatch-host --merge <ticket-id> --project <folder>\n       dispatch-host --ticket <ticket-id> --project <folder> --change <file>\n       dispatch-host --sudo-hook";

struct Flags {
    port: u16,
    address: Option<IpAddr>,
    data_dir: Option<PathBuf>,
    /// `--check-claude`: run the compatibility check of Claude Code and end.
    check_claude: bool,
    /// `--folder`: the test project of the check; default `<data folder>\claude-check\project`.
    folder: Option<PathBuf>,
    /// `--queue-approval`: put the approval of the plan of this ticket into the queue and end (the verb
    /// `queue-approval` of the worker script, for a chat that the user told to approve the plan).
    queue_approval: Option<String>,
    /// `--approve`, `--merge` and `--ticket`: the direct calls of a chat that the user freed with sudo
    /// (ticket a-message-that-starts-with-sudo-frees-a; the verbs of the same names of the worker script).
    free: Option<(FreeCall, String)>,
    /// `--sudo-hook`: the hook of Claude Code that sets and removes the switch of such a chat.
    sudo_hook: bool,
    /// `--project`: the project folder of the calls of a chat.
    project: Option<PathBuf>,
    /// `--answers`: the file with the answers of an approval, one line per decision of the plan.
    answers: Option<PathBuf>,
    /// `--change`: the file with the change of `--ticket`, one JSON object.
    change: Option<PathBuf>,
}

/// What a freed chat does with a ticket.
#[derive(Clone, Copy, PartialEq, Debug)]
enum FreeCall {
    Approve,
    Merge,
    Ticket,
}

fn parse_flags(mut args: impl Iterator<Item = String>) -> Result<Flags, String> {
    let mut flags = Flags { port: DEFAULT_PORT, address: None, data_dir: None, check_claude: false, folder: None, queue_approval: None, free: None, sudo_hook: false, project: None, answers: None, change: None };
    while let Some(flag) = args.next() {
        let mut value = || args.next().ok_or(format!("{flag} needs a value"));
        match flag.as_str() {
            "--port" => flags.port = value()?.parse().map_err(|_| "--port needs a number from 1 to 65535".to_string())?,
            "--address" => flags.address = Some(value()?.parse().map_err(|_| "--address needs an IP address".to_string())?),
            "--data-dir" => flags.data_dir = Some(PathBuf::from(value()?)),
            "--check-claude" => flags.check_claude = true,
            "--folder" => flags.folder = Some(PathBuf::from(value()?)),
            "--queue-approval" => flags.queue_approval = Some(value()?),
            "--approve" => flags.free = Some((FreeCall::Approve, value()?)),
            "--merge" => flags.free = Some((FreeCall::Merge, value()?)),
            "--ticket" => flags.free = Some((FreeCall::Ticket, value()?)),
            "--sudo-hook" => flags.sudo_hook = true,
            "--change" => flags.change = Some(PathBuf::from(value()?)),
            "--project" => flags.project = Some(PathBuf::from(value()?)),
            "--answers" => flags.answers = Some(PathBuf::from(value()?)),
            // Older sign-in entries pass this flag. The host no longer waits for Tailscale before it
            // listens on 127.0.0.1, so the value has no effect.
            "--wait-address" => {
                value()?.parse::<u64>().map_err(|_| "--wait-address needs a number of seconds".to_string())?;
            }
            other => return Err(format!("unknown flag: {other}")),
        }
    }
    Ok(flags)
}

/// The Tailscale address of this computer, from `tailscale ip -4`.
fn tailscale_address() -> Option<IpAddr> {
    let mut command = Command::new("tailscale");
    command.args(["ip", "-4"]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = command.output().ok().filter(|output| output.status.success())?;
    String::from_utf8_lossy(&output.stdout).lines().find_map(|line| line.trim().parse::<Ipv4Addr>().ok()).map(IpAddr::V4)
}

/// How often the host asks again for the Tailscale address while Tailscale has none.
const LATE_ADDRESS_EVERY: Duration = Duration::from_secs(10);

/// The first address that `source` gives, asked every `every` without end: at a Windows sign-in
/// the Tailscale service can come up minutes after the host.
fn late_address(mut source: impl FnMut() -> Option<IpAddr>, every: Duration) -> IpAddr {
    loop {
        if let Some(address) = source() {
            return address;
        }
        std::thread::sleep(every);
    }
}

/// Reads the pairing key, or makes one at the first start: 32 random bytes as 64 hex characters.
fn pairing_key(dir: &Path) -> Result<String, String> {
    let path = dir.join(KEY_FILE);
    if let Ok(text) = fs::read_to_string(&path) {
        let key = text.trim().to_string();
        if key.len() == 64 && key.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(key);
        }
        return Err(format!("{} is not a key of 64 hex characters; remove it for a new key", path.display()));
    }
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random bytes for the key: {e}"))?;
    let key: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    fs::write(&path, &key).map_err(|e| format!("cannot write {}: {e}", path.display()))?;
    Ok(key)
}

/// The name of this computer for the phone page: `COMPUTERNAME` on Windows, else `HOSTNAME`, else empty.
fn computer_name() -> String {
    ["COMPUTERNAME", "HOSTNAME"]
        .iter()
        .filter_map(|name| std::env::var(name).ok())
        .map(|value| value.trim().to_string())
        .find(|value| !value.is_empty())
        .unwrap_or_default()
}

/// The text of the answers file of `--queue-approval`: UTF-8, or UTF-16 with a byte order mark, as
/// Windows PowerShell writes a redirected text.
fn answers_text(bytes: &[u8]) -> String {
    match bytes {
        [0xFF, 0xFE, rest @ ..] => String::from_utf16_lossy(&rest.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect::<Vec<_>>()),
        [0xFE, 0xFF, rest @ ..] => String::from_utf16_lossy(&rest.chunks_exact(2).map(|pair| u16::from_be_bytes([pair[0], pair[1]])).collect::<Vec<_>>()),
        _ => String::from_utf8_lossy(bytes).trim_start_matches('\u{feff}').to_string(),
    }
}

/// `--queue-approval`: the approval of a plan by a chat that the user told to. It writes into the
/// project and starts no host and no run. A worker is refused, as by the worker script.
fn queue_approval(id: &str, project: Option<&Path>, answers: Option<&Path>) -> Result<String, String> {
    if std::env::var_os("DISPATCH_WORKER").is_some() {
        return Err("a worker approves no plan".to_string());
    }
    let project = project.ok_or(format!("--queue-approval needs --project\nusage: {USAGE}"))?;
    dispatch_lib::core::pipeline::chat_approve_queue(project.to_string_lossy().into_owned(), id.to_string(), &file_text(answers)?)
}

/// The text of a file that a chat gives, empty without one.
fn file_text(file: Option<&Path>) -> Result<String, String> {
    let Some(file) = file else { return Ok(String::new()) };
    Ok(answers_text(&fs::read(file).map_err(|e| format!("cannot read {}: {e}", file.display()))?))
}

/// `--approve`, `--merge` and `--ticket`. The look at the switch comes first: a chat can call this program
/// past the worker script.
fn free_call(call: FreeCall, id: &str, flags: &Flags) -> Result<String, String> {
    let project = flags.project.as_deref().ok_or(format!("the call needs --project\nusage: {USAGE}"))?;
    let session = std::env::var("CLAUDE_CODE_SESSION_ID").ok();
    let chat = sudo::Free::of(project.to_string_lossy().into_owned(), session.as_deref(), std::env::var_os("DISPATCH_WORKER").is_some())?;
    // A worker that starts from here must not take the name of the calling chat, as at the start of the host.
    for name in pty::session_variables() {
        // SAFETY: no other thread runs at this time.
        unsafe { std::env::remove_var(name) };
    }
    match call {
        FreeCall::Approve => chat.approve(id.to_string(), &file_text(flags.answers.as_deref())?),
        FreeCall::Merge => chat.merge(id.to_string()),
        FreeCall::Ticket if flags.change.is_none() => Err("--ticket needs --change".to_string()),
        FreeCall::Ticket => chat.ticket(id.to_string(), &file_text(flags.change.as_deref())?),
    }
}

/// `--sudo-hook`: reads the hook call from stdin and prints the answer. It always ends with exit code 0:
/// another code could hold the message of the user.
fn sudo_hook() {
    let worker = std::env::var_os("DISPATCH_WORKER").is_some();
    let mut input = Vec::new();
    if worker || std::io::Read::read_to_end(&mut std::io::stdin(), &mut input).is_err() {
        return;
    }
    let (pane, folder) = (std::env::var("DISPATCH_PANE").ok(), std::env::var("CLAUDE_PROJECT_DIR").ok());
    if let Some(answer) = sudo::hook(&String::from_utf8_lossy(&input), pane.as_deref(), folder.as_deref(), worker, sudo::MARK_WAIT) {
        println!("{answer}");
    }
}

/// Ends the host with an error. Stderr goes to `host.log` when the window started the host.
fn fail(text: &str) -> ! {
    eprintln!("dispatch-host: {text}");
    eprintln!("{}", endlog::end_line(endlog::now(), &format!("an error: {text}")));
    std::process::exit(1)
}

fn main() {
    endlog::set_panic_hook(None);
    let flags = parse_flags(std::env::args().skip(1)).unwrap_or_else(|e| fail(&format!("{e}\nusage: {USAGE}")));
    if flags.sudo_hook {
        sudo_hook();
        std::process::exit(0);
    }
    // Both the result and a refusal go to stdout: the worker script reads them, and the exit code tells them apart.
    let queued = flags.queue_approval.as_ref().map(|id| queue_approval(id, flags.project.as_deref(), flags.answers.as_deref()));
    if let Some(result) = queued.or_else(|| flags.free.as_ref().map(|(call, id)| free_call(*call, id, &flags))) {
        match result {
            Ok(line) => {
                println!("{line}");
                std::process::exit(0);
            }
            Err(why) => {
                println!("{why}");
                std::process::exit(1);
            }
        }
    }
    if flags.project.is_some() || flags.answers.is_some() || flags.change.is_some() {
        fail(&format!("--project, --answers and --change need the call of a chat\nusage: {USAGE}"));
    }
    if flags.address.is_some_and(|address| address.is_unspecified()) {
        fail("the host never listens on all addresses (0.0.0.0 or ::); name the Tailscale address of this computer");
    }
    for name in pty::session_variables() {
        // SAFETY: no other thread runs at this time.
        unsafe { std::env::remove_var(name) };
    }
    #[cfg(not(windows))]
    pty::take_login_path();

    let data_dir = flags
        .data_dir
        .or_else(|| dirs::data_dir().map(|dir| dir.join(IDENTIFIER)))
        .unwrap_or_else(|| fail("no data folder of the user; name one with --data-dir"));
    fs::create_dir_all(&data_dir).unwrap_or_else(|e| fail(&format!("cannot make {}: {e}", data_dir.display())));
    // The check runs before the check of a running host: the installed host may run at the same time.
    if flags.check_claude {
        // A Claude session that starts the check passes its variables on; a run would join it.
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().to_ascii_uppercase().starts_with("CLAUDE") || name.eq_ignore_ascii_case("NO_COLOR") {
                // SAFETY: no other thread runs at this time.
                unsafe { std::env::remove_var(&name) };
            }
        }
        let folder = flags.folder.unwrap_or_else(|| data_dir.join("claude-check").join("project"));
        let passed = dispatch_lib::core::claude::check::check_claude(&folder, &data_dir, &mut |line| println!("{line}"));
        std::process::exit(if passed { 0 } else { 1 });
    }
    if flags.folder.is_some() {
        fail(&format!("--folder needs --check-claude\nusage: {USAGE}"));
    }
    // One host per data folder: the window starts and stops it through host.json.
    if let Some(pid) = hostrun::running_host(&data_dir).filter(|&pid| pid != std::process::id()) {
        fail(&format!("a host already runs (process {pid}); stop it first"));
    }
    let key = pairing_key(&data_dir).unwrap_or_else(|e| fail(&e));
    hostrun::ensure_phone_key(&data_dir).unwrap_or_else(|e| fail(&e));
    endlog::start_alive(data_dir.clone(), endlog::HOST_ALIVE);

    // The window on this computer needs only 127.0.0.1, so the host listens there at once. When
    // Tailscale has no address yet (a sign-in start), a thread asks again and adds it later.
    let tailnet = flags.address.or_else(tailscale_address);
    let loopback = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), flags.port);
    let mut addresses: Vec<SocketAddr> = tailnet.map(|address| SocketAddr::new(address, flags.port)).into_iter().collect();
    if !addresses.contains(&loopback) {
        addresses.push(loopback);
    }

    let version = env!("CARGO_PKG_VERSION").to_string();
    let clients = Arc::new(Clients::new(key));
    let sink: Arc<dyn EventSink> = clients.clone();
    let home = dirs::home_dir().ok_or_else(|| "the home folder of the user is not known".to_string());
    let core = Arc::new(Core::new(Ok(data_dir.clone()), home, version.clone(), sink.clone()));
    // The push of the changed task lists to the windows (ticket the-host-tells-the-window-what-changed).
    dispatch_lib::core::push::start(sink);
    // The memory record (ticket measure-the-memory-of-the-host-and-name): off, one look a minute.
    memory::start(data_dir.clone());
    // The sent bytes record (ticket the-host-counts-the-bytes-it-sends-to): off, one atomic read a frame.
    sent::start(data_dir.clone());

    let at_stop = core.clone();
    let dir_at_stop = data_dir.clone();
    ctrlc::set_handler(move || {
        eprintln!("{}", endlog::end_line(endlog::now(), "Ctrl+C"));
        println!("stopping: the terminals end");
        hostrun::remove_host_file(&dir_at_stop);
        pty::close_terminals(&at_stop);
        std::process::exit(0);
    })
    .unwrap_or_else(|e| fail(&format!("no Ctrl+C handler: {e}")));

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap_or_else(|e| fail(&format!("no runtime: {e}")));
    let host = Arc::new(Host { core, clients, version: version.clone(), name: computer_name(), data_dir: data_dir.clone(), unlocks: unlock::Unlocks::new() });
    let handle = runtime.handle().clone();
    let late_host = host.clone();
    let late_dir = data_dir.clone();
    let late_version = version.clone();
    let port = flags.port;
    runtime.block_on(async move {
        let mut listeners = Vec::new();
        for address in &addresses {
            match tokio::net::TcpListener::bind(address).await {
                Ok(listener) => listeners.push(listener),
                Err(e) => fail(&format!("cannot listen on {address}: {e}")),
            }
        }
        let listening: Vec<String> = addresses.iter().map(|address| address.to_string()).collect();
        if let Err(e) = hostrun::write_host_file(&data_dir, flags.port, &listening, &version) {
            fail(&format!("cannot write {}: {e}", data_dir.join(hostrun::HOST_FILE).display()));
        }
        println!("dispatch-host {version}");
        for address in &addresses {
            println!("listening on ws://{address}");
        }
        println!("data folder: {}", data_dir.display());
        println!("key file: {}", data_dir.join(KEY_FILE).display());
        println!("Ctrl+C stops the host and its terminals.");
        if tailnet.is_none() {
            println!("`tailscale ip -4` gave no address; the host asks again every {} s", LATE_ADDRESS_EVERY.as_secs());
            std::thread::spawn(move || {
                add_tailscale_later(handle, late_host, late_dir, port, listening, late_version);
            });
        }
        let tasks: Vec<_> = listeners.into_iter().map(|listener| tokio::spawn(server::serve(listener, host.clone()))).collect();
        for task in tasks {
            let _ = task.await;
        }
    });
}

/// Waits for the Tailscale address, listens on it, serves it like the other addresses and writes
/// `host.json` again with all addresses. A failed listen is tried again after the same pause.
fn add_tailscale_later(handle: tokio::runtime::Handle, host: Arc<Host>, dir: PathBuf, port: u16, mut listening: Vec<String>, version: String) {
    loop {
        let address = SocketAddr::new(late_address(tailscale_address, LATE_ADDRESS_EVERY), port);
        match handle.block_on(tokio::net::TcpListener::bind(address)) {
            Ok(listener) => {
                listening.insert(0, address.to_string());
                if let Err(e) = hostrun::write_host_file(&dir, port, &listening, &version) {
                    eprintln!("dispatch-host: cannot write {}: {e}", dir.join(hostrun::HOST_FILE).display());
                }
                println!("listening on ws://{address}");
                handle.spawn(server::serve(listener, host));
                return;
            }
            Err(e) => {
                eprintln!("dispatch-host: cannot listen on {address}: {e}; the host tries again");
                std::thread::sleep(LATE_ADDRESS_EVERY);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flags(args: &[&str]) -> Result<Flags, String> {
        parse_flags(args.iter().map(|arg| arg.to_string()))
    }

    #[test]
    fn the_flags() {
        let parsed = flags(&["--port", "7471", "--address", "100.64.0.1", "--data-dir", "x", "--wait-address", "60"]).unwrap();
        assert_eq!((parsed.port, parsed.address, parsed.data_dir), (7471, Some("100.64.0.1".parse().unwrap()), Some("x".into())));
        assert_eq!(flags(&[]).unwrap().port, DEFAULT_PORT);
        assert!(flags(&["--wait-address", "soon"]).is_err());
        assert!(flags(&["--port"]).is_err());
        assert!(flags(&["--port", "high"]).is_err());
        assert!(flags(&["--other"]).is_err());
        assert!(flags(&["--address", "0.0.0.0"]).unwrap().address.unwrap().is_unspecified());
    }

    /// Ticket a-message-that-starts-with-sudo-frees-a: the calls of a freed chat and its hook.
    #[test]
    fn the_flags_of_a_freed_chat() {
        let parsed = flags(&["--approve", "t-1", "--project", "p", "--answers", "a.txt"]).unwrap();
        assert_eq!((parsed.free, parsed.project, parsed.answers), (Some((FreeCall::Approve, "t-1".into())), Some("p".into()), Some("a.txt".into())));
        assert_eq!(flags(&["--merge", "t-1", "--project", "p"]).unwrap().free, Some((FreeCall::Merge, "t-1".into())));
        let parsed = flags(&["--ticket", "t-1", "--project", "p", "--change", "c.json"]).unwrap();
        assert_eq!((parsed.free, parsed.change), (Some((FreeCall::Ticket, "t-1".into())), Some("c.json".into())));
        assert!(flags(&["--sudo-hook"]).unwrap().sudo_hook && !flags(&[]).unwrap().sudo_hook);
        assert!(flags(&["--merge"]).is_err());
    }

    #[test]
    fn a_late_tailscale_address() {
        // Tailscale has no address for the first two questions, then one.
        let mut asked = 0;
        let address = late_address(
            || {
                asked += 1;
                (asked == 3).then(|| "100.64.0.7".parse().unwrap())
            },
            Duration::from_millis(1),
        );
        assert_eq!(address, "100.64.0.7".parse::<IpAddr>().unwrap());
        assert_eq!(asked, 3);
    }
}
