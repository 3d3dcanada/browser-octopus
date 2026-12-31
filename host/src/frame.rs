//! Native messaging framing: a 32-bit length in the machine's byte order, then UTF-8 JSON.

use serde_json::Value;
use std::io::{self, Read, Write};

/// Chrome refuses a single message from the host above 1 MB.
pub const MAX_TO_BROWSER: usize = 1024 * 1024;

pub fn read(r: &mut impl Read) -> io::Result<Option<Value>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let n = u32::from_ne_bytes(len) as usize;
    // The browser may send up to 64 MiB (screenshots); refuse anything past that as corrupt.
    if n > 64 * 1024 * 1024 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("frame of {n} bytes is too large"),
        ));
    }
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf)?;
    serde_json::from_slice(&buf)
        .map(Some)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub fn write(w: &mut impl Write, v: &Value) -> io::Result<()> {
    let mut bytes = serde_json::to_vec(v)?;
    if bytes.len() > MAX_TO_BROWSER - 64 {
        bytes = serde_json::to_vec(&shrink(v))?;
    }
    w.write_all(&(bytes.len() as u32).to_ne_bytes())?;
    w.write_all(&bytes)?;
    w.flush()
}

/// Replaces an oversized message with a small one that keeps its routing fields and says what happened.
fn shrink(v: &Value) -> Value {
    let mut out = serde_json::json!({ "truncated": true });
    for k in ["type", "id", "run_id"] {
        if let Some(x) = v.get(k) {
            out[k] = x.clone();
        }
    }
    let note = "This message was over the browser's 1 MB limit and was cut.";
    match v.get("type").and_then(|t| t.as_str()) {
        Some("mcp_call_result") => {
            out["result"] = serde_json::json!({ "content": [{ "type": "text", "text": note }], "isError": true });
        }
        Some("claude_event") => {
            let kind = v.pointer("/event/type").cloned().unwrap_or(Value::Null);
            out["event"] = serde_json::json!({ "type": kind, "truncated": true });
        }
        _ => out["message"] = Value::String(note.into()),
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_frame_written_reads_back_unchanged() {
        let mut buf = Vec::new();
        let v = json!({ "type": "tool_call", "id": 7, "args": { "text": "héllo" } });
        write(&mut buf, &v).unwrap();
        assert_eq!(read(&mut buf.as_slice()).unwrap(), Some(v));
    }

    #[test]
    fn end_of_input_is_a_clean_close_not_an_error() {
        assert_eq!(read(&mut [].as_slice()).unwrap(), None);
    }

    #[test]
    fn an_oversized_message_never_reaches_the_browser_and_keeps_its_id() {
        let big = "x".repeat(MAX_TO_BROWSER * 2);
        let v = json!({ "type": "mcp_call_result", "id": "h1", "result": { "content": [{ "type": "text", "text": big }] } });
        let mut buf = Vec::new();
        write(&mut buf, &v).unwrap();
        assert!(buf.len() < MAX_TO_BROWSER);
        let back = read(&mut buf.as_slice()).unwrap().unwrap();
        assert_eq!(back["id"], "h1");
        assert_eq!(back["result"]["isError"], true);
    }
}
