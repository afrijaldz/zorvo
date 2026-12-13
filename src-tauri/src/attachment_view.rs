//! A read-only view of a file the user attached.
//!
//! An attachment reaches the composer from Finder drag and drop, the file picker, or a workspace
//! file, so it often lies outside every workspace: the Files panel's rules
//! (`files::resolve_inside_root`, `files::ensure_known_workspace`) would refuse exactly the file
//! the user wants to look at. What these commands allow is bounded by the contents instead: a
//! regular file, an image or a PDF told apart by its magic bytes under the preview cap, or UTF-8
//! text without a NUL near its start under the text cap. The webview still never loads the file
//! itself: what it can show comes back over IPC, never as an absolute path it chose to serve.

use std::path::Path;

use tauri::ipc::Response;

use crate::files::{view_content, FileContent};

/// The path behind `path`, refused when it cannot name one file: empty, a control character, or
/// relative (the app's own working directory is not what the user meant).
fn file_path(path: &str) -> Result<&Path, String> {
    if path.is_empty() || path.chars().any(char::is_control) {
        return Err("That file could not be read.".to_string());
    }
    let target = Path::new(path);
    if !target.is_absolute() {
        return Err(format!("Cannot read {path:?}: not an absolute path"));
    }
    Ok(target)
}

/// An attachment as the viewer shows it: text, or why it is not shown.
pub fn view_attachment(path: &str) -> Result<FileContent, String> {
    view_content(file_path(path)?, path)
}

/// The bytes of an attached image or PDF, under the same cap as a workspace preview.
pub fn preview_attachment(path: &str) -> Result<Vec<u8>, String> {
    crate::file_preview::preview_bytes_at(file_path(path)?, path)
}

/// Reads an attached file for the read-only viewer. The path is absolute and may lie outside every
/// workspace; the contents decide what is returned.
#[tauri::command(async)]
pub fn read_attachment_file(path: String) -> Result<FileContent, String> {
    view_attachment(&path)
}

/// Returns an attached image's or PDF's bytes for the viewer.
#[tauri::command(async)]
pub fn read_attachment_preview(path: String) -> Result<Response, String> {
    preview_attachment(&path).map(Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    /// A temp folder removed when the test ends, even on panic.
    struct Temp(PathBuf);

    impl Temp {
        fn new(tag: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "zorvo-attachment-view-{tag}-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp folder");
            Self(path.canonicalize().expect("canonical temp folder"))
        }

        fn write(&self, name: &str, bytes: &[u8]) -> String {
            let path = self.0.join(name);
            fs::write(&path, bytes).expect("write file");
            path.to_str().expect("utf-8 path").to_string()
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn reads_text_that_lives_outside_a_workspace() {
        let dir = Temp::new("text");
        let path = dir.write("notes.md", b"# Notes\n\nOne line.\n");

        assert_eq!(
            view_attachment(&path).expect("text"),
            FileContent::Text {
                text: "# Notes\n\nOne line.\n".to_string(),
                size: 19
            }
        );
    }

    #[test]
    fn tells_a_pdf_from_its_header() {
        let dir = Temp::new("pdf");

        assert_eq!(
            view_attachment(&dir.write("report.pdf", b"%PDF-1.7\n1 0 obj")).expect("pdf"),
            FileContent::Preview {
                mime: "application/pdf",
                size: 16
            }
        );
    }

    #[test]
    fn refuses_a_relative_path_and_a_missing_file() {
        assert!(view_attachment("notes.md")
            .expect_err("relative")
            .contains("not an absolute path"));

        let dir = Temp::new("missing");
        let gone = dir.0.join("gone.txt");
        assert!(view_attachment(gone.to_str().unwrap()).is_err());
    }

    #[test]
    fn returns_the_bytes_of_an_attached_pdf() {
        let dir = Temp::new("bytes");
        let path = dir.write("report.pdf", b"%PDF-1.7\n1 0 obj");

        assert_eq!(
            preview_attachment(&path).expect("pdf"),
            b"%PDF-1.7\n1 0 obj"
        );
    }

    #[test]
    fn refuses_to_preview_text_as_a_picture() {
        let dir = Temp::new("not-preview");
        let path = dir.write("notes.md", b"just notes");

        assert!(preview_attachment(&path)
            .expect_err("text is not a picture")
            .contains("not an image or a PDF"));
    }
}
