//! The frames between a window and the host (docs/remote-client.md, "The transport").
//!
//! A text frame is a JSON object with a field `type`:
//! - `hello` from the window: `protocol`, `app`, `window`, `key`. The host answers `hello` with
//!   `protocol`, `app`, `terminals` (the terminals of this window that still run) and `name` (the
//!   name of the computer, empty when it is not known; the phone page shows it next to a project)
//!   and `push: true` (the host sends `task-push` to a window that calls `task_watch`).
//! - `call` from the window: `id`, `command`, `args` (the object that the page gives to `invoke`).
//! - `reply` from the host: `id`, then `value` or `error`.
//! - `event` from the host: `event`, `payload` (`pty-output`, `pty-exit` and `task-push`, as in the
//!   app; `task-push` goes to the windows that watch its project, see `core/push.rs`).
//! - `refused` from the host: `text`, just before it closes the connection.
//!
//! A binary frame is the call id as 4 bytes big-endian, then the body: the image of an
//! `image_save` call (window to host, after its text call), or the bytes of a `file_read` reply.
//! A packed frame (host to window) is a binary frame with the call id 0, then the raw deflate of a
//! text frame: only to a window whose hello said `deflate: true` (ticket the-connection-to-a-host-is-compressed).

use serde::Deserialize;
use serde_json::{json, Map, Value};

/// The version of these frames. A window with another version gets a clear text and no service.
pub const PROTOCOL: u32 = 1;

pub const BEFORE_HELLO: &str = "hello first: the host takes no call before a hello with the key";
pub const WRONG_KEY: &str = "the key is wrong";
pub const REPLACED: &str = "another connection took this window id";

/// A text frame from a window.
#[derive(Deserialize, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Incoming {
    Hello {
        protocol: u32,
        #[serde(default)]
        app: String,
        window: String,
        key: String,
        /// The window unpacks packed frames (`pack`).
        #[serde(default)]
        deflate: bool,
    },
    Call {
        id: u32,
        command: String,
        #[serde(default)]
        args: Option<Map<String, Value>>,
    },
}

pub fn parse(text: &str) -> Result<Incoming, String> {
    serde_json::from_str(text).map_err(|e| format!("bad frame: {e}"))
}

/// The text of a protocol that is not this one.
pub fn other_protocol(protocol: u32) -> String {
    format!("protocol {protocol} is not protocol {PROTOCOL} of this host")
}

/// A window id: 1 to 64 letters, digits and `-`.
pub fn valid_window(window: &str) -> bool {
    (1..=64).contains(&window.len()) && window.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

pub fn hello(app: &str, terminals: &[String], name: &str) -> String {
    json!({ "type": "hello", "protocol": PROTOCOL, "app": app, "terminals": terminals, "name": name, "push": true }).to_string()
}

pub fn reply_value(id: u32, value: Value) -> String {
    json!({ "type": "reply", "id": id, "value": value }).to_string()
}

/// The frame of `reply_value` for a value that is already JSON text (ticket
/// the-host-stays-under-2-percent-of-one): the same keys in the same order, with no JSON tree.
pub fn reply_text(id: u32, value_text: &str) -> String {
    let mut frame = String::with_capacity(value_text.len() + 40);
    frame.push_str(r#"{"type":"reply","id":"#);
    frame.push_str(&id.to_string());
    frame.push_str(r#","value":"#);
    frame.push_str(value_text);
    frame.push('}');
    frame
}

pub fn reply_error(id: u32, error: &str) -> String {
    json!({ "type": "reply", "id": id, "error": error }).to_string()
}

pub fn event(event: &str, payload: &Value) -> String {
    json!({ "type": "event", "event": event, "payload": payload }).to_string()
}

pub fn refused(text: &str) -> String {
    json!({ "type": "refused", "text": text }).to_string()
}

/// A binary frame: the call id, then the body.
pub fn binary(id: u32, body: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(4 + body.len());
    frame.extend_from_slice(&id.to_be_bytes());
    frame.extend_from_slice(body);
    frame
}

/// The call id of a packed frame; the window never gives a call this id.
pub const PACKED_ID: u32 = 0;
/// A shorter text frame stays text: its packed frame is hardly smaller.
pub const PACK_MIN: usize = 256;

/// The packed frame of a text frame: the id `PACKED_ID`, then the raw deflate of the text. `None` when
/// the text is shorter than `PACK_MIN` or its packed frame is not smaller; then the text goes as it is.
pub fn pack(text: &str, compress: &mut flate2::Compress) -> Option<Vec<u8>> {
    use flate2::{FlushCompress, Status};
    let input = text.as_bytes();
    if input.len() < PACK_MIN {
        return None;
    }
    compress.reset();
    let mut frame = Vec::with_capacity(4 + input.len() / 2 + 64);
    frame.extend_from_slice(&PACKED_ID.to_be_bytes());
    loop {
        // `compress_vec` writes only into the spare capacity of the frame.
        let done = compress.total_in() as usize;
        match compress.compress_vec(&input[done..], &mut frame, FlushCompress::Finish).ok()? {
            Status::StreamEnd => break,
            Status::Ok | Status::BufError => {
                if frame.len() >= input.len() {
                    return None;
                }
                frame.reserve(input.len() / 2 + 64);
            }
        }
    }
    (frame.len() < input.len()).then_some(frame)
}

/// The call id and the body of a binary frame.
pub fn split_binary(frame: &[u8]) -> Result<(u32, &[u8]), String> {
    if frame.len() < 4 {
        return Err("a binary frame needs the call id in its first 4 bytes".into());
    }
    let (head, body) = frame.split_at(4);
    Ok((u32::from_be_bytes([head[0], head[1], head[2], head[3]]), body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_frame_parses() {
        let call = parse(r#"{"type":"call","id":7,"command":"pty_write","args":{"id":"t-1","data":"x"}}"#).unwrap();
        let Incoming::Call { id, command, args } = call else { panic!("not a call") };
        assert_eq!((id, command.as_str()), (7, "pty_write"));
        assert_eq!(args.unwrap()["data"], "x");
        // A call without arguments, as `invoke("chat_list")` sends it.
        let call = parse(r#"{"type":"call","id":8,"command":"chat_list"}"#).unwrap();
        assert_eq!(call, Incoming::Call { id: 8, command: "chat_list".into(), args: None });
        let hello = parse(r#"{"type":"hello","protocol":1,"app":"0.1.52","window":"w-1","key":"k"}"#).unwrap();
        assert!(matches!(hello, Incoming::Hello { protocol: 1, .. }));
    }

    #[test]
    fn a_bad_frame_gives_the_error_text() {
        assert!(parse("{ broken").unwrap_err().starts_with("bad frame: "));
        assert!(parse(r#"{"type":"other"}"#).is_err());
        assert!(parse(r#"{"type":"call","command":"chat_list"}"#).unwrap_err().contains("id"));
    }

    #[test]
    fn the_binary_header_round_trips() {
        let frame = binary(0x0102_0304, b"bytes");
        assert_eq!(&frame[..4], &[1, 2, 3, 4]);
        assert_eq!(split_binary(&frame).unwrap(), (0x0102_0304, &b"bytes"[..]));
        assert_eq!(split_binary(&binary(9, b"")).unwrap(), (9, &b""[..]));
        assert!(split_binary(&[1, 2]).is_err());
    }

    #[test]
    fn the_hello_reply_names_the_computer() {
        let hello: Value = serde_json::from_str(&super::hello("0.1.52", &["t-1".to_string()], "ComputerB")).unwrap();
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["app"], "0.1.52");
        assert_eq!(hello["terminals"], json!(["t-1"]));
        assert_eq!(hello["name"], "ComputerB");
        let unknown: Value = serde_json::from_str(&super::hello("0.1.52", &[], "")).unwrap();
        assert_eq!(unknown["name"], "", "no name: the phone shows the address");
    }

    /// Ticket the-host-stays-under-2-percent-of-one: the frame of a value that is already JSON text
    /// equals the frame of `reply_value`, byte for byte.
    #[test]
    fn reply_text_is_the_frame_of_reply_value() {
        let samples = [
            json!({ "name": "Žluťoučký kůň 🐎", "tab": "a\tb\n\"c\"\\d\u{1}", "slash": "</script>" }),
            json!({ "int": 7, "negative": -12, "big": u64::MAX, "float": 1.5, "small": 0.000_001, "none": null, "yes": true }),
            json!({}),
            json!([]),
            json!({ "tasks": [{ "id": "t-1", "files": [[1, 2], [], [{ "a": { "b": [] } }]] }, { "id": "t-2" }], "z": 1, "a": 2 }),
            json!("text"),
            json!(42),
        ];
        for (id, value) in samples.into_iter().enumerate() {
            let id = id as u32 * 1000 + 7;
            let text = serde_json::to_string(&value).unwrap();
            assert_eq!(reply_text(id, &text), reply_value(id, value));
        }
        assert_eq!(reply_text(u32::MAX, "{}"), reply_value(u32::MAX, json!({})));
    }

    /// Raw inflate of the body of a packed frame, as the window does it.
    fn unpack(frame: &[u8]) -> String {
        let (id, body) = split_binary(frame).unwrap();
        assert_eq!(id, PACKED_ID);
        let mut text = Vec::with_capacity(body.len() * 20 + 64);
        let mut inflate = flate2::Decompress::new(false);
        loop {
            let done = inflate.total_in() as usize;
            let status = inflate.decompress_vec(&body[done..], &mut text, flate2::FlushDecompress::None).unwrap();
            if status == flate2::Status::StreamEnd {
                break;
            }
            text.reserve(text.capacity());
        }
        String::from_utf8(text).unwrap()
    }

    #[test]
    fn pack_round_trips() {
        let mut compress = flate2::Compress::new(flate2::Compression::fast(), false);
        let screen = "\u{1b}[2J\u{1b}[1;1H\u{1b}[38;5;214mŽluťoučký kůň\u{1b}[0m ".repeat(400);
        let frame = event("pty-output", &json!({ "id": "t-1", "data": screen }));
        let packed = pack(&frame, &mut compress).expect("a long repeating frame packs");
        assert_eq!(&packed[..4], &[0, 0, 0, 0]);
        assert!(packed.len() * 10 < frame.len(), "packed {} of {}", packed.len(), frame.len());
        assert_eq!(unpack(&packed), frame);
        // The same compressor packs the next frame on its own.
        let next = reply_text(3, &serde_json::to_string(&vec!["task"; 200]).unwrap());
        assert_eq!(unpack(&pack(&next, &mut compress).unwrap()), next);
        // Letters with no order pack to more than half: the frame grows while it packs.
        let mut seed: u32 = 777;
        let letters: String = (0..4000)
            .map(|_| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                char::from(b'a' + ((seed >> 16) % 26) as u8)
            })
            .collect();
        let packed = pack(&letters, &mut compress).expect("26 letters pack smaller");
        assert!(packed.len() > letters.len() / 2 + 64, "packed {} of {}", packed.len(), letters.len());
        assert_eq!(unpack(&packed), letters);
    }

    #[test]
    fn pack_leaves_a_short_frame() {
        let mut compress = flate2::Compress::new(flate2::Compression::fast(), false);
        assert_eq!(pack(&"a".repeat(PACK_MIN - 1), &mut compress), None);
        assert!(pack(&"a".repeat(PACK_MIN), &mut compress).is_some());
    }

    #[test]
    fn pack_leaves_a_frame_that_does_not_get_smaller() {
        let mut compress = flate2::Compress::new(flate2::Compression::fast(), false);
        // Bytes 0 to 127 with no order: deflate gives no shorter frame.
        let mut seed: u32 = 12345;
        let text: String = (0..PACK_MIN)
            .map(|_| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
                char::from(((seed >> 16) % 128) as u8)
            })
            .collect();
        assert_eq!(pack(&text, &mut compress), None);
    }

    #[test]
    fn a_hello_asks_for_packed_frames() {
        let hello = parse(r#"{"type":"hello","protocol":1,"app":"0.2.18","window":"w-1","key":"k","deflate":true}"#).unwrap();
        assert!(matches!(hello, Incoming::Hello { deflate: true, .. }));
        let old = parse(r#"{"type":"hello","protocol":1,"app":"0.2.18","window":"w-1","key":"k"}"#).unwrap();
        assert!(matches!(old, Incoming::Hello { deflate: false, .. }));
    }

    #[test]
    fn a_window_id() {
        assert!(valid_window("w-proof"));
        assert!(!valid_window(""));
        assert!(!valid_window("a b"));
        assert!(!valid_window(&"a".repeat(65)));
    }
}
