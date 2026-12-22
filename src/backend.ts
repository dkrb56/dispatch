// The only place of the page that talks to the backend (ticket remote-backend-shim). In the mode
// "This PC does the work" the backend is the Rust side of the same Tauri program: `call` is Tauri's
// `invoke` and `onEvent` is Tauri's `listen`. In the mode "Use hosts" (tickets remote-client-mode
// and remote-multi-host) the window has one WebSocket per host of its list, to a `dispatch-host`
// each (src-tauri/src/host/protocol.rs); every call except the window-only ones names its host and
// goes as a frame over that host's connection, and the events of every host come back the same way.
// In the mode "This PC and hosts" (ticket remote-mixed-mode) both run at once: `local` goes to
// `invoke` and `listen`, each host to its connection.
import { getVersion } from "@tauri-apps/api/app";
import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { cleanAddress, completeHosts, type HostEntry, type HostId, type HostSettings, isLoopback, LOCAL, ownHostToStart, parseHostSettings, retriesAtStart, workBackends } from "./hosts";
import { inbox, isPacked, unpack } from "./packed";

export { cleanAddress, LOCAL, type HostEntry, type HostId, type HostSettings };

/** The state of the connection to a host. `first` marks the success of the first try at the start. */
export type Connection =
  | { state: "connecting" }
  | { state: "connected"; terminals: string[]; first: boolean }
  | { state: "lost"; text: string }
  | { state: "refused"; text: string };

/** A host, and the versions of this window and of the host, for the title and the status bar. */
export interface HostInfo {
  id: HostId;
  name: string;
  address: string;
  port: number;
  /** The version of this window. */
  window: string;
  /** `null` until the first hello reply. */
  host: string | null;
}

/** The calls that stay with the window in both modes (docs/remote-client.md, "What stays with the window"). */
const LOCAL_COMMANDS = new Set([
  "state_load",
  "state_save",
  "screen_save",
  "screen_load",
  // The record of the menu reads (ticket menu-read-recorder): the screen is in this window.
  "menu_record_save",
  // The record of a meeting (ticket meeting-room-two-chats-talk-to-each): the meeting runs in this window.
  "meeting_save",
  "meeting_list",
  "meeting_read",
  "meeting_delete",
  "update_check",
  "update_install",
  "update_installer_open",
  // The voice alert (ticket the-voice-alert-uses-the-microsoft) sounds at this window.
  "voice_speech",
  // "Run the host on this PC" (ticket remote-host-install) acts on the PC of the window.
  "host_run_status",
  "host_run_start",
  "host_run_stop",
  "host_run_new_key",
  "host_run_new_phone_key",
  "host_run_set_phone_pin",
  "host_run_unlock_phone",
  "host_run_autostart",
  "app_restart",
]);
/** The version of the frames of protocol.rs. */
const PROTOCOL = 1;
export const DEFAULT_PORT = 7470;
/** The time for the socket to open and for the hello reply to come. */
const CONNECT_WAIT_MS = 10_000;
/** The waits between two tries after a lost connection: 1 s, doubled up to 10 s. */
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 10_000;
/** The gap between two tries of the start wait of the host of this PC. */
const START_RETRY_MS = 500;

/** One host of this run: its connection and the calls that wait for a reply. */
interface Link {
  entry: HostEntry;
  port: number;
  hostVersion: string | null;
  /** The hello of the host had `push: true`: it sends `task-push` to a window that calls `task_watch` (ticket the-window-takes-the-messages-of-the). */
  pushes: boolean;
  socket: WebSocket | null;
  connection: Connection;
  attempts: number;
  everConnected: boolean;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  retryWait: number;
  /** Resolves when the first try at the start ends, connected or not. */
  firstAttempt: Promise<void>;
  endFirstAttempt: () => void;
  /** True from the start until the first attempt ends; a try in this time is still the first connection. */
  starting: boolean;
  /** The time of the start of the link, for the start wait of the host of this PC. */
  startedAt: number;
  nextId: number;
  pending: Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>;
}

let settings: HostSettings = parseHostSettings(null);
/** The hosts of this run, in the order of the list; a change in Options counts at the next start. */
const links = new Map<HostId, Link>();
let appVersion = "";
const eventHandlers = new Map<string, Set<(host: HostId, payload: unknown) => void>>();
const connectionHandlers = new Set<(host: HostId, connection: Connection) => void>();

function label(link: Link): string {
  return `${link.entry.name} (${link.entry.address}:${link.port})`;
}

function setConnection(link: Link, next: Connection): void {
  link.connection = next;
  for (const handler of connectionHandlers) handler(link.entry.id, next);
}

/**
 * The key of the host of this PC when a row of the list can be its row, else null (ticket
 * this-pc-runs-twice), and whether that host runs. The key exists also while no host runs.
 */
async function ownHost(): Promise<{ key: string | null; running: boolean }> {
  if (settings.mode === "local" || !settings.hosts.some((entry) => isLoopback(entry.address))) return { key: null, running: false };
  try {
    const run = await invoke<{ key: string | null; running: boolean }>("host_run_status");
    return { key: run.key, running: run.running };
  } catch (error) {
    console.warn("the key of the host of this PC could not be read", error);
    return { key: null, running: false };
  }
}

/**
 * Reads the mode from `state.json` and, in the mode "Use hosts", starts the first try of every
 * host at the same time. The calls to a host that come during its first try wait for its result.
 */
export async function initBackend(): Promise<void> {
  try {
    const saved = await invoke<{ host?: unknown } | null>("state_load");
    settings = parseHostSettings(saved?.host);
  } catch (error) {
    console.error("host settings could not be read", error);
  }
  const own = await ownHost();
  // A host of this PC that did not start at the Windows sign-in starts now (ticket
  // computer-restarted-in-the-middle-of-the). The link waits for it with its start wait.
  const toStart = ownHostToStart(settings, own.key, own.running);
  if (toStart) {
    invoke("host_run_start", { port: toStart.port }).catch((error) => console.warn("the host of this PC could not be started", error));
  }
  const entries = completeHosts(settings, own.key);
  if (entries.length === 0) return;
  try {
    appVersion = await getVersion();
  } catch {
    appVersion = "";
  }
  for (const entry of entries) {
    const link: Link = {
      entry,
      port: entry.port ?? DEFAULT_PORT,
      hostVersion: null,
      pushes: false,
      socket: null,
      connection: { state: "connecting" },
      attempts: 0,
      everConnected: false,
      retryTimer: undefined,
      retryWait: RETRY_FIRST_MS,
      firstAttempt: Promise.resolve(),
      endFirstAttempt: () => {},
      starting: true,
      startedAt: Date.now(),
      nextId: 1,
      pending: new Map(),
    };
    link.firstAttempt = new Promise((resolve) => {
      link.endFirstAttempt = () => {
        link.starting = false;
        resolve();
      };
    });
    links.set(entry.id, link);
  }
  for (const link of links.values()) connect(link);
}

/** Whether the window works with hosts in this run (the mode "Use hosts" with at least one complete entry). */
export function usesHosts(): boolean {
  return links.size > 0;
}

/**
 * Whether this PC does work in this run: the mode "This PC does the work", the mode "This PC and
 * hosts", or the mode "Use hosts" without a complete host (remote-mixed-mode).
 */
export function localWorks(): boolean {
  return settings.mode !== "hosts" || links.size === 0;
}

/** The backends that do the work in this run: `local`, every host of the list in its order, or `local` first and then the hosts. */
export function backends(): HostId[] {
  return workBackends(settings.mode, [...links.keys()]);
}

/** The first backend: the host of a saved value without a host. */
export function firstBackend(): HostId {
  return backends()[0];
}

/** The host itself when this run has it, else the first backend (a host that left the list, or a pane of the other mode). */
export function knownBackend(host: HostId | null | undefined): HostId {
  return host && (links.has(host) || (host === LOCAL && localWorks())) ? host : firstBackend();
}

/** The name of a backend for the user: "This PC" for `local`, else the name of its entry. */
export function backendName(host: HostId): string {
  return links.get(host)?.entry.name || (host === LOCAL ? "This PC" : host);
}

/** The settings as Options shows them; `saveState` writes them into `state.json`. */
export function hostSettings(): HostSettings {
  return { ...settings, hosts: settings.hosts.map((entry) => ({ ...entry })) };
}

/** Changes the settings; they count at the next start of Dispatch. The window id stays. */
export function setHostSettings(next: Omit<HostSettings, "window">): void {
  settings = {
    mode: next.mode,
    window: settings.window,
    hosts: next.hosts.map((entry) => ({ ...entry, name: entry.name.trim(), address: cleanAddress(entry.address), key: entry.key.trim() })),
  };
}

/** A host of this run and the two versions, or `null` for `local`. */
export function hostInfo(host: HostId): HostInfo | null {
  const link = links.get(host);
  return link ? { id: host, name: link.entry.name, address: link.entry.address, port: link.port, window: appVersion, host: link.hostVersion } : null;
}

/** The connection of a host now; `connected` for `local`. */
export function connectionOf(host: HostId): Connection {
  return links.get(host)?.connection ?? { state: "connected", terminals: [], first: true };
}

/** Whether `host` sends `task-push` (ticket the-window-takes-the-messages-of-the): `local` when this PC works, a host when its last hello said so. */
export function pushes(host: HostId): boolean {
  if (host === LOCAL) return localWorks();
  return links.get(host)?.pushes ?? false;
}

/** Calls `handler` now with the state of the connection of every host and then at each change. */
export function onConnection(handler: (host: HostId, connection: Connection) => void): void {
  connectionHandlers.add(handler);
  for (const link of links.values()) handler(link.entry.id, link.connection);
}

/** The button "Try again" of a host: a new try now, also after a refusal of the host. */
export function retryHost(host: HostId): void {
  const link = links.get(host);
  if (!link || link.connection.state === "connected" || link.connection.state === "connecting") return;
  clearTimeout(link.retryTimer);
  link.retryWait = RETRY_FIRST_MS;
  connect(link);
}

function connect(link: Link): void {
  link.attempts++;
  const first = link.starting;
  setConnection(link, { state: "connecting" });
  const address = link.entry.address.includes(":") ? `[${link.entry.address}]` : link.entry.address;
  let ws: WebSocket;
  try {
    ws = new WebSocket(`ws://${address}:${link.port}`);
  } catch (error) {
    ended(link, first, `no connection to the host ${label(link)}: ${error}`, null);
    return;
  }
  ws.binaryType = "arraybuffer";
  link.socket = ws;
  let refusedText: string | null = null;
  let hello = false;
  // No open socket or no hello reply in this time: the try ends.
  const wait = setTimeout(() => ws.close(), CONNECT_WAIT_MS);
  // A host on another computer packs the large text frames (ticket the-connection-to-a-host-is-compressed).
  const deflate = !isLoopback(link.entry.address);
  // The unpack of a packed frame waits: every frame and the close keep their order through this queue.
  const queue = inbox();

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: "hello", protocol: PROTOCOL, app: appVersion, window: settings.window, key: link.entry.key, ...(deflate ? { deflate: true } : {}) }));
  };
  ws.onmessage = (message) => {
    const data = message.data;
    if (typeof data === "string") {
      queue(() => textFrame(data));
    } else if (isPacked(data as ArrayBuffer)) {
      queue(async () => textFrame(await unpack(data as ArrayBuffer)));
    } else {
      queue(() => binaryReply(link, data as ArrayBuffer));
    }
  };
  const textFrame = (text: string): void => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(text);
    } catch {
      console.error("host frame is not JSON");
      return;
    }
    switch (frame.type) {
      case "hello":
        clearTimeout(wait);
        hello = true;
        link.hostVersion = typeof frame.app === "string" ? frame.app : null;
        link.pushes = frame.push === true;
        link.retryWait = RETRY_FIRST_MS;
        link.everConnected = true;
        setConnection(link, { state: "connected", terminals: Array.isArray(frame.terminals) ? frame.terminals.map(String) : [], first });
        if (first) link.endFirstAttempt();
        break;
      case "reply": {
        const id = Number(frame.id);
        const waiting = link.pending.get(id);
        if (!waiting) break;
        link.pending.delete(id);
        if ("error" in frame) waiting.reject(String(frame.error));
        else waiting.resolve(frame.value ?? null);
        break;
      }
      case "event":
        for (const handler of eventHandlers.get(String(frame.event)) ?? []) handler(link.entry.id, frame.payload);
        break;
      case "refused":
        // A refusal before the close ends the connection; one without a close only names a bad frame.
        refusedText = String(frame.text ?? "");
        console.error(`host ${link.entry.name} refused:`, refusedText);
        break;
    }
  };
  ws.onclose = (event) => {
    clearTimeout(wait);
    if (link.socket === ws) link.socket = null;
    // The frames before the close are handled first: a refusal text, the last replies.
    queue(() => {
      const refusal = refusedText ?? (event.code === 1002 || event.code === 1008 ? event.reason || "the host refused the connection" : null);
      ended(link, first, hello ? "the connection to the host ended" : `no connection to the host ${label(link)}`, refusal);
    });
  };
}

/** A try or a connection ended: the waiting calls fail, and the window tries again unless the host refused. */
function ended(link: Link, first: boolean, text: string, refusal: string | null): void {
  for (const [id, waiting] of link.pending) {
    link.pending.delete(id);
    waiting.reject(link.everConnected ? `the connection to the host ${link.entry.name} ended` : text);
  }
  // The host of this PC may start a moment after the window (after an update): the first try goes on, quietly.
  if (first && !refusal && link.starting && !link.everConnected && retriesAtStart(link.entry.address, link.startedAt, Date.now())) {
    setConnection(link, { state: "connecting" });
    link.retryTimer = setTimeout(() => connect(link), START_RETRY_MS);
    return;
  }
  if (refusal) {
    setConnection(link, { state: "refused", text: refusal });
  } else {
    setConnection(link, { state: "lost", text: `Host ${label(link)} is not reachable. Dispatch tries again…` });
    link.retryTimer = setTimeout(() => connect(link), link.retryWait);
    link.retryWait = Math.min(link.retryWait * 2, RETRY_MAX_MS);
  }
  if (first) link.endFirstAttempt();
}

function binaryReply(link: Link, data: ArrayBuffer): void {
  if (data.byteLength < 4) return;
  const id = new DataView(data).getUint32(0);
  const waiting = link.pending.get(id);
  if (!waiting) return;
  link.pending.delete(id);
  waiting.resolve(data.slice(4));
}

async function hostCall<T>(link: Link, command: string, args?: InvokeArgs): Promise<T> {
  await link.firstAttempt;
  const ws = link.socket;
  if (!ws || link.connection.state !== "connected" || ws.readyState !== WebSocket.OPEN) {
    throw `no connection to the host ${label(link)}`;
  }
  const id = link.nextId;
  link.nextId = link.nextId >= 0xffff_ffff ? 1 : link.nextId + 1;
  const bytes = args instanceof Uint8Array ? args : args instanceof ArrayBuffer ? new Uint8Array(args) : null;
  const reply = new Promise<T>((resolve, reject) => link.pending.set(id, { resolve: resolve as (value: unknown) => void, reject }));
  ws.send(JSON.stringify({ type: "call", id, command, ...(bytes || args === undefined ? {} : { args }) }));
  if (bytes) {
    // The body of `image_save` follows its text call: the call id in 4 bytes, then the bytes.
    const frame = new Uint8Array(4 + bytes.byteLength);
    new DataView(frame.buffer).setUint32(0, id);
    frame.set(bytes, 4);
    ws.send(frame);
  }
  return reply;
}

/** Calls the backend command `command` of `host` with `args` and gives its reply. A window-only command stays in the window. */
export function call<T>(host: HostId, command: string, args?: InvokeArgs): Promise<T> {
  if (host === LOCAL || LOCAL_COMMANDS.has(command)) return invoke<T>(command, args);
  const link = links.get(host);
  if (!link) return Promise.reject(`no host ${host} in this run`);
  return hostCall<T>(link, command, args);
}

/** Calls a window-only command (`LOCAL_COMMANDS`): it needs no host. */
export function windowCall<T>(command: string, args?: InvokeArgs): Promise<T> {
  return invoke<T>(command, args);
}

/** Calls `handler` with the host and the payload of each backend event `event`; gives the function that ends it. */
export async function onEvent<T>(event: string, handler: (host: HostId, payload: T) => void): Promise<UnlistenFn> {
  // This PC: the events of Tauri. In the mode "This PC and hosts" both sources at once (remote-mixed-mode).
  const local = localWorks() ? await listen<T>(event, ({ payload }) => handler(LOCAL, payload)) : () => {};
  if (links.size === 0) return local;
  const handlers = eventHandlers.get(event) ?? new Set();
  eventHandlers.set(event, handlers);
  const wrapped = (host: HostId, payload: unknown) => handler(host, payload as T);
  handlers.add(wrapped);
  return () => {
    local();
    handlers.delete(wrapped);
  };
}
