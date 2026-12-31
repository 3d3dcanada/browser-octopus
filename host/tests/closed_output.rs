//! Every subcommand that prints ends quietly when whoever reads its output has gone
//! (`browser-octopus status | head -1` used to panic with "failed printing to stdout: Broken pipe").

use std::process::{Command, Stdio};

#[test]
fn printing_subcommands_end_quietly_when_output_is_closed() {
    let home = std::env::temp_dir().join(format!("octopus-closed-output-{}", std::process::id()));
    std::fs::create_dir_all(&home).unwrap();
    for args in [&["status"][..], &["--version"], &[]] {
        // The read end is closed before the program starts, so its first write fails.
        let (reader, writer) = std::io::pipe().unwrap();
        drop(reader);
        let out = Command::new(env!("CARGO_BIN_EXE_browser-octopus"))
            .args(args)
            .env("HOME", &home)
            .env("BROWSER_OCTOPUS_CONFIG", home.join("config.json"))
            .env("BROWSER_OCTOPUS_SOCKET", home.join("host.sock"))
            .stdout(writer)
            .stderr(Stdio::piped())
            .output()
            .unwrap();
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "{args:?}: {:?} {err}", out.status);
        assert!(err.is_empty(), "{args:?} printed: {err}");
    }
    std::fs::remove_dir_all(&home).unwrap();
}
