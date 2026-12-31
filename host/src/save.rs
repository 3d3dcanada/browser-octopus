//! Saving files for the `save` tool. The extension cannot write to a folder of the person's choice;
//! the companion can, under these rules: the name is a file name, never a path; the file lands only
//! in the save folder; nothing is ever overwritten; at most 20 MB; folders 0700, files 0600.

use crate::{paths, sys};
use serde_json::Value;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

pub const MAX_BYTES: usize = 20 * 1024 * 1024;

/// The save folder: `saveFolder` in the config, else ~/browser-octopus-saves.
pub fn folder(cfg: &Value) -> PathBuf {
    cfg.get("saveFolder")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| paths::home().join("browser-octopus-saves"))
}

pub fn check_name(name: &str) -> Result<(), String> {
    let bad = name.is_empty()
        || name.len() > 200
        || name.starts_with('.')
        || name.contains("..")
        || name.contains(['/', '\\', '\0'])
        || name.chars().any(char::is_control)
        || cfg!(windows) && !windows_name(name);
    if bad {
        return Err(format!(
            "\"{name}\" is not a plain file name. Give a name such as notes.md, without folders or a leading dot."
        ));
    }
    // The save folder may be a code repo: a new file there must not be one that coding agents read as
    // instructions or that build tools and desktops run.
    let lower = name.to_ascii_lowercase();
    let steers = [
        "agents.md",
        "claude.md",
        "gemini.md",
        "makefile",
        "gnumakefile",
        "justfile",
    ]
    .contains(&lower.as_str())
        || [
            ".desktop", ".service", ".sh", ".bat", ".cmd", ".ps1", ".exe", ".com", ".scr", ".vbs",
            ".lnk", ".url", ".reg", ".hta",
        ]
        .iter()
        .any(|e| lower.ends_with(e));
    if steers {
        return Err(format!(
            "Octopus does not save a file named \"{name}\": coding tools read or run files with that name. Pick another name, such as notes.md."
        ));
    }
    Ok(())
}

/// Windows cuts a name at a colon, drops a dot or space at the end, and keeps some names for devices.
fn windows_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_lowercase();
    let device = ["con", "prn", "aux", "nul", "conin$", "conout$"].contains(&stem.as_str())
        || stem
            .strip_prefix("com")
            .or(stem.strip_prefix("lpt"))
            .is_some_and(|n| {
                n.chars().count() == 1 && n.chars().all(|c| c.is_ascii_digit() || "¹²³".contains(c))
            });
    !device && !name.contains(['<', '>', ':', '"', '|', '?', '*']) && !name.ends_with(['.', ' '])
}

/// "page.md" -> "page-2.md", "notes" -> "notes-2".
fn numbered(name: &str, n: u32) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 => format!("{}-{n}{}", &name[..i], &name[i..]),
        _ => format!("{name}-{n}"),
    }
}

/// Writes `bytes` as a new file named `name` in `dir` and returns its full path.
pub fn write(dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    check_name(name)?;
    if bytes.len() > MAX_BYTES {
        return Err(format!(
            "That is {} MB; Octopus saves at most 20 MB.",
            bytes.len() / (1024 * 1024)
        ));
    }
    if !dir.is_absolute() {
        return Err(format!(
            "The save folder {} is not a full path.",
            dir.display()
        ));
    }
    match fs::symlink_metadata(dir) {
        Ok(m) if m.file_type().is_symlink() => {
            return Err(format!(
                "The save folder {} is a link to another place. Give the real folder in Settings.",
                dir.display()
            ))
        }
        Ok(m) if !m.is_dir() => return Err(format!("{} is a file, not a folder.", dir.display())),
        Ok(_) => {}
        Err(_) => sys::make_private_dir(dir)
            .map_err(|e| format!("cannot create {}: {e}", dir.display()))?,
    }
    for n in 1..=999 {
        let p = dir.join(if n == 1 {
            name.to_string()
        } else {
            numbered(name, n)
        });
        // create_new fails on anything already there, a link included, so nothing is overwritten or followed.
        match sys::private_file().write(true).create_new(true).open(&p) {
            Ok(mut f) => {
                f.write_all(bytes)
                    .map_err(|e| format!("cannot write {}: {e}", p.display()))?;
                return Ok(p);
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("cannot write {}: {e}", p.display())),
        }
    }
    Err(format!("{name} and 998 numbered copies already exist."))
}

/// Standard base64 (screenshots arrive this way). shortcut: no line breaks or URL-safe alphabet; neither is sent.
pub fn decode_b64(s: &str) -> Result<Vec<u8>, String> {
    let val = |c: u8| -> Result<u32, String> {
        Ok(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("the picture data is not base64".into()),
        } as u32)
    };
    let s = s.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    for chunk in s.chunks(4) {
        let mut n = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            n |= val(c)? << (18 - 6 * i);
        }
        let bytes = n.to_be_bytes();
        match chunk.len() {
            4 => out.extend_from_slice(&bytes[1..4]),
            3 => out.extend_from_slice(&bytes[1..3]),
            2 => out.push(bytes[1]),
            _ => return Err("the picture data is cut short".into()),
        }
    }
    Ok(out)
}

/// Stores a new save folder in the config, keeping every other field. "~/x" means the home folder.
pub fn set_folder(input: &str) -> Result<PathBuf, String> {
    let t = input.trim();
    let p = match t.strip_prefix("~/") {
        Some(rest) => paths::home().join(rest),
        None if t == "~" => paths::home(),
        None => PathBuf::from(t),
    };
    if !p.is_absolute() {
        return Err(format!(
            "\"{t}\" is not a full path. Start it with {} or ~/.",
            if cfg!(windows) { "C:\\" } else { "/" }
        ));
    }
    let mut cfg = paths::config()?;
    if !cfg.is_object() {
        cfg = serde_json::json!({});
    }
    cfg["saveFolder"] = Value::String(p.display().to_string());
    let file = paths::config_file();
    if let Some(dir) = file.parent() {
        sys::make_private_dir(dir).map_err(|e| e.to_string())?;
    }
    // The config can hold tool servers' secrets: its new copy is private from the moment it exists.
    let tmp = file.with_extension("json.new");
    let _ = fs::remove_file(&tmp);
    sys::private_file()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .and_then(|mut f| {
            f.write_all((serde_json::to_string_pretty(&cfg).unwrap() + "\n").as_bytes())
        })
        .and_then(|_| fs::rename(&tmp, &file))
        .map_err(|e| format!("cannot write {}: {e}", file.display()))?;
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Who may use a file. Windows has no such number: there the profile folder decides.
    fn mode(p: &Path, _wanted: u32) -> u32 {
        #[cfg(unix)]
        return std::os::unix::fs::PermissionsExt::mode(&fs::metadata(p).unwrap().permissions())
            & 0o777;
        #[cfg(windows)]
        return fs::metadata(p).map(|_| _wanted).unwrap();
    }

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("octopus-save-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn names_that_are_paths_or_hidden_are_refused() {
        for bad in [
            "../x.md",
            "a/../../b",
            "/etc/passwd",
            ".bashrc",
            "a/b.md",
            "a\\b",
            "",
            "..",
            "x\ny",
        ] {
            assert!(check_name(bad).is_err(), "{bad:?}");
        }
        for good in ["notes.md", "Page 2 (draft).txt", "shot.jpg", "README"] {
            assert!(check_name(good).is_ok(), "{good:?}");
        }
    }

    #[test]
    fn names_that_steer_coding_agents_or_builds_are_refused() {
        for bad in [
            "AGENTS.md",
            "CLAUDE.md",
            "claude.md",
            "GEMINI.md",
            "Makefile",
            "makefile",
            "GNUmakefile",
            "justfile",
            "Justfile",
            "run.sh",
            "start.SH",
            "octopus.desktop",
            "x.service",
        ] {
            let e = check_name(bad).unwrap_err();
            assert!(e.contains("Pick another name"), "{bad:?}: {e}");
        }
        for good in [
            "agents-notes.md",
            "claude-research.md",
            "makefile-notes.txt",
            "shell.md",
            "page.html",
        ] {
            assert!(check_name(good).is_ok(), "{good:?}");
        }
    }

    #[test]
    fn a_second_save_of_the_same_name_gets_a_number_and_the_first_is_kept() {
        let d = scratch("num");
        let a = write(&d, "page.md", b"one").unwrap();
        let b = write(&d, "page.md", b"two").unwrap();
        let c = write(&d, "page.md", b"three").unwrap();
        assert_eq!(a, d.join("page.md"));
        assert_eq!(b, d.join("page-2.md"));
        assert_eq!(c, d.join("page-3.md"));
        assert_eq!(fs::read(&a).unwrap(), b"one");
        assert_eq!(mode(&d, 0o700), 0o700);
        assert_eq!(mode(&a, 0o600), 0o600);
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    #[cfg(unix)] // making a link needs special rights on Windows
    fn a_symlinked_save_folder_is_not_followed() {
        let base = scratch("link");
        let outside = base.join("outside");
        fs::create_dir_all(&outside).unwrap();
        let link = base.join("saves");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert!(write(&link, "x.md", b"x").is_err());
        assert!(
            fs::read_dir(&outside).unwrap().next().is_none(),
            "nothing written through the link"
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    #[cfg(unix)] // making a link needs special rights on Windows
    fn a_link_planted_at_the_file_name_is_not_written_through() {
        let base = scratch("plant");
        fs::create_dir_all(&base).unwrap();
        let target = base.join("target.txt");
        fs::write(&target, "keep").unwrap();
        std::os::unix::fs::symlink(&target, base.join("x.md")).unwrap();
        let p = write(&base, "x.md", b"new").unwrap();
        assert_eq!(p, base.join("x-2.md"));
        assert_eq!(fs::read_to_string(&target).unwrap(), "keep");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn names_windows_would_change_are_caught() {
        for n in [
            "con", "nul.txt", "COM1.md", "a:b.md", "what?.md", "end.", "end ",
        ] {
            assert!(!windows_name(n), "{n}");
        }
        for n in ["notes.md", "console.md", "com10.md", "communes.txt"] {
            assert!(windows_name(n), "{n}");
        }
    }

    #[test]
    fn too_big_and_relative_folders_are_refused() {
        let d = scratch("big");
        assert!(write(&d, "x", &vec![0u8; MAX_BYTES + 1]).is_err());
        assert!(write(Path::new("relative/dir"), "x", b"x").is_err());
    }

    #[test]
    fn base64_decodes_the_way_browsers_encode() {
        assert_eq!(
            decode_b64("/9j/4A==").unwrap(),
            vec![0xFF, 0xD8, 0xFF, 0xE0]
        );
        assert_eq!(decode_b64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(decode_b64("aGk=").unwrap(), b"hi");
        assert_eq!(decode_b64("").unwrap(), b"");
        assert!(decode_b64("a$b=").is_err());
    }

    #[test]
    fn setting_the_folder_keeps_the_rest_of_the_config() {
        let _g = crate::paths::ENV_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let d = scratch("cfg");
        fs::create_dir_all(&d).unwrap();
        let cfg = d.join("config.json");
        fs::write(&cfg, r#"{"mcpServers":{"a":{"command":"x"}}}"#).unwrap();
        std::env::set_var("BROWSER_OCTOPUS_CONFIG", &cfg);
        let want = d.join("saves");
        let p = set_folder(want.to_str().unwrap()).unwrap();
        assert_eq!(mode(&cfg, 0o600), 0o600, "the config copy is private");
        let v: Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        std::env::remove_var("BROWSER_OCTOPUS_CONFIG");
        assert_eq!(p, want);
        assert_eq!(v["saveFolder"], want.to_str().unwrap());
        assert_eq!(v["mcpServers"]["a"]["command"], "x");
        assert!(set_folder("relative").is_err());
        fs::remove_dir_all(d).unwrap();
    }
}
