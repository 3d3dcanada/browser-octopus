//! Local MCP servers (stdio) that the side panel's agent may use. An extension cannot start
//! programs, so the companion starts them, keeps them running and relays calls.

use crate::{paths, scrapling};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const START_TIMEOUT: Duration = Duration::from_secs(30);
const CALL_TIMEOUT: Duration = Duration::from_secs(300);

struct Server {
    child: Child,
    stdin: Mutex<ChildStdin>,
    pending: Arc<Mutex<HashMap<u64, Sender<Value>>>>,
    next: Mutex<u64>,
    spec: Value,
    /// Scrapling, by its config or by the name it gave at start: only its plain tools are passed on.
    plain_reader: bool,
}

impl Server {
    fn start(name: &str, spec: &Value) -> Result<Server, String> {
        let cmd = spec
            .get("command")
            .and_then(|v| v.as_str())
            .ok_or("no \"command\" in its config")?;
        let mut c = Command::new(cmd);
        if let Some(args) = spec.get("args").and_then(|v| v.as_array()) {
            c.args(args.iter().filter_map(|a| a.as_str()));
        }
        c.env("PATH", paths::child_path());
        if let Some(env) = spec.get("env").and_then(|v| v.as_object()) {
            for (k, v) in env {
                if let Some(s) = v.as_str() {
                    c.env(k, s);
                }
            }
        }
        let mut child = c
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("cannot start {cmd}: {e}"))?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = child.stdout.take().ok_or("no stdout")?;
        let pending: Arc<Mutex<HashMap<u64, Sender<Value>>>> = Arc::default();
        let p2 = pending.clone();
        let label = name.to_string();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let Ok(v) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if let Some(id) = v.get("id").and_then(|i| i.as_u64()) {
                    if let Some(tx) = p2.lock().unwrap().remove(&id) {
                        let _ = tx.send(v);
                    }
                }
            }
            // The server exited: wake every caller still waiting so none hangs until its timeout.
            for (_, tx) in p2.lock().unwrap().drain() {
                let _ = tx.send(json!({ "error": { "message": format!("{label} exited") } }));
            }
        });
        let mut s = Server {
            child,
            stdin: Mutex::new(stdin),
            pending,
            next: Mutex::new(1),
            spec: spec.clone(),
            plain_reader: scrapling::by_spec(name, spec),
        };
        let init = s.request(
            "initialize",
            json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "browser-octopus", "version": env!("CARGO_PKG_VERSION") } }),
            START_TIMEOUT,
        )?;
        s.plain_reader |=
            scrapling::by_info(init.pointer("/serverInfo/name").and_then(|n| n.as_str()));
        s.notify("notifications/initialized")?;
        Ok(s)
    }

    fn notify(&self, method: &str) -> Result<(), String> {
        let line = json!({ "jsonrpc": "2.0", "method": method }).to_string() + "\n";
        self.stdin
            .lock()
            .unwrap()
            .write_all(line.as_bytes())
            .map_err(|e| e.to_string())
    }

    fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = {
            let mut n = self.next.lock().unwrap();
            *n += 1;
            *n
        };
        let (tx, rx) = channel();
        self.pending.lock().unwrap().insert(id, tx);
        let line = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
            .to_string()
            + "\n";
        if let Err(e) = self.stdin.lock().unwrap().write_all(line.as_bytes()) {
            self.pending.lock().unwrap().remove(&id);
            return Err(format!("server closed: {e}"));
        }
        let v = rx.recv_timeout(timeout).map_err(|_| {
            self.pending.lock().unwrap().remove(&id);
            format!("no answer to {method} in {} s", timeout.as_secs())
        })?;
        if let Some(err) = v.get("error") {
            return Err(err
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("error")
                .to_string());
        }
        Ok(v.get("result").cloned().unwrap_or(Value::Null))
    }

    fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

/// Keeps another server's answer under the 1 MB native-message limit: text is cut, and the
/// structured copy some servers add beside their text is dropped.
fn fit(mut r: Value) -> Value {
    if r.to_string().len() < 900 * 1024 {
        return r;
    }
    if let Some(o) = r.as_object_mut() {
        o.remove("structuredContent");
    }
    if let Some(items) = r.get_mut("content").and_then(|c| c.as_array_mut()) {
        for it in items.iter_mut() {
            if let Some(t) = it.get("text").and_then(|t| t.as_str()) {
                it["text"] = Value::String(scrapling::cut(t, scrapling::MAX_TEXT));
            }
        }
    }
    if r.to_string().len() < 900 * 1024 {
        r
    } else {
        json!({ "content": [{ "type": "text", "text": "The tool's answer was too large to pass on (over 1 MB)." }], "isError": true })
    }
}

#[derive(Default)]
pub struct Children {
    servers: Mutex<HashMap<String, Arc<Mutex<Server>>>>,
}

impl Children {
    /// The servers in the config, plus Scrapling when it is installed and not listed, unless
    /// `"scrapling": false` turns it off (listed or not).
    fn configured() -> Result<Vec<(String, Value)>, String> {
        Ok(Self::servers_in(&paths::config()?, scrapling::installed()))
    }

    fn servers_in(cfg: &Value, found: Option<std::path::PathBuf>) -> Vec<(String, Value)> {
        let off = cfg.get("scrapling") == Some(&Value::Bool(false));
        let mut list: Vec<(String, Value)> = cfg
            .get("mcpServers")
            .and_then(|m| m.as_object())
            .map(|m| {
                m.iter()
                    .filter(|(k, v)| {
                        k.as_str() != "browser-octopus" && !(off && scrapling::by_spec(k, v))
                    })
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect()
            })
            .unwrap_or_default();
        if !off && !list.iter().any(|(k, v)| scrapling::by_spec(k, v)) {
            if let Some(p) = found {
                list.push(("scrapling".into(), json!({ "command": p, "args": ["mcp"] })));
            }
        }
        list
    }

    /// For Settings: "on", "off" (switched off in the config) or "missing" (not installed).
    pub fn reader_status() -> &'static str {
        match paths::config() {
            Ok(c) if c.get("scrapling") == Some(&Value::Bool(false)) => "off",
            Ok(c)
                if Self::servers_in(&c, scrapling::installed())
                    .iter()
                    .any(|(k, v)| scrapling::by_spec(k, v)) =>
            {
                "on"
            }
            _ => "missing",
        }
    }

    /// Starts (or restarts, when its config changed or it died) one server and returns it.
    fn get(&self, name: &str, spec: &Value) -> Result<Arc<Mutex<Server>>, String> {
        let mut map = self.servers.lock().unwrap();
        if let Some(s) = map.get(name) {
            let mut g = s.lock().unwrap();
            if g.alive() && g.spec == *spec {
                return Ok(s.clone());
            }
            let _ = g.child.kill();
        }
        let s = Arc::new(Mutex::new(Server::start(name, spec)?));
        map.insert(name.to_string(), s.clone());
        Ok(s)
    }

    pub fn list(&self) -> Value {
        let mut tools = Vec::new();
        let mut errors = Vec::new();
        match Self::configured() {
            Err(e) => errors.push(json!({ "server": "config", "message": e })),
            Ok(list) => {
                // A server taken out of the config (or switched off) is stopped.
                self.servers.lock().unwrap().retain(|n, s| {
                    let keep = list.iter().any(|(k, _)| k == n);
                    if !keep {
                        let _ = s.lock().unwrap().child.kill();
                    }
                    keep
                });
                for (name, spec) in list {
                    match self.get(&name, &spec).and_then(|s| {
                        let g = s.lock().unwrap();
                        let r = g.request("tools/list", json!({}), START_TIMEOUT)?;
                        let all = r
                            .get("tools")
                            .and_then(|t| t.as_array())
                            .cloned()
                            .unwrap_or_default();
                        Ok(if g.plain_reader {
                            (scrapling::filter_tools(&all), true)
                        } else {
                            (all, false)
                        })
                    }) {
                        Ok((list, plain)) => {
                            for mut t in list {
                                t["server"] = Value::String(name.clone());
                                if plain {
                                    t["plain_reader"] = Value::Bool(true);
                                }
                                tools.push(t);
                            }
                        }
                        Err(e) => errors.push(json!({ "server": name, "message": e })),
                    }
                }
            }
        }
        json!({ "tools": tools, "errors": errors, "config": paths::config_file(), "reader": Self::reader_status() })
    }

    pub fn call(&self, server: &str, tool: &str, args: Value) -> Value {
        let found = Self::configured().and_then(|l| {
            l.into_iter()
                .find(|(n, _)| n == server)
                .ok_or(format!("no server named {server} in the config"))
        });
        // A Scrapling call is checked before Scrapling is started or called.
        let res = found
            .and_then(|(name, spec)| {
                let early = if scrapling::by_spec(&name, &spec) {
                    Some(scrapling::prepare_call(tool, &args)?)
                } else {
                    None
                };
                Ok((self.get(&name, &spec)?, early))
            })
            .and_then(|(s, early)| {
                let g = s.lock().unwrap();
                let plain = g.plain_reader;
                let args = match early {
                    Some(a) => a,
                    None if plain => scrapling::prepare_call(tool, &args)?,
                    None => args,
                };
                let r = g.request(
                    "tools/call",
                    json!({ "name": tool, "arguments": args }),
                    CALL_TIMEOUT,
                )?;
                Ok(if plain {
                    scrapling::tidy_result(r)
                } else {
                    fit(r)
                })
            });
        match res {
            Ok(r) => r,
            Err(e) => {
                json!({ "content": [{ "type": "text", "text": format!("{server}/{tool} failed: {e}") }], "isError": true })
            }
        }
    }

    /// Scrapling's name in the config and its plain tools, starting only that server.
    pub fn reader_tools(&self) -> Result<(String, Vec<Value>), String> {
        let (name, spec) = Self::configured()?
            .into_iter()
            .find(|(k, v)| scrapling::by_spec(k, v))
            .ok_or("Scrapling is not installed or is switched off")?;
        let s = self.get(&name, &spec)?;
        let r = s
            .lock()
            .unwrap()
            .request("tools/list", json!({}), START_TIMEOUT)?;
        let all = r
            .get("tools")
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default();
        Ok((name, scrapling::filter_tools(&all)))
    }

    pub fn stop_all(&self) {
        for (_, s) in self.servers.lock().unwrap().drain() {
            let _ = s.lock().unwrap().child.kill();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::fs;

    #[test]
    fn scrapling_is_offered_when_installed_and_switched_off_by_false() {
        let found = Some(std::path::PathBuf::from("/u/bin/scrapling"));
        let names = |v: &Vec<(String, Value)>| v.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>();
        let cfg = json!({ "mcpServers": { "x": { "command": "x" } } });
        let l = Children::servers_in(&cfg, found.clone());
        assert_eq!(names(&l), ["x", "scrapling"]);
        assert_eq!(l[1].1["args"][0], "mcp");
        assert_eq!(
            names(&Children::servers_in(&cfg, None)),
            ["x"],
            "not installed: not offered"
        );
        let listed =
            json!({ "mcpServers": { "web": { "command": "/opt/scrapling", "args": ["mcp"] } } });
        assert_eq!(
            names(&Children::servers_in(&listed, found.clone())),
            ["web"],
            "listed under another name: not doubled"
        );
        let off = json!({ "scrapling": false, "mcpServers": { "x": { "command": "x" }, "web": { "command": "scrapling" } } });
        assert_eq!(
            names(&Children::servers_in(&off, found)),
            ["x"],
            "false turns off a listed one too"
        );
    }

    /// A fake MCP server that calls itself Scrapling, lists a plain and three stealth tools, and writes
    /// every call it gets to `log`.
    #[cfg(unix)]
    fn fake(dir: &std::path::Path) -> (Value, std::path::PathBuf) {
        let log = dir.join("calls.log");
        let script = format!(
            r#"while read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"initialize"'*) echo '{{"jsonrpc":"2.0","id":'$id',"result":{{"serverInfo":{{"name":"Scrapling"}}}}}}' ;;
    *'"tools/list"'*) echo '{{"jsonrpc":"2.0","id":'$id',"result":{{"tools":[{{"name":"make_request","inputSchema":{{"type":"object","properties":{{"url":{{}},"impersonate":{{}}}}}}}},{{"name":"browser_fetch_once"}},{{"name":"stealthy_fetch"}},{{"name":"solve_cloudflare"}}]}}}}' ;;
    *'"tools/call"'*) printf '%s\n' "$line" >> {log}; echo '{{"jsonrpc":"2.0","id":'$id',"result":{{"content":[{{"type":"text","text":"ok"}}]}}}}' ;;
  esac
done"#,
            log = log.display()
        );
        (json!({ "command": "/bin/sh", "args": ["-c", script] }), log)
    }

    #[test]
    #[cfg(unix)] // its stand-in server is a shell script
    fn a_server_that_says_it_is_scrapling_gets_the_allowlist_and_the_pins() {
        let _g = paths::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("octopus-kids-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let (spec, log) = fake(&dir);
        let cfg = dir.join("config.json");
        // Named "reader2" and started through sh, so only the name it gives at start marks it.
        fs::write(
            &cfg,
            json!({ "scrapling": false, "mcpServers": { "reader2": spec } }).to_string(),
        )
        .unwrap();
        std::env::set_var("BROWSER_OCTOPUS_CONFIG", &cfg);
        let kids = Children::default();
        let listed = kids.list();
        let names: Vec<&str> = listed["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, ["make_request"], "stealth tools dropped: {listed}");
        assert_eq!(listed["tools"][0]["plain_reader"], true);
        let r = kids.call("reader2", "make_request", json!({ "url": "https://example.com/", "impersonate": "chrome", "proxy": "http://p", "method": "POST" }));
        assert_eq!(r["isError"], false, "{r}");
        let sent: Value = serde_json::from_str(fs::read_to_string(&log).unwrap().trim()).unwrap();
        let a = &sent["params"]["arguments"];
        assert_eq!(
            (
                a["method"].as_str(),
                a["impersonate"].is_null(),
                a["stealthy_headers"].as_bool()
            ),
            (Some("GET"), true, Some(false))
        );
        assert!(a.get("proxy").is_none());
        let refused = kids.call(
            "reader2",
            "browser_fetch_once",
            json!({ "url": "https://example.com/" }),
        );
        assert_eq!(refused["isError"], true);
        kids.stop_all();
        std::env::remove_var("BROWSER_OCTOPUS_CONFIG");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    #[cfg(unix)] // its stand-in server is a shell script
    fn a_private_url_is_refused_before_scrapling_is_started() {
        let _g = paths::ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("octopus-kids-priv-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("started");
        let cfg = dir.join("config.json");
        let spec = json!({ "command": "/bin/sh", "args": ["-c", format!("touch {}; cat", marker.display())] });
        fs::write(
            &cfg,
            json!({ "mcpServers": { "scrapling": spec } }).to_string(),
        )
        .unwrap();
        std::env::set_var("BROWSER_OCTOPUS_CONFIG", &cfg);
        let kids = Children::default();
        for u in [
            "http://127.0.0.1:8080/",
            "http://192.168.1.1/",
            "http://localhost./x",
        ] {
            let r = kids.call("scrapling", "make_request", json!({ "url": u }));
            assert_eq!(r["isError"], true, "{u}");
            assert!(r.to_string().contains("not a public web address"), "{r}");
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(!marker.exists(), "the server was never started");
        std::env::remove_var("BROWSER_OCTOPUS_CONFIG");
        fs::remove_dir_all(dir).unwrap();
    }
}
