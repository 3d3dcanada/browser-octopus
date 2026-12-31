//! Reading the text of a PDF for `get_page_text`. The browser's PDF viewer cannot be scripted, so the
//! extension hands the file's bytes over and `pdftotext` (poppler-utils), when installed, reads them.

use crate::paths;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::thread;
use std::time::{Duration, Instant};

/// Native messages to the extension are capped at 1 MB, so the text sent back is kept well under it.
pub const MAX_TEXT: usize = 600 * 1024;

static N: AtomicU32 = AtomicU32::new(0);

fn scratch(ext: &str) -> PathBuf {
    let n = N.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!("octopus-pdf-{}-{n}.{ext}", std::process::id()))
}

/// Removes the scratch files however `text` returns.
struct Cleanup(Vec<PathBuf>);
impl Drop for Cleanup {
    fn drop(&mut self) {
        for p in &self.0 {
            let _ = fs::remove_file(p);
        }
    }
}

pub fn text(bytes: &[u8]) -> Result<String, String> {
    if !bytes.starts_with(b"%PDF-") {
        return Err("the file is not a PDF".into());
    }
    // The text comes back on standard output ("-"), so no output file sits under a guessable name.
    let input = scratch("pdf");
    let _clean = Cleanup(vec![input.clone()]);
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&input)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|e| format!("cannot write a scratch file: {e}"))?;
    let mut child = Command::new("pdftotext")
        .args(["-layout", "-enc", "UTF-8"])
        .arg(&input)
        .arg("-")
        .env("PATH", paths::child_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => {
                "pdftotext is not installed (it comes with poppler-utils)".to_string()
            }
            _ => format!("cannot start pdftotext: {e}"),
        })?;
    // Read while it runs, so a long text cannot fill the pipe and stall it; at most MAX_TEXT is kept.
    let mut out = child.stdout.take().expect("piped");
    let reader = thread::spawn(move || {
        let mut kept = Vec::new();
        let _ = (&mut out).take(MAX_TEXT as u64 + 4).read_to_end(&mut kept);
        let _ = io::copy(&mut out, &mut io::sink());
        kept
    });
    let start = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break s;
        }
        if start.elapsed() > Duration::from_secs(30) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("pdftotext took over 30 seconds".into());
        }
        thread::sleep(Duration::from_millis(50));
    };
    if !status.success() {
        return Err("pdftotext could not read this file (it may be damaged or locked)".into());
    }
    let mut t = String::from_utf8_lossy(&reader.join().unwrap_or_default()).into_owned();
    if t.len() > MAX_TEXT {
        let mut cut = MAX_TEXT;
        while !t.is_char_boundary(cut) {
            cut -= 1;
        }
        t.truncate(cut);
    }
    Ok(t)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A one-page PDF saying "Hello PDF", with a correct cross-reference table.
    pub fn tiny_pdf(words: &str) -> Vec<u8> {
        let stream = format!("BT /F1 24 Tf 72 700 Td ({words}) Tj ET");
        let objs = [
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
            format!("<< /Length {} >>\nstream\n{stream}\nendstream", stream.len()),
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offs = vec![];
        for (i, o) in objs.iter().enumerate() {
            offs.push(out.len());
            out.extend(format!("{} 0 obj\n{o}\nendobj\n", i + 1).bytes());
        }
        let xref = out.len();
        out.extend(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).bytes());
        for o in offs {
            out.extend(format!("{o:010} 00000 n \n").bytes());
        }
        out.extend(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objs.len() + 1
            )
            .bytes(),
        );
        out
    }

    #[test]
    fn a_file_that_is_not_a_pdf_is_refused_without_running_anything() {
        assert_eq!(
            text(b"<html>no</html>").unwrap_err(),
            "the file is not a PDF"
        );
    }

    #[test]
    fn a_pdf_comes_back_as_text_and_the_scratch_files_are_gone() {
        if Command::new("pdftotext").arg("-v").output().is_err() {
            eprintln!("pdftotext is not installed; skipped");
            return;
        }
        let before = N.load(Ordering::Relaxed);
        let t = text(&tiny_pdf("Hello PDF")).unwrap();
        assert!(t.contains("Hello PDF"), "{t:?}");
        assert!(!scratch_from(before, "pdf").exists() && !scratch_from(before, "txt").exists());
        let mine = format!("octopus-pdf-{}-", std::process::id());
        let left: Vec<_> = fs::read_dir(std::env::temp_dir())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(&mine))
            .collect();
        assert!(left.is_empty(), "left in the temp folder: {left:?}");
        assert!(text(b"%PDF-1.4\nbroken").is_err());
    }

    fn scratch_from(n: u32, ext: &str) -> PathBuf {
        std::env::temp_dir().join(format!("octopus-pdf-{}-{n}.{ext}", std::process::id()))
    }
}
