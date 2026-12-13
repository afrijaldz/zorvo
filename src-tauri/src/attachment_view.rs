//! A read-only view of a file the user attached.
//!
//! An attachment reaches the composer from Finder drag and drop, the file picker, or a workspace
//! file, so it often lies outside every workspace: the Files panel's rules
//! (`files::resolve_inside_root`, `files::ensure_known_workspace`) would refuse exactly the file
//! the user wants to look at. These commands read only a path the session's saved transcript lists
//! as one of its attachments (`store::AppStore::attachment_paths`, cached per session so a click
//! does not re-read the whole transcript), so the webview can never name a file the user did not
//! send. What a file may show is still bounded by its contents: a regular file, an image or a PDF
//! told apart by its magic bytes under the preview cap, or UTF-8 text without a NUL near its start
//! under the text cap. The webview never loads the file itself: what it can show comes back over IPC.
//!
//! A refusal never repeats the path, as with every other path the UI sends.

use std::path::Path;

use tauri::ipc::Response;
use tauri::State;

use crate::files::{view_content, FileContent};
use crate::store::AppStore;

/// Said when the path is not one of the session's attachments, or its transcript cannot be read.
const NOT_ATTACHED: &str = "That file is not attached to this session.";
/// Said when an attached file cannot be read: gone, a folder, or not permitted.
const READ_FAILED: &str = "That file could not be read.";
/// Said when an attached image or PDF cannot be read for the preview.
const SHOW_FAILED: &str = "That file could not be shown.";

/// The path behind `path`, refused when it cannot name one file: empty, a control character, or
/// relative (the app's own working directory is not what the user meant).
fn file_path(path: &str) -> Result<&Path, String> {
    if path.is_empty() || path.chars().any(char::is_control) {
        return Err(READ_FAILED.to_string());
    }
    let target = Path::new(path);
    if !target.is_absolute() {
        return Err(READ_FAILED.to_string());
    }
    Ok(target)
}

/// Whether `sent` and `path` name the same path: a trailing slash or a repeated separator does not
/// matter, and nothing is resolved, so a symlink the user sent authorizes only its own path.
fn same_file(sent: &str, path: &str) -> bool {
    Path::new(sent) == Path::new(path)
}

/// Whether `paths`, the session's attachments, lists `path`. The UI passes the string the transcript
/// stored (`message.attachments`), so comparing as paths is enough and no resolution is needed.
pub fn has_attachment(paths: &[String], path: &str) -> bool {
    paths.iter().any(|sent| same_file(sent, path))
}

/// Refuses `path` unless the session's transcript lists it as an attachment.
fn ensure_attached(store: &AppStore, session_id: &str, path: &str) -> Result<(), String> {
    let paths = store
        .attachment_paths(session_id)
        .map_err(|_| NOT_ATTACHED.to_string())?;
    if has_attachment(&paths, path) {
        Ok(())
    } else {
        Err(NOT_ATTACHED.to_string())
    }
}

/// An attachment as the viewer shows it: text, or why it is not shown.
pub fn view_attachment(path: &str) -> Result<FileContent, String> {
    view_content(file_path(path)?, path).map_err(|_| READ_FAILED.to_string())
}

/// The bytes of an attached image or PDF, under the same cap as a workspace preview.
pub fn preview_attachment(path: &str) -> Result<Vec<u8>, String> {
    crate::file_preview::preview_bytes_at(file_path(path)?, path)
        .map_err(|_| SHOW_FAILED.to_string())
}

/// Reads an attached file for the read-only viewer. The path is absolute and may lie outside every
/// workspace, but it must be one the session already sent.
#[tauri::command(async)]
pub fn read_attachment_file(
    store: State<'_, AppStore>,
    session_id: String,
    path: String,
) -> Result<FileContent, String> {
    ensure_attached(&store, &session_id, &path)?;
    view_attachment(&path)
}

/// Returns an attached image's or PDF's bytes for the viewer, under the same session check.
#[tauri::command(async)]
pub fn read_attachment_preview(
    store: State<'_, AppStore>,
    session_id: String,
    path: String,
) -> Result<Response, String> {
    ensure_attached(&store, &session_id, &path)?;
    preview_attachment(&path).map(Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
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
    fn finds_an_attachment_in_the_sent_messages_only() {
        let messages = vec![
            json!({ "role": "user", "attachments": ["/w/a.png", "/w/report.pdf"] }),
            json!({ "role": "agent", "content": "done" }),
        ];
        let sent = crate::store::attachments_in(&messages);

        assert!(has_attachment(&sent, "/w/report.pdf"));
        assert!(!has_attachment(&sent, "/w/other.pdf"));
        assert!(!has_attachment(&[], "/w/a.png"));
        assert!(!has_attachment(
            &crate::store::attachments_in(&[json!({ "role": "user" })]),
            "/w/a.png"
        ));
    }

    #[test]
    fn matches_a_trailing_slash_but_not_another_alias() {
        assert!(same_file("/w/report.pdf", "/w/report.pdf/"));
        assert!(same_file("/w//report.pdf", "/w/report.pdf"));
        assert!(!same_file("/w/report.pdf", "/w/other.pdf"));

        let dir = Temp::new("same-file");
        let file = dir.write("report.pdf", b"%PDF-1.7");
        #[cfg(unix)]
        {
            let link = dir.0.join("latest.pdf");
            std::os::unix::fs::symlink(&file, &link).expect("symlink");
            // The user sent the link; its target is another path and stays unread.
            assert!(!same_file(&file, link.to_str().unwrap()));
        }
    }

    #[test]
    fn a_refusal_never_repeats_the_path() {
        let dir = Temp::new("refusals");
        let gone = dir.0.join("gone.txt");

        assert_eq!(
            view_attachment(gone.to_str().unwrap()).expect_err("missing"),
            READ_FAILED
        );
        assert_eq!(
            view_attachment("notes.md").expect_err("relative"),
            READ_FAILED
        );
        assert_eq!(
            preview_attachment(&dir.write("notes.md", b"just notes")).expect_err("not a picture"),
            SHOW_FAILED
        );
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
}
