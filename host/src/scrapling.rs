//! Scrapling as the lane for public pages. Sam's rule: plain fetching only, no stealth and no
//! anti-bot evasion, on any site, ever. Scrapling 0.5.3 serves 17 tools; one is a plain HTTP request
//! (`make_request`), the rest drive a stealth browser or keep sessions. So only allowlisted tools are
//! passed on (a newer Scrapling cannot add one unseen), only listed arguments reach it, and the
//! stealth defaults are pinned off on every call. Measured 2026-12-09: with its defaults
//! `make_request` sends a Chrome TLS fingerprint, Chrome client hints and `referer: https://www.google.com/`;
//! with `impersonate: null` and `stealthy_headers: false` it still sends a made-up Chrome User-Agent,
//! so an honest one is set here.

use crate::children::Children;
use serde_json::{json, Map, Value};
use std::io::{BufRead, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::path::{Path, PathBuf};

/// The tools passed on, by their name on the Scrapling server.
pub const PLAIN_TOOLS: &[&str] = &["make_request"];
/// The arguments a caller may set; everything else is dropped.
const KEPT_ARGS: &[&str] = &[
    "url",
    "extraction_type",
    "css_selector",
    "main_content_only",
    "timeout",
];
/// Text sent back to the browser stays well under the 1 MB native-message limit.
pub const MAX_TEXT: usize = 400 * 1024;

pub fn user_agent() -> String {
    format!("Browser-Octopus/{}", env!("CARGO_PKG_VERSION"))
}

/// A tool server is Scrapling when its config name, its command or the name it gives at start says so.
pub fn by_spec(name: &str, spec: &Value) -> bool {
    let cmd = spec.get("command").and_then(|c| c.as_str()).unwrap_or("");
    let file = Path::new(cmd)
        .file_name()
        .and_then(|f| f.to_str())
        .unwrap_or("");
    name.eq_ignore_ascii_case("scrapling") || file.eq_ignore_ascii_case("scrapling")
}
pub fn by_info(server_name: Option<&str>) -> bool {
    server_name.is_some_and(|n| n.to_ascii_lowercase().contains("scrapling"))
}

/// Where `scrapling` is on the companion's PATH, if anywhere.
pub fn installed() -> Option<PathBuf> {
    crate::paths::find_program(
        "scrapling",
        std::env::split_paths(&crate::paths::child_path()),
    )
}

/// The plain tools of a Scrapling tools/list, each with only the kept arguments and a plain description.
pub fn filter_tools(tools: &[Value]) -> Vec<Value> {
    tools
        .iter()
        .filter(|t| PLAIN_TOOLS.contains(&t["name"].as_str().unwrap_or("")))
        .map(|t| {
            let props: Map<String, Value> = t
                .pointer("/inputSchema/properties")
                .and_then(|p| p.as_object())
                .map(|p| {
                    p.iter()
                        .filter(|(k, _)| KEPT_ARGS.contains(&k.as_str()))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect()
                })
                .unwrap_or_default();
            json!({
                "name": t["name"],
                "description": "Read a public web page without opening a tab: a plain request, no JavaScript, \
                                no sign-in. Returns the page as Markdown (or text or HTML). For a page the person \
                                is on, a signed-in page or anything to click or fill, use the browser tools.",
                "inputSchema": { "type": "object", "properties": props, "required": ["url"] },
            })
        })
        .collect()
}

/// The arguments actually sent for a call, or why it is refused. Refusals happen before Scrapling is called.
pub fn prepare_call(tool: &str, args: &Value) -> Result<Value, String> {
    if !PLAIN_TOOLS.contains(&tool) {
        return Err(format!(
            "{tool} is not offered: Octopus passes on only Scrapling's plain page reader."
        ));
    }
    let url = args.get("url").and_then(|u| u.as_str()).unwrap_or("");
    check_url(url)?;
    let mut out = Map::new();
    if let Some(a) = args.as_object() {
        for (k, v) in a {
            if KEPT_ARGS.contains(&k.as_str()) {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    let timeout = out.get("timeout").and_then(|t| t.as_f64()).unwrap_or(30.0);
    out.insert("timeout".into(), json!(timeout.clamp(1.0, 60.0)));
    out.insert("method".into(), json!("GET"));
    out.insert("impersonate".into(), Value::Null);
    out.insert("stealthy_headers".into(), json!(false));
    out.insert("follow_redirects".into(), json!("safe"));
    out.insert("retries".into(), json!(1));
    out.insert("verify".into(), json!(true));
    out.insert("headers".into(), json!({ "User-Agent": user_agent() }));
    Ok(Value::Object(out))
}

/// make_request answers with a JSON text of {status, content: [...], url}; this turns it into plain
/// text for the model and keeps it under the size limit.
pub fn tidy_result(r: Value) -> Value {
    let s = r.get("structuredContent");
    let text = match (
        s.and_then(|s| s.get("content")).and_then(|c| c.as_array()),
        s,
    ) {
        (Some(parts), Some(s)) => {
            let body: Vec<&str> = parts
                .iter()
                .filter_map(|p| p.as_str())
                .filter(|p| !p.is_empty())
                .collect();
            format!(
                "URL: {}\nStatus: {}\n\n{}",
                s["url"].as_str().unwrap_or(""),
                s["status"],
                body.join("\n\n")
            )
        }
        _ => r["content"]
            .as_array()
            .map(|c| {
                c.iter()
                    .filter_map(|x| x["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default(),
    };
    json!({ "content": [{ "type": "text", "text": cut(&text, MAX_TEXT) }], "isError": r["isError"] == true })
}

pub fn cut(t: &str, max: usize) -> String {
    if t.len() <= max {
        return t.to_string();
    }
    let mut end = max;
    while !t.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n[cut at {max} bytes]", &t[..end])
}

// ---------- `browser-octopus reader-mcp`: the plain reader alone, for the Claude lane ----------

fn reader_respond(msg: &Value, kids: &Children) -> Option<Value> {
    let id = msg.get("id")?.clone();
    let result = match msg.get("method").and_then(|m| m.as_str()).unwrap_or("") {
        "initialize" => json!({
            "protocolVersion": msg.pointer("/params/protocolVersion").cloned().unwrap_or(json!("2025-06-18")),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "octopus-page-reader", "version": env!("CARGO_PKG_VERSION") },
            "instructions": "Reads public web pages with a plain request, without opening a browser tab. \
                             Use the browser-octopus tools for the person's own tabs, signed-in pages and anything to click or fill.",
        }),
        "ping" => json!({}),
        "tools/list" => json!({ "tools": kids.reader_tools().map(|(_, t)| t).unwrap_or_default() }),
        "tools/call" => {
            let tool = msg
                .pointer("/params/name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = msg
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or(json!({}));
            match kids.reader_tools() {
                Ok((server, _)) => kids.call(&server, tool, args),
                Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
            }
        }
        m => {
            return Some(
                json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("method {m} is not supported") } }),
            )
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

/// Runs until the client closes stdin, then stops Scrapling.
pub fn serve() -> std::io::Result<()> {
    let kids = Children::default();
    let mut out = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(r) = reader_respond(&msg, &kids) {
            writeln!(out, "{r}")?;
            out.flush()?;
        }
    }
    kids.stop_all();
    Ok(())
}

// ---------- the private-address rule (lib/guard.js isPrivateUrl, ported) ----------

/// Scheme, host and port of an http(s) address, or None for anything odd (user names, backslashes,
/// spaces, percent signs in the host): odd addresses are refused rather than guessed at.
fn host_port(url: &str) -> Option<(String, u16)> {
    if url
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return None;
    }
    let (scheme, rest) = url.split_once("://")?;
    let default = match scheme.to_ascii_lowercase().as_str() {
        "http" => 80,
        "https" => 443,
        _ => return None,
    };
    let auth = rest.split(['/', '?', '#']).next()?;
    if auth.contains('@') || auth.contains('%') || auth.is_empty() {
        return None;
    }
    let (host, port) = if let Some(v6) = auth.strip_prefix('[') {
        let (h, after) = v6.split_once(']')?;
        (h.to_string(), after.strip_prefix(':').unwrap_or(""))
    } else {
        match auth.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), p),
            None => (auth.to_string(), ""),
        }
    };
    let port = if port.is_empty() {
        default
    } else {
        port.parse().ok()?
    };
    let host = host.to_ascii_lowercase();
    let host = host.strip_suffix('.').unwrap_or(&host).to_string();
    if host.is_empty() {
        return None;
    }
    Some((host, port))
}

fn private_v4(a: Ipv4Addr) -> bool {
    let [x, y, ..] = a.octets();
    x == 0
        || x == 10
        || x == 127
        || (x == 169 && y == 254)
        || (x == 172 && (16..=31).contains(&y))
        || (x == 192 && y == 168)
        || (x == 100 && (64..=127).contains(&y))
        || x >= 224
}

fn private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => private_v4(a),
        IpAddr::V6(a) => {
            let s = a.segments();
            a == Ipv6Addr::LOCALHOST
                || a == Ipv6Addr::UNSPECIFIED
                || (s[0] & 0xfe00) == 0xfc00
                || (s[0] & 0xffc0) == 0xfe80
                || (s[0] & 0xff00) == 0xff00
                || a.to_ipv4_mapped().is_some_and(private_v4)
        }
    }
}

/// The text rule, the same as guard.js: true for this computer, the local network and anything odd.
pub fn is_private_url(url: &str) -> bool {
    let Some((h, _)) = host_port(url) else {
        return true;
    };
    if h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".internal")
        || (!h.contains('.') && !h.contains(':'))
    {
        return true;
    }
    match h.parse::<IpAddr>() {
        Ok(ip) => private_ip(ip),
        // "127.1" and "0x7f.1" are addresses too, to some programs and not to others: no public site is written so.
        Err(_) => h
            .rsplit('.')
            .find(|p| !p.is_empty())
            .is_some_and(|p| p.starts_with("0x") || p.bytes().all(|b| b.is_ascii_digit())),
    }
}

/// Whether an address is on this computer or a private network: the text rule, then every address the
/// name resolves to. None when the name does not resolve. Used by check_url and by the browser's
/// `check_url` message (fetch_url, and the question before a tab opens a private address).
pub fn private_by_lookup(url: &str) -> Option<bool> {
    if is_private_url(url) {
        return Some(true);
    }
    let (h, port) = host_port(url)?;
    let addrs: Vec<_> = (h.as_str(), port).to_socket_addrs().ok()?.collect();
    if addrs.is_empty() {
        return None;
    }
    Some(addrs.iter().any(|a| private_ip(a.ip())))
}

/// The text rule, then every address the name resolves to. shortcut: Scrapling resolves the name
/// again, so a name that changes its answer between the two lookups can still pass; its own redirect
/// guard ("safe") covers redirects.
pub fn check_url(url: &str) -> Result<(), String> {
    let refuse = || {
        Err(format!(
            "{url} is not a public web address. This reader fetches public pages only, never this computer or the local network."
        ))
    };
    if is_private_url(url) {
        return refuse();
    }
    let (h, port) = host_port(url).expect("checked by is_private_url");
    let addrs: Vec<_> = (h.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| format!("cannot find {h}: {e}"))?
        .collect();
    if addrs.is_empty() || addrs.iter().any(|a| private_ip(a.ip())) {
        return refuse();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_private_rule_matches_the_extension_table() {
        // The same table as tests/pure.test.mjs "fetch_url is kept to public addresses".
        for u in [
            "http://localhost:8080/",
            "http://127.0.0.1/",
            "http://192.168.1.50/printer",
            "http://10.0.0.5/",
            "http://172.20.1.1/",
            "http://[::1]/",
            "http://printer.local/",
            "http://router/",
            "file:///etc/passwd",
            "not a url",
            "http://169.254.169.254/",
            "http://localhost./",
        ] {
            assert!(is_private_url(u), "{u}");
        }
        for u in [
            "https://3d3d.ca/",
            "http://example.com:8080/x",
            "https://172.32.0.1/",
            "https://8.8.8.8/",
        ] {
            assert!(!is_private_url(u), "{u}");
        }
        // Odd forms are refused rather than parsed.
        for u in [
            "http://example.com@127.0.0.1/",
            "http://exa mple.com/",
            "http://example.com\\@127.0.0.1/",
            "http://%31%32%37.0.0.1/",
            "http://2130706433/",
            "http://[::ffff:127.0.0.1]/",
            "http://[fe80::1]/",
        ] {
            assert!(is_private_url(u), "{u}");
        }
    }

    #[test]
    fn half_written_number_addresses_are_refused() {
        // Some systems read these as 127.0.0.1 and some do not, so the text rule refuses them before the lookup.
        for u in ["http://0x7f.1/", "http://127.1/", "http://example.0x7f/"] {
            assert!(is_private_url(u) && check_url(u).is_err(), "{u}");
        }
    }

    #[test]
    fn the_allowlist_drops_every_tool_but_the_plain_reader() {
        let listed = vec![
            json!({ "name": "make_request", "description": "x", "inputSchema": { "type": "object", "properties": {
                "url": {"type": "string"}, "impersonate": {}, "stealthy_headers": {}, "proxy": {}, "cookies": {}, "method": {} } } }),
            json!({ "name": "browser_fetch_once", "inputSchema": { "type": "object" } }),
            json!({ "name": "stealthy_fetch", "inputSchema": { "type": "object" } }),
            json!({ "name": "solve_cloudflare", "inputSchema": { "type": "object" } }),
        ];
        let kept = filter_tools(&listed);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0]["name"], "make_request");
        let props = kept[0]["inputSchema"]["properties"].as_object().unwrap();
        assert_eq!(props.keys().collect::<Vec<_>>(), vec!["url"]);
    }

    #[test]
    fn a_forged_call_reaches_scrapling_with_the_pinned_plain_values() {
        let sent = prepare_call(
            "make_request",
            &json!({ "url": "https://example.com/", "impersonate": "chrome", "stealthy_headers": true,
                     "proxy": "http://p:1", "cookies": { "s": "1" }, "method": "POST", "data": "x",
                     "headers": { "User-Agent": "Chrome" }, "timeout": 900, "extraction_type": "text" }),
        )
        .unwrap();
        assert_eq!(sent["method"], "GET");
        assert_eq!(sent["impersonate"], Value::Null);
        assert_eq!(sent["stealthy_headers"], false);
        assert_eq!(sent["follow_redirects"], "safe");
        assert_eq!(sent["headers"]["User-Agent"], user_agent());
        assert_eq!(sent["timeout"], 60.0);
        assert_eq!(sent["extraction_type"], "text");
        for gone in ["proxy", "cookies", "data"] {
            assert!(sent.get(gone).is_none(), "{gone}");
        }
        assert!(prepare_call(
            "browser_fetch_once",
            &json!({ "url": "https://example.com/" })
        )
        .is_err());
        assert!(prepare_call("make_request", &json!({ "url": "http://192.168.1.1/" })).is_err());
    }

    #[test]
    fn the_answer_becomes_plain_text() {
        let r = tidy_result(
            json!({ "content": [{ "type": "text", "text": "{...}" }], "isError": false,
            "structuredContent": { "status": 200, "content": ["# Example Domain\n\nWords", ""], "url": "https://example.com/" } }),
        );
        assert_eq!(
            r["content"][0]["text"],
            "URL: https://example.com/\nStatus: 200\n\n# Example Domain\n\nWords"
        );
        assert_eq!(r["isError"], false);
        assert!(cut(&"é".repeat(10), 5).starts_with("éé\n[cut"));
    }
}
