// The paths that the viewer turns into links, and the text of the link of a rule finding (ticket
// open-files-from-windows). No DOM access, so Node can test it.

import type { Finding } from "./rulecheck";

/** The header keys of a report (the section "Background workers"). */
const HEADER_KEYS = ["state", "needs", "files", "plan"];

/**
 * The file extensions that make a bare name (no folder) a file. A name with a folder needs only an
 * extension of its own; a bare name like `info.plan` or `window.close` is code, not a file.
 */
const FILE_EXTENSIONS = new Set([
  "md", "markdown", "txt", "log", "json", "jsonl", "toml", "yaml", "yml", "xml", "ini", "cfg", "conf", "csv", "lock",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "css", "scss", "html", "htm", "svg",
  "rs", "py", "go", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "lua", "sql", "sh", "ps1", "psm1", "cmd", "bat",
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "pdf", "ipynb", "mp4", "webm",
]);

/** The extensions of a picture or a video that `find_picture` looks for (the list of `pictures.rs`). */
export const PICTURE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "mp4", "webm"]);

/** True when the path ends in an extension of `PICTURE_EXTENSIONS`, in any case. */
export function isPictureName(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && PICTURE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/**
 * The files of the `files:` line of a report: the header at its top (title lines and empty lines
 * first, then `key: value` lines up to the first empty line or unknown key, as `parse_report` reads
 * it). A key can be in bold, and the files can stand as list items on the lines after `files:`. A note
 * in parentheses goes, and so does the full stop at the end of the list; `none` and an item that is not
 * a path give nothing. A text without a `state` line has no header.
 */
export function reportFiles(text: string): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  let at = 0;
  while (at < lines.length && (lines[at] === "" || lines[at].startsWith("#"))) at += 1;
  let files = "";
  let state = false;
  // The `files` key had no value: the list items after it are the files.
  let fileList = false;
  for (; at < lines.length && lines[at] !== ""; at += 1) {
    if (fileList && /^[-*] /.test(lines[at])) {
      files += `${files === "" ? "" : ", "}${lines[at].slice(2).trim()}`;
      continue;
    }
    const colon = lines[at].indexOf(":");
    if (colon < 0) break;
    const bold = lines[at].slice(0, colon).trim();
    const key = bold.replace(/^\*+|\*+$/g, "").toLowerCase();
    if (!HEADER_KEYS.includes(key)) break;
    let value = lines[at].slice(colon + 1).trim();
    // The end of a bold key can stand before the value: `**files:** src/a.ts`.
    if (bold.startsWith("*") && !bold.endsWith("*")) value = value.replace(/^\*+/, "").trim();
    fileList = key === "files" && value === "";
    if (key === "state") state = true;
    if (key === "files") files = value;
  }
  if (!state) return [];
  return files
    .replace(/\([^)]*\)/g, "")
    .replace(/\.\s*$/, "")
    .split(",")
    .map((item) => item.trim().replace(/^`(.*)`$/, "$1"))
    .filter((item) => item !== "" && item.toLowerCase() !== "none")
    .map(linkPath)
    .filter((path): path is string => path !== null);
}

/**
 * The files of a report for the viewer (ticket dispatch-reads-the-facts-of-a-task-from): the list of
 * the host from the facts file of the report, also an empty one. Null (no valid facts file, or an
 * older host) gives the files that the text names.
 */
export function shownFiles(host: string[] | null, text: string): string[] {
  return host ?? reportFiles(text);
}

/**
 * The path of the text of a code span, or null when the text is not a path: a command, a flag, a
 * URL, a version, a word, a placeholder, a glob or a folder. A `:line` or `:line:column` at the end
 * goes; a drive letter stays.
 */
export function linkPath(code: string): string | null {
  let text = code.trim();
  if (text === "" || text.length > 260) return null;
  if (/\s/.test(text) || text.includes("://") || /[*?<>|"'`%$~{}]/.test(text) || text.startsWith("-")) return null;
  text = text.replace(/:\d+(?:[-:]\d+)?$/, "");
  if (/[\\/]$/.test(text)) return null;
  // A colon only after a drive letter.
  if (text.replace(/^[A-Za-z]:(?=[\\/])/, "").includes(":")) return null;
  const parts = text.split(/[\\/]/);
  const name = parts[parts.length - 1];
  if (parts.length > 1) {
    // A file with an extension, or a dot file such as `.gitignore`.
    return /^[^.]+(?:\.[^.]+)*\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(name) || /^\.[A-Za-z][\w.-]*$/.test(name) ? text : null;
  }
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  return FILE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()) ? text : null;
}

/**
 * The view of a file in the viewer (ticket i-need-a-html-to-be-rendered-instead-of): an `.html` or
 * `.htm` file of kind other or text shows as a page; every other kind stays.
 */
export function viewKind(kind: string, path: string): string {
  return (kind === "other" || kind === "text") && /\.html?$/i.test(path) ? "html" : kind;
}

/** The largest video that the viewer plays and whose first frame a card shows: the limit of `file_read`. */
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
/** The largest file of another kind that a card reads for its preview. */
export const MAX_THUMBNAIL_BYTES = 20 * 1024 * 1024;

/** The type of the blob of a video file, by its extension; empty for another file. */
export function videoType(path: string): string {
  const extension = /\.([^.\\/]+)$/.exec(path)?.[1].toLowerCase();
  return extension === "mp4" ? "video/mp4" : extension === "webm" ? "video/webm" : "";
}

/** True for a kind that the arrow keys of the viewer step through: pictures and videos. */
export function steps(kind: string): boolean {
  return kind === "image" || kind === "video";
}

/** The preview of a card: `too large` for a video over 50 MB, `none` for another file over 20 MB, else the kind. */
export function previewOf(kind: string, size: number): string {
  if (kind === "video") return size > MAX_VIDEO_BYTES ? "too large" : "video";
  return size > MAX_THUMBNAIL_BYTES ? "none" : kind;
}

/**
 * The folder that a relative path in a file counts from: the project for a file in its `.dispatch`
 * folder (a report, a plan, a brief), else the folder of the file.
 */
export function linkBase(path: string): string {
  const task = /^(.*?)[\\/]\.dispatch[\\/]/.exec(path);
  if (task) return task[1];
  const end = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return end < 0 ? "" : path.slice(0, end);
}

/**
 * The project and the ticket of the report of a task, `<root>/.dispatch/<id>.md`, or null for each
 * other file: a plan, a brief, an archived report, a file of a work folder.
 */
export function reportOf(path: string): { cwd: string; id: string } | null {
  const match = /^(.*?)[\\/]\.dispatch[\\/]([A-Za-z0-9_.-]+)\.md$/.exec(path);
  if (!match) return null;
  const [, cwd, id] = match;
  return cwd === linkBase(path) && cwd !== "" ? { cwd, id } : null;
}

/** The label and the tooltip of the link that opens the file of a finding. */
export function findingOpen(finding: Pick<Finding, "file" | "outside">): { label: string; title: string } {
  const label = finding.file.split(/[\\/]/).pop() || finding.file;
  const title = finding.outside
    ? `Open ${finding.file}. The file is outside this project. To change the rule yourself, click Open in editor at the top of the view (only for a file of this PC).`
    : `Open ${finding.file}`;
  return { label, title };
}
