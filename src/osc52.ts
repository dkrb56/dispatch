// OSC 52 of a terminal program (ticket text-in-a-terminal-can-be-copied-on-a): a program such as
// Claude Code in its fullscreen view makes its own selection and sends the text as
// ESC ] 52 ; <targets> ; <base64> BEL. The window puts that text on the clipboard of its own computer.
// A read request (`?` instead of the text) gets no answer, so a program cannot read the clipboard.
// No page imports: the Node tests load this module.
import type { IDisposable, Terminal } from "@xterm/xterm";

/** The text of an OSC 52 write (the data after `52;`), or null for a read request, a clear or bad data. */
export function osc52Text(data: string): string | null {
  const split = data.indexOf(";");
  if (split < 0) return null;
  const payload = data.slice(split + 1);
  if (!payload || payload === "?" || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  try {
    const binary = atob(payload);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Registers the OSC 52 handler on `term`. `allowed` says whether this window may write the clipboard
 * now; `write` writes it. The handler always takes the sequence, so xterm sends no answer for it.
 */
export function registerOsc52(
  term: Pick<Terminal, "parser">,
  allowed: () => boolean,
  write: (text: string) => void,
): IDisposable {
  return term.parser.registerOscHandler(52, (data) => {
    const text = osc52Text(data);
    if (text !== null && allowed()) write(text);
    return true;
  });
}
