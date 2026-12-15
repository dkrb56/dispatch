// The packed frames of a host (ticket the-connection-to-a-host-is-compressed): a window that says
// `deflate: true` in its hello gets each large text frame as a binary frame with the call id 0, then
// the raw deflate of the text. The unpack waits, so the frames of one socket go through one inbox
// and keep their order. No DOM, no Tauri: tests/packed.test.ts imports it in Node.

/** True for a packed frame: more than the 4 bytes of the call id, and the id is 0. */
export function isPacked(data: ArrayBuffer): boolean {
  return data.byteLength > 4 && new DataView(data).getUint32(0) === 0;
}

/** The text frame in a packed frame. */
export async function unpack(data: ArrayBuffer): Promise<string> {
  const stream = new Blob([data.slice(4)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new TextDecoder().decode(await new Response(stream).arrayBuffer());
}

/** A queue that runs each handler after the one before it ended, also when a handler waits. */
export function inbox(): (handler: () => void | Promise<void>) => void {
  let last: Promise<void> = Promise.resolve();
  return (handler) => {
    last = last.then(handler).catch((error) => console.error("host frame failed:", error));
  };
}
