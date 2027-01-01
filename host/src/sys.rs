//! The few things that differ between Linux, macOS and Windows: the line between the companion and the agents'
//! MCP servers, files only this user may read, random bytes, and asking a program to stop.
//!
//! Linux and macOS use a Unix socket in a folder only this user can enter. Windows has no such socket in Rust's
//! standard library, so there the companion listens on 127.0.0.1 and leaves the port and two secrets in a file in
//! the user's own profile, which other users cannot read. The caller shows the first secret and the companion the
//! second, so neither side talks to a stranger that happens to sit on that port.

use std::fs::OpenOptions;
use std::io;
use std::path::Path;

/// New files made with this can be read by this user only. On Windows they inherit that from the profile folder.
pub fn private_file() -> OpenOptions {
    #[allow(unused_mut)]
    let mut o = OpenOptions::new();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o
}

pub fn make_private_dir(p: &Path) -> io::Result<()> {
    let mut b = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.recursive(true).create(p)
}

/// Closes a file or folder that already exists to other users.
#[cfg(unix)]
pub fn close_to_others(p: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode))
}
#[cfg(windows)]
pub fn close_to_others(_: &Path, _: u32) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
pub fn random(b: &mut [u8]) -> io::Result<()> {
    io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, b)
}
#[cfg(windows)]
pub fn random(b: &mut [u8]) -> io::Result<()> {
    #[link(name = "bcryptprimitives", kind = "raw-dylib")]
    extern "system" {
        fn ProcessPrng(data: *mut u8, len: usize) -> i32;
    }
    // SAFETY: the pointer and length are those of one live, writable slice.
    match unsafe { ProcessPrng(b.as_mut_ptr(), b.len()) } {
        0 => Err(io::Error::other("no random bytes")),
        _ => Ok(()),
    }
}

pub fn random_hex(bytes: usize) -> io::Result<String> {
    let mut b = vec![0u8; bytes];
    random(&mut b)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

/// Asks a program to finish what it is doing. False where that cannot be asked, so the caller ends it.
pub fn interrupt(pid: u32) -> bool {
    cfg!(unix)
        && std::process::Command::new("kill")
            .args(["-INT", &pid.to_string()])
            .status()
            .is_ok_and(|s| s.success())
}

/// The names a program may have on disk.
pub fn program_names(name: &str) -> Vec<String> {
    if cfg!(windows) {
        vec![format!("{name}.exe"), format!("{name}.cmd")]
    } else {
        vec![name.to_string()]
    }
}

#[cfg(unix)]
mod line {
    use std::io;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::Path;

    pub type Stream = UnixStream;
    pub struct Listener(UnixListener);

    impl Listener {
        pub fn bind(path: &Path) -> io::Result<Listener> {
            UnixListener::bind(path).map(Listener)
        }
        pub fn accept(&self) -> io::Result<Stream> {
            self.0.accept().map(|(s, _)| s)
        }
        /// The folder keeps strangers out, so there is nothing to show.
        pub fn check(&self) -> impl Fn(&mut Stream) -> bool + Send + Clone + 'static {
            |_: &mut Stream| true
        }
    }
    pub fn connect(path: &Path) -> io::Result<Stream> {
        UnixStream::connect(path)
    }
    #[cfg(test)]
    pub fn pair() -> (Stream, Stream) {
        UnixStream::pair().unwrap()
    }
}

/// Compiled in tests on every system, so the Windows way is tried on the computer it is written on too.
#[cfg(any(windows, test))]
mod loopback {
    use std::io::{self, Read, Write};
    use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
    use std::path::Path;
    use std::time::Duration;

    const SECRET: usize = 64; // letters in one secret: 32 random bytes
    const HELLO: Duration = Duration::from_secs(3);

    pub type Stream = TcpStream;
    pub struct Listener {
        tcp: TcpListener,
        caller: String,
        companion: String,
    }

    impl Listener {
        pub fn bind(path: &Path) -> io::Result<Listener> {
            let tcp = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
            let l = Listener {
                caller: super::random_hex(SECRET / 2)?,
                companion: super::random_hex(SECRET / 2)?,
                tcp,
            };
            let text = format!(
                "{} {} {}\n",
                l.tcp.local_addr()?.port(),
                l.caller,
                l.companion
            );
            let mut f = super::private_file()
                .write(true)
                .create_new(true)
                .open(path)?;
            f.write_all(text.as_bytes())?;
            Ok(l)
        }
        pub fn accept(&self) -> io::Result<Stream> {
            self.tcp.accept().map(|(s, _)| s)
        }
        /// Whether a new caller knows the first secret; it is told the second one then, and not before.
        pub fn check(&self) -> impl Fn(&mut Stream) -> bool + Send + Clone + 'static {
            let (caller, companion) = (self.caller.clone(), self.companion.clone());
            move |s: &mut Stream| {
                let mut said = [0u8; SECRET];
                s.set_read_timeout(Some(HELLO)).is_ok()
                    && s.read_exact(&mut said).is_ok()
                    && same(&said, caller.as_bytes())
                    && s.write_all(companion.as_bytes()).is_ok()
                    && s.set_read_timeout(None).is_ok()
            }
        }
    }

    pub fn connect(path: &Path) -> io::Result<Stream> {
        let text = std::fs::read_to_string(path)?;
        let bad = || {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "the companion's file is damaged",
            )
        };
        let mut parts = text.split_whitespace();
        let port: u16 = parts.next().and_then(|p| p.parse().ok()).ok_or_else(bad)?;
        let (caller, companion) = (parts.next().ok_or_else(bad)?, parts.next().ok_or_else(bad)?);
        if companion.len() != SECRET {
            return Err(bad());
        }
        let mut s =
            TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), HELLO)?;
        s.set_nodelay(true)?;
        s.set_read_timeout(Some(HELLO))?;
        s.write_all(caller.as_bytes())?;
        let mut said = [0u8; SECRET];
        s.read_exact(&mut said)?;
        if !same(&said, companion.as_bytes()) {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "another program answers in the companion's place",
            ));
        }
        s.set_read_timeout(None)?;
        Ok(s)
    }

    /// Takes as long for a wrong secret as for a right one.
    fn same(a: &[u8], b: &[u8]) -> bool {
        a.len() == b.len() && a.iter().zip(b).fold(0, |d, (x, y)| d | (x ^ y)) == 0
    }

    #[cfg(all(test, windows))]
    pub fn pair() -> (Stream, Stream) {
        let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let a = TcpStream::connect(l.local_addr().unwrap()).unwrap();
        (a, l.accept().unwrap().0)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::thread;

        #[test]
        fn the_loopback_line_lets_in_only_a_caller_with_the_secret_and_trusts_only_the_real_companion(
        ) {
            let dir = std::env::temp_dir().join(format!("octopus-loopback-{}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join("host.line");
            let _ = std::fs::remove_file(&file);
            let l = Listener::bind(&file).unwrap();
            assert!(
                Listener::bind(&file).is_err(),
                "a second companion does not take the file over"
            );
            let (check, port) = (l.check(), l.tcp.local_addr().unwrap().port());
            let serve = thread::spawn(move || {
                [0; 2].map(|_| {
                    let mut s = l.accept().unwrap();
                    let ok = check(&mut s);
                    if ok {
                        s.write_all(b"hi").unwrap();
                    }
                    ok
                })
            });
            let mut s = connect(&file).unwrap();
            let mut two = [0u8; 2];
            s.read_exact(&mut two).unwrap();
            assert_eq!(&two, b"hi");
            let mut stranger = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            stranger.write_all(&[b'0'; SECRET]).unwrap();
            let mut got = Vec::new();
            let _ = stranger.read_to_end(&mut got);
            assert!(got.is_empty(), "a stranger is told nothing");
            assert_eq!(serve.join().unwrap(), [true, false]);

            // Another program on the port of a companion that is gone.
            let fake = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let z = "0".repeat(SECRET);
            std::fs::write(
                &file,
                format!("{} {z} {z}\n", fake.local_addr().unwrap().port()),
            )
            .unwrap();
            let t = thread::spawn(move || {
                let mut s = fake.accept().unwrap().0;
                // Hung up with this unread, Windows may reset the line before the answer is seen.
                s.read_exact(&mut [0u8; SECRET])?;
                s.write_all(&[b'1'; SECRET])
            });
            assert_eq!(
                connect(&file).unwrap_err().kind(),
                io::ErrorKind::ConnectionRefused
            );
            t.join().unwrap().unwrap();
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }
}

#[cfg(unix)]
pub use line::*;
#[cfg(windows)]
pub use loopback::*;
