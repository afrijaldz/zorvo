//! On-disk persistence for settings, recent folders, sessions, and transcripts.
//!
//! [`AppStore`] is the single place that knows where state lives and how it is
//! laid out; the rest of the app only ever sees the typed values. Writes go
//! through a temporary file and a rename so an interrupted write cannot leave a
//! half-written `state.json` behind to break the next launch.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Deserializer, Serialize};

/// The schema version written to `state.json`, bumped when the shape changes.
pub const STATE_VERSION: u32 = 2;

/// The state file inside the store root.
pub(crate) const STATE_FILE: &str = "state.json";

/// What an unreadable state file is renamed to, followed by the unix milliseconds of the move.
const CORRUPT_STATE_PREFIX: &str = "state.json.corrupt-";

/// How long after a state was lost nothing is deleted because its successor does not name it.
const LOST_STATE_GRACE_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// The scratch file a state write is staged in before it replaces [`STATE_FILE`].
pub(crate) const STATE_TMP_FILE: &str = "state.json.tmp";

/// The directory holding one JSON file of chat messages per session.
const TRANSCRIPTS_DIR: &str = "transcripts";

/// The directory session worktrees are made in.
pub(crate) const WORKTREES_DIR: &str = "worktrees";

/// The status every session is normalized to on load: no agent process
/// survives an app restart, so anything recorded as live is stale.
const STATUS_TERMINATED: &str = "terminated";

/// Longest accepted session id, in characters.
const MAX_SESSION_ID_LEN: usize = 64;

/// Everything the app restores on launch.
///
/// Missing sections default so a file written by an older build still loads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PersistedState {
    /// Schema version of the file, [`STATE_VERSION`] for anything this build writes.
    pub version: u32,
    /// User preferences that outlive a single session.
    pub settings: Settings,
    /// Folders the user opened recently, most significant to the UI first.
    pub recent_folders: Vec<RecentFolder>,
    /// Every session the UI has created, newest last.
    pub sessions: Vec<SessionRecord>,
    /// The modes and config options each ACP agent reported last, by profile
    /// id, so the composer can offer them before a session starts. Opaque to
    /// the backend.
    pub agent_options: serde_json::Map<String, serde_json::Value>,
}

impl Default for PersistedState {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            settings: Settings::default(),
            recent_folders: Vec::new(),
            sessions: Vec::new(),
            agent_options: serde_json::Map::new(),
        }
    }
}

/// User preferences restored across launches.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// The agent profile the UI preselects, or `None` to let the user choose.
    pub default_agent_id: Option<String>,
    /// Whether the first-run walkthrough has been completed.
    pub onboarding_completed: bool,
    /// `system`, `light` or `dark`; anything else follows the system.
    pub appearance: String,
    /// `credits` or `ownKey`: which key a private session spends.
    pub payment_source: String,
    /// Whether a private message is checked for secrets before sending; on unless turned off.
    pub secret_guard: bool,
    /// Whether the low-credit notice already fired below the threshold; armed again at 50.
    pub private_low_balance_notified: bool,
    /// The agent ids the user uses, or `None` when the list was never set.
    pub enabled_agents: Option<Vec<String>>,
    /// Agent ids the user removed, which are never enabled again automatically.
    pub removed_agents: Vec<String>,
    /// The registry version in use for each agent id.
    pub agent_versions: BTreeMap<String, String>,
    /// The update version already announced for each agent id.
    pub notified_updates: BTreeMap<String, String>,
    /// Agent ids that were seen signed in, so Settings and the sidebar can say
    /// "Ready" without asking the agent again. Opaque to the backend.
    pub signed_in_agents: Vec<String>,
    /// Whether a session is told about Zorvo's own tools (the MCP server, or
    /// the command path). On unless the state says `false`: a state written
    /// before the setting existed, or a value of another type, reads as on.
    #[serde(deserialize_with = "lenient_on")]
    pub agent_tools: bool,
    /// Whether agents may use apps on this Mac (computer use). Off unless the
    /// state says `true`: any other value, or none, reads as off.
    #[serde(deserialize_with = "strict_on")]
    pub computer_use: bool,
    /// Whether the sessions Zorvo starts run with the agent's dynamic
    /// workflows on or off: Claude Code's Ultracode and Qwen Code's Workflow.
    /// Off unless the state says `true`, and off forces them off even when the
    /// agent's own settings enable them.
    #[serde(deserialize_with = "strict_on")]
    pub workflows: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            default_agent_id: None,
            onboarding_completed: false,
            appearance: String::new(),
            enabled_agents: None,
            removed_agents: Vec::new(),
            agent_versions: BTreeMap::new(),
            notified_updates: BTreeMap::new(),
            signed_in_agents: Vec::new(),
            agent_tools: true,
            computer_use: false,
            workflows: false,
            payment_source: String::new(),
            secret_guard: true,
            private_low_balance_notified: false,
        }
    }
}

/// The registry agents in use until the user changes the list; matches
/// `DEFAULT_ENABLED_AGENTS` in `src/lib/enabled-agents.ts`.
pub const DEFAULT_ENABLED_AGENTS: [&str; 3] = ["claude-acp", "codex-acp", "qwen-code"];

impl Settings {
    /// The agent ids in use: the stored list, else [`DEFAULT_ENABLED_AGENTS`].
    pub fn enabled_agent_ids(&self) -> Vec<String> {
        self.enabled_agents.clone().unwrap_or_else(|| {
            DEFAULT_ENABLED_AGENTS
                .iter()
                .map(ToString::to_string)
                .collect()
        })
    }
}

/// A folder the user opened an agent in.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecentFolder {
    /// Display name, normally the folder's basename.
    pub name: String,
    /// Absolute path the agent was spawned in.
    pub path: String,
    /// When the folder was last opened, in unix milliseconds.
    pub last_opened_at: i64,
}

/// One agent session as the UI remembers it after a restart.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionRecord {
    /// Session id, also the transcript file name.
    pub id: String,
    /// Title shown in the session list.
    pub name: String,
    /// The agent profile this session was spawned from.
    pub profile_id: String,
    /// Absolute working directory the agent ran in.
    pub cwd: String,
    /// One of `running`, `idle`, `waiting_approval`, or `terminated`.
    pub status: String,
    /// Creation time in unix milliseconds.
    pub created_at: i64,
    /// When the session ended in unix milliseconds, if it ever did.
    pub ended_at: Option<i64>,
    /// The agent's exit code, if the process exited.
    pub exit_code: Option<i64>,
    /// The model the session was configured with.
    pub model: Option<String>,
    /// The reasoning effort level, when the agent supports one.
    pub effort: Option<String>,
    /// The permission mode the session ran under.
    pub permission_mode: Option<String>,
    /// The session this one was forked from, if any.
    pub forked_from: Option<String>,
    /// The agent's own session identifier, when it reported one.
    pub agent_session_id: Option<String>,
    /// How the app talks to the agent: `acp` or `pty`. Missing on sessions
    /// saved before ACP existed, which ran in a terminal.
    pub transport: Option<String>,
    /// The session id the agent assigned over ACP.
    pub acp_session_id: Option<String>,
    /// The git worktree the session runs in, when it was given one.
    #[serde(deserialize_with = "lenient_worktree")]
    pub worktree: Option<SessionWorktreeRecord>,
    /// Shown in the sidebar's Pinned section.
    #[serde(deserialize_with = "lenient_bool")]
    pub pinned: bool,
    /// When the session was archived: hidden from the session list until unarchived.
    #[serde(deserialize_with = "lenient_time")]
    pub archived_at: Option<i64>,
    /// The user renamed the session, so the agent's own titles no longer replace its name.
    #[serde(deserialize_with = "lenient_bool")]
    pub named_by_user: bool,
    /// The agent finished while the user was looking at another session.
    #[serde(deserialize_with = "lenient_bool")]
    pub has_unread: bool,
    /// The agent kept this session's earlier history when Zorvo resumed it, so the chat shows a note.
    #[serde(deserialize_with = "lenient_bool")]
    pub history_elsewhere: bool,
    /// The compare run this session belongs to, when it was started from one.
    #[serde(deserialize_with = "lenient_string")]
    pub compare_run_id: Option<String>,
    /// The session this one was delegated from, when the user delegated its task.
    #[serde(
        deserialize_with = "lenient_delegation",
        skip_serializing_if = "Option::is_none"
    )]
    pub delegated_from: Option<DelegationLinkRecord>,
    /// The session whose agent opened this one through Zorvo's tools.
    #[serde(
        deserialize_with = "lenient_opened_by",
        skip_serializing_if = "Option::is_none"
    )]
    pub opened_by: Option<OpenedByRecord>,
    /// Comments the user wrote on lines of the session's diff.
    #[serde(
        deserialize_with = "lenient_review_comments",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub review_comments: Vec<ReviewCommentRecord>,
    /// Comments the user wrote on the session's artifact pages.
    #[serde(
        deserialize_with = "lenient_artifact_comments",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub artifact_comments: Vec<ArtifactCommentRecord>,
    /// Set for a Zorvo Private session: the NEAR AI model it runs on. The key
    /// is never saved; the backend makes the launch again from the model.
    #[serde(
        deserialize_with = "lenient_private_mode",
        skip_serializing_if = "Option::is_none"
    )]
    pub private_mode: Option<PrivateModeRecord>,
    /// The last usage total the UI saved, so it survives a restart after the
    /// proxy's in-memory records are gone.
    #[serde(
        deserialize_with = "lenient_private_usage",
        skip_serializing_if = "Option::is_none"
    )]
    pub private_usage: Option<PrivateUsageRecord>,
    /// The whole line Zorvo cut the session's name from, shown when the pointer rests on the
    /// name; kept only when the name shortened it.
    #[serde(
        deserialize_with = "lenient_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub title_source: Option<String>,
    /// Branches and pull request addresses the agent made itself, which the
    /// UI reads from its shell commands.
    #[serde(
        deserialize_with = "lenient_agent_work",
        skip_serializing_if = "Option::is_none"
    )]
    pub agent_work: Option<AgentWorkRecord>,
}

/// What an agent made in a session that Zorvo did not. The UI checks the
/// values and the limits; here only the shape matters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentWorkRecord {
    #[serde(default)]
    pub branches: Vec<String>,
    #[serde(default)]
    pub pull_request_urls: Vec<String>,
}

/// What a saved Zorvo Private session remembers about its privacy mode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateModeRecord {
    /// The NEAR AI model id the session runs on.
    pub model_id: String,
    /// This session spends the user's own NEAR AI key rather than Zorvo credits.
    #[serde(default, skip_serializing_if = "is_false")]
    pub own_key: bool,
    /// The spending limit the user gave this session, in credits. Without it
    /// a restart would lose the limit and the session's own key with it.
    #[serde(
        default,
        deserialize_with = "lenient_session_cap",
        skip_serializing_if = "Option::is_none"
    )]
    pub session_cap: Option<u64>,
}

/// A saved limit, or none when it is not a whole positive number: the session
/// stays private either way.
fn lenient_session_cap<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u64>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value
        .and_then(|value| value.as_u64())
        .filter(|cap| *cap > 0))
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// What a private session used, as the frontend last saved it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateUsageRecord {
    pub credits: f64,
    pub estimated: bool,
}

/// One comment on an artifact page. The UI checks the anchor's fields and the
/// limits; here only the shape matters, and the anchor must be an object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactCommentRecord {
    pub id: String,
    pub artifact_id: String,
    pub version: i64,
    pub anchor: serde_json::Map<String, serde_json::Value>,
    pub body: String,
    pub created_at: i64,
    /// When a message holding this comment was sent.
    #[serde(
        default,
        deserialize_with = "lenient_time",
        skip_serializing_if = "Option::is_none"
    )]
    pub sent_at: Option<i64>,
    /// Set for a comment on a canvas artboard, whose `artifact_id` is then the canvas key.
    /// A comment whose `canvas` is not this shape is dropped, like one with a bad anchor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas: Option<CanvasCommentRecord>,
    /// Set for a comment on a design system, whose `artifact_id` is then the system key. A
    /// comment whose `designSystem` is not this shape is dropped, as for `canvas`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub design_system: Option<DesignSystemCommentRecord>,
}

/// Which token, component or section a design system comment is on, and the hash of what it was
/// written on. The UI checks the target's fields; here only the shape matters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignSystemCommentRecord {
    pub key: String,
    pub target: serde_json::Map<String, serde_json::Value>,
    pub hash: String,
}

/// Which artboard a canvas comment is on, and the hash of its file when it was written. All
/// three are required; a field this version does not know is ignored, as the UI's reader does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasCommentRecord {
    pub key: String,
    pub artboard_id: String,
    pub file_hash: String,
}

/// One comment on a line of a session's diff. The UI checks the values of
/// `side` and `target` and keeps the limits; here only the shape matters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCommentRecord {
    pub id: String,
    /// The path from the repository's root, as the diff lists it.
    pub file: String,
    /// The path before a rename, for a comment on a removed line.
    #[serde(
        default,
        deserialize_with = "lenient_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub old_file: Option<String>,
    pub side: String,
    pub line: i64,
    pub line_hash: String,
    pub quote: String,
    pub target: String,
    pub body: String,
    pub created_at: i64,
    /// When a message holding this comment was sent.
    #[serde(
        default,
        deserialize_with = "lenient_time",
        skip_serializing_if = "Option::is_none"
    )]
    pub sent_at: Option<i64>,
}

/// A session's worktree: the workspace it was made from, its root and branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWorktreeRecord {
    pub repo_path: String,
    pub path: String,
    pub branch: String,
    /// The commit the worktree was made from; missing on worktrees saved before it was recorded.
    #[serde(
        default,
        deserialize_with = "lenient_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub start_commit: Option<String>,
}

/// Which session's agent opened a session, and when.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedByRecord {
    pub session_id: String,
    pub at: i64,
    /// What the opener's agent calls the session; none on a link saved before handles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
}

/// How a worker's task ended: its result, when, and what it said and changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerOutcomeRecord {
    /// `succeeded` or `failed`.
    pub result: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
}

/// How a worker's last turn ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerLastTurnRecord {
    pub ended_at: i64,
    /// `finished`, `failed`, `cancelled` or `exited`.
    pub how: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// A delegated task: the session that delegated it, the task, and when it ran.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationLinkRecord {
    /// The session that delegated the task.
    pub session_id: String,
    /// The task as the user typed it.
    pub task: String,
    pub started_at: i64,
    /// When the user ended the delegation; no report is sent after it.
    pub ended_at: Option<i64>,
    /// What the opener's agent calls a worker (`worker-3`); none on other links.
    #[serde(
        default,
        deserialize_with = "lenient_worker_handle",
        skip_serializing_if = "Option::is_none"
    )]
    pub handle: Option<String>,
    #[serde(
        default,
        deserialize_with = "lenient_worker_outcome",
        skip_serializing_if = "Option::is_none"
    )]
    pub outcome: Option<WorkerOutcomeRecord>,
    #[serde(
        default,
        deserialize_with = "lenient_worker_last_turn",
        skip_serializing_if = "Option::is_none"
    )]
    pub last_turn: Option<WorkerLastTurnRecord>,
    /// When the worker's report reached the opener.
    #[serde(
        default,
        deserialize_with = "lenient_time",
        skip_serializing_if = "Option::is_none"
    )]
    pub reported_at: Option<i64>,
}

const MAX_WORKER_SUMMARY_CHARS: usize = 2000;
const MAX_WORKER_FILES: usize = 50;
const MAX_WORKER_REASON_CHARS: usize = 300;

/// Where the app keeps its data: the platform app-data dir, or a sibling
/// `<identifier>.dev` folder for a dev build. Dev and release builds share an
/// identifier, and two processes writing one data dir can lose sessions.
pub fn data_dir_for(app_data_dir: &Path, is_dev_build: bool) -> PathBuf {
    if !is_dev_build {
        return app_data_dir.to_path_buf();
    }
    let mut name = app_data_dir.file_name().unwrap_or_default().to_os_string();
    name.push(".dev");
    app_data_dir.with_file_name(name)
}

struct CachedState {
    modified: SystemTime,
    len: u64,
    state: PersistedState,
}

/// A session's attachment paths and the stamp of the transcript they came from, so a change made
/// outside `save_transcript` is noticed instead of served stale. A rewrite that keeps both the size
/// and the modified time (a coarse filesystem clock) is not noticed, which is fine while only
/// `save_transcript` writes a transcript during a run.
struct CachedAttachments {
    stamp: Option<(SystemTime, u64)>,
    paths: Vec<String>,
}

/// A file's `(modified, len)`, or None when it is gone: enough to tell a rewrite from the copy a
/// cache holds.
fn file_stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let meta = fs::metadata(path).ok()?;
    Some((meta.modified().ok()?, meta.len()))
}

/// A repository over the app's state directory.
///
/// Constructed once during setup and shared with the commands through Tauri's
/// managed state; every method is `&self` so concurrent commands are fine.
pub struct AppStore {
    root: PathBuf,
    /// Canonical workspace folders (recent folders and session folders),
    /// loaded on first use and kept current by `save_state` and
    /// `remember_workspace`, so the Files panel never re-reads the state file.
    known_workspaces: Mutex<Option<HashSet<PathBuf>>>,
    /// Cached normalized state from the last `load_state` or `save_state`, keyed by
    /// `state.json`'s `(modified, len)` so repeated reads in `acp_start_session` skip disk I/O.
    state_cache: Mutex<Option<CachedState>>,
    /// Held for each write of the state file: two saves run on separate
    /// threads would otherwise share `state.json.tmp` and could interleave.
    state_write: Mutex<()>,
    /// Held for each transcript write, so a throttled save and an immediate
    /// one of the same session never interleave.
    transcript_write: Mutex<()>,
    /// Sessions whose transcript was deleted in this run: a save that was already
    /// queued must not write the file back after the delete.
    deleted_transcripts: Mutex<HashSet<String>>,
    /// The attachment paths each session's transcript lists, so opening a file chip or a Sources row
    /// does not read and parse the whole transcript again. Filled by `save_transcript` and on the
    /// first `attachment_paths`, dropped when that session's transcript is deleted.
    attachments: Mutex<HashMap<String, CachedAttachments>>,
    /// The worktrees folder of the pre-rename data dir, whose worktrees saved
    /// sessions still use in place and may need to remove.
    legacy_worktrees_root: Option<PathBuf>,
    /// The name of the file an unreadable `state.json` was moved aside as in this run, until the
    /// window has told the user. The first load runs before the window asks, so it waits here.
    lost_state_file: Mutex<Option<String>>,
}

/// The attachment paths a transcript's messages list, in the order the user sent them.
pub fn attachments_in(messages: &[serde_json::Value]) -> Vec<String> {
    messages
        .iter()
        .flat_map(|message| {
            message
                .get("attachments")
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
        })
        .filter_map(|path| path.as_str().map(str::to_string))
        .collect()
}

/// A saved worktree, or none when it is malformed: a bad entry must not make
/// the whole state file unreadable, which would lose every saved session.
fn lenient_worktree<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<SessionWorktreeRecord>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

/// A saved private-mode record, or none when it is malformed: a session that
/// lost its record reads as an ordinary one, which is better than losing the
/// whole state file.
fn lenient_private_mode<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<PrivateModeRecord>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

/// A saved delegation link, or none when it is malformed, for the same reason
/// as [`lenient_worktree`]: one bad link must not lose every saved session.
fn lenient_delegation<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<DelegationLinkRecord>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

/// A worker handle (`worker-<n>`), or none when it is anything else.
fn lenient_worker_handle<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value
        .and_then(|value| value.as_str().map(str::to_owned))
        .filter(|handle| is_worker_handle(handle)))
}

fn is_worker_handle(handle: &str) -> bool {
    handle.strip_prefix("worker-").is_some_and(|digits| {
        !digits.is_empty()
            && !digits.starts_with('0')
            && digits.bytes().all(|byte| byte.is_ascii_digit())
    })
}

fn cut_chars(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// A worker's outcome, or none when its result or time is malformed; a bad
/// summary or file list is dropped alone, and long ones are cut.
fn lenient_worker_outcome<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<WorkerOutcomeRecord>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| {
        let result = value.get("result")?.as_str()?;
        if result != "succeeded" && result != "failed" {
            return None;
        }
        Some(WorkerOutcomeRecord {
            result: result.to_owned(),
            at: value.get("at")?.as_i64()?,
            summary: value
                .get("summary")
                .and_then(|summary| summary.as_str())
                .map(|summary| cut_chars(summary, MAX_WORKER_SUMMARY_CHARS)),
            files: value
                .get("files")
                .and_then(|files| files.as_array())
                .map(|files| {
                    files
                        .iter()
                        .filter_map(|file| file.as_str().map(str::to_owned))
                        .take(MAX_WORKER_FILES)
                        .collect()
                }),
        })
    }))
}

/// A worker's last turn, or none when its time or ending is malformed; a bad
/// reason is dropped alone, and a long one is cut.
fn lenient_worker_last_turn<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<WorkerLastTurnRecord>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| {
        let how = value.get("how")?.as_str()?;
        if !["finished", "failed", "cancelled", "exited"].contains(&how) {
            return None;
        }
        Some(WorkerLastTurnRecord {
            ended_at: value.get("endedAt")?.as_i64()?,
            how: how.to_owned(),
            reason: value
                .get("reason")
                .and_then(|reason| reason.as_str())
                .map(|reason| cut_chars(reason, MAX_WORKER_REASON_CHARS)),
        })
    }))
}

/// A saved usage total, or none when it is malformed or negative.
fn lenient_private_usage<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<PrivateUsageRecord>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value
        .and_then(|value| serde_json::from_value::<PrivateUsageRecord>(value).ok())
        .filter(|usage| usage.credits.is_finite() && usage.credits >= 0.0))
}

/// Who opened the session, or none when the value is not a whole link: a bad
/// one must not make the state file unreadable.
fn lenient_opened_by<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<OpenedByRecord>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

fn lenient_agent_work<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<AgentWorkRecord>, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(value.and_then(|value| serde_json::from_value(value).ok()))
}

/// The saved review comments, each read on its own: a field that is not a
/// list is empty and a bad item is dropped, since either would otherwise make
/// the whole state file unreadable.
fn lenient_review_comments<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<ReviewCommentRecord>, D::Error> {
    Ok(match serde_json::Value::deserialize(deserializer)? {
        serde_json::Value::Array(items) => items
            .into_iter()
            .filter_map(|item| serde_json::from_value(item).ok())
            .collect(),
        _ => Vec::new(),
    })
}

/// The saved artifact comments, each read on its own, as review comments are.
fn lenient_artifact_comments<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<ArtifactCommentRecord>, D::Error> {
    Ok(match serde_json::Value::deserialize(deserializer)? {
        serde_json::Value::Array(items) => items
            .into_iter()
            .filter_map(|item| serde_json::from_value(item).ok())
            .collect(),
        _ => Vec::new(),
    })
}

/// A flag, or false when it is not a boolean; like a bad worktree, a bad
/// flag must not make the whole state file unreadable.
fn lenient_bool<'de, D: Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_bool()
        .unwrap_or(false))
}

/// False only for a JSON `false`: a setting that is on by default stays on for
/// any other value.
fn lenient_on<'de, D: Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?.as_bool() != Some(false))
}

/// True only for a JSON `true`: a setting that is off by default stays off for
/// any other value.
fn strict_on<'de, D: Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?.as_bool() == Some(true))
}

/// A string, or none when it is not one.
fn lenient_string<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<String>, D::Error> {
    Ok(match serde_json::Value::deserialize(deserializer)? {
        serde_json::Value::String(text) => Some(text),
        _ => None,
    })
}

/// A time in unix milliseconds, or none when it is not a whole number.
fn lenient_time<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<i64>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?.as_i64())
}

/// The canonical folders a state refers to, deduplicated: recent folders,
/// session folders, and the folders saved worktrees were made from, so a
/// worktree can still be cleaned up after its source left the recents.
fn workspaces_in(state: &PersistedState) -> HashSet<PathBuf> {
    state
        .recent_folders
        .iter()
        .map(|f| f.path.as_str())
        .chain(state.sessions.iter().map(|s| s.cwd.as_str()))
        .chain(
            state
                .sessions
                .iter()
                .filter_map(|s| s.worktree.as_ref().map(|w| w.repo_path.as_str())),
        )
        .collect::<HashSet<_>>()
        .into_iter()
        .filter_map(|path| Path::new(path).canonicalize().ok())
        .collect()
}

impl AppStore {
    /// Creates a store rooted at `root`. The directory itself is created on the
    /// first write, so a read-only launch never touches the filesystem.
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            known_workspaces: Mutex::new(None),
            state_cache: Mutex::new(None),
            state_write: Mutex::new(()),
            transcript_write: Mutex::new(()),
            deleted_transcripts: Mutex::new(HashSet::new()),
            attachments: Mutex::new(HashMap::new()),
            legacy_worktrees_root: None,
            lost_state_file: Mutex::new(None),
        }
    }

    /// Also accepts worktrees under `root` when removing a session's worktree.
    pub fn with_legacy_worktrees_root(self, root: PathBuf) -> Self {
        Self {
            legacy_worktrees_root: Some(root),
            ..self
        }
    }

    /// The app's data folder.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Whether `state.json` was moved aside as unreadable in the last 30 days. The state saved
    /// since names only what the user did after the loss, on every later start too. So until
    /// they had time to put the old one back, nothing may be deleted because it is not named.
    /// A time in the future, from a clock that was wrong, counts as recent however long that
    /// lasts: keeping too much costs disk space, deleting too early costs the user's agents.
    pub fn lost_state_recently(&self) -> bool {
        let since = unix_millis_now() - LOST_STATE_GRACE_MS;
        match fs::read_dir(&self.root) {
            Ok(entries) => entries
                .flatten()
                .filter_map(|entry| moved_aside_at(&entry.file_name().to_string_lossy()))
                .any(|at| at > since),
            Err(e) if e.kind() == ErrorKind::NotFound => false,
            Err(e) => {
                eprintln!("Could not look for a lost state, so nothing is cleaned up: {e}");
                true
            }
        }
    }

    /// The name of the file an unreadable `state.json` was moved aside as in this run, once.
    /// The window asks after its load and tells the user, so the file can be put back; the
    /// first load happens in `setup`, before the window exists, which is why the name waits here.
    pub fn take_lost_state_file(&self) -> Option<String> {
        self.lost_state_file
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    /// Where session worktrees are made.
    pub fn worktrees_root(&self) -> PathBuf {
        self.root.join(WORKTREES_DIR)
    }

    /// Every folder a saved session's worktree may live in: [`Self::worktrees_root`]
    /// first, then the legacy one, if any.
    pub fn worktree_roots(&self) -> Vec<PathBuf> {
        std::iter::once(self.worktrees_root())
            .chain(self.legacy_worktrees_root.clone())
            .collect()
    }

    /// Whether `canonical_root` is one of the user's workspaces.
    pub fn is_known_workspace(&self, canonical_root: &Path) -> Result<bool, String> {
        let mut known = self
            .known_workspaces
            .lock()
            .map_err(|_| "Workspace lock poisoned".to_string())?;
        if known.is_none() {
            *known = Some(workspaces_in(&self.load_state()?));
        }
        Ok(known
            .as_ref()
            .is_some_and(|set| set.contains(canonical_root)))
    }

    /// Records a folder the user just opened, before its debounced state save lands.
    pub fn remember_workspace(&self, path: &str) -> Result<(), String> {
        let canonical = Path::new(path)
            .canonicalize()
            .map_err(|e| format!("Folder {path:?} is not accessible: {e}"))?;
        if !canonical.is_dir() {
            return Err(format!("{path:?} is not a folder"));
        }
        let mut known = self
            .known_workspaces
            .lock()
            .map_err(|_| "Workspace lock poisoned".to_string())?;
        if known.is_none() {
            *known = Some(workspaces_in(&self.load_state()?));
        }
        if let Some(set) = known.as_mut() {
            set.insert(canonical);
        }
        Ok(())
    }

    /// Loads the persisted state, or the default when nothing has been saved yet.
    ///
    /// A file that exists but cannot be parsed, or is not UTF-8, is moved aside to
    /// `state.json.corrupt-<unix millis>` and the default is returned, so one bad
    /// write cannot block every later launch and the bytes stay available. The
    /// name is kept for [`Self::take_lost_state_file`]. Sessions that were still
    /// live are normalized to `terminated` because the agent processes behind
    /// them are gone.
    pub fn load_state(&self) -> Result<PersistedState, String> {
        let path = self.root.join(STATE_FILE);
        if let Some((modified, len)) = file_stamp(&path) {
            if let Ok(guard) = self.state_cache.lock() {
                if let Some(cached) = guard.as_ref() {
                    if cached.modified == modified && cached.len == len {
                        return Ok(cached.state.clone());
                    }
                }
            }
        }

        let raw = match fs::read(&path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                if let Ok(mut guard) = self.state_cache.lock() {
                    *guard = None;
                }
                return Ok(PersistedState::default());
            }
            Err(e) => return Err(format!("Failed to read {}: {}", path.display(), e)),
        };

        let state: PersistedState = match serde_json::from_slice(&raw) {
            Ok(state) => state,
            Err(e) => {
                if let Ok(mut guard) = self.state_cache.lock() {
                    *guard = None;
                }
                self.quarantine_state(&path, &e)?;
                return Ok(PersistedState::default());
            }
        };

        let normalized = normalize_sessions(state);
        if let Some((modified, len)) = file_stamp(&path) {
            if let Ok(mut guard) = self.state_cache.lock() {
                *guard = Some(CachedState {
                    modified,
                    len,
                    state: normalized.clone(),
                });
            }
        }
        Ok(normalized)
    }

    /// Writes the state as pretty JSON, replacing any previous file atomically.
    /// Saves run one at a time, so two writes never mix in the scratch file.
    pub fn save_state(&self, state: &PersistedState) -> Result<(), String> {
        self.ensure_dir(&self.root)?;

        let json = serde_json::to_string_pretty(state)
            .map_err(|e| format!("Failed to serialize app state: {}", e))?;

        // A writer that panicked left no lock-protected data behind, only a file the next write replaces.
        let _writing = self
            .state_write
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let state_path = self.root.join(STATE_FILE);
        atomic_write(
            &state_path,
            &self.root.join(STATE_TMP_FILE),
            json.as_bytes(),
        )?;
        if let Ok(mut guard) = self.state_cache.lock() {
            *guard = file_stamp(&state_path).map(|(modified, len)| CachedState {
                modified,
                len,
                state: normalize_sessions(state.clone()),
            });
        }
        // Folders remembered this run stay known even if the save dropped them
        // from the recents; the set only grows until the next launch.
        let saved = workspaces_in(state);
        if let Ok(mut known) = self.known_workspaces.lock() {
            known.get_or_insert_with(HashSet::new).extend(saved);
        }
        Ok(())
    }

    /// Loads a session's transcript, or an empty vec when it has none yet.
    ///
    /// The messages are opaque JSON produced by the frontend, so the store never
    /// interprets them.
    pub fn load_transcript(&self, session_id: &str) -> Result<Vec<serde_json::Value>, String> {
        validate_session_id(session_id)?;
        let path = self.transcript_path(session_id);

        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(format!("Failed to read transcript '{}': {}", session_id, e)),
        };

        serde_json::from_str(&raw)
            .map_err(|e| format!("Failed to parse transcript '{}': {}", session_id, e))
    }

    /// The paths `session_id`'s transcript lists among the user's attachments, from the cache while
    /// the file has not changed since it was read.
    pub fn attachment_paths(&self, session_id: &str) -> Result<Vec<String>, String> {
        validate_session_id(session_id)?;
        let stamp = file_stamp(&self.transcript_path(session_id));
        if let Some(cached) = self.attachments.lock().ok().and_then(|cache| {
            cache
                .get(session_id)
                .filter(|cached| cached.stamp == stamp)
                .map(|cached| cached.paths.clone())
        }) {
            return Ok(cached);
        }
        let messages = self.load_transcript(session_id)?;
        let paths = attachments_in(&messages);
        self.remember_attachments(session_id, paths.clone());
        Ok(paths)
    }

    /// Keeps `paths` as what `session_id`'s transcript lists, with the file as it is now.
    fn remember_attachments(&self, session_id: &str, paths: Vec<String>) {
        let stamp = file_stamp(&self.transcript_path(session_id));
        if let Ok(mut cache) = self.attachments.lock() {
            cache.insert(session_id.to_string(), CachedAttachments { stamp, paths });
        }
    }

    /// Writes a session's transcript, replacing any previous copy atomically, and returns
    /// its size in bytes, which the UI uses to space out the next write.
    pub fn save_transcript(
        &self,
        session_id: &str,
        messages: &[serde_json::Value],
    ) -> Result<usize, String> {
        validate_session_id(session_id)?;
        if self
            .deleted_transcripts
            .lock()
            .map(|deleted| deleted.contains(session_id))
            .unwrap_or(false)
        {
            return Ok(0);
        }

        let dir = self.transcripts_dir();
        self.ensure_dir(&dir)?;

        // Compact: transcripts are rewritten often while an agent streams.
        let json = serde_json::to_string(messages)
            .map_err(|e| format!("Failed to serialize transcript '{}': {}", session_id, e))?;

        // Recovered like `state_write`: the lock only orders writes and guards
        // no data, so a panic in another save must not stop this one.
        let _guard = self
            .transcript_write
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // A delete may have landed while this save waited for the lock.
        if self
            .deleted_transcripts
            .lock()
            .map(|deleted| deleted.contains(session_id))
            .unwrap_or(false)
        {
            return Ok(0);
        }
        atomic_write(
            &self.transcript_path(session_id),
            &dir.join(unique_tmp_name(session_id)),
            json.as_bytes(),
        )?;
        self.remember_attachments(session_id, attachments_in(messages));
        Ok(json.len())
    }

    /// Removes scratch files (`*.json.tmp`) a crashed save left in the transcripts folder. A failed
    /// write removes its own scratch file, so one this old is from a run that ended mid-write; the
    /// transcripts themselves are never touched.
    pub fn clean_stale_transcripts(&self, older_than: Duration) {
        let Ok(entries) = fs::read_dir(self.transcripts_dir()) else {
            return;
        };
        let Some(cutoff) = SystemTime::now().checked_sub(older_than) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("");
            if !name.ends_with(".json.tmp") {
                continue;
            }
            let is_old = fs::metadata(&path)
                .and_then(|metadata| metadata.modified())
                .is_ok_and(|modified| modified < cutoff);
            if is_old {
                let _ = fs::remove_file(&path);
            }
        }
    }

    /// Deletes a session's transcript. A file that is already gone is success.
    pub fn delete_transcript(&self, session_id: &str) -> Result<(), String> {
        validate_session_id(session_id)?;
        if let Ok(mut deleted) = self.deleted_transcripts.lock() {
            deleted.insert(session_id.to_string());
        }
        // The same lock as a save: a save already past its check cannot recreate the file.
        let _guard = self
            .transcript_write
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Ok(mut cache) = self.attachments.lock() {
            cache.remove(session_id);
        }
        let path = self.transcript_path(session_id);

        match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!(
                "Failed to delete transcript '{}': {}",
                session_id, e
            )),
        }
    }

    /// Directory holding every transcript file.
    fn transcripts_dir(&self) -> PathBuf {
        self.root.join(TRANSCRIPTS_DIR)
    }

    /// Path of the transcript file for `session_id`.
    ///
    /// Callers must have passed [`validate_session_id`] first, since the id
    /// becomes a file name.
    fn transcript_path(&self, session_id: &str) -> PathBuf {
        self.transcripts_dir().join(format!("{}.json", session_id))
    }

    /// Creates `dir` (and its parents) with an error that names the directory.
    fn ensure_dir(&self, dir: &Path) -> Result<(), String> {
        fs::create_dir_all(dir).map_err(|e| format!("Failed to create {}: {}", dir.display(), e))
    }

    /// Moves an unparseable state file aside, keeping the bytes for inspection, and remembers
    /// its new name for the window.
    fn quarantine_state(&self, path: &Path, parse_error: &serde_json::Error) -> Result<(), String> {
        let name = format!("{CORRUPT_STATE_PREFIX}{}", unix_millis_now());
        let target = path.with_file_name(&name);

        fs::rename(path, &target).map_err(|e| {
            format!(
                "Failed to move the unreadable state file {} aside after '{}': {}",
                path.display(),
                parse_error,
                e
            )
        })?;
        *self
            .lost_state_file
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(name);
        Ok(())
    }
}

/// Rejects session ids that could escape the transcripts directory.
///
/// The id is supplied by the renderer and becomes part of a path, so only a
/// short `[A-Za-z0-9_-]` token is accepted. That rules out `../state`, `a/b`,
/// and absolute paths before any filesystem call is made.
fn validate_session_id(session_id: &str) -> Result<(), String> {
    let valid = !session_id.is_empty()
        && session_id.chars().count() <= MAX_SESSION_ID_LEN
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');

    if valid {
        Ok(())
    } else {
        Err(format!("Invalid session id '{}'", session_id))
    }
}

/// A temp file name no other write uses, not even one from a second app
/// process sharing the data dir: a shared name lets one write rename the
/// other's file away before it is renamed itself.
fn unique_tmp_name(session_id: &str) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    format!("{}.{}.{}.json.tmp", session_id, std::process::id(), n)
}

/// Writes `contents` to `tmp` then renames it over `path`.
///
/// The rename is the only visible step, so a reader sees either the old file or
/// the complete new one, never a partial write.
pub(crate) fn atomic_write(path: &Path, tmp: &Path, contents: &[u8]) -> Result<(), String> {
    let written = fs::write(tmp, contents)
        .map_err(|e| format!("Failed to write {}: {}", tmp.display(), e))
        .and_then(|()| {
            fs::rename(tmp, path)
                .map_err(|e| format!("Failed to replace {}: {}", path.display(), e))
        });
    if written.is_err() {
        // Best effort: a failed write must not leave its scratch file behind.
        let _ = fs::remove_file(tmp);
    }
    written
}

/// Marks every non-terminated session as terminated, leaving `ended_at` alone.
fn normalize_sessions(mut state: PersistedState) -> PersistedState {
    for session in &mut state.sessions {
        if session.status != STATUS_TERMINATED {
            session.status = STATUS_TERMINATED.to_string();
        }
    }
    state
}

/// When the file `file_name` names was moved aside as an unreadable state, if it is one.
fn moved_aside_at(file_name: &str) -> Option<i64> {
    file_name.strip_prefix(CORRUPT_STATE_PREFIX)?.parse().ok()
}

/// Current unix time in milliseconds, or `0` if the clock predates the epoch.
fn unix_millis_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computer_use_setting_reads_false_unless_set_to_true() {
        let missing: Settings = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(!missing.computer_use);
        let on: Settings =
            serde_json::from_value(serde_json::json!({ "computerUse": true })).unwrap();
        assert!(on.computer_use);
        let odd: Settings =
            serde_json::from_value(serde_json::json!({ "computerUse": "yes" })).unwrap();
        assert!(!odd.computer_use);
    }

    #[test]
    fn workflows_setting_reads_false_unless_set_to_true() {
        let missing: Settings = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(!missing.workflows);
        let on: Settings =
            serde_json::from_value(serde_json::json!({ "workflows": true })).unwrap();
        assert!(on.workflows);
        let odd: Settings =
            serde_json::from_value(serde_json::json!({ "workflows": "yes" })).unwrap();
        assert!(!odd.workflows);
        let written = serde_json::to_value(Settings {
            workflows: true,
            ..Settings::default()
        })
        .unwrap();
        assert_eq!(written["workflows"], true);
    }

    #[test]
    fn settings_ignore_the_removed_acp_v2_switch() {
        let old: Settings = serde_json::from_value(serde_json::json!({ "acpV2": true })).unwrap();
        assert_eq!(old, Settings::default());
    }

    /// A panic while a save holds the lock must not stop every later save:
    /// the lock only orders writes, it guards no data a panic could leave half-done.
    #[test]
    fn a_poisoned_transcript_lock_still_lets_saves_through() {
        let root = std::env::temp_dir().join(format!(
            "zorvo-store-poison-{}-{}",
            std::process::id(),
            unix_millis_now()
        ));
        let store = std::sync::Arc::new(AppStore::new(root.clone()));
        let poisoner = store.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.transcript_write.lock().unwrap();
            panic!("poison the transcript lock");
        })
        .join();
        assert!(store.transcript_write.is_poisoned());

        store
            .save_transcript(
                "s-1",
                &[serde_json::json!({ "role": "user", "content": "hi" })],
            )
            .expect("a save after the poison");

        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_deleted_transcript_is_not_written_back() {
        let root = std::env::temp_dir().join(format!(
            "zorvo-store-deleted-{}-{}",
            std::process::id(),
            unix_millis_now()
        ));
        let store = AppStore::new(root.clone());
        let messages = [serde_json::json!({ "role": "user", "content": "hi" })];
        store.save_transcript("s-1", &messages).expect("save");
        store.delete_transcript("s-1").expect("delete");

        // A save that was queued when the session was deleted must not bring the file back.
        store.save_transcript("s-1", &messages).expect("late save");

        assert!(!root.join("transcripts").join("s-1.json").exists());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn attachment_paths_come_from_the_saved_transcript_and_leave_with_it() {
        let root = std::env::temp_dir().join(format!(
            "zorvo-store-attachments-{}-{}",
            std::process::id(),
            unix_millis_now()
        ));
        let store = AppStore::new(root.clone());
        store
            .save_transcript(
                "s-1",
                &[
                    serde_json::json!({ "role": "user", "attachments": ["/w/a.png", "/w/b.pdf"] }),
                    serde_json::json!({ "role": "agent", "content": "ok" }),
                ],
            )
            .expect("save");

        assert_eq!(
            store.attachment_paths("s-1").expect("paths"),
            vec!["/w/a.png".to_string(), "/w/b.pdf".to_string()]
        );

        store.delete_transcript("s-1").expect("delete");
        assert!(store.attachment_paths("s-1").expect("gone").is_empty());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn a_transcript_rewritten_on_disk_is_read_again() {
        let root = std::env::temp_dir().join(format!(
            "zorvo-store-attachment-stale-{}-{}",
            std::process::id(),
            unix_millis_now()
        ));
        let store = AppStore::new(root.clone());
        store
            .save_transcript(
                "s-1",
                &[serde_json::json!({ "role": "user", "attachments": ["/w/a.png"] })],
            )
            .expect("save");
        assert_eq!(
            store.attachment_paths("s-1").expect("paths"),
            vec!["/w/a.png".to_string()]
        );

        // A writer outside save_transcript (a migration, a manual fix) replaces the file.
        fs::write(
            root.join("transcripts").join("s-1.json"),
            r#"[{"role":"user","attachments":["/w/b.pdf"]}]"#,
        )
        .expect("rewrite");

        assert_eq!(
            store.attachment_paths("s-1").expect("read again"),
            vec!["/w/b.pdf".to_string()]
        );
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn sweeps_scratch_files_a_crashed_save_left_behind() {
        let root = std::env::temp_dir().join(format!(
            "zorvo-store-scratch-{}-{}",
            std::process::id(),
            unix_millis_now()
        ));
        let store = AppStore::new(root.clone());
        let dir = root.join("transcripts");
        fs::create_dir_all(&dir).expect("transcripts folder");
        fs::write(dir.join("s-1.json"), "[]").expect("transcript");
        fs::write(dir.join("s-1.123.0.json.tmp"), "[]").expect("scratch");
        fs::write(dir.join("notes.tmp"), "keep").expect("another tmp file");
        fs::write(dir.join("notes.txt"), "keep").expect("other file");

        store.clean_stale_transcripts(Duration::ZERO);

        assert!(dir.join("s-1.json").exists());
        assert!(dir.join("notes.tmp").exists());
        assert!(dir.join("notes.txt").exists());
        assert!(!dir.join("s-1.123.0.json.tmp").exists());
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn history_elsewhere_survives_a_save_and_load() {
        let root = std::env::temp_dir().join(format!(
            "zorvo-store-history-{}-{}",
            std::process::id(),
            unix_millis_now()
        ));
        let store = AppStore::new(root.clone());
        let mut state = PersistedState::default();
        state.sessions.push(
            serde_json::from_value(serde_json::json!({
                "id": "s-1",
                "name": "Imported",
                "profileId": "opencode",
                "cwd": "/tmp/repo",
                "status": "terminated",
                "createdAt": 1,
                "historyElsewhere": true
            }))
            .unwrap(),
        );
        store.save_state(&state).expect("save");

        let loaded = store.load_state().expect("load");

        assert!(loaded.sessions[0].history_elsewhere);
        fs::remove_dir_all(root).ok();
    }

    #[test]
    fn load_state_caches_normalized_state_and_refreshes_on_disk_change() {
        let root = std::env::temp_dir().join(format!(
            "zorvo-store-cache-{}-{}",
            std::process::id(),
            unix_millis_now()
        ));
        let store = AppStore::new(root.clone());
        let mut state = PersistedState::default();
        state.settings.appearance = "dark".to_string();
        let session: SessionRecord = serde_json::from_value(serde_json::json!({
            "id": "s-1",
            "name": "Live",
            "profileId": "opencode",
            "cwd": "/tmp/repo",
            "status": "running",
            "createdAt": 1
        }))
        .unwrap();
        state.sessions.push(session);
        store.save_state(&state).expect("save");

        // Cached load returns normalized status ("terminated", not "running").
        let loaded = store.load_state().expect("cached load");
        assert_eq!(loaded.settings.appearance, "dark");
        assert_eq!(loaded.sessions[0].status, STATUS_TERMINATED);

        // External write with different length invalidates the cache.
        let mut updated = PersistedState::default();
        updated.settings.appearance = "light-external".to_string();
        fs::write(
            root.join(STATE_FILE),
            serde_json::to_string_pretty(&updated).unwrap(),
        )
        .unwrap();
        let reloaded = store.load_state().expect("reloaded");
        assert_eq!(reloaded.settings.appearance, "light-external");

        fs::remove_dir_all(root).ok();
    }

    fn session_json(extra: serde_json::Value) -> serde_json::Value {
        let mut value = serde_json::json!({
            "id": "s-1",
            "name": "Fix login",
            "profileId": "claude",
            "cwd": "/tmp/project",
            "status": "terminated",
            "createdAt": 1
        });
        value
            .as_object_mut()
            .expect("object")
            .extend(extra.as_object().expect("object").clone());
        value
    }

    fn comment_json(id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "file": "src/app.ts",
            "side": "new",
            "line": 12,
            "lineHash": "811c9dc5",
            "quote": "const a = 1;",
            "target": "head",
            "body": "Why not let?",
            "createdAt": 1_700_000_000_000_i64
        })
    }

    #[test]
    fn a_review_comments_field_of_the_wrong_type_loads_empty() {
        let record: SessionRecord =
            serde_json::from_value(session_json(serde_json::json!({ "reviewComments": 5 })))
                .expect("a bad reviewComments must not fail the record");

        assert!(record.review_comments.is_empty());
        assert_eq!(record.id, "s-1");
        assert_eq!(record.name, "Fix login");
    }

    #[test]
    fn a_bad_review_comment_is_dropped_and_the_good_one_kept() {
        let mut no_body = comment_json("c-2");
        no_body.as_object_mut().expect("object").remove("body");
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "reviewComments": [no_body, "text", comment_json("c-1")]
        })))
        .expect("deserialize");

        let ids: Vec<&str> = record
            .review_comments
            .iter()
            .map(|c| c.id.as_str())
            .collect();
        assert_eq!(ids, ["c-1"]);
    }

    #[test]
    fn review_comments_survive_a_save() {
        let record = SessionRecord {
            id: "s-1".to_string(),
            review_comments: vec![ReviewCommentRecord {
                id: "c-1".to_string(),
                file: "src/new.ts".to_string(),
                old_file: Some("src/old.ts".to_string()),
                side: "old".to_string(),
                line: 3,
                line_hash: "deadbeef".to_string(),
                quote: "gone".to_string(),
                target: "start".to_string(),
                body: "Keep this".to_string(),
                created_at: 10,
                sent_at: Some(20),
            }],
            ..SessionRecord::default()
        };

        let value = serde_json::to_value(&record).expect("serialize");
        let back: SessionRecord = serde_json::from_value(value.clone()).expect("deserialize");

        assert_eq!(back, record);
        let saved = &value["reviewComments"][0];
        assert_eq!(saved["oldFile"], "src/old.ts");
        assert_eq!(saved["sentAt"], 20);
        assert_eq!(saved["lineHash"], "deadbeef");
        assert_eq!(saved["createdAt"], 10);
    }

    fn artifact_comment_json(id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "artifactId": "a-0123456789abcdef",
            "version": 2,
            "anchor": { "kind": "text", "quote": "Annual", "before": "", "after": "" },
            "body": "Make this a badge.",
            "createdAt": 10,
            "sentAt": 20,
        })
    }

    #[test]
    fn artifact_comments_survive_a_save() {
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "artifactComments": [artifact_comment_json("ac-1")]
        })))
        .expect("deserialize");

        let value = serde_json::to_value(&record).expect("serialize");

        assert_eq!(value["artifactComments"][0], artifact_comment_json("ac-1"));
        let back: SessionRecord = serde_json::from_value(value).expect("deserialize again");
        assert_eq!(back, record);
    }

    #[test]
    fn an_artifact_comments_field_of_the_wrong_type_loads_empty() {
        let record: SessionRecord =
            serde_json::from_value(session_json(serde_json::json!({ "artifactComments": 5 })))
                .expect("a bad artifactComments must not fail the record");
        assert!(record.artifact_comments.is_empty());

        let mut no_anchor = artifact_comment_json("ac-2");
        no_anchor.as_object_mut().expect("object").remove("anchor");
        let mut text_anchor = artifact_comment_json("ac-3");
        text_anchor["anchor"] = serde_json::json!("text");
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "artifactComments": [no_anchor, text_anchor, artifact_comment_json("ac-1")]
        })))
        .expect("deserialize");
        let ids: Vec<&str> = record
            .artifact_comments
            .iter()
            .map(|c| c.id.as_str())
            .collect();
        assert_eq!(ids, ["ac-1"]);
    }

    #[test]
    fn keeps_a_canvas_comment_and_drops_a_bad_one() {
        let mut canvas = artifact_comment_json("ac-1");
        canvas["artifactId"] = serde_json::json!("c-0123456789abcdef");
        canvas["version"] = serde_json::json!(0);
        canvas["anchor"] = serde_json::json!({ "kind": "artboard" });
        canvas["canvas"] = serde_json::json!({
            "key": "c-0123456789abcdef",
            "artboardId": "pay-b",
            "fileHash": "ab".repeat(32),
        });
        let mut not_an_object = canvas.clone();
        not_an_object["id"] = serde_json::json!("ac-2");
        not_an_object["canvas"] = serde_json::json!("pay-b");
        let mut missing_hash = canvas.clone();
        missing_hash["id"] = serde_json::json!("ac-3");
        missing_hash["canvas"]
            .as_object_mut()
            .expect("object")
            .remove("fileHash");

        let mut extra_field = canvas.clone();
        extra_field["id"] = serde_json::json!("ac-5");
        extra_field["canvas"]["later"] = serde_json::json!(true);

        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "artifactComments": [canvas.clone(), not_an_object, missing_hash, extra_field]
        })))
        .expect("deserialize");

        let ids: Vec<&str> = record
            .artifact_comments
            .iter()
            .map(|c| c.id.as_str())
            .collect();
        // An unknown field inside `canvas` is dropped, not the comment.
        assert_eq!(ids, ["ac-1", "ac-5"]);
        assert!(
            serde_json::to_value(&record.artifact_comments[1]).expect("serialize")["canvas"]
                .get("later")
                .is_none()
        );
        let value = serde_json::to_value(&record).expect("serialize");
        assert_eq!(value["artifactComments"][0], canvas);
        // A page comment writes no `canvas` field.
        let page: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "artifactComments": [artifact_comment_json("ac-4")]
        })))
        .expect("deserialize");
        let value = serde_json::to_value(&page).expect("serialize");
        assert!(value["artifactComments"][0].get("canvas").is_none());
    }

    #[test]
    fn an_empty_artifact_comments_list_is_not_written() {
        let value = serde_json::to_value(SessionRecord {
            id: "s-1".to_string(),
            ..SessionRecord::default()
        })
        .expect("serialize");
        assert!(value.get("artifactComments").is_none());
    }

    #[test]
    fn a_private_mode_record_round_trips_as_camel_case() {
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "privateMode": { "modelId": "Qwen/Qwen3.8-27B" }
        })))
        .expect("deserialize");

        assert_eq!(
            record.private_mode,
            Some(PrivateModeRecord {
                model_id: "Qwen/Qwen3.8-27B".to_string(),
                own_key: false,
                session_cap: None,
            })
        );
        let value = serde_json::to_value(&record).expect("serialize");
        assert_eq!(value["privateMode"]["modelId"], "Qwen/Qwen3.8-27B");
    }

    #[test]
    fn a_private_mode_record_can_say_the_users_own_key() {
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "privateMode": { "modelId": "Qwen/Qwen3.8-27B", "ownKey": true }
        })))
        .expect("deserialize");

        assert_eq!(
            record.private_mode,
            Some(PrivateModeRecord {
                model_id: "Qwen/Qwen3.8-27B".to_string(),
                own_key: true,
                session_cap: None,
            })
        );
        let value = serde_json::to_value(&record).expect("serialize");
        assert_eq!(value["privateMode"]["ownKey"], true);
    }

    #[test]
    fn a_private_mode_record_keeps_the_session_limit() {
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "privateMode": { "modelId": "Qwen/Qwen3.8-27B", "sessionCap": 200 }
        })))
        .expect("deserialize");

        assert_eq!(
            record
                .private_mode
                .as_ref()
                .and_then(|mode| mode.session_cap),
            Some(200)
        );
        let value = serde_json::to_value(&record).expect("serialize");
        assert_eq!(value["privateMode"]["sessionCap"], 200);
    }

    #[test]
    fn a_malformed_session_limit_keeps_the_session_private() {
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "privateMode": { "modelId": "Qwen/Qwen3.8-27B", "sessionCap": "lots" }
        })))
        .expect("deserialize");

        let mode = record.private_mode.expect("still private");
        assert_eq!(mode.session_cap, None);
    }

    #[test]
    fn a_title_source_round_trips_and_a_malformed_one_is_dropped() {
        let line = "Read the file \"/Users/mac/Library/Application Support/x/state.json\" please";
        let record: SessionRecord =
            serde_json::from_value(session_json(serde_json::json!({ "titleSource": line })))
                .expect("deserialize");
        assert_eq!(record.title_source.as_deref(), Some(line));
        let saved = serde_json::to_value(&record).expect("serialize");
        assert_eq!(saved["titleSource"], line);

        let malformed: SessionRecord =
            serde_json::from_value(session_json(serde_json::json!({ "titleSource": 42 })))
                .expect("a bad field never drops the session");
        assert_eq!(malformed.title_source, None);
        let saved = serde_json::to_value(&malformed).expect("serialize");
        assert!(saved.get("titleSource").is_none());
    }

    #[test]
    fn a_private_usage_record_round_trips_as_camel_case() {
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "privateUsage": { "credits": 12.5, "estimated": true }
        })))
        .expect("deserialize");

        assert_eq!(
            record.private_usage,
            Some(PrivateUsageRecord {
                credits: 12.5,
                estimated: true,
            })
        );
        let value = serde_json::to_value(&record).expect("serialize");
        assert_eq!(value["privateUsage"]["credits"], 12.5);
        assert_eq!(value["privateUsage"]["estimated"], true);
    }

    #[test]
    fn a_malformed_private_mode_loads_as_none_and_keeps_the_session() {
        for bad in [
            serde_json::json!("x"),
            serde_json::json!(5),
            serde_json::json!({}),
            serde_json::json!({ "modelId": 3 }),
            serde_json::Value::Null,
        ] {
            let record: SessionRecord =
                serde_json::from_value(session_json(serde_json::json!({ "privateMode": bad })))
                    .expect("a bad privateMode must not fail the record");

            assert_eq!(record.private_mode, None, "{bad}");
            assert_eq!(record.id, "s-1");
            assert_eq!(record.name, "Fix login");
        }
    }

    #[test]
    fn a_session_without_private_mode_does_not_write_the_field() {
        let value = serde_json::to_value(SessionRecord::default()).expect("serialize");

        assert!(value.get("privateMode").is_none(), "{value}");
    }

    #[test]
    fn an_empty_review_comments_list_is_not_written() {
        let value = serde_json::to_value(SessionRecord::default()).expect("serialize");

        assert!(value.get("reviewComments").is_none(), "{value}");
    }

    #[test]
    fn a_delegated_from_link_survives_a_save() {
        let record = SessionRecord {
            id: "s-1".to_string(),
            delegated_from: Some(DelegationLinkRecord {
                session_id: "s-a".to_string(),
                task: "Do it".to_string(),
                started_at: 5,
                ended_at: Some(9),
                ..DelegationLinkRecord::default()
            }),
            ..SessionRecord::default()
        };

        let value = serde_json::to_value(&record).expect("serialize");
        let back: SessionRecord = serde_json::from_value(value.clone()).expect("deserialize");

        assert_eq!(back, record);
        assert_eq!(value["delegatedFrom"]["sessionId"], "s-a");
    }

    #[test]
    fn a_link_with_the_worker_fields_survives_a_save() {
        let record = SessionRecord {
            id: "s-1".to_string(),
            delegated_from: Some(DelegationLinkRecord {
                session_id: "s-a".to_string(),
                task: "Do it".to_string(),
                started_at: 5,
                ended_at: None,
                handle: Some("worker-2".to_string()),
                outcome: Some(WorkerOutcomeRecord {
                    result: "succeeded".to_string(),
                    at: 9,
                    summary: Some("Done".to_string()),
                    files: Some(vec!["a.ts".to_string()]),
                }),
                last_turn: Some(WorkerLastTurnRecord {
                    ended_at: 10,
                    how: "finished".to_string(),
                    reason: None,
                }),
                reported_at: Some(11),
            }),
            ..SessionRecord::default()
        };

        let value = serde_json::to_value(&record).expect("serialize");
        let back: SessionRecord = serde_json::from_value(value.clone()).expect("deserialize");

        assert_eq!(back, record);
        assert_eq!(value["delegatedFrom"]["handle"], "worker-2");
        assert_eq!(value["delegatedFrom"]["lastTurn"]["endedAt"], 10);
        assert_eq!(value["delegatedFrom"]["reportedAt"], 11);
    }

    #[test]
    fn a_malformed_worker_field_is_dropped_and_the_link_kept() {
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "delegatedFrom": {
                "sessionId": "s-a", "task": "Do it", "startedAt": 5,
                "handle": 7,
                "outcome": { "result": "maybe", "at": 9 },
                "lastTurn": { "endedAt": "x", "how": "finished" },
                "reportedAt": "soon"
            }
        })))
        .expect("bad worker fields must not fail the record");

        let link = record.delegated_from.expect("the link is kept");
        assert_eq!(link.session_id, "s-a");
        assert_eq!(link.handle, None);
        assert_eq!(link.outcome, None);
        assert_eq!(link.last_turn, None);
        assert_eq!(link.reported_at, None);
    }

    #[test]
    fn a_handle_of_another_shape_is_dropped() {
        for handle in ["session-1", "worker-0", "worker-x", "Worker-1"] {
            let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
                "delegatedFrom": { "sessionId": "s-a", "task": "x", "startedAt": 5, "handle": handle }
            })))
            .expect("deserialize");

            assert_eq!(
                record.delegated_from.expect("link").handle,
                None,
                "{handle}"
            );
        }
    }

    #[test]
    fn a_long_summary_reason_and_file_list_are_cut_on_load() {
        let files: Vec<String> = (0..60).map(|i| format!("f{i}")).collect();
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "delegatedFrom": {
                "sessionId": "s-a", "task": "x", "startedAt": 5,
                "outcome": { "result": "failed", "at": 9, "summary": "x".repeat(2500), "files": files },
                "lastTurn": { "endedAt": 10, "how": "failed", "reason": "y".repeat(400) }
            }
        })))
        .expect("deserialize");

        let link = record.delegated_from.expect("link");
        let outcome = link.outcome.expect("outcome");
        assert_eq!(outcome.summary.expect("summary").chars().count(), 2000);
        assert_eq!(outcome.files.expect("files").len(), 50);
        assert_eq!(
            link.last_turn
                .expect("last turn")
                .reason
                .expect("reason")
                .chars()
                .count(),
            300
        );
    }

    #[test]
    fn a_multibyte_summary_is_cut_by_characters() {
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "delegatedFrom": {
                "sessionId": "s-a", "task": "x", "startedAt": 5,
                "outcome": { "result": "failed", "at": 9, "summary": "é".repeat(2500) }
            }
        })))
        .expect("deserialize");

        let summary = record
            .delegated_from
            .expect("link")
            .outcome
            .expect("outcome")
            .summary
            .expect("summary");
        assert_eq!(summary.chars().count(), 2000);
    }

    #[test]
    fn a_delegated_from_field_of_the_wrong_shape_loads_none() {
        for delegated_from in [serde_json::json!(5), serde_json::json!({ "task": "x" })] {
            let record: SessionRecord = serde_json::from_value(session_json(
                serde_json::json!({ "delegatedFrom": delegated_from }),
            ))
            .expect("a bad delegatedFrom must not fail the record");

            assert_eq!(record.delegated_from, None);
            assert_eq!(record.id, "s-1");
            assert_eq!(record.name, "Fix login");
        }
    }

    #[test]
    fn no_delegated_from_is_not_written() {
        let value = serde_json::to_value(SessionRecord::default()).expect("serialize");

        assert!(value.get("delegatedFrom").is_none(), "{value}");
    }

    #[test]
    fn keeps_a_design_system_comment_and_drops_a_bad_one() {
        let mut good = artifact_comment_json("ac-1");
        good["artifactId"] = serde_json::json!("d-0123456789abcdef");
        good["version"] = serde_json::json!(0);
        good["anchor"] = serde_json::json!({ "kind": "system" });
        good["designSystem"] = serde_json::json!({
            "key": "d-0123456789abcdef",
            "target": { "kind": "token", "name": "accent" },
            "hash": "ab12",
        });
        let mut bad = good.clone();
        bad["id"] = serde_json::json!("ac-2");
        bad["designSystem"] =
            serde_json::json!({ "key": "d-0123456789abcdef", "target": "accent" });
        let record: SessionRecord = serde_json::from_value(session_json(serde_json::json!({
            "artifactComments": [good.clone(), bad]
        })))
        .expect("deserialize");
        let ids: Vec<&str> = record
            .artifact_comments
            .iter()
            .map(|c| c.id.as_str())
            .collect();
        assert_eq!(ids, ["ac-1"]);
        let value = serde_json::to_value(&record).expect("serialize");
        assert_eq!(value["artifactComments"][0], good);
    }
}
