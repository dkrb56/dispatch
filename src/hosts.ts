// The rules of several hosts in one window (ticket remote-multi-host): the saved host list, the
// key of a project, the name of a project with its host, the merge of the lists of every host and
// the look of the one Nightmode switch. The mode "This PC and hosts" (ticket remote-mixed-mode)
// adds this PC as one more backend next to the hosts: `workBackends` and `windowTitle`. No DOM, no
// imports: tests/hosts.test.ts imports it in Node.

/** `local` for the backend of this PC, else the id of a host entry. */
export type HostId = string;

/** The backend of the mode "This PC does the work". */
export const LOCAL: HostId = "local";

/** One host of the list in Options. */
export interface HostEntry {
  /** A UUID that the window makes when the user adds the host; it survives a rename and a new address. */
  id: string;
  name: string;
  address: string;
  /** `null` takes the default port of the host. */
  port: number | null;
  key: string;
}

/**
 * Where the work runs, with the hosts and the id of this window. Saved as `host` in `state.json`.
 * `local`: this PC alone; `hosts`: the hosts alone; `mixed`: this PC and the hosts (remote-mixed-mode).
 */
export interface HostSettings {
  mode: "local" | "hosts" | "mixed";
  /** The id under which every host keeps the terminals of this window. */
  window: string;
  hosts: HostEntry[];
}

/** A project: its folder on its host. */
export interface ProjectRef {
  host: HostId;
  root: string;
}

/** The address without blanks, without `ws://` in front and without `/` at the end. */
export function cleanAddress(address: string): string {
  return address.trim().replace(/^wss?:\/\//i, "").replace(/\/+$/, "");
}

const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

function validPort(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
}

function newUuid(): string {
  return globalThis.crypto.randomUUID();
}

/** One entry from a saved value, or null when it has no usable id. */
function parseEntry(value: unknown, newId: () => string): HostEntry | null {
  if (!value || typeof value !== "object") return null;
  const saved = value as Record<string, unknown>;
  const id = typeof saved.id === "string" && ID_PATTERN.test(saved.id) && saved.id !== LOCAL ? saved.id : newId();
  const address = typeof saved.address === "string" ? cleanAddress(saved.address) : "";
  const name = typeof saved.name === "string" && saved.name.trim() !== "" ? saved.name.trim() : address;
  return { id, name, address, port: validPort(saved.port), key: typeof saved.key === "string" ? saved.key.trim() : "" };
}

/**
 * The settings from a saved value. The shape of remote-client-mode (`mode` "host" with one
 * `address`, `port` and `key`) becomes one entry whose name is the address. A missing or broken
 * field takes its default; `newId` makes the ids that are missing.
 */
export function parseHostSettings(value: unknown, newId: () => string = newUuid): HostSettings {
  const saved = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const window = typeof saved.window === "string" && ID_PATTERN.test(saved.window) ? saved.window : newId();
  // An unknown word (an older build reads `mixed` so) gives `local`.
  const mode = saved.mode === "host" || saved.mode === "hosts" ? "hosts" : saved.mode === "mixed" ? "mixed" : "local";
  let hosts: HostEntry[];
  if (Array.isArray(saved.hosts)) {
    hosts = saved.hosts.map((entry) => parseEntry(entry, newId)).filter((entry): entry is HostEntry => entry !== null);
  } else if (typeof saved.address === "string" || typeof saved.key === "string") {
    // The one host of remote-client-mode.
    const entry = parseEntry({ address: saved.address, port: saved.port, key: saved.key }, newId);
    hosts = entry && (entry.address !== "" || entry.key !== "") ? [entry] : [];
  } else {
    hosts = [];
  }
  // Two entries with one id would share their connection: the second gets a new id.
  const seen = new Set<string>();
  for (const entry of hosts) {
    if (seen.has(entry.id)) entry.id = newId();
    seen.add(entry.id);
  }
  return { mode, window, hosts };
}

/** Whether an address names this computer itself. */
export function isLoopback(address: string): boolean {
  return ["127.0.0.1", "localhost", "::1"].includes(address.toLowerCase());
}

/** How long the window waits at its start for the host of this PC to listen (ticket after-each-update-thers-this-error). */
export const START_WAIT_MS = 15_000;

/**
 * Whether a failed first try at the start tries again: only for an address of this PC, and only
 * while the start wait lasts. After an update the host of this PC starts a moment after the window.
 */
export function retriesAtStart(address: string, startedAt: number, now: number): boolean {
  return isLoopback(address) && now - startedAt < START_WAIT_MS;
}

/**
 * Whether a row is the host of this PC (ticket this-pc-runs-twice): a loopback address and the key
 * of this PC. A test host on 127.0.0.1 has another key and stays a normal host.
 */
export function isOwnHostRow(entry: HostEntry, ownKey: string | null | undefined): boolean {
  return isLoopback(entry.address) && entry.key !== "" && entry.key === ownKey;
}

/**
 * The entries that get a connection: those with an address and a key, in the order of the list.
 * With `ownKey` the row of the host of this PC has its own place (ticket this-pc-runs-twice): the
 * mode `mixed` leaves it out, because this PC already does its work there; the mode `hosts` puts it
 * first, because the first backend gets the tabs of this PC.
 */
export function completeHosts(settings: HostSettings, ownKey: string | null = null): HostEntry[] {
  if (settings.mode === "local") return [];
  const complete = settings.hosts.filter((entry) => entry.address !== "" && entry.key !== "");
  const others = complete.filter((entry) => !isOwnHostRow(entry, ownKey));
  if (settings.mode === "mixed") return others;
  return [...complete.filter((entry) => isOwnHostRow(entry, ownKey)), ...others];
}

/**
 * The row of the host of this PC that the window starts at its own start (ticket
 * computer-restarted-in-the-middle-of-the, decision 1): in the mode `hosts`, when the host does not
 * run. A failed sign-in start then needs no click on Start. Else null.
 */
export function ownHostToStart(settings: HostSettings, ownKey: string | null | undefined, running: boolean): HostEntry | null {
  if (settings.mode !== "hosts" || running) return null;
  return settings.hosts.find((entry) => isOwnHostRow(entry, ownKey)) ?? null;
}

/** The mode after Stop the host of this PC: this PC does its own work, next to the hosts that are left (ticket this-pc-runs-twice, decision 4). */
export function modeAfterHostStop(hostsLeft: number): "local" | "mixed" {
  return hostsLeft === 0 ? "local" : "mixed";
}

/**
 * The backends that do work, from the mode and the ids of the hosts that got a connection: this PC
 * alone in the mode `local` and when no host got one; the hosts in the mode `hosts`; this PC first
 * and then the hosts in the mode `mixed` (decision 4 of remote-mixed-mode).
 */
export function workBackends(mode: HostSettings["mode"], hostIds: readonly HostId[]): HostId[] {
  if (mode === "local" || hostIds.length === 0) return [LOCAL];
  return mode === "mixed" ? [LOCAL, ...hostIds] : [...hostIds];
}

/**
 * The title of the window: "Dispatch" without hosts; "Dispatch · host <name>" or "Dispatch · hosts
 * <a>, <b>"; with `localWorks` "Dispatch · This PC + host <name>" (decision 2 of remote-mixed-mode).
 */
export function windowTitle(hostNames: readonly string[], localWorks: boolean): string {
  if (hostNames.length === 0) return "Dispatch";
  const hosts = hostNames.length === 1 ? `host ${hostNames[0]}` : `hosts ${hostNames.join(", ")}`;
  return localWorks ? `Dispatch · This PC + ${hosts}` : `Dispatch · ${hosts}`;
}

/** The key of a folder alone: no separator at the end, lower case (Windows ignores the case of a path). */
export function pathKey(cwd: string | null | undefined): string {
  return (cwd ?? "").replace(/[\\/]+$/, "").toLowerCase();
}

/**
 * The key of a project: the path key for `local`, `<host id>|<path key>` for a host. An empty
 * folder gives an empty key on every host.
 */
export function projectKey(host: HostId, cwd: string | null | undefined): string {
  const path = pathKey(cwd);
  if (path === "" || host === LOCAL) return path;
  return `${host}|${path}`;
}

/** The host of a key, or `firstHost` for a key without one (a key saved before remote-multi-host). */
export function keyHost(key: string, firstHost: HostId): HostId {
  const bar = key.indexOf("|");
  return bar > 0 ? key.slice(0, bar) : firstHost;
}

/** The path key of a key, without its host. */
export function keyPath(key: string): string {
  const bar = key.indexOf("|");
  return bar > 0 ? key.slice(bar + 1) : key;
}

/** The project keys of one computer; a key without a host belongs to `firstHost`. */
export function keysOfHost(keys: readonly string[], host: HostId, firstHost: HostId): string[] {
  return keys.filter((key) => keyHost(key, firstHost) === host);
}

/** A saved project whose host id this run does not have: its saved host, its folder and its place in the saved list. */
export interface WaitingProject {
  host: HostId;
  root: string;
  place: number;
}

/**
 * Reads a saved project list (ticket projects-of-a-remote-host-are-read-from): the projects of a host
 * that `known` accepts, and apart the projects of an unknown host id, which wait for the host that
 * has their folder. A folder alone (before remote-multi-host) belongs to `firstHost`. Each key once.
 */
export function splitSavedProjects(
  saved: unknown,
  known: (host: HostId) => boolean,
  firstHost: HostId,
): { refs: ProjectRef[]; waiting: WaitingProject[] } {
  const refs = new Map<string, ProjectRef>();
  const waiting = new Map<string, WaitingProject>();
  if (!Array.isArray(saved)) return { refs: [], waiting: [] };
  saved.forEach((item: unknown, place) => {
    const fields = item && typeof item === "object" ? (item as { host?: unknown; root?: unknown }) : null;
    const root = typeof item === "string" ? item : typeof fields?.root === "string" ? fields.root : "";
    if (root === "") return;
    const host = typeof fields?.host === "string" && fields.host !== "" ? fields.host : firstHost;
    const key = projectKey(host, root);
    if (host === firstHost || known(host)) {
      if (!refs.has(key)) refs.set(key, { host, root });
    } else if (!waiting.has(key)) {
      waiting.set(key, { host, root, place });
    }
  });
  return { refs: [...refs.values()], waiting: [...waiting.values()] };
}

/** The answer of one backend to the question whether it has a folder. */
export type FolderAnswer = "has" | "none" | "unreachable";

/**
 * The host of a waiting project: the first backend in its order that has the folder; else "wait"
 * when a backend is not reachable; else `null` (no backend has the folder).
 */
export function pickFolderHost(answers: readonly { host: HostId; answer: FolderAnswer }[]): HostId | "wait" | null {
  const found = answers.find((item) => item.answer === "has");
  if (found) return found.host;
  return answers.some((item) => item.answer === "unreachable") ? "wait" : null;
}

/**
 * The list to save: the shown projects with the waiting projects at their saved places, so a
 * project of a host that is off keeps its entry. Each key once; the shown project wins.
 */
export function withWaiting(refs: readonly ProjectRef[], waiting: readonly WaitingProject[]): ProjectRef[] {
  const list = refs.map((ref) => ({ host: ref.host, root: ref.root }));
  const keys = new Set(list.map((ref) => projectKey(ref.host, ref.root)));
  for (const item of [...waiting].sort((a, b) => a.place - b.place)) {
    const key = projectKey(item.host, item.root);
    if (keys.has(key)) continue;
    keys.add(key);
    list.splice(Math.min(Math.max(item.place, 0), list.length), 0, { host: item.host, root: item.root });
  }
  return list;
}

/** A folder that a tab or a project uses on a computer. */
export interface FolderItem {
  host: HostId;
  path: string;
}

/**
 * The folders on a host that also exist on this PC (`foldersHere`, path keys), each project once and
 * without those in `kept` (project keys). A folder can exist on both computers, so the user decides
 * (ticket this-pc-runs-twice, decision 3).
 */
export function strayItems<T extends FolderItem>(items: readonly T[], foldersHere: ReadonlySet<string>, kept: ReadonlySet<string>): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = projectKey(item.host, item.path);
    if (item.host === LOCAL || seen.has(key) || kept.has(key) || !foldersHere.has(pathKey(item.path))) return false;
    seen.add(key);
    return true;
  });
}

/** The name of a project: the folder name, with ` · <host name>` after it when the window has more than one backend. */
export function projectLabel(folderName: string, hostName: string, manyHosts: boolean): string {
  return manyHosts ? `${folderName} · ${hostName}` : folderName;
}

/**
 * The project folder of a worker's folder: a work folder `<project>\.dispatch\work\<N>` gives the
 * project, any other folder comes back unchanged. Both `\` and `/` count, for remote hosts.
 */
export function projectFolderOf(cwd: string): string {
  return cwd.replace(/[\\/]\.dispatch[\\/]work[\\/]\d+[\\/]?$/i, "");
}

/**
 * The project root of each terminal folder, by host and folder, as the host gave it (ticket
 * a-project-has-one-record-in-the-window). Only good answers stay, so a lost connection never makes a
 * folder below the root a project of its own.
 */
export class TerminalRoots {
  private readonly roots = new Map<string, string>();
  private readonly asked = new Map<string, Promise<string | null>>();

  /** The kept root of the folder, or null while the host gave none. */
  known(host: HostId, cwd: string): string | null {
    return this.roots.get(projectKey(host, cwd)) ?? null;
  }

  /**
   * The root of the folder: the kept one, else the answer of `ask`. Calls at the same time share one
   * question. After a failed question a work folder still gives its project; any other folder gives null.
   */
  of(host: HostId, cwd: string, ask: () => Promise<string>): Promise<string | null> {
    const key = projectKey(host, cwd);
    const kept = this.roots.get(key);
    if (kept !== undefined) return Promise.resolve(kept);
    const running = this.asked.get(key);
    if (running) return running;
    const question = this.question(key, cwd, ask).finally(() => this.asked.delete(key));
    this.asked.set(key, question);
    return question;
  }

  private async question(key: string, cwd: string, ask: () => Promise<string>): Promise<string | null> {
    try {
      const root = await ask();
      this.roots.set(key, root);
      return root;
    } catch {
      const project = projectFolderOf(cwd);
      return project === cwd ? null : project;
    }
  }
}

/**
 * The merged list of the replies of every host (`chat_list`, `worker_list`), each item with its
 * host, newest first by `time`. A host whose read failed (null) keeps its items of `previous`, so
 * a lost host does not blank the list.
 */
export function mergeLists<T extends object>(
  byHost: readonly (readonly [HostId, readonly T[] | null])[],
  previous: readonly (T & { host: HostId })[],
  time: (item: T) => number,
): (T & { host: HostId })[] {
  const merged: (T & { host: HostId })[] = [];
  for (const [host, list] of byHost) {
    if (list === null) merged.push(...previous.filter((item) => item.host === host));
    else merged.push(...list.map((item) => ({ ...item, host })));
  }
  return merged.sort((a, b) => time(b) - time(a));
}

/** A repeating read of a minimized, unused window comes after this time (ticket dispatch-was-still-lagging-even-after). */
export const IDLE_READ_MS = 30_000;
/** A window without a key or a click for this time counts as unused. */
export const UNUSED_AFTER_MS = 60_000;

/** What decides a repeating read: the window drives the host, it is not minimized, its last key or click (0: none), its last read of this kind. */
export interface ReadState {
  drives: boolean;
  visible: boolean;
  lastUse: number;
  lastRead: number | undefined;
}

/** Whether a repeating read goes out now. Only a minimized, unused window that does not drive waits. */
export function readDue(state: ReadState, now: number): boolean {
  if (state.drives || state.visible || state.lastRead === undefined) return true;
  return now - state.lastUse < UNUSED_AFTER_MS || now - state.lastRead >= IDLE_READ_MS;
}

/** The look of the one Nightmode switch: on when every host is on, off when every host is off, else mixed. */
export function nightSwitch(states: readonly boolean[]): "on" | "off" | "mixed" {
  if (states.length === 0) return "off";
  if (states.every(Boolean)) return "on";
  if (states.every((state) => !state)) return "off";
  return "mixed";
}
