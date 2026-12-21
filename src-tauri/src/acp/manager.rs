//! Maps app sessions onto ACP sessions running in agent processes.
//!
//! One agent process can host several ACP sessions (a fork lives in the same
//! process as its source), so connections are shared and only killed when the
//! last app session using them stops.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::agent_tasks;
use super::connection::{error_message, AcpConnection, EventSink};
use super::context_usage;
use super::elicitation::{Pending, PendingElicitations};
use super::permission_response::permission_response;
use super::pool::{IdlePool, PoolKey, PooledConnection, PooledKind};
use super::prompt_blocks::prompt_blocks;
use super::protocol::{
    capabilities_of, capabilities_value, config_options_for_webview, AcpVersion,
};
use super::terminal_auth::SignInAttempts;
use crate::private_mode::PrivateError;
use crate::pty_session::validate_cwd;
use private_errors::{is_model_command, is_model_option, model_option_ids, private_credits_error};

mod authentication;
mod elicitation_routes;
mod handshake;
mod private_errors;
mod reopen;
mod routing;
mod sign_in;

pub use elicitation_routes::{
    UrlOpener, ELICITATION_GONE, ELICITATION_INVALID_PREFIX, ELICITATION_UNDELIVERED,
};
pub(super) use handshake::{
    agent_error, auth_methods_of, auth_required_error, failure_message, initialize, open_request,
    spawn_unrouted,
};
use handshake::{is_terminal_method, started_session};
pub use reopen::{ReopenMethod, ReopenPurpose};
use routing::route_event;
use sign_in::{is_auth_required, offers_sign_in};

/// ACP protocol version this client asks for by default.
pub const PROTOCOL_VERSION: u64 = AcpVersion::V2.requested();
/// The first start of a uvx agent may download it, so allow a long handshake. (An npx agent
/// is installed beforehand and downloads nothing here.)
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(180);
pub(super) const SESSION_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Qwen Code answers the context breakdown in milliseconds; the panel waits no longer than this.
const CONTEXT_USAGE_TIMEOUT: Duration = Duration::from_secs(5);
const AGENT_TASKS_TIMEOUT: Duration = Duration::from_secs(5);
/// JSON-RPC "method not found", returned for client methods we do not offer.
const METHOD_NOT_FOUND: i64 = -32601;
/// JSON-RPC "resource not found", returned by a session-scoped request for a gone session.
const UNKNOWN_SESSION: i64 = -32002;
/// An ACP v2 request cancelled before insertion.
const REQUEST_CANCELLED: i64 = -32800;
/// What a session-scoped request for a gone session reports to the UI.
pub const SESSION_ENDED: &str = "The session has ended.";
/// What cancelling work that no longer advertises `capabilities.cancel` reports.
pub const WORK_NOT_CANCELLABLE: &str = "That work can no longer be cancelled.";
/// How long a stopped v2 session waits for `session/close`.
const SESSION_CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
/// Signing in may wait for the user to finish in a browser.
const AUTHENTICATE_TIMEOUT: Duration = Duration::from_secs(300);
/// Starts the error of a session that needs a sign-in; the agent's auth methods follow as JSON.
pub const AUTH_REQUIRED_PREFIX: &str = "ACP_AUTH_REQUIRED:";

/// How to start an ACP agent.
#[derive(Clone, PartialEq, Eq)]
pub struct AcpLaunch {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    /// A Zorvo Private session: the env holds a loopback proxy token, never the
    /// NEAR AI key. Only `private_mode::launch::private_launch` sets this.
    pub private: bool,
    /// MCP servers to pass to session/new, session/load and session/resume. Only a private launch
    /// has one; every plain launch and the probe pass none.
    pub mcp_servers: Vec<serde_json::Value>,
    /// The direction sessions open with for the agent's dynamic workflows: `Some(true)` on,
    /// `Some(false)` off, `None` to leave the agent's own configuration alone. Claude Code
    /// reads it through the adapter's `_meta` (see [`with_launch_meta`]); Qwen Code takes the
    /// launch's `QWEN_CODE_ENABLE_WORKFLOWS` or `QWEN_CODE_DISABLE_WORKFLOWS` instead.
    pub workflows: Option<bool>,
    /// The ACP version this launch asks for; the agent selects one at `initialize`.
    pub protocol: AcpVersion,
    /// `(profile id, installed version)` for the in-memory ACP version cache;
    /// `None` when the launch does not come from a profile.
    pub protocol_cache_key: Option<(String, String)>,
}

/// The `mcpServers` a session is opened with: a private launch's own (its credits server), then the
/// ones the command layer hands in (Zorvo's agent tools). A value that is not an array adds none.
/// Names are unique within a session, so a later server with a name already taken is dropped.
pub(super) fn all_servers(own: &[Value], given: &Value) -> Value {
    let given = given.as_array().map(Vec::as_slice).unwrap_or_default();
    let mut names = HashSet::new();
    let mut servers = Vec::new();
    for server in own.iter().chain(given) {
        let name = server["name"].as_str();
        if let Some(name) = name {
            if !names.insert(name.to_string()) {
                continue;
            }
        }
        servers.push(server.clone());
    }
    Value::Array(servers)
}

/// The `session/set_config_option` params. v2 names the value's kind with a
/// required `type`; v1 takes text only.
fn config_option_params(
    protocol: AcpVersion,
    is_boolean: bool,
    acp_id: &str,
    config_id: &str,
    value: &str,
) -> Result<Value, String> {
    let mut params = json!({ "sessionId": acp_id, "configId": config_id, "value": value });
    if protocol == AcpVersion::V2 {
        if is_boolean {
            let value = match value {
                "true" => json!(true),
                "false" => json!(false),
                _ => return Err("A boolean config value must be true or false".to_string()),
            };
            params["value"] = value;
            params["type"] = json!("boolean");
        } else {
            params["type"] = json!("id");
        }
    }
    Ok(params)
}

/// The `mcpServers` for a session: v2 requires a `type` discriminator on every
/// server config and only accepts stdio servers when `session.mcp.stdio` is
/// advertised; v1 has no discriminator and always supports stdio.
fn mcp_servers_for(
    version: AcpVersion,
    supports_stdio: bool,
    own: &[Value],
    given: &Value,
) -> Value {
    let servers = all_servers(own, given);
    if version == AcpVersion::V1 {
        return servers;
    }
    if !supports_stdio {
        return Value::Array(Vec::new());
    }
    let Value::Array(list) = servers else {
        return servers;
    };
    Value::Array(
        list.into_iter()
            .map(|server| match server {
                Value::Object(mut object) => {
                    object
                        .entry("type".to_string())
                        .or_insert_with(|| json!("stdio"));
                    Value::Object(object)
                }
                other => other,
            })
            .collect(),
    )
}

/// The error a session-scoped request reads as: a gone session is "session
/// ended", any other agent error keeps the method name.
fn session_failed(method: &str, error: &Value) -> String {
    if error["code"].as_i64() == Some(UNKNOWN_SESSION) {
        SESSION_ENDED.to_string()
    } else {
        format!("{} failed: {}", method, error_message(error))
    }
}

fn session_request(
    connection: &AcpConnection,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    match connection.request_raw(method, params, timeout)? {
        Ok(value) => Ok(value),
        Err(error) => Err(session_failed(method, &error)),
    }
}

fn delete_agent_session(connection: &AcpConnection, acp_session_id: &str) -> Result<(), String> {
    match connection.request_raw(
        "session/delete",
        json!({ "sessionId": acp_session_id }),
        SESSION_REQUEST_TIMEOUT,
    )? {
        Ok(_) => Ok(()),
        Err(error) if error["code"].as_i64() == Some(UNKNOWN_SESSION) => Ok(()),
        Err(error) => Err(session_failed("session/delete", &error)),
    }
}

/// The params of a request that opens a session, with the launch's `_meta` when it carries one.
/// Claude Code's adapter reads `claudeCode.options.settings` as programmatic settings, which is
/// where [`AcpLaunch::workflows`] sets its workflow setting on or off for that session alone.
pub(super) fn with_launch_meta(mut params: Value, launch: &AcpLaunch) -> Value {
    let Some(workflows) = launch.workflows else {
        return params;
    };
    params["_meta"] = json!({
        "claudeCode": { "options": { "settings": { "enableWorkflows": workflows } } }
    });
    params
}

/// Prints the environment's names only: a private launch holds a proxy token
/// in its env, and no `{:?}` may ever print it.
impl std::fmt::Debug for AcpLaunch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let env: Vec<(&str, &str)> = self
            .env
            .iter()
            .map(|(name, _)| (name.as_str(), "…"))
            .collect();
        f.debug_struct("AcpLaunch")
            .field("program", &self.program)
            .field("args", &self.args)
            .field("env", &env)
            .field("private", &self.private)
            .field("workflows", &self.workflows)
            .field("protocol", &self.protocol)
            .field("protocol_cache_key", &self.protocol_cache_key)
            .finish()
    }
}

/// What `authenticate` says for a method that signs in through a terminal.
const TERMINAL_METHOD_MESSAGE: &str = "This sign-in runs in a terminal";

/// Why opening a session failed: the agent answered with an error (its
/// message says it all), or the process or transport failed (the agent's
/// stderr helps explain that).
pub(super) enum OpenError {
    Agent(String),
    Transport(String),
}

/// What the agent reported when a session started, was reopened or was forked.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartedSession {
    pub acp_session_id: String,
    pub agent_capabilities: Value,
    pub modes: Value,
    pub models: Value,
    pub config_options: Value,
    /// The agent's slash commands from the setup response, when it sends them.
    #[serde(skip_serializing_if = "Value::is_null")]
    pub commands: Value,
    /// How an earlier session was reopened; absent for a start or a fork.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reopened_with: Option<ReopenMethod>,
    /// How this session reaches Zorvo's tools; absent when it has none. The
    /// command layer fills it in: the manager does not know.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools_path: Option<crate::agent_tools::ToolsPath>,
    /// The session has Zorvo's agent tools, not only computer use: only then may
    /// the agent be told to show a page. Filled in by the command layer too.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub agent_tools: bool,
    /// The ACP version this connection negotiated.
    pub protocol: AcpVersion,
}

/// Events for the UI, already routed to the app session they belong to.
#[derive(Debug, Clone)]
pub enum AcpEvent {
    Update {
        session_id: String,
        update: Value,
        protocol: AcpVersion,
        /// The child session the update belongs to, for ACP v2 subagents.
        child_session_id: Option<String>,
    },
    /// OpenCode's `opencode/session/child_update` notification for a background child subagent.
    ChildUpdate {
        session_id: String,
        child_update: Value,
    },
    PermissionRequest {
        session_id: String,
        child_session_id: Option<String>,
        protocol: AcpVersion,
        request_id: Value,
        params: Value,
    },
    /// The agent cancelled its pending permission request.
    PermissionCancelled {
        session_id: String,
        request_id: Value,
    },
    /// The agent cancelled its pending elicitation request.
    ElicitationCancelled { session_id: String, key: String },
    /// A v1 prompt or a v2 foreground interval ended.
    TurnEnded {
        session_id: String,
        stop_reason: Result<String, String>,
    },
    /// A v2 prompt was inserted; `messageId` is the agent's id for it.
    PromptAccepted {
        session_id: String,
        message_id: String,
        local_message_id: Option<String>,
    },
    /// A v2 prompt was refused or its reply lacked a usable message ID.
    /// Other foreground work may still be running.
    PromptRejected {
        session_id: String,
        local_message_id: Option<String>,
        error: String,
        cancelled: bool,
    },
    Exited {
        session_id: String,
        code: Option<i32>,
    },
    /// The agent asks the user for input; `key` names the request in answers.
    Elicitation {
        session_id: String,
        child_session_id: Option<String>,
        key: String,
        view: Value,
    },
    /// The agent says the URL request `key` is done.
    ElicitationComplete { session_id: String, key: String },
}

pub type AcpEventSink = Box<dyn Fn(AcpEvent) + Send + Sync>;

struct SessionEntry {
    connection: Arc<AcpConnection>,
    connection_key: u64,
    acp_session_id: String,
    agent_capabilities: Value,
    /// The sign-in methods the agent reported, offered again when it refuses a prompt.
    auth_methods: Value,
    /// The `initialize` answer of this connection, reused when sharing or parking it.
    init: Value,
    /// Present when this session's connection may be shared or parked in the warm idle pool.
    pool_key: Option<PoolKey>,
    /// The folder the session works in.
    cwd: PathBuf,
    /// A Zorvo Private session: NEAR AI's credit and key refusals are reported
    /// as `PRIVATE_CREDITS:` errors, and the session is never offered a sign-in.
    private: bool,
    /// The ids, lower-cased, of the options the agent reported in the `model`
    /// category, which a private session refuses to change.
    model_options: Vec<String>,
    /// The MCP servers the session was opened with; a native fork passes the same ones.
    mcp_servers: Vec<serde_json::Value>,
    /// The ACP version this connection negotiated at `initialize`.
    protocol: AcpVersion,
    /// Config options the agent reports as booleans (v2 `type: "boolean"`).
    boolean_options: Vec<String>,
}

/// What opening a session learned that its entry keeps: the sign-in methods
/// the agent reported, its `initialize` answer, pool key, and whether the launch was private.
struct EntryTraits {
    auth_methods: Value,
    init: Value,
    pool_key: Option<PoolKey>,
    private: bool,
    mcp_servers: Vec<serde_json::Value>,
    protocol: AcpVersion,
}

/// A child session announced with `subagent_update` on a connection.
struct ChildRoute {
    /// The app session its announced parent belongs to.
    app_session_id: String,
    /// Whether the child currently advertises `capabilities.cancel`.
    cancel: bool,
}

/// A temporary route until registration. A v2 resume needs this before the
/// answer, a new session or fork just after it. Only imports request history,
/// with an independent replay_complete marker for every stream in v2.
struct ResumeRoute {
    app_session_id: String,
    protocol: AcpVersion,
    completed_streams: Option<HashSet<String>>,
    /// Shared with the caller, since a transport failure may remove this
    /// route before the open returns.
    delivered: Option<Arc<AtomicBool>>,
}

/// A request can arrive while a session is being resumed, before its entry
/// exists. Reply only on that connection, even if the app session reopens.
struct PendingPermission {
    app_session_id: String,
    connection: Weak<AcpConnection>,
}

#[derive(Default)]
struct Routes {
    /// In-flight sign-ins and authenticated processes, scoped to this run.
    logins: HashMap<String, authentication::Login>,
    cancelled_logins: std::collections::VecDeque<String>,
    authenticated: HashMap<u64, authentication::Authenticated>,
    /// Foreground intervals started by a v2 snapshot, including during resume
    /// before the session entry exists. A prompt response never closes one.
    foreground: HashSet<(u64, String)>,
    /// app session id -> entry
    sessions: HashMap<String, SessionEntry>,
    /// (connection key, acp session id) -> app session id. Keyed by connection
    /// too: two agent processes may give their sessions the same id.
    by_acp_id: HashMap<(u64, String), String>,
    /// A v1 import routes updates only. Every v2 resume also routes current
    /// state and reestablished requests before the response.
    replaying: HashMap<(u64, String), ResumeRoute>,
    /// connection key -> app sessions currently being opened on it, for
    /// requests sent before the answer that routes each session.
    opening: HashMap<u64, HashSet<String>>,
    /// Elicitation requests not yet answered or finished.
    elicitations: PendingElicitations,
    /// Parked idle and draft pre-warmed connections available for reuse.
    pool: IdlePool,
    /// Keys with a draft pre-warm currently in flight so duplicate prewarms are skipped.
    prewarming: HashSet<PoolKey>,
    /// Request IDs are unique per connection. JSON numbers and strings are distinct.
    permissions: HashMap<(u64, Value), PendingPermission>,
    /// (connection key, child acp session id) -> parent route, for ACP v2 subagents.
    children: HashMap<(u64, String), ChildRoute>,
    /// (connection key, acp session id, kind, item id) -> app session, for items
    /// that currently advertise `capabilities.cancel`.
    cancellable: HashMap<(u64, String, String, String), String>,
}

/// A session already taken off the routes by `AcpManager::detach`: its open
/// elicitations still to answer `cancel`, and any connections to kill off-lock.
#[derive(Default)]
pub struct DetachedSession {
    requests: Vec<Pending>,
    connections: Vec<Arc<AcpConnection>>,
}

impl DetachedSession {
    /// The second half of `AcpManager::stop`.
    pub fn end(self) {
        elicitation_routes::cancel_open(self.requests);
        for connection in self.connections {
            connection.kill();
        }
    }
}

/// How often the on-demand pool reaper wakes while parked connections exist.
const REAPER_INTERVAL: Duration = Duration::from_secs(30);

pub struct AcpManager {
    routes: Arc<Mutex<Routes>>,
    sink: Arc<AcpEventSink>,
    next_connection_key: AtomicU64,
    /// Whether the on-demand pool reaper thread is currently running.
    reaper_active: Arc<AtomicBool>,
    /// Terminal sign-ins still starting, so a cancel can end them.
    sign_ins: SignInAttempts,
    /// Opens the link of an accepted URL elicitation.
    url_opener: UrlOpener,
    /// Told which agent process each session runs in, right after the
    /// process starts and before the session opens (agent tools' peer check).
    process_listener: Mutex<Option<ProcessListener>>,
    /// The next v2 prompt's idempotency key suffix; unique within the app run.
    next_prompt_key: AtomicU64,
    /// This run's key prefix, so a key is not reused after a restart.
    prompt_key_epoch: u128,
    /// `(profile id, installed version)` -> negotiated ACP version, for this run only.
    protocol_cache: Mutex<HashMap<(String, String), AcpVersion>>,
}

impl Drop for AcpManager {
    fn drop(&mut self) {
        let parked = self
            .routes
            .lock()
            .map(|mut routes| routes.pool.drain_all())
            .unwrap_or_default();
        for connection in parked {
            connection.kill();
        }
    }
}

/// Called with an app session id and the pid of the agent process it runs in.
pub type ProcessListener = Arc<dyn Fn(&str, u32) + Send + Sync>;

impl AcpManager {
    pub fn new(sink: AcpEventSink) -> Self {
        Self::with_url_opener(sink, Box::new(crate::windows::open_url))
    }

    /// A manager that opens elicitation links with `opener` (tests record them).
    pub fn with_url_opener(sink: AcpEventSink, opener: UrlOpener) -> Self {
        Self {
            routes: Arc::new(Mutex::new(Routes::default())),
            sink: Arc::new(sink),
            next_connection_key: AtomicU64::new(1),
            reaper_active: Arc::new(AtomicBool::new(false)),
            sign_ins: SignInAttempts::default(),
            url_opener: opener,
            process_listener: Mutex::new(None),
            next_prompt_key: AtomicU64::new(1),
            prompt_key_epoch: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            protocol_cache: Mutex::new(HashMap::new()),
        }
    }

    /// The version to ask for: the cached version for this agent and installed
    /// version, else the launch's own request.
    fn initial_protocol(&self, launch: &AcpLaunch) -> AcpVersion {
        if let Some(key) = &launch.protocol_cache_key {
            let cache = self
                .protocol_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(version) = cache.get(key) {
                return *version;
            }
        }
        launch.protocol
    }

    /// Remembers the version this profile and installed version negotiated, for later
    /// launches in this app run.
    fn remember_protocol(&self, launch: &AcpLaunch, version: AcpVersion) {
        if let Some(key) = &launch.protocol_cache_key {
            let mut cache = self
                .protocol_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            cache.insert(key.clone(), version);
        }
    }

    /// Drops a cached version after its fallback retry failed, so the next launch
    /// starts from the launch's own request instead of repeating the stale retry.
    fn forget_protocol(&self, launch: &AcpLaunch) {
        if let Some(key) = &launch.protocol_cache_key {
            let mut cache = self
                .protocol_cache
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            cache.remove(key);
        }
    }

    /// Who to tell which agent process each session runs in.
    pub fn set_process_listener(&self, listener: ProcessListener) {
        if let Ok(mut slot) = self.process_listener.lock() {
            *slot = Some(listener);
        }
    }

    fn tell_process(&self, app_session_id: &str, pid: Option<u32>) {
        let listener = self
            .process_listener
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let (Some(listener), Some(pid)) = (listener, pid) {
            listener(app_session_id, pid);
        }
    }

    /// The terminal sign-ins being started.
    pub fn sign_ins(&self) -> &SignInAttempts {
        &self.sign_ins
    }

    /// Starts an agent process, initializes ACP and opens a session in `cwd`,
    /// telling the agent about `mcp_servers` (an ACP `mcpServers` array).
    pub fn start(
        &self,
        app_session_id: &str,
        cwd: &str,
        launch: &AcpLaunch,
        mcp_servers: Value,
    ) -> Result<StartedSession, String> {
        self.start_with_pool(app_session_id, cwd, launch, mcp_servers, None)
    }

    /// Like [`start`](Self::start), enabling shared live reuse and warm idle pooling when
    /// `pool_tools_scope` is `Some(scope)`.
    pub fn start_with_pool(
        &self,
        app_session_id: &str,
        cwd: &str,
        launch: &AcpLaunch,
        mcp_servers: Value,
        pool_tools_scope: Option<u8>,
    ) -> Result<StartedSession, String> {
        self.open(
            app_session_id,
            cwd,
            launch,
            pool_tools_scope,
            |connection, init, key, _| {
                let version = AcpVersion::selected(init).map_err(OpenError::Agent)?;
                let capabilities = capabilities_of(init, version);
                let mut session = open_request(
                    connection,
                    init,
                    "session/new",
                    with_launch_meta(
                        json!({
                            "cwd": cwd,
                            "mcpServers": mcp_servers_for(
                                version,
                                capabilities.mcp_stdio,
                                &launch.mcp_servers,
                                &mcp_servers,
                            ),
                        }),
                        launch,
                    ),
                    launch,
                    self.route_on_answer(key, app_session_id, None, version),
                )?;
                session["configOptions"] =
                    config_options_for_webview(&session["configOptions"], version);
                started_session(session, capabilities_value(init), version)
                    .map_err(OpenError::Agent)
            },
        )
    }

    /// Pre-warms a draft agent by running `spawn` + `initialize` only (never `session/new`).
    /// No-op if a live or parked connection already matches `(cwd, launch, pool_tools_scope)`.
    pub fn prewarm(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
        pool_tools_scope: u8,
    ) -> Result<(), String> {
        validate_cwd(cwd)?;
        if launch.private {
            return Ok(());
        }
        let key = PoolKey::from_launch(cwd, launch, pool_tools_scope);
        let now = Instant::now();
        let mut expired = Vec::new();
        let should_spawn = {
            let Ok(mut routes) = self.routes.lock() else {
                return Ok(());
            };
            expired.extend(routes.pool.evict_expired(now));
            let has_live = routes
                .sessions
                .values()
                .any(|e| e.pool_key.as_ref() == Some(&key) && e.connection.is_alive());
            !has_live && !routes.pool.has_key(&key, now) && routes.prewarming.insert(key.clone())
        };
        for conn in expired {
            conn.kill();
        }
        if !should_spawn {
            return Ok(());
        }

        let mut requested = self.initial_protocol(launch);
        let mut switched = false;
        let (connection, connection_key, init) = loop {
            let connection_key = self.next_connection_key.fetch_add(1, Ordering::SeqCst);
            let spawned = AcpConnection::spawn(
                &launch.program,
                &launch.args,
                cwd,
                &launch.env,
                |connection| self.connection_sink(connection_key, connection),
            );
            let connection = match spawned {
                Ok(conn) => conn,
                Err(err) => {
                    if switched {
                        self.forget_protocol(launch);
                    }
                    if let Ok(mut routes) = self.routes.lock() {
                        routes.prewarming.remove(&key);
                    }
                    return Err(err);
                }
            };
            let init = match initialize(&connection, requested) {
                Ok(init) => init,
                Err(error) => {
                    connection.kill();
                    if !switched {
                        if let Some(next) = error.fallback(requested) {
                            switched = true;
                            requested = next;
                            continue;
                        }
                    }
                    if switched {
                        self.forget_protocol(launch);
                    }
                    if let Ok(mut routes) = self.routes.lock() {
                        routes.prewarming.remove(&key);
                    }
                    return Err(error.message);
                }
            };
            let selected = AcpVersion::selected(&init).unwrap_or(requested);
            if selected != requested {
                connection.kill();
                if !switched {
                    switched = true;
                    requested = selected;
                    continue;
                }
                self.forget_protocol(launch);
                if let Ok(mut routes) = self.routes.lock() {
                    routes.prewarming.remove(&key);
                }
                return Ok(());
            }
            self.remember_protocol(launch, selected);
            break (connection, connection_key, init);
        };

        let mut to_kill = Vec::new();
        let parked_any = {
            let Ok(mut routes) = self.routes.lock() else {
                connection.kill();
                return Ok(());
            };
            routes.prewarming.remove(&key);
            let now = Instant::now();
            let already_warm = routes
                .sessions
                .values()
                .any(|e| e.pool_key.as_ref() == Some(&key) && e.connection.is_alive())
                || routes.pool.has_key(&key, now);
            if already_warm || !connection.is_alive() {
                to_kill.push(connection);
                false
            } else {
                to_kill.extend(routes.pool.park(
                    PooledConnection {
                        connection,
                        connection_key,
                        key,
                        init,
                        kind: PooledKind::Prewarmed,
                        parked_at: now,
                    },
                    now,
                ));
                true
            }
        };
        for conn in to_kill {
            conn.kill();
        }
        if parked_any {
            self.ensure_reaper();
        }
        Ok(())
    }

    /// Evicts and kills all parked/pre-warmed connections for `program` (called on sign-in/setup).
    pub fn evict_program(&self, program: &str) {
        let evicted = self
            .routes
            .lock()
            .map(|mut routes| routes.pool.evict_program(program))
            .unwrap_or_default();
        for conn in evicted {
            conn.kill();
        }
    }

    fn ensure_reaper(&self) {
        if self
            .reaper_active
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let routes_weak = Arc::downgrade(&self.routes);
        let active = Arc::clone(&self.reaper_active);
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(REAPER_INTERVAL);
                let Some(routes) = routes_weak.upgrade() else {
                    break;
                };
                let (evicted, is_empty) = {
                    let Ok(mut guard) = routes.lock() else {
                        break;
                    };
                    let evicted = guard.pool.evict_expired(Instant::now());
                    let is_empty = guard.pool.is_empty();
                    (evicted, is_empty)
                };
                for conn in evicted {
                    conn.kill();
                }
                if is_empty {
                    // Clear the flag while the pool is locked: a park that lands after this
                    // sees `active` false and starts its own reaper, so nothing idles past the TTL.
                    let Ok(guard) = routes.lock() else {
                        break;
                    };
                    if !guard.pool.is_empty() {
                        drop(guard);
                        continue;
                    }
                    active.store(false, Ordering::SeqCst);
                    break;
                }
            }
            active.store(false, Ordering::SeqCst);
        });
    }

    /// Spawns (or reuses a warm) agent, initializes ACP, opens a session with `open_session`
    /// (which gets the connection's key) and registers it. If a reused connection fails with
    /// a transport or non-auth agent error, falls back once to spawning a fresh process
    /// unless a v2 resume has already shown the user part of the session.
    fn open(
        &self,
        app_session_id: &str,
        cwd: &str,
        launch: &AcpLaunch,
        pool_tools_scope: Option<u8>,
        open_session: impl Fn(
            &AcpConnection,
            &Value,
            u64,
            Option<Arc<AtomicBool>>,
        ) -> Result<StartedSession, OpenError>,
    ) -> Result<StartedSession, String> {
        validate_cwd(cwd)?;
        let pool_key = pool_tools_scope
            .filter(|_| !launch.private)
            .map(|scope| PoolKey::from_launch(cwd, launch, scope));

        let login = self.take_login(cwd, launch);
        let signed_in = login.is_some();
        // The baseline session methods require capabilities.session in v2.
        // Check every connection, including live, parked and just signed in.
        let open_session = |connection: &AcpConnection, init: &Value, key, delivered| {
            let version = AcpVersion::selected(init).map_err(OpenError::Agent)?;
            let capabilities = capabilities_of(init, version);
            if !capabilities.session {
                return Err(OpenError::Agent(
                    "This agent does not support ACP sessions.".into(),
                ));
            }
            if version == AcpVersion::V2 && capabilities.auth_status {
                self.check_login_for_open(connection, key, init, signed_in)?;
            }
            open_session(connection, init, key, delivered)
        };
        if let Some(key) = pool_key.as_ref().filter(|_| login.is_none()) {
            if let Some((connection, connection_key, init, was_from_pool)) = self.take_reusable(key)
            {
                self.set_opening(connection_key, app_session_id, true);
                self.tell_process(app_session_id, connection.pid());
                let delivered = Arc::new(AtomicBool::new(false));
                match open_session(
                    &connection,
                    &init,
                    connection_key,
                    Some(Arc::clone(&delivered)),
                ) {
                    Ok(started) => {
                        let protocol = AcpVersion::selected(&init).unwrap_or(launch.protocol);
                        self.remember_protocol(launch, protocol);
                        let traits = EntryTraits {
                            auth_methods: auth_methods_of(&init),
                            init,
                            pool_key: Some(key.clone()),
                            private: launch.private,
                            mcp_servers: launch.mcp_servers.clone(),
                            protocol,
                        };
                        if !self.register(
                            app_session_id,
                            &connection,
                            connection_key,
                            &started,
                            traits,
                            cwd,
                        ) {
                            self.set_opening(connection_key, app_session_id, false);
                            self.end_unused_connection(connection_key, &connection);
                            return Err("The session was stopped while it opened.".to_string());
                        }
                        self.set_opening(connection_key, app_session_id, false);
                        return Ok(started);
                    }
                    Err(error) => {
                        self.cleanup_failed_open(connection_key, app_session_id);
                        // A retry could duplicate history or bind a visible
                        // permission card to a different agent's request ID.
                        let auth_required = matches!(&error, OpenError::Agent(msg) if msg.starts_with(AUTH_REQUIRED_PREFIX));
                        if auth_required || delivered.load(Ordering::Relaxed) {
                            if was_from_pool {
                                connection.kill();
                            }
                            let (OpenError::Agent(msg) | OpenError::Transport(msg)) = error;
                            return Err(msg);
                        }
                        // Transport error or non-auth agent error on a reused connection:
                        // kill a broken pooled connection, re-park a healthy pooled one on
                        // agent refusal, and fall back once to cold spawn.
                        if was_from_pool {
                            if matches!(error, OpenError::Transport(_)) || !connection.is_alive() {
                                connection.kill();
                            } else {
                                let evicted = self
                                    .routes
                                    .lock()
                                    .map(|mut routes| {
                                        routes.pool.park(
                                            PooledConnection {
                                                connection,
                                                connection_key,
                                                key: key.clone(),
                                                init,
                                                kind: PooledKind::WarmIdle,
                                                parked_at: Instant::now(),
                                            },
                                            Instant::now(),
                                        )
                                    })
                                    .unwrap_or_default();
                                for conn in evicted {
                                    conn.kill();
                                }
                                self.ensure_reaper();
                            }
                        }
                    }
                }
            }
        }

        let (connection, connection_key, init) = if let Some(login) = login {
            self.set_opening(login.connection_key, app_session_id, true);
            (login.connection, login.connection_key, login.init)
        } else {
            self.spawn_negotiated(app_session_id, cwd, launch)?
        };
        self.tell_process(app_session_id, connection.pid());

        let started = match open_session(&connection, &init, connection_key, None) {
            Ok(started) => started,
            Err(error) => {
                self.cleanup_failed_open(connection_key, app_session_id);
                // The webview retries a missing session with session/new.
                // Keep the login on that same process for the retry.
                if let OpenError::Agent(message) = &error {
                    if signed_in
                        && message.starts_with("session/resume failed:")
                        && message.to_ascii_lowercase().contains("not found")
                        && connection.is_alive()
                    {
                        self.park_authenticated(cwd, launch, connection, connection_key, init)?;
                        return Err(message.clone());
                    }
                }
                return Err(failure_message(&connection, error));
            }
        };
        let protocol = AcpVersion::selected(&init).unwrap_or(launch.protocol);
        self.remember_protocol(launch, protocol);
        let traits = EntryTraits {
            auth_methods: auth_methods_of(&init),
            init,
            pool_key,
            private: launch.private,
            mcp_servers: launch.mcp_servers.clone(),
            protocol,
        };
        if !self.register(
            app_session_id,
            &connection,
            connection_key,
            &started,
            traits,
            cwd,
        ) {
            self.set_opening(connection_key, app_session_id, false);
            self.end_unused_connection(connection_key, &connection);
            return Err("The session was stopped while it opened.".to_string());
        }
        self.set_opening(connection_key, app_session_id, false);
        Ok(started)
    }

    /// Spawns a short-lived agent and negotiates the version for `launch`: the
    /// run cache's version for this profile/version, else `launch.protocol`.
    /// Reconnects once with the other version when the agent selects it or a
    /// `-32022` rejection lists it. `on_spawned` sees each attempt before its
    /// handshake and can cancel one. No app session is marked.
    pub(in crate::acp) fn connect_with_spawned(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
        mut on_spawned: impl FnMut(&Arc<AcpConnection>) -> bool,
        on_notification: impl Fn(&str, &Value) + Send + Sync + 'static,
    ) -> Result<(Arc<AcpConnection>, Value), String> {
        let on_notification = Arc::new(on_notification);
        let mut requested = self.initial_protocol(launch);
        let mut switched = false;
        loop {
            let sink = {
                let callback = Arc::clone(&on_notification);
                move |method: &str, params: &Value| callback(method, params)
            };
            let connection = match spawn_unrouted(cwd, launch, sink) {
                Ok(connection) => connection,
                Err(error) => {
                    if switched {
                        self.forget_protocol(launch);
                    }
                    return Err(error);
                }
            };
            if !on_spawned(&connection) {
                connection.kill();
                return Err(super::terminal_auth::CANCELLED_MESSAGE.to_string());
            }
            let init = match initialize(&connection, requested) {
                Ok(init) => init,
                Err(error) => {
                    if !switched {
                        if let Some(next) = error.fallback(requested) {
                            connection.kill();
                            switched = true;
                            requested = next;
                            continue;
                        }
                    }
                    if switched {
                        self.forget_protocol(launch);
                    }
                    return Err(failure_message(
                        &connection,
                        OpenError::Transport(error.message),
                    ));
                }
            };
            let selected = AcpVersion::selected(&init)?;
            if selected == requested {
                self.remember_protocol(launch, selected);
                return Ok((connection, init));
            }
            connection.kill();
            if !switched {
                switched = true;
                requested = selected;
                continue;
            }
            self.forget_protocol(launch);
            return Err(format!(
                "The agent selected ACP version {} but this session asked for {}",
                selected.requested(),
                requested.requested()
            ));
        }
    }

    /// [`Self::connect_with_spawned`] without a spawn callback.
    pub(in crate::acp) fn connect_with(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
        on_notification: impl Fn(&str, &Value) + Send + Sync + 'static,
    ) -> Result<(Arc<AcpConnection>, Value), String> {
        self.connect_with_spawned(cwd, launch, |_| true, on_notification)
    }

    /// [`Self::connect_with`] with no notification sink.
    pub(in crate::acp) fn connect(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
    ) -> Result<(Arc<AcpConnection>, Value), String> {
        self.connect_with(cwd, launch, |_, _| {})
    }

    fn spawn_negotiated(
        &self,
        app_session_id: &str,
        cwd: &str,
        launch: &AcpLaunch,
    ) -> Result<(Arc<AcpConnection>, u64, Value), String> {
        let mut requested = self.initial_protocol(launch);
        let mut switched = false;
        let mut connection_key = self.next_connection_key.fetch_add(1, Ordering::SeqCst);
        let mut mark_set = false;
        loop {
            let connection = match AcpConnection::spawn(
                &launch.program,
                &launch.args,
                cwd,
                &launch.env,
                |connection| self.connection_sink(connection_key, connection),
            ) {
                Ok(connection) => connection,
                Err(err) => {
                    if switched {
                        self.forget_protocol(launch);
                    }
                    if mark_set {
                        self.set_opening(connection_key, app_session_id, false);
                    }
                    return Err(err);
                }
            };
            // Marked before the handshake: a stop during a slow initialize must
            // keep the session from registering when the answer lands.
            if !mark_set {
                self.set_opening(connection_key, app_session_id, true);
                mark_set = true;
            }
            if app_session_id.starts_with("auth:") && !self.bind_login(app_session_id, &connection)
            {
                self.set_opening(connection_key, app_session_id, false);
                connection.kill();
                return Err("Sign-in cancelled.".into());
            }
            let init = match initialize(&connection, requested) {
                Ok(init) => init,
                Err(error) => {
                    if !switched {
                        if let Some(next) = error.fallback(requested) {
                            // Move the opening mark to the replacement. A stop that
                            // already removed it must keep the retry from registering.
                            let retry_key = self.next_connection_key.fetch_add(1, Ordering::SeqCst);
                            if !self.transfer_opening(connection_key, retry_key, app_session_id) {
                                connection.kill();
                                return Err("The session was stopped while it opened.".to_string());
                            }
                            connection.kill();
                            connection_key = retry_key;
                            switched = true;
                            requested = next;
                            continue;
                        }
                    }
                    if switched {
                        self.forget_protocol(launch);
                    }
                    self.set_opening(connection_key, app_session_id, false);
                    return Err(failure_message(
                        &connection,
                        OpenError::Transport(error.message),
                    ));
                }
            };
            let selected = AcpVersion::selected(&init)?;
            if selected == requested {
                self.remember_protocol(launch, selected);
                return Ok((connection, connection_key, init));
            }
            if !switched {
                let retry_key = self.next_connection_key.fetch_add(1, Ordering::SeqCst);
                if !self.transfer_opening(connection_key, retry_key, app_session_id) {
                    connection.kill();
                    return Err("The session was stopped while it opened.".to_string());
                }
                connection.kill();
                connection_key = retry_key;
                switched = true;
                requested = selected;
                continue;
            }
            self.forget_protocol(launch);
            self.set_opening(connection_key, app_session_id, false);
            connection.kill();
            return Err(format!(
                "The agent selected ACP version {} but this session asked for {}",
                selected.requested(),
                requested.requested()
            ));
        }
    }

    fn take_reusable(&self, key: &PoolKey) -> Option<(Arc<AcpConnection>, u64, Value, bool)> {
        let now = Instant::now();
        let (found, expired) = {
            let Ok(mut routes) = self.routes.lock() else {
                return None;
            };
            let live = routes
                .sessions
                .values()
                .find(|e| e.pool_key.as_ref() == Some(key) && e.connection.is_alive())
                .map(|e| (Arc::clone(&e.connection), e.connection_key, e.init.clone()));
            if let Some((connection, connection_key, init)) = live {
                let expired = routes.pool.evict_expired(now);
                (Some((connection, connection_key, init, false)), expired)
            } else {
                let (claimed, mut expired) = routes.pool.claim(key, now);
                let found = claimed.and_then(|entry| {
                    if entry.connection.is_alive() {
                        Some((entry.connection, entry.connection_key, entry.init, true))
                    } else {
                        expired.push(entry.connection);
                        None
                    }
                });
                (found, expired)
            }
        };
        for conn in expired {
            conn.kill();
        }
        found
    }

    fn cleanup_failed_open(&self, connection_key: u64, app_session_id: &str) {
        self.set_opening(connection_key, app_session_id, false);
        if let Ok(mut routes) = self.routes.lock() {
            routes
                .foreground
                .remove(&(connection_key, app_session_id.to_string()));
            routes.elicitations.take_session(app_session_id);
            routes.permissions.retain(|(key, _), request| {
                *key != connection_key || request.app_session_id != app_session_id
            });
            routes.replaying.retain(|(key, _), route| {
                *key != connection_key || route.app_session_id != app_session_id
            });
            routes.children.retain(|(key, _), child| {
                *key != connection_key || child.app_session_id != app_session_id
            });
            routes
                .cancellable
                .retain(|(key, _, _, _), owner| *key != connection_key || owner != app_session_id);
        }
    }

    /// Marks `app_session_id` as opening on `connection_key`, or clears that mark.
    fn set_opening(&self, connection_key: u64, app_session_id: &str, is_open: bool) {
        if let Ok(mut routes) = self.routes.lock() {
            if is_open {
                routes
                    .opening
                    .entry(connection_key)
                    .or_default()
                    .insert(app_session_id.to_string());
            } else if let Some(set) = routes.opening.get_mut(&connection_key) {
                set.remove(app_session_id);
                if set.is_empty() {
                    routes.opening.remove(&connection_key);
                }
            }
        }
    }

    /// Moves an opening mark to its reconnected replacement, atomically, so a
    /// stop cannot land between clearing the old key and setting the new one.
    /// False when the mark is gone: the session was stopped while it opened.
    fn transfer_opening(&self, from: u64, to: u64, app_session_id: &str) -> bool {
        let Ok(mut routes) = self.routes.lock() else {
            return false;
        };
        let Some(set) = routes.opening.get_mut(&from) else {
            return false;
        };
        if !set.contains(app_session_id) {
            return false;
        }
        set.remove(app_session_id);
        if set.is_empty() {
            routes.opening.remove(&from);
        }
        routes
            .opening
            .entry(to)
            .or_default()
            .insert(app_session_id.to_string());
        true
    }

    /// Forks `source` into a new app session hosted by the same agent process.
    pub fn fork(
        &self,
        source_app_id: &str,
        new_app_id: &str,
        cwd: &str,
        mcp_servers: Value,
    ) -> Result<StartedSession, String> {
        let (connection, connection_key, acp_id, capabilities, traits) =
            self.with_entry(source_app_id, |e| {
                (
                    Arc::clone(&e.connection),
                    e.connection_key,
                    e.acp_session_id.clone(),
                    e.agent_capabilities.clone(),
                    // The fork lives in its source's process, so it is as private as its source.
                    EntryTraits {
                        auth_methods: e.auth_methods.clone(),
                        init: e.init.clone(),
                        pool_key: e.pool_key.clone(),
                        private: e.private,
                        mcp_servers: e.mcp_servers.clone(),
                        protocol: e.protocol,
                    },
                )
            })?;
        // The UI offers fork only when the agent can, but don't rely on it.
        if !capabilities_of(&traits.init, traits.protocol).fork {
            return Err("This agent cannot fork sessions".to_string());
        }
        // A native fork lives in its source's process.
        self.tell_process(new_app_id, connection.pid());
        let private = traits.private;
        // Marked opening so a stop during the fork keeps it from registering.
        self.set_opening(connection_key, new_app_id, true);
        let supports_stdio = capabilities_of(&traits.init, traits.protocol).mcp_stdio;
        let forked = (|| -> Result<StartedSession, String> {
            let response = connection
                .request_raw_with(
                    "session/fork",
                    json!({
                        "sessionId": acp_id,
                        "cwd": cwd,
                        "mcpServers": mcp_servers_for(
                            traits.protocol,
                            supports_stdio,
                            &traits.mcp_servers,
                            &mcp_servers,
                        ),
                    }),
                    SESSION_REQUEST_TIMEOUT,
                    self.route_on_answer(connection_key, new_app_id, None, traits.protocol),
                )?
                // A private source's fork runs on NEAR AI too: its credit and key
                // refusals read as `PRIVATE_CREDITS:` like an open's.
                .map_err(|error| {
                    if error["code"].as_i64() == Some(UNKNOWN_SESSION) {
                        SESSION_ENDED.to_string()
                    } else {
                        private
                            .then(|| private_credits_error(&error))
                            .flatten()
                            .unwrap_or_else(|| {
                                format!("session/fork failed: {}", error_message(&error))
                            })
                    }
                })?;
            started_session(response, capabilities, traits.protocol)
        })();
        let started = match forked {
            Ok(started) => started,
            Err(error) => {
                self.cleanup_failed_open(connection_key, new_app_id);
                return Err(error);
            }
        };
        let registered = self.register(
            new_app_id,
            &connection,
            connection_key,
            &started,
            traits,
            cwd,
        );
        self.set_opening(connection_key, new_app_id, false);
        if !registered {
            // The fork already exists in the agent: end its turn so it does not run unowned.
            let _ = connection.notify(
                "session/cancel",
                json!({ "sessionId": started.acp_session_id }),
            );
            self.end_unused_connection(connection_key, &connection);
            return Err("The session was stopped while it forked.".to_string());
        }
        Ok(started)
    }

    /// Sends a user prompt for callers without a local transcript.
    pub fn prompt(
        &self,
        app_session_id: &str,
        text: &str,
        attachments: &[String],
    ) -> Result<(), String> {
        self.prompt_with_id(app_session_id, text, attachments, None)
    }

    /// Keep the local id in this request's response callback. It never goes
    /// to the agent, even when the response arrives after a later prompt.
    pub fn prompt_with_id(
        &self,
        app_session_id: &str,
        text: &str,
        attachments: &[String],
        local_message_id: Option<String>,
    ) -> Result<(), String> {
        let (connection, acp_id, capabilities, auth_methods, private, cwd, protocol) = self
            .with_entry(app_session_id, |e| {
                (
                    Arc::clone(&e.connection),
                    e.acp_session_id.clone(),
                    e.agent_capabilities.clone(),
                    e.auth_methods.clone(),
                    e.private,
                    e.cwd.clone(),
                    e.protocol,
                )
            })?;
        // `/model` or `/auth` would move the running process, history and all,
        // to a provider from the user's own settings, outside the TEE.
        if private && is_model_command(text) {
            return Err(PrivateError::ModelLocked.into());
        }
        let supports_images = if protocol == AcpVersion::V2 {
            capabilities["session"]["prompt"]["image"].is_object()
        } else {
            capabilities["promptCapabilities"]["image"] == Value::Bool(true)
        };
        let prompt = prompt_blocks(text, attachments, supports_images, &cwd)?;
        let mut params = json!({ "sessionId": acp_id, "prompt": prompt });
        if protocol == AcpVersion::V2 {
            let key = format!(
                "{}-{}-{}",
                app_session_id,
                self.prompt_key_epoch,
                self.next_prompt_key.fetch_add(1, Ordering::SeqCst)
            );
            params["idempotencyKey"] = json!(key);
        }
        let sink = Arc::clone(&self.sink);
        let session_id = app_session_id.to_string();
        connection.send_request(
            "session/prompt",
            params,
            Box::new(move |result| {
                // An agent can open a session signed out and refuse only the
                // prompt (Claude Code does): the UI then asks for a sign-in.
                // A private session is never asked to sign in: used-up credits
                // and a refused key come first, as `PRIVATE_CREDITS:` errors.
                let describe_error = |e: Value| {
                    if e["code"].as_i64() == Some(UNKNOWN_SESSION) {
                        SESSION_ENDED.to_string()
                    } else if let Some(credits) =
                        private.then(|| private_credits_error(&e)).flatten()
                    {
                        credits
                    } else if is_auth_required(&e, offers_sign_in(&auth_methods)) {
                        auth_required_error(&auth_methods)
                    } else {
                        error_message(&e)
                    }
                };
                let event = match (protocol, result) {
                    (AcpVersion::V1, result) => AcpEvent::TurnEnded {
                        session_id,
                        stop_reason: result
                            .map(|r| r["stopReason"].as_str().unwrap_or("end_turn").to_string())
                            .map_err(describe_error),
                    },
                    (AcpVersion::V2, Err(error)) => {
                        // On disconnect the reader fails pending requests without
                        // a JSON-RPC code. Insertion is unknown until a replay.
                        let Some(code) = error["code"].as_i64() else {
                            return;
                        };
                        AcpEvent::PromptRejected {
                            session_id,
                            local_message_id,
                            error: describe_error(error),
                            cancelled: code == REQUEST_CANCELLED,
                        }
                    }
                    (AcpVersion::V2, Ok(answer)) => {
                        match answer["messageId"].as_str().filter(|id| !id.is_empty()) {
                            Some(id) => AcpEvent::PromptAccepted {
                                session_id,
                                message_id: id.to_string(),
                                local_message_id,
                            },
                            None => AcpEvent::PromptRejected {
                                session_id,
                                local_message_id,
                                error: "The agent returned an invalid message ID. Check the conversation before retrying.".to_string(),
                                cancelled: false,
                            },
                        }
                    }
                };
                sink(event);
            }),
        )
    }

    /// Cancels one item of background work that advertises `capabilities.cancel`:
    /// a tool call or terminal on the session or a child, or a child session's
    /// own foreground work. Refuses anything that no longer advertises cancel.
    pub fn cancel_work(
        &self,
        app_session_id: &str,
        kind: &str,
        item_id: &str,
        child_session_id: Option<&str>,
    ) -> Result<(), String> {
        let (connection, root_acp_id, connection_key) =
            self.with_entry(app_session_id, |entry| {
                (
                    Arc::clone(&entry.connection),
                    entry.acp_session_id.clone(),
                    entry.connection_key,
                )
            })?;
        // A pooled connection can still have the previous entry for this app
        // session. Its replacement's grants are provisional until registration.
        let resuming = |routes: &Routes| {
            routes
                .replaying
                .values()
                .any(|route| route.app_session_id == app_session_id)
        };
        if kind == "subagent" {
            let allowed = self.routes.lock().ok().is_some_and(|routes| {
                !resuming(&routes)
                    && routes
                        .children
                        .get(&(connection_key, item_id.to_string()))
                        .is_some_and(|child| child.app_session_id == app_session_id && child.cancel)
            });
            if !allowed {
                return Err(WORK_NOT_CANCELLABLE.to_string());
            }
            return connection.notify("session/cancel", json!({ "sessionId": item_id }));
        }
        let (method, field) = match kind {
            "tool_call" => ("tool_call/cancel", "toolCallId"),
            "terminal" => ("terminal/cancel", "terminalId"),
            _ => return Err(WORK_NOT_CANCELLABLE.to_string()),
        };
        let acp_session_id = child_session_id.unwrap_or(&root_acp_id).to_string();
        let allowed = self.routes.lock().ok().is_some_and(|routes| {
            if resuming(&routes) {
                return false;
            }
            routes
                .cancellable
                .get(&(
                    connection_key,
                    acp_session_id.clone(),
                    kind.to_string(),
                    item_id.to_string(),
                ))
                .is_some_and(|owner| owner == app_session_id)
        });
        if !allowed {
            return Err(WORK_NOT_CANCELLABLE.to_string());
        }
        let params = json!({
            "sessionId": acp_session_id,
            field: item_id,
        });
        match connection.request_raw(method, params, SESSION_REQUEST_TIMEOUT)? {
            Ok(_) => {
                // The agent accepted this cancel; do not send a second one unless
                // it advertises the capability again in a later update.
                if let Ok(mut routes) = self.routes.lock() {
                    routes.cancellable.remove(&(
                        connection_key,
                        acp_session_id,
                        kind.to_string(),
                        item_id.to_string(),
                    ));
                }
                Ok(())
            }
            Err(error) if error["code"].as_i64() == Some(UNKNOWN_SESSION) => {
                Err(SESSION_ENDED.to_string())
            }
            Err(error) if error["code"].as_i64() == Some(-32602) => {
                Err(WORK_NOT_CANCELLABLE.to_string())
            }
            Err(error) => Err(session_failed(method, &error)),
        }
    }

    /// Only a v1 Stop dismisses all open forms. In v2 the agent cancels
    /// individual requests with `$/cancel_request`, including on children.
    pub fn cancel(&self, app_session_id: &str) -> Result<Vec<String>, String> {
        let (connection, acp_id, protocol) = self.with_entry(app_session_id, |entry| {
            (
                Arc::clone(&entry.connection),
                entry.acp_session_id.clone(),
                entry.protocol,
            )
        })?;
        let cancelled = match protocol {
            AcpVersion::V1 => self.cancel_open_elicitations(app_session_id),
            AcpVersion::V2 => Vec::new(),
        };
        connection.notify("session/cancel", json!({ "sessionId": acp_id }))?;
        Ok(cancelled)
    }

    /// Answers a permission request; `None` cancels it. `answers` are the typed
    /// answers of Qwen Code's `ask_user_question`, sent next to the outcome once
    /// checked (see `permission_response`).
    pub fn respond_permission(
        &self,
        app_session_id: &str,
        request_id: &Value,
        option_id: Option<&str>,
        answers: Option<&BTreeMap<String, String>>,
    ) -> Result<(), String> {
        // Checked before the connection is looked up, so bad input is refused on its own terms.
        let response = permission_response(option_id, answers)?;
        // Claim the answer under the same lock as agent cancellation. Neither
        // a racing click nor a late cancel may send a second response.
        let connection = {
            let mut routes = self.routes.lock().map_err(|_| "Session lock poisoned")?;
            let request = routes.permissions.iter().find(|((_, id), owner)| {
                id == request_id && owner.app_session_id == app_session_id
            });
            let Some((key, owner)) = request else {
                if routes.permissions.keys().any(|(_, id)| id == request_id) {
                    return Err("That request belongs to another session".to_string());
                }
                return Err(ELICITATION_GONE.to_string());
            };
            let key = key.clone();
            let connection = owner.connection.upgrade().ok_or(ELICITATION_GONE)?;
            routes.permissions.remove(&key);
            connection
        };
        connection.respond(request_id, response)
    }

    pub fn set_mode(&self, app_session_id: &str, mode_id: &str) -> Result<(), String> {
        let (connection, acp_id) = self.connection_for(app_session_id)?;
        session_request(
            &connection,
            "session/set_mode",
            json!({ "sessionId": acp_id, "modeId": mode_id }),
            SESSION_REQUEST_TIMEOUT,
        )
        .map(|_| ())
    }

    /// Sets the model of a session whose agent reported `models` (the unstable
    /// `session/set_model`; agents that moved to a model config option use
    /// `set_config_option` instead). An agent that does not know the model refuses it.
    /// A private session keeps its model and refuses with `model_locked`.
    pub fn set_model(&self, app_session_id: &str, model_id: &str) -> Result<(), String> {
        if self.is_private_session(app_session_id) {
            return Err(PrivateError::ModelLocked.into());
        }
        let (connection, acp_id) = self.connection_for(app_session_id)?;
        session_request(
            &connection,
            "session/set_model",
            json!({ "sessionId": acp_id, "modelId": model_id }),
            SESSION_REQUEST_TIMEOUT,
        )
        .map(|_| ())
    }

    /// What fills the session's context window, as Qwen Code reports it
    /// (`qwen/status/session/context_usage`, with each item). Another agent
    /// answers that it has no such method, which is an error here.
    pub fn context_usage(
        &self,
        app_session_id: &str,
    ) -> Result<context_usage::ContextBreakdown, String> {
        let (connection, acp_id) = self.connection_for(app_session_id)?;
        let answer = session_request(
            &connection,
            context_usage::CONTEXT_USAGE_METHOD,
            json!({ "sessionId": acp_id, "detail": true }),
            CONTEXT_USAGE_TIMEOUT,
        )?;
        context_usage::parse(&answer)
    }

    /// The agents Qwen Code runs in the background for the session
    /// (`qwen/status/session/tasks`). Another agent answers that it has no such
    /// method, which is an error here.
    pub fn agent_tasks(&self, app_session_id: &str) -> Result<agent_tasks::AgentTasks, String> {
        let (connection, acp_id) = self.connection_for(app_session_id)?;
        let answer = session_request(
            &connection,
            agent_tasks::TASKS_METHOD,
            json!({ "sessionId": acp_id }),
            AGENT_TASKS_TIMEOUT,
        )?;
        agent_tasks::parse(&answer)
    }

    /// Sets a session config option (e.g. the model); returns the agent's updated
    /// options. A private session refuses a model option with `model_locked`.
    pub fn set_config_option(
        &self,
        app_session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<Value, String> {
        let (connection, acp_id, protocol, is_boolean, model_locked) =
            self.with_entry(app_session_id, |e| {
                (
                    Arc::clone(&e.connection),
                    e.acp_session_id.clone(),
                    e.protocol,
                    e.boolean_options.iter().any(|id| id == config_id),
                    e.private && is_model_option(config_id, &e.model_options),
                )
            })?;
        if model_locked {
            return Err(PrivateError::ModelLocked.into());
        }
        let response = session_request(
            &connection,
            "session/set_config_option",
            config_option_params(protocol, is_boolean, &acp_id, config_id, value)?,
            SESSION_REQUEST_TIMEOUT,
        )?;
        let options = config_options_for_webview(&response["configOptions"], protocol);
        if response["configOptions"].is_array() {
            let mut routes = self
                .routes
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(entry) = routes.sessions.get_mut(app_session_id) {
                entry.boolean_options = crate::acp::protocol::boolean_options_of(&options);
            }
        }
        Ok(options)
    }

    /// Deletes the agent's session when it advertises `session/delete`. An
    /// active session uses its connection; an ended one reconnects through
    /// `launch`. A gone session (`-32002`) counts as deleted.
    pub fn delete_session(
        &self,
        app_session_id: &str,
        cwd: &str,
        acp_session_id: &str,
        launch: impl FnOnce() -> Result<AcpLaunch, String>,
    ) -> Result<(), String> {
        validate_cwd(cwd)?;
        if let Ok((connection, acp_id, supports)) = self.with_entry(app_session_id, |entry| {
            (
                Arc::clone(&entry.connection),
                entry.acp_session_id.clone(),
                capabilities_of(&entry.init, entry.protocol).delete,
            )
        }) {
            if !supports {
                return Ok(());
            }
            return delete_agent_session(&connection, &acp_id);
        }
        if acp_session_id.is_empty() {
            return Ok(());
        }
        let launch = launch()?;
        let (connection, init) = self.session_agent(cwd, &launch)?;
        let version = AcpVersion::selected(&init)?;
        let supports = capabilities_of(&init, version).delete;
        if supports {
            delete_agent_session(&connection, acp_session_id)
        } else {
            Ok(())
        }
    }

    /// Sets the agent's title for a session when it advertises
    /// `session/set_title`; an active session uses its connection, an ended
    /// one reconnects through `launch`.
    pub fn set_session_title(
        &self,
        app_session_id: &str,
        cwd: &str,
        acp_session_id: &str,
        title: &str,
        launch: impl FnOnce() -> Result<AcpLaunch, String>,
    ) -> Result<(), String> {
        validate_cwd(cwd)?;
        if let Ok((connection, acp_id, supports)) = self.with_entry(app_session_id, |entry| {
            (
                Arc::clone(&entry.connection),
                entry.acp_session_id.clone(),
                capabilities_of(&entry.init, entry.protocol).title,
            )
        }) {
            if !supports {
                return Ok(());
            }
            return session_request(
                &connection,
                "session/set_title",
                json!({ "sessionId": acp_id, "title": title }),
                SESSION_REQUEST_TIMEOUT,
            )
            .map(|_| ());
        }
        if acp_session_id.is_empty() {
            return Ok(());
        }
        let launch = launch()?;
        let (connection, init) = self.session_agent(cwd, &launch)?;
        let version = AcpVersion::selected(&init)?;
        if capabilities_of(&init, version).title {
            session_request(
                &connection,
                "session/set_title",
                json!({ "sessionId": acp_session_id, "title": title }),
                SESSION_REQUEST_TIMEOUT,
            )
            .map(|_| ())
        } else {
            Ok(())
        }
    }

    /// The agent's own id for a running session, e.g. to find the agent's log of it.
    pub fn acp_session_id(&self, app_session_id: &str) -> Option<String> {
        self.with_entry(app_session_id, |e| e.acp_session_id.clone())
            .ok()
    }

    /// Whether the running session `app_session_id` is a Zorvo Private session
    /// (false for an unknown id).
    pub fn is_private_session(&self, app_session_id: &str) -> bool {
        self.with_entry(app_session_id, |e| e.private)
            .unwrap_or(false)
    }

    /// The app session ids of every running session, in no particular order.
    pub fn session_ids(&self) -> Vec<String> {
        self.routes
            .lock()
            .map(|routes| routes.sessions.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Stops every live session and drains every parked/pre-warmed connection; returns live count.
    pub fn stop_all(&self) -> usize {
        let attempts = self
            .routes
            .lock()
            .map(|routes| routes.logins.keys().cloned().collect::<Vec<_>>())
            .unwrap_or_default();
        for attempt in attempts {
            self.cancel_authentication(&attempt);
        }
        let ids = self.session_ids();
        ids.iter().for_each(|id| self.stop(id));
        let parked = self
            .routes
            .lock()
            .map(|mut routes| routes.pool.drain_all())
            .unwrap_or_default();
        for conn in parked {
            conn.kill();
        }
        ids.len()
    }

    /// Each running session's agent pid, by session id; sessions sharing an
    /// agent each list its pid.
    pub fn root_pids(&self) -> Vec<(String, u32)> {
        let mut roots: Vec<(String, u32)> = self
            .routes
            .lock()
            .map(|routes| {
                routes
                    .sessions
                    .iter()
                    .filter_map(|(id, entry)| Some((id.clone(), entry.connection.pid()?)))
                    .collect()
            })
            .unwrap_or_default();
        roots.sort();
        roots
    }

    /// The folder of every open session, one entry per session.
    pub fn session_folders(&self) -> Vec<PathBuf> {
        // Read even a poisoned map: answering "none" could switch a branch under a live agent.
        let routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        routes
            .sessions
            .values()
            .map(|entry| entry.cwd.clone())
            .collect()
    }

    /// True while a live session's agent was started from a program under `dir`,
    /// or with a `PATH` entry under it (a prerequisite, Zorvo's uv or Node),
    /// so its files must not be deleted yet. Idle/pre-warmed pooled connections
    /// under `dir` are evicted and killed first so they never block uninstall/cleanup.
    pub fn is_running_under(&self, dir: &Path) -> bool {
        let (evicted, has_live) = {
            // Read even a poisoned map: answering "not running" could delete a live agent.
            let mut routes = self
                .routes
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let evicted = routes.pool.evict_under(dir);
            let has_live = routes.sessions.values().any(|entry| {
                let connection = &entry.connection;
                Path::new(connection.program()).starts_with(dir)
                    || connection
                        .path_entries()
                        .iter()
                        .any(|path| Path::new(path).starts_with(dir))
            });
            (evicted, has_live)
        };
        for conn in evicted {
            conn.kill();
        }
        has_live
    }

    /// Forgets the session and answers its open elicitations `cancel`; kills
    /// the agent once no other session uses it.
    pub fn stop(&self, app_session_id: &str) {
        self.detach(app_session_id).end();
    }

    /// Ends the agent process `app_session_id` runs on, whatever other
    /// session shares it (a native fork lives in its source's process), and
    /// everything that process started. For an agent that does not act on
    /// `session/cancel`. Every session on it then gets `Exited`, as when an
    /// agent dies, so each reads ended and is continued the usual way.
    pub fn end_agent(&self, app_session_id: &str) -> Result<(), String> {
        let (connection, _) = self.connection_for(app_session_id)?;
        connection.kill();
        Ok(())
    }

    /// The first half of `stop`: takes the session off the routes at once, so
    /// a session started under the same id from now on is a new one, and
    /// returns what is left to end it. The orphan sweep detaches the sessions
    /// it lists while it lists them, and ends them later, off the main thread.
    pub fn detach(&self, app_session_id: &str) -> DetachedSession {
        let Ok(mut routes) = self.routes.lock() else {
            return DetachedSession::default();
        };
        let requests = routes.elicitations.take_session(app_session_id);
        // A session stopped while it opens: later requests are cancelled.
        routes.opening.retain(|_, set| {
            set.remove(app_session_id);
            !set.is_empty()
        });
        let entry = routes.sessions.remove(app_session_id);
        routes
            .foreground
            .retain(|(_, owner)| owner != app_session_id);
        // Also the route an answer made for a session still opening, not registered yet.
        routes
            .by_acp_id
            .retain(|_, routed| routed != app_session_id);
        routes
            .children
            .retain(|_, child| child.app_session_id != app_session_id);
        routes
            .cancellable
            .retain(|_, owner| owner != app_session_id);
        // A resume stopped while updates stream: the rest goes nowhere.
        routes
            .replaying
            .retain(|_, route| route.app_session_id != app_session_id);
        // Requests still unanswered never reach the agent: its session is going away.
        routes
            .permissions
            .retain(|_, request| request.app_session_id != app_session_id);
        // A shared connection stays alive for its other sessions, and a parked one is reused:
        // in both, the turn this session was running is ended now.
        let halt = entry
            .as_ref()
            .filter(|entry| entry.connection.is_alive())
            .map(|entry| {
                (
                    Arc::clone(&entry.connection),
                    entry.acp_session_id.clone(),
                    entry.protocol,
                )
            });
        let unused = entry.filter(|entry| {
            !routes
                .sessions
                .values()
                .any(|e| e.connection_key == entry.connection_key)
        });
        let mut parked_any = false;
        let connections = match unused {
            Some(entry) => {
                if let Some(key) = entry.pool_key {
                    if entry.connection.is_alive() {
                        parked_any = true;
                        routes.pool.park(
                            PooledConnection {
                                connection: entry.connection,
                                connection_key: entry.connection_key,
                                key,
                                init: entry.init,
                                kind: PooledKind::WarmIdle,
                                parked_at: Instant::now(),
                            },
                            Instant::now(),
                        )
                    } else {
                        vec![entry.connection]
                    }
                } else {
                    vec![entry.connection]
                }
            }
            None => Vec::new(),
        };
        drop(routes);
        if let Some((connection, acp_session_id, protocol)) = halt {
            // The agent may still be working: end that turn now, so a reused process starts idle.
            if protocol == AcpVersion::V2 {
                let _ = connection.request_raw(
                    "session/close",
                    json!({ "sessionId": acp_session_id }),
                    SESSION_CLOSE_TIMEOUT,
                );
            } else {
                let _ = connection.notify("session/cancel", json!({ "sessionId": acp_session_id }));
            }
        }
        if parked_any {
            self.ensure_reaper();
        }
        DetachedSession {
            requests,
            connections,
        }
    }

    fn register(
        &self,
        app_session_id: &str,
        connection: &Arc<AcpConnection>,
        key: u64,
        started: &StartedSession,
        traits: EntryTraits,
        cwd: &str,
    ) -> bool {
        if let Ok(mut routes) = self.routes.lock() {
            // A session stopped while it opened: the answer must not bring it back.
            if !routes
                .opening
                .get(&key)
                .is_some_and(|set| set.contains(app_session_id))
            {
                return false;
            }
            let route = (key, started.acp_session_id.clone());
            routes.replaying.remove(&route);
            routes.by_acp_id.insert(route, app_session_id.to_string());
            routes.sessions.insert(
                app_session_id.to_string(),
                SessionEntry {
                    connection: Arc::clone(connection),
                    connection_key: key,
                    acp_session_id: started.acp_session_id.clone(),
                    agent_capabilities: started.agent_capabilities.clone(),
                    auth_methods: traits.auth_methods,
                    init: traits.init,
                    pool_key: traits.pool_key,
                    cwd: PathBuf::from(cwd),
                    private: traits.private,
                    model_options: model_option_ids(&started.config_options),
                    mcp_servers: traits.mcp_servers,
                    protocol: traits.protocol,
                    boolean_options: crate::acp::protocol::boolean_options_of(
                        &started.config_options,
                    ),
                },
            );
            return true;
        }
        false
    }

    /// Ends a connection that a stopped open leaves with no session of its own.
    fn end_unused_connection(&self, connection_key: u64, connection: &Arc<AcpConnection>) {
        // Recover a poisoned lock rather than guessing: the state it guards is still readable.
        let routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let shared = routes
            .sessions
            .values()
            .any(|entry| entry.connection_key == connection_key);
        drop(routes);
        if !shared {
            connection.kill();
        }
    }

    fn with_entry<T>(
        &self,
        app_session_id: &str,
        f: impl FnOnce(&SessionEntry) -> T,
    ) -> Result<T, String> {
        let routes = self
            .routes
            .lock()
            .map_err(|_| "Session lock poisoned".to_string())?;
        routes
            .sessions
            .get(app_session_id)
            .map(f)
            .ok_or_else(|| format!("Session '{}' not found", app_session_id))
    }

    fn connection_for(&self, app_session_id: &str) -> Result<(Arc<AcpConnection>, String), String> {
        self.with_entry(app_session_id, |e| {
            (Arc::clone(&e.connection), e.acp_session_id.clone())
        })
    }

    /// Routes the session an answer opens (`acp_session_id`, else the
    /// answer's `sessionId`) as the answer arrives, on the reader thread: an
    /// agent may ask about its new session in its very next message, before
    /// [`register`](Self::register) runs. Keep the negotiated protocol
    /// available until registration, unless the session has been stopped.
    fn route_on_answer(
        &self,
        connection_key: u64,
        app_session_id: &str,
        acp_session_id: Option<&str>,
        protocol: AcpVersion,
    ) -> impl FnOnce(&Value) + Send + 'static {
        let routes = Arc::clone(&self.routes);
        let app_session_id = app_session_id.to_string();
        let known = acp_session_id.map(str::to_string);
        move |answer| {
            let Some(acp_id) = known.or_else(|| answer["sessionId"].as_str().map(str::to_string))
            else {
                return;
            };
            if let Ok(mut routes) = routes.lock() {
                if !routes
                    .opening
                    .get(&connection_key)
                    .is_some_and(|set| set.contains(&app_session_id))
                {
                    return;
                }
                let key = (connection_key, acp_id);
                if protocol == AcpVersion::V2 {
                    // The reader can win a race with a timeout. Keep only a
                    // temporary route until register commits this open, so
                    // failure leaves any previously registered route intact.
                    routes.replaying.insert(
                        key,
                        ResumeRoute {
                            app_session_id,
                            protocol,
                            completed_streams: None,
                            delivered: None,
                        },
                    );
                } else {
                    routes.by_acp_id.insert(key, app_session_id);
                }
            }
        }
    }

    /// Routes one connection's events to the app sessions it hosts.
    fn connection_sink(&self, connection_key: u64, connection: Weak<AcpConnection>) -> EventSink {
        let routes = Arc::clone(&self.routes);
        let sink = Arc::clone(&self.sink);
        Arc::new(move |event| route_event(&routes, &sink, &connection, connection_key, event))
    }
}

#[cfg(test)]
mod tests;
