//! browser-octopus: the Browser Octopus companion.
//!
//!   (started by the browser)   native messaging host for the extension
//!   mcp                        MCP server for Claude Code, Codex, Goose, Octopus, any MCP client
//!   reader-mcp                 Scrapling's plain page reader alone, for the Claude lane
//!   install [--extension-id ID]... [--browser-dir DIR] [--no-copy]
//!   uninstall
//!   status

mod children;
mod frame;
mod install;
mod mcp;
mod native;
mod paths;
mod pdf;
mod save;
mod scrapling;

use std::io::{self, BufRead, Write};
use std::os::unix::net::UnixStream;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let first = args.first().map(String::as_str).unwrap_or("");
    // Text goes out through `o`, never println!, which panics when the reader has gone (`status | head -1`).
    let mut o = io::stdout().lock();
    let r: io::Result<()> = match first {
        // Chrome passes the calling extension's origin as the first argument.
        a if a.starts_with("chrome-extension://") => {
            drop(o);
            native::run(io::stdin(), Box::new(io::stdout()))
        }
        "mcp" => {
            drop(o);
            mcp::run()
        }
        "reader-mcp" => {
            drop(o);
            scrapling::serve()
        }
        "install" => {
            let mut ids = Vec::new();
            let mut dir = None;
            let mut copy = true;
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                match a.as_str() {
                    "--extension-id" => ids.extend(it.next().cloned()),
                    "--browser-dir" => dir = it.next().map(Into::into),
                    "--no-copy" => copy = false,
                    other => return fail(&format!("unknown option {other}")),
                }
            }
            match install::install(&ids, dir, copy) {
                Ok(lines) => (|| {
                    for l in lines {
                        writeln!(o, "{l}")?;
                    }
                    writeln!(
                        o,
                        "\nReload Browser Octopus in the browser (or restart the browser)."
                    )?;
                    writeln!(o, "To let Claude Code use this browser:  claude mcp add --scope user browser-octopus -- browser-octopus mcp")
                })(),
                Err(e) => return fail(&e),
            }
        }
        "uninstall" => install::uninstall()
            .iter()
            .try_for_each(|l| writeln!(o, "{l}")),
        "status" => {
            let s = paths::socket();
            let running = extension_version(&s);
            let live = running.is_some();
            let claude = paths::config().ok().and_then(|c| paths::find_claude(&c));
            writeln!(
                o,
                "socket:  {} ({})",
                s.display(),
                if live {
                    "browser connected"
                } else {
                    "no browser connected"
                }
            )
            .and_then(|()| {
                match running
                    .as_ref()
                    .map(|v| (v, native::old_extension(v.as_deref())))
                {
                    Some((_, Some(old))) => writeln!(o, "problem: {old}"),
                    Some((Some(v), None)) => writeln!(o, "version: {v}"),
                    _ => Ok(()),
                }
            })
            .and_then(|()| match s.parent().and_then(paths::socket_dir_problem) {
                Some(why) if s.parent().is_some_and(|d| d.exists()) => {
                    writeln!(o, "problem: {why}")
                }
                _ => Ok(()),
            })
            .and_then(|()| writeln!(o, "config:  {}", paths::config_file().display()))
            .and_then(|()| {
                writeln!(
                    o,
                    "log:     {}",
                    paths::state_dir().join("actions.jsonl").display()
                )
            })
            .and_then(|()| {
                writeln!(
                    o,
                    "claude:  {}",
                    claude
                        .map(|p| p.display().to_string())
                        .unwrap_or_else(|| "not found".into())
                )
            })
        }
        "--version" | "-V" => writeln!(o, "browser-octopus {}", env!("CARGO_PKG_VERSION")),
        _ => {
            writeln!(o, "browser-octopus {}\n\nUsage:\n  browser-octopus install     register with your browsers\n  browser-octopus mcp         MCP server for Claude Code and other agents\n  browser-octopus status      show what is connected\n  browser-octopus uninstall", env!("CARGO_PKG_VERSION"))
        }
    };
    match r {
        Ok(()) => ExitCode::SUCCESS,
        // Whoever read the output has stopped reading: that is the end, not a fault.
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
        Err(e) => fail(&e.to_string()),
    }
}

/// None when no browser is connected; Some(None) when it runs an extension that does not say its version.
fn extension_version(sock: &std::path::Path) -> Option<Option<String>> {
    let mut s = UnixStream::connect(sock).ok()?;
    let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(3)));
    let mut line = String::new();
    let _ = s
        .write_all(b"{\"status\":true}\n")
        .and_then(|()| io::BufReader::new(s).read_line(&mut line));
    let v: serde_json::Value = serde_json::from_str(&line).unwrap_or_default();
    Some(v["extension"].as_str().map(String::from))
}

fn fail(e: &str) -> ExitCode {
    eprintln!("browser-octopus: {e}");
    ExitCode::FAILURE
}
