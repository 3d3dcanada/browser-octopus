//! Where the companion keeps its socket, config, log and Claude working folder.
//! Every path can be moved with an environment variable so tests never touch a real profile.

use std::env;
use std::fs;
use std::path::PathBuf;

/// Tests that set BROWSER_OCTOPUS_SOCKET hold this, because the environment is shared by all test threads.
#[cfg(test)]
pub static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub fn home() -> PathBuf {
    env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir)
}

/// Windows: what belongs to this user on this computer. Other users cannot read it.
fn local_app_data() -> PathBuf {
    env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join("AppData/Local"))
}

fn xdg(var: &str, fallback: &str) -> PathBuf {
    env::var_os(var)
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(fallback))
}

/// The socket, in a private folder (mode 0700); on Windows a file that says where the companion listens (sys.rs). Only this user may connect: the socket drives the browser.
pub fn socket() -> PathBuf {
    if let Some(p) = env::var_os("BROWSER_OCTOPUS_SOCKET") {
        return PathBuf::from(p);
    }
    if cfg!(windows) {
        return local_app_data().join("browser-octopus/run/host.line");
    }
    // With no XDG_RUNTIME_DIR, the temp folder: per user on macOS (TMPDIR), shared /tmp on Linux, where
    // socket_dir_problem refuses a folder another user made first.
    let base = match env::var_os("XDG_RUNTIME_DIR") {
        Some(d) => PathBuf::from(d).join("browser-octopus"),
        None => env::temp_dir().join(format!(
            "browser-octopus-{}",
            env::var("USER").unwrap_or_else(|_| "user".into())
        )),
    };
    base.join("host.sock")
}

/// Why the socket's folder must not be used, or None. A folder that is a link, or that gives group or
/// others any access, may belong to someone else on this computer: a socket there could be theirs.
/// (One owned by another user with mode 0700 cannot be entered, so binding there fails by itself.)
pub fn socket_dir_problem(dir: &std::path::Path) -> Option<String> {
    let m = match fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) => return Some(format!("{} cannot be read: {e}", dir.display())),
    };
    if !m.is_dir() {
        return Some(format!("{} is not a plain folder", dir.display()));
    }
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::mode(&m) & 0o077 != 0 {
        return Some(format!(
            "{} is open to other users (mode {:o}); Octopus will not use it. Remove it, or set it to 0700.",
            dir.display(),
            std::os::unix::fs::MetadataExt::mode(&m) & 0o777
        ));
    }
    None
}

pub fn config_file() -> PathBuf {
    env::var_os("BROWSER_OCTOPUS_CONFIG")
        .map(PathBuf::from)
        .unwrap_or_else(|| xdg("XDG_CONFIG_HOME", ".config").join("browser-octopus/config.json"))
}

pub fn state_dir() -> PathBuf {
    xdg(
        "XDG_STATE_HOME",
        if cfg!(windows) {
            "AppData/Local"
        } else {
            ".local/state"
        },
    )
    .join("browser-octopus")
}

pub fn claude_workdir() -> PathBuf {
    xdg(
        "XDG_DATA_HOME",
        if cfg!(windows) {
            "AppData/Local"
        } else {
            ".local/share"
        },
    )
    .join("browser-octopus/claude")
}

pub fn user_bin() -> PathBuf {
    home().join(".local/bin")
}

/// Reads the config at the moment of use, so a change needs no restart. A missing file is an empty config.
pub fn config() -> Result<serde_json::Value, String> {
    let p = config_file();
    match fs::read_to_string(&p) {
        Ok(s) => {
            serde_json::from_str(&s).map_err(|e| format!("{} is not valid JSON: {e}", p.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!({})),
        Err(e) => Err(format!("cannot read {}: {e}", p.display())),
    }
}

/// Finds the `claude` program. Browsers start the companion with a short PATH, so the usual
/// install places are checked too.
pub fn find_claude(cfg: &serde_json::Value) -> Option<PathBuf> {
    if let Some(p) = cfg.pointer("/claude/path").and_then(|v| v.as_str()) {
        return Some(PathBuf::from(p));
    }
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect())
        .unwrap_or_default();
    dirs.push(user_bin());
    dirs.push(home().join(".claude/local"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    if cfg!(windows) {
        if let Some(d) = env::var_os("APPDATA") {
            dirs.push(PathBuf::from(d).join("npm"));
        }
    }
    find_program("claude", dirs)
}

pub fn find_program(name: &str, dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let names = crate::sys::program_names(name);
    dirs.into_iter()
        .flat_map(|d| names.iter().map(|n| d.join(n)).collect::<Vec<_>>())
        .find(|p| p.is_file())
}

/// PATH for child programs: the browser's PATH plus the user's own bin folders.
pub fn child_path() -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = env::var_os("PATH")
        .map(|p| env::split_paths(&p).collect())
        .unwrap_or_default();
    let mut more = vec![user_bin(), home().join(".cargo/bin")];
    if cfg!(unix) {
        more.extend(["/usr/local/bin", "/usr/bin", "/bin"].map(PathBuf::from));
    }
    for d in more {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    env::join_paths(dirs).unwrap_or_default()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn a_socket_folder_open_to_others_or_a_link_is_refused() {
        let d = env::temp_dir().join(format!("octopus-sockdir-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        crate::sys::make_private_dir(&d).unwrap();
        assert_eq!(socket_dir_problem(&d), None);
        fs::set_permissions(&d, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(socket_dir_problem(&d).unwrap().contains("mode 777"));
        fs::set_permissions(&d, fs::Permissions::from_mode(0o750)).unwrap();
        assert!(socket_dir_problem(&d).is_some());
        let link = d.with_extension("link");
        let _ = fs::remove_file(&link);
        fs::set_permissions(&d, fs::Permissions::from_mode(0o700)).unwrap();
        std::os::unix::fs::symlink(&d, &link).unwrap();
        assert!(socket_dir_problem(&link)
            .unwrap()
            .contains("not a plain folder"));
        fs::remove_file(&link).unwrap();
        fs::remove_dir_all(&d).unwrap();
    }
}
