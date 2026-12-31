//! `install` registers the companion with each Chromium browser found for this user (Linux and macOS).
//! Windows needs registry keys and is not covered yet.

use crate::paths;
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};

pub const HOST_NAME: &str = "ca.3d3d.browser_octopus";
/// Fixed by the `key` in extension/manifest.json, so an unpacked copy always has this ID.
pub const EXTENSION_ID: &str = "ghkjdjgiokiaiofenmfalckakjnbiapc";

fn browser_dirs() -> Vec<(&'static str, PathBuf)> {
    let home = PathBuf::from(std::env::var_os("HOME").unwrap_or_default());
    if cfg!(target_os = "macos") {
        let s = home.join("Library/Application Support");
        vec![
            ("Brave", s.join("BraveSoftware/Brave-Browser")),
            ("Chrome", s.join("Google/Chrome")),
            ("Chromium", s.join("Chromium")),
            ("Edge", s.join("Microsoft Edge")),
            ("Vivaldi", s.join("Vivaldi")),
        ]
    } else {
        // Chromium browsers honour XDG_CONFIG_HOME for their default folder, which is where they look for hosts.
        let c = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        vec![
            ("Brave", c.join("BraveSoftware/Brave-Browser")),
            ("Chrome", c.join("google-chrome")),
            ("Chromium", c.join("chromium")),
            ("Edge", c.join("microsoft-edge")),
            ("Vivaldi", c.join("vivaldi")),
        ]
    }
}

pub fn manifest(exe: &Path, ids: &[String]) -> serde_json::Value {
    json!({
        "name": HOST_NAME,
        "description": "Browser Octopus companion",
        "path": exe,
        "type": "stdio",
        "allowed_origins": ids.iter().map(|i| format!("chrome-extension://{i}/")).collect::<Vec<_>>(),
    })
}

/// Copies this program to ~/.local/bin (unless it already runs from there) and writes the host
/// manifest into every browser's default folder found, or into `browser_dir` when one is given.
pub fn install(
    extra_ids: &[String],
    browser_dir: Option<PathBuf>,
    copy: bool,
) -> Result<Vec<String>, String> {
    let me = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = if copy {
        let bin = paths::user_bin();
        fs::create_dir_all(&bin).map_err(|e| format!("cannot create {}: {e}", bin.display()))?;
        let dest = bin.join("browser-octopus");
        if me.canonicalize().ok() != dest.canonicalize().ok() {
            // Copy beside, then rename, so a running copy is never half-written.
            let tmp = bin.join(".browser-octopus.new");
            fs::copy(&me, &tmp).map_err(|e| format!("cannot copy to {}: {e}", tmp.display()))?;
            fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
        }
        dest
    } else {
        me
    };
    let mut ids = vec![EXTENSION_ID.to_string()];
    ids.extend(extra_ids.iter().cloned());
    let body = serde_json::to_string_pretty(&manifest(&exe, &ids)).unwrap();
    let targets: Vec<(String, PathBuf)> = match browser_dir {
        Some(d) => vec![("given folder".into(), d)],
        None => browser_dirs()
            .into_iter()
            .filter(|(_, d)| d.is_dir())
            .map(|(n, d)| (n.to_string(), d))
            .collect(),
    };
    if targets.is_empty() {
        return Err("No Chromium browser profile found (Brave, Chrome, Chromium, Edge, Vivaldi). Open the browser once, then run install again.".into());
    }
    let mut done = vec![format!("Companion: {}", exe.display())];
    for (name, dir) in targets {
        let d = dir.join("NativeMessagingHosts");
        fs::create_dir_all(&d).map_err(|e| format!("{name}: {e}"))?;
        let f = d.join(format!("{HOST_NAME}.json"));
        fs::write(&f, &body).map_err(|e| format!("{name}: {e}"))?;
        done.push(format!("{name}: {}", f.display()));
    }
    Ok(done)
}

pub fn uninstall() -> Vec<String> {
    browser_dirs()
        .into_iter()
        .filter_map(|(n, d)| {
            let f = d
                .join("NativeMessagingHosts")
                .join(format!("{HOST_NAME}.json"));
            fs::remove_file(&f)
                .ok()
                .map(|_| format!("{n}: removed {}", f.display()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_allows_only_the_listed_extensions_with_trailing_slash() {
        let m = manifest(
            Path::new("/home/u/.local/bin/browser-octopus"),
            &[EXTENSION_ID.into()],
        );
        assert_eq!(m["name"], HOST_NAME);
        assert_eq!(
            m["allowed_origins"][0],
            format!("chrome-extension://{EXTENSION_ID}/")
        );
        assert_eq!(m["allowed_origins"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn install_into_a_given_browser_folder_writes_one_manifest_there() {
        let d = std::env::temp_dir().join(format!("octopus-install-test-{}", std::process::id()));
        let out = install(&[], Some(d.clone()), false).unwrap();
        assert_eq!(out.len(), 2);
        let f = d
            .join("NativeMessagingHosts")
            .join(format!("{HOST_NAME}.json"));
        let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(f).unwrap()).unwrap();
        assert_eq!(v["type"], "stdio");
        fs::remove_dir_all(d).unwrap();
    }
}
