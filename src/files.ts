// The gallery of thumbnails in the side panel, and the viewer for one file.

import { call, type HostId, LOCAL } from "./backend";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { isPictureName, linkBase, linkPath, previewOf, reportOf, shownFiles, steps, videoType, viewKind } from "./filelinks";
import { isBareName, missingPictureLine, type PictureSearchReply, searchPictures } from "./picturesearch";

/** A file as the backend gives it (`file_stat`, `pane_info`, `night_morning`). */
export interface FileInfo {
  path: string;
  kind: "image" | "video" | "markdown" | "text" | "other";
  /** Milliseconds since the Unix epoch. */
  modified: number;
  size: number;
}

/** A file and the host that has it (remote-multi-host). */
export interface FileEntry extends FileInfo {
  host: HostId;
}

/** The entries of the files of a backend reply, with their host. */
export function onHost(host: HostId, files: readonly FileInfo[]): FileEntry[] {
  return files.map((file) => ({ ...file, host }));
}

const SNIPPET_CHARS = 400;

/** A modal dialog, so it lies above the Setup pipeline window and the Rules popup (ticket open-files-from-windows). */
const viewerEl = document.querySelector<HTMLDialogElement>("#viewer")!;
const viewerPathEl = document.querySelector<HTMLElement>("#viewer-path")!;
const viewerNoteEl = document.querySelector<HTMLElement>("#viewer-note")!;
const viewerOpenEl = document.querySelector<HTMLButtonElement>("#viewer-open")!;
const viewerBodyEl = document.querySelector<HTMLElement>("#viewer-body")!;
const viewerCloseEl = document.querySelector<HTMLButtonElement>("#viewer-close")!;

/**
 * The thumbnails of each gallery. Each pane has a gallery.
 * The key of a thumbnail is the path and the modification time of the file.
 */
const galleries = new WeakMap<HTMLElement, Map<string, HTMLElement>>();
/** The files that each gallery shows now. A card reads them at its click, because cards are kept. */
const galleryEntries = new WeakMap<HTMLElement, FileEntry[]>();
/** Object URLs that the viewer made. */
let viewerUrls: string[] = [];
let viewerEntry: FileEntry | null = null;
/** The pictures of the gallery of the shown picture. The arrow keys step through them. */
let viewerList: FileEntry[] = [];
/** The zoom of the shown picture: 1 is fitted to the window. */
let viewerZoom = 1;
/** The fitted size of the shown picture, taken before its first zoom step. */
let viewerFit: { width: number; height: number } | null = null;
const MAX_VIEWER_ZOOM = 8;
let onViewerClose = (): void => {};

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function folderOf(path: string): string {
  return path.replace(/[\\/][^\\/]*$/, "");
}

export async function statFile(host: HostId, base: string | null, path: string): Promise<FileEntry | null> {
  const file = await call<FileInfo | null>(host, "file_stat", { base, path });
  return file ? { ...file, host } : null;
}

function readFile(host: HostId, path: string): Promise<ArrayBuffer> {
  return call<ArrayBuffer>(host, "file_read", { path });
}

/** Reads an image file of a host and gives an address for an `img` element. */
export async function imageFileUrl(host: HostId, path: string): Promise<string> {
  const bytes = await readFile(host, path);
  return imageUrl({ path } as FileEntry, bytes);
}

function imageUrl(entry: FileEntry, bytes: ArrayBuffer): string {
  // The webview finds the type of a bitmap from its bytes. SVG needs the type.
  const type = /\.svg$/i.test(entry.path) ? "image/svg+xml" : "";
  return URL.createObjectURL(new Blob([bytes], { type }));
}

/** The blob address of the bytes of a video file, with its type: a blob without a type can fail in a `video`. */
function videoUrl(path: string, bytes: ArrayBuffer): string {
  return URL.createObjectURL(new Blob([bytes], { type: videoType(path) }));
}

/**
 * The first frame of a video as an `img`. The frame is drawn at `loadeddata`, with no seek: a WebM
 * file of MediaRecorder has no duration, and a seek in it can hang. The video address is revoked.
 */
function videoFrame(path: string, bytes: ArrayBuffer): Promise<HTMLImageElement> {
  const url = videoUrl(path, bytes);
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  const frame = new Promise<Blob>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("no frame")), 15000);
    video.addEventListener(
      "loadeddata",
      () => {
        window.clearTimeout(timer);
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const context = canvas.getContext("2d");
        if (!context || canvas.width === 0 || canvas.height === 0) return reject(new Error("no frame"));
        context.drawImage(video, 0, 0);
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("no frame"))), "image/png");
      },
      { once: true },
    );
    video.addEventListener("error", () => reject(new Error("not a video")), { once: true });
    video.src = url;
  });
  return frame
    .then((blob) => {
      const image = new Image();
      image.src = URL.createObjectURL(blob);
      return image;
    })
    .finally(() => {
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(url);
    });
}

async function fillPreview(preview: HTMLElement, entry: FileEntry): Promise<void> {
  const shown = previewOf(entry.kind, entry.size);
  if (shown === "too large") {
    // A video over the limit of the viewer: no bytes are read.
    preview.textContent = "Too large to show";
    preview.classList.add("too-large");
    return;
  }
  try {
    if (shown === "none") throw new Error("too large");
    const bytes = await readFile(entry.host, entry.path);
    if (entry.kind === "image") {
      const image = new Image();
      image.src = imageUrl(entry, bytes);
      preview.append(image);
    } else if (entry.kind === "video") {
      preview.append(await videoFrame(entry.path, bytes));
    } else {
      const start = new TextDecoder().decode(bytes.slice(0, 4 * SNIPPET_CHARS));
      preview.textContent = start.slice(0, SNIPPET_CHARS);
    }
  } catch {
    preview.textContent = "No preview";
  }
}

function makeCard(
  entry: FileEntry,
  container: HTMLElement,
  open: (entry: FileEntry, list: FileEntry[]) => void,
): HTMLElement {
  const card = document.createElement("button");
  card.className = `card ${entry.kind}`;
  card.title = entry.path;
  const preview = document.createElement("div");
  preview.className = "preview";
  const name = document.createElement("span");
  name.textContent = fileName(entry.path);
  card.append(preview, name);
  card.addEventListener("click", () => open(entry, galleryEntries.get(container) ?? [entry]));
  void fillPreview(preview, entry);
  return card;
}

/** Shows one thumbnail for each file. It makes a thumbnail only for a new file version. */
export function showGallery(
  container: HTMLElement,
  entries: FileEntry[],
  open: (entry: FileEntry, list: FileEntry[]) => void,
): void {
  const cards = galleries.get(container) ?? new Map<string, HTMLElement>();
  galleries.set(container, cards);
  galleryEntries.set(container, entries);
  const shown = new Set<string>();
  const nodes = entries.map((entry) => {
    const key = `${entry.path}|${entry.modified}`;
    shown.add(key);
    let card = cards.get(key);
    if (!card) {
      card = makeCard(entry, container, open);
      cards.set(key, card);
    }
    return card;
  });
  for (const [key, card] of cards) {
    if (shown.has(key)) continue;
    const image = card.querySelector("img");
    if (image) URL.revokeObjectURL(image.src);
    cards.delete(key);
  }
  container.replaceChildren(...nodes);
}

export function closeViewer(): void {
  if (viewerEl.open) viewerEl.close();
}

/** Runs on the `close` event of the dialog: Esc, the close button and a click on the dark area. */
function viewerClosed(): void {
  viewerBodyEl.replaceChildren();
  for (const url of viewerUrls) URL.revokeObjectURL(url);
  viewerUrls = [];
  viewerEntry = null;
  viewerList = [];
  resetZoom();
  onViewerClose();
}

/** Marks each code span of a Markdown file whose whole text is a path as a link. */
function markPaths(content: HTMLElement): void {
  for (const code of content.querySelectorAll("code")) {
    if (code.closest("pre")) continue;
    const path = linkPath(code.textContent ?? "");
    if (!path) continue;
    code.classList.add("path");
    code.dataset.path = path;
    code.title = `Open ${path}`;
  }
}

/** The row of the files of a report, above its text. Null without such files. */
async function filesRow(host: HostId, path: string, text: string): Promise<HTMLElement | null> {
  // An older host has no call `report_files`: then the text of the report gives the files.
  const listed = await call<string[] | null>(host, "report_files", { path }).catch(() => null);
  const files = shownFiles(listed, text);
  if (files.length === 0) return null;
  const row = document.createElement("div");
  row.className = "viewer-files";
  const label = document.createElement("span");
  label.textContent = "Files:";
  row.append(label);
  for (const file of files) {
    const link = document.createElement("button");
    link.className = "path";
    link.dataset.path = file;
    link.title = `Open ${file}`;
    link.textContent = file;
    row.append(link);
  }
  return row;
}

/** Sets the zoom of the shown picture back to fitted. */
function resetZoom(): void {
  viewerZoom = 1;
  viewerFit = null;
}

/** The web addresses in a plain text, for the links of a text view. */
const TEXT_URL = /https?:\/\/[^\s<>"')\]]+/g;

/** A `pre` with the text; each web address in it is a link (ticket actions-a-step-that-opens-a-viewer). */
function linkedText(text: string): HTMLElement {
  const pre = document.createElement("pre");
  let at = 0;
  for (const match of text.matchAll(TEXT_URL)) {
    const start = match.index ?? 0;
    if (start > at) pre.append(text.slice(at, start));
    const link = document.createElement("a");
    link.href = match[0];
    link.textContent = match[0];
    pre.append(link);
    at = start + match[0].length;
  }
  if (at < text.length) pre.append(text.slice(at));
  return pre;
}

/**
 * An HTML page without its scripts and forms (user decision 1): the sanitizer keeps the look (its
 * `style` tags too, with `FORCE_BODY`), and a shadow root keeps the styles of the page inside and
 * the styles of Dispatch outside. A page of a web address has `base`: its relative pictures and
 * links then point to its site (ticket a-web-address-as-the-source-of-a-show, user decision 3).
 */
function htmlView(text: string, base: string): HTMLElement {
  const host = document.createElement("div");
  host.className = "viewer-html";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = DOMPurify.sanitize(text, { FORCE_BODY: true, FORBID_TAGS: ["form"] });
  if (/^https?:\/\//i.test(base)) {
    for (const [selector, attribute] of [["a[href]", "href"], ["img[src]", "src"]]) {
      for (const element of root.querySelectorAll(selector)) {
        const value = element.getAttribute(attribute) ?? "";
        try {
          element.setAttribute(attribute, new URL(value, base).href);
        } catch {
          // A value that does not parse stays as it is.
        }
      }
    }
  }
  return host;
}

/**
 * The content of the viewer for the bytes of a file: an image, a Markdown file, an HTML page or a
 * text. `base` is the web address of a loaded page, else empty.
 */
async function renderContent(kind: string, path: string, bytes: ArrayBuffer, base = ""): Promise<HTMLElement> {
  if (kind === "image") {
    const image = new Image();
    image.src = imageUrl({ path } as FileEntry, bytes);
    viewerUrls.push(image.src);
    return image;
  }
  if (kind === "video") {
    const video = document.createElement("video");
    video.controls = true;
    video.src = videoUrl(path, bytes);
    viewerUrls.push(video.src);
    return video;
  }
  const text = new TextDecoder().decode(bytes);
  if (text.includes("\0")) throw new Error("this is not a text file");
  if (kind === "markdown") {
    const content = document.createElement("div");
    content.className = "markdown";
    // The file is not trusted. The sanitizer removes scripts and event handlers.
    content.innerHTML = DOMPurify.sanitize(await marked.parse(text));
    markPaths(content);
    // The host of the shown file; when the user opened another file meanwhile, this content is dropped.
    const files = await filesRow(viewerEntry?.host ?? LOCAL, path, text);
    if (files) content.prepend(files);
    return content;
  }
  if (kind === "html") return htmlView(text, base);
  return linkedText(text);
}

/** Opens the viewer empty for an entry, with its title, and gives the focus to its close button. */
function startViewer(entry: FileEntry, title: string, openable: boolean): void {
  viewerEntry = entry;
  resetZoom();
  viewerPathEl.textContent = title;
  viewerNoteEl.textContent = "";
  // The program of the system opens only a file of this PC (user decision 2).
  viewerOpenEl.hidden = !openable;
  viewerBodyEl.replaceChildren();
  if (!viewerEl.open) viewerEl.showModal();
  // The keys must not go to the terminal while the viewer is open.
  viewerCloseEl.focus();
}

/**
 * Shows an image, a Markdown file or a text file on top of the terminals and of the open windows.
 * `list` is the gallery of the file: the arrow keys then step through its pictures.
 */
export async function openViewer(entry: FileEntry, list: FileEntry[] = []): Promise<void> {
  viewerList = list.filter((item) => steps(item.kind));
  startViewer(entry, entry.path, entry.host === LOCAL);

  let content: HTMLElement;
  if (previewOf(entry.kind, entry.size) === "too large") {
    // `file_read` refuses a file over 50 MB; the program of the system plays it.
    content = document.createElement("p");
    content.textContent = "Too large to show. Open in editor plays it on this PC.";
  } else {
    try {
      const bytes = await readFile(entry.host, entry.path);
      content = await renderContent(viewKind(entry.kind, entry.path), entry.path, bytes);
    } catch (error) {
      content = document.createElement("p");
      content.textContent = `Could not show the file: ${error}`;
    }
  }
  // The user can open a second file before the first one is ready.
  if (viewerEntry !== entry) return;
  viewerBodyEl.replaceChildren(content);
  // A video plays at once (ticket show-videos-beside-the-pictures). The click can be spent after the read; the controls stay then.
  if (content instanceof HTMLVideoElement) content.play().catch(() => {});
}

/** What a show step of an action gives the viewer (`RunStep` of src/actions.ts). */
export interface ShownStep {
  /** `text`, `markdown`, `image`, `html` or `folder`. */
  view: string;
  /** The absolute path of the file or folder on the host, or of the copy of a web address; empty for the output of a command step. */
  target: string;
  /** The source of the step: a path, `{output}` or a web address. */
  text: string;
  /** The folder listing, or the output of the command step before. */
  output: string;
}

/** The list of a folder of a show step: one button per entry; a file opens in the viewer. */
function folderView(host: HostId, folder: string, listing: string): HTMLElement {
  const content = document.createElement("div");
  content.className = "viewer-folder";
  for (const line of listing.split("\n").filter(Boolean)) {
    if (line.startsWith("… and ")) {
      const rest = document.createElement("span");
      rest.textContent = line;
      content.append(rest);
      continue;
    }
    const isFolder = line.endsWith("/");
    const name = line.replace(/\/$/, "");
    const button = document.createElement("button");
    button.textContent = line;
    button.title = isFolder ? `${name}: a folder` : `Open ${name}`;
    if (isFolder) button.classList.add("folder");
    else
      button.addEventListener("click", () => {
        statFile(host, folder, name).then(
          (entry) => {
            if (entry) void openViewer(entry);
            else viewerNoteEl.textContent = `Not found: ${name}`;
          },
          (error) => (viewerNoteEl.textContent = `Could not look for ${name}: ${error}`),
        );
      });
    content.append(button);
  }
  return content;
}

/**
 * Shows the result of a show step of an action (ticket actions-a-step-that-opens-a-viewer): a file
 * of the host by its view, a folder as a list, the output of the command step before it, or the
 * copy of a web address that the host loaded.
 */
export async function openShown(host: HostId, step: ShownStep, title: string): Promise<void> {
  const kind = step.view === "image" || step.view === "markdown" ? step.view : "other";
  const entry: FileEntry = { path: step.target || title, kind, modified: 0, size: 0, host };
  const web = /^https?:\/\//i.test(step.text.trim()) ? step.text.trim() : "";
  viewerList = [];
  startViewer(entry, title, host === LOCAL && step.target !== "" && step.view !== "folder" && !web);

  let content: HTMLElement;
  try {
    if (step.view === "folder") content = folderView(host, step.target, step.output);
    else if (!step.target) content = linkedText(step.output);
    else content = await renderContent(step.view, step.target, await readFile(host, step.target), web);
  } catch (error) {
    content = document.createElement("p");
    content.textContent = `Could not show the file: ${error}`;
  }
  if (viewerEntry === entry) viewerBodyEl.replaceChildren(content);
}

/** Shows the previous (-1) or the next (1) picture of the gallery. At the first and the last picture it stays. */
function stepViewer(direction: -1 | 1): void {
  const entry = viewerEntry;
  if (!entry) return;
  const at = viewerList.findIndex((item) => item.path === entry.path);
  if (at < 0) return;
  const next = viewerList[at + direction];
  if (next) void openViewer(next, viewerList);
}

/** The wheel zooms the shown picture in and out, toward the mouse pointer. */
function zoomViewer(event: WheelEvent): void {
  const image = viewerBodyEl.firstElementChild;
  if (!(image instanceof HTMLImageElement)) return;
  event.preventDefault();
  if (!viewerFit) {
    const rect = image.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    viewerFit = { width: rect.width, height: rect.height };
  }
  const zoom = Math.min(MAX_VIEWER_ZOOM, Math.max(1, viewerZoom * 1.1 ** (-event.deltaY / 100)));
  if (zoom === viewerZoom) return;
  // The share of the picture under the pointer stays under it; the padding and the centring margin
  // of the body move the picture too, so the new place of the picture is measured.
  const before = image.getBoundingClientRect();
  const shareX = (event.clientX - before.left) / before.width;
  const shareY = (event.clientY - before.top) / before.height;
  viewerZoom = zoom;
  if (zoom === 1) {
    image.classList.remove("zoomed");
    image.style.width = "";
    image.style.height = "";
    viewerFit = null;
    return;
  }
  image.classList.add("zoomed");
  image.style.width = `${viewerFit.width * zoom}px`;
  image.style.height = `${viewerFit.height * zoom}px`;
  const after = image.getBoundingClientRect();
  viewerBodyEl.scrollLeft += after.left + shareX * after.width - event.clientX;
  viewerBodyEl.scrollTop += after.top + shareY * after.height - event.clientY;
}

/** A link in a Markdown file must not replace the page of the app. */
async function followViewerLink(href: string): Promise<void> {
  if (/^https?:/i.test(href)) {
    await openUrl(href);
    return;
  }
  if (!viewerEntry || href.startsWith("#")) return;
  const path = decodeURIComponent(href.replace(/[?#].*$/, "")).replace(/^file:\/\/\/?/i, "");
  const target = await statFile(viewerEntry.host, folderOf(viewerEntry.path), path);
  if (target) await openViewer(target);
}

/** The count of searches that a click on a picture name started: a newer one ends the search before it. */
let linkSearches = 0;

/**
 * Looks for a picture name without a folder in the whole project while the viewer shows the report
 * `entry` (ticket why-is-image-not-found-starminer-project). The note says that Dispatch looks; a
 * found picture opens, else the link gets its mark with the reason.
 */
async function searchLinkPicture(link: HTMLElement, entry: FileEntry, report: { cwd: string; id: string }, name: string): Promise<void> {
  const own = ++linkSearches;
  const search = crypto.randomUUID();
  let opened = false;
  viewerNoteEl.textContent = missingPictureLine(name, "looking");
  await searchPictures<FileInfo>({
    ask: (stop) => call<PictureSearchReply<FileInfo>>(entry.host, "picture_search", { cwd: report.cwd, id: report.id, search, names: [name], details: false, stop }),
    isOpen: () => viewerEntry === entry && own === linkSearches && !opened,
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onChange: (reply, state) => {
      const found = reply?.found[0];
      if (found) {
        opened = true;
        void openViewer({ ...found.file, host: entry.host });
        return;
      }
      if (state === "looking") return;
      viewerNoteEl.textContent = "";
      link.classList.add("missing");
      link.title = reply && reply.unavailable.length > 0 ? `LFS picture not available: ${name}` : missingPictureLine(name, state);
    },
  });
}

/**
 * Opens the file of a path link (a code span or the files row). A relative path counts from the
 * project for a task file. A path that is not there marks the link, and the view stays.
 */
async function followPathLink(link: HTMLElement): Promise<void> {
  const entry = viewerEntry;
  const path = link.dataset.path;
  if (!entry || !path) return;
  let target: FileEntry | null = null;
  try {
    target = await statFile(entry.host, linkBase(entry.path), path);
  } catch (error) {
    viewerNoteEl.textContent = `Could not look for ${path}: ${error}`;
    return;
  }
  if (target) {
    await openViewer(target);
    return;
  }
  // A picture name of a report: the places of the task, as the Pictures window looks (ticket
  // a-picture-name-in-a-report-opens-its).
  const report = reportOf(entry.path);
  if (report && isPictureName(path)) {
    let reply: { found: { file: FileInfo }[]; missing: string[]; unavailable: string[] };
    try {
      reply = await call(entry.host, "find_picture", { cwd: report.cwd, id: report.id, name: path });
    } catch (error) {
      if (viewerEntry === entry) viewerNoteEl.textContent = `Could not look for ${path}: ${error}`;
      return;
    }
    if (viewerEntry !== entry) return;
    const found = reply.found[0];
    if (found) {
      await openViewer({ ...found.file, host: entry.host });
      return;
    }
    if (reply.unavailable.length > 0) {
      link.classList.add("missing");
      link.title = `LFS picture not available: ${path}`;
      return;
    }
    // The host gives the name back without a leading `./`.
    const name = reply.missing[0] ?? path;
    if (isBareName(name)) {
      await searchLinkPicture(link, entry, report, name);
      return;
    }
  }
  link.classList.add("missing");
  link.title = `Not found: ${path}`;
}

/** Opens the shown file in the program of this PC for its type. */
async function openInEditor(): Promise<void> {
  const entry = viewerEntry;
  if (!entry || entry.host !== LOCAL) return;
  viewerNoteEl.textContent = "";
  try {
    await openPath(entry.path);
  } catch (error) {
    if (viewerEntry === entry) viewerNoteEl.textContent = `Could not open the file: ${error}`;
  }
}

/** `onClose` runs after the viewer closes. */
export function initViewer(onClose: () => void): void {
  onViewerClose = onClose;
  viewerEl.addEventListener("close", viewerClosed);
  viewerCloseEl.addEventListener("click", closeViewer);
  viewerOpenEl.addEventListener("click", () => void openInEditor());
  // A click on the dark area around the content closes the viewer.
  viewerBodyEl.addEventListener("click", (event) => {
    if (event.target === viewerBodyEl) closeViewer();
    // A shadow root (an HTML page) gives its host as `event.target`; the path has the real element.
    const first = event.composedPath()[0];
    const clicked = (first instanceof Element ? first : event.target) as HTMLElement;
    const pathLink = clicked.closest<HTMLElement>("[data-path]");
    if (pathLink) {
      event.preventDefault();
      void followPathLink(pathLink);
      return;
    }
    const link = clicked.closest("a");
    if (!link) return;
    event.preventDefault();
    void followViewerLink(link.getAttribute("href") ?? "");
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (!viewerEl.open) return;
      // The arrow keys step through the pictures and videos of the gallery of the shown one (ticket show-videos-beside-the-pictures).
      const arrow = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
      const plain = !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey;
      if (arrow !== 0 && plain && viewerEntry && steps(viewerEntry.kind) && viewerList.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        stepViewer(arrow);
        return;
      }
      // Esc closes only the viewer, also above another window, and reaches no other handler.
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeViewer();
    },
    true,
  );
  viewerBodyEl.addEventListener("wheel", zoomViewer, { passive: false });
}
