//! Tauri commands and the event bridge for ACP sessions.
//!
//! The webview names a profile; the backend decides which program runs, from
//! the detected profile, with the user's login-shell environment.

use std::collections::BTreeMap;
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::State;

use super::manager::{AcpEvent, AcpLaunch, AcpManager, ReopenPurpose, StartedSession};
use super::pool::{TOOLS_SCOPE_AGENT_TOOLS, TOOLS_SCOPE_MCP, TOOLS_SCOPE_NONE};
use super::private_sessions::{note_if_private, open_session, without_private};
use super::probe::{ProbedAgent, SignInProbe};
use super::protocol::AcpVersion;
use super::qwen_log::{self, QwenApiError};
use super::session_list::ListedSessions;
use super::terminal_auth::{is_sign_in_terminal_id, CANCELLED_MESSAGE};
use crate::agent_tools::commands::{
    forget_if_failed, servers_for_session, tools_for_session, with_tools_env, SessionTools,
};
use crate::agent_tools::{path::path_for, AgentTools, ToolsPath};
use crate::env_resolver::cached_user_env;
use crate::files::ensure_known_workspace;
use crate::installer::commands::versions_in_use;
use crate::private_mode::launch::{ensure_qwen, offered_model, private_launch};
use crate::private_mode::service::PrivateMode;
use crate::private_mode::{PrivateError, PRIVATE_CREDITS_PREFIX};
use crate::profiles::{agent_profile_from, with_system_tools, AgentProfile};
use crate::pty_session::PtySessionManager;
use crate::registry::{
    self,
    resolve::{canonical_agent_id, missing_reason, SystemTools},
};
use crate::store::AppStore;

/// The single event channel the UI listens on for every ACP session.
pub const ACP_EVENT: &str = "acp-event";

// JavaScript rounds integers outside this range. Escape the prefix itself
// so a string chosen by an agent never collides with an encoded number.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const PERMISSION_ID_PREFIX: &str = "zorvo:acp:id:";

fn permission_id_for_ui(id: &Value) -> Value {
    let magnitude = id.as_i64().map(i64::unsigned_abs).or_else(|| id.as_u64());
    if magnitude.is_some_and(|n| n > MAX_SAFE_INTEGER) {
        return Value::String(format!("{PERMISSION_ID_PREFIX}{id}"));
    }
    if let Some(text) = id.as_str().filter(|s| s.starts_with(PERMISSION_ID_PREFIX)) {
        return Value::String(format!("{PERMISSION_ID_PREFIX}{text}"));
    }
    id.clone()
}

fn permission_id_from_ui(id: Value) -> Result<Value, String> {
    let Some(encoded) = id
        .as_str()
        .and_then(|s| s.strip_prefix(PERMISSION_ID_PREFIX))
    else {
        return Ok(id);
    };
    if encoded.starts_with(PERMISSION_ID_PREFIX) {
        return Ok(Value::String(encoded.to_string()));
    }
    // Only accept the canonical encoding we sent, never an alias for a safe ID.
    encoded
        .parse::<serde_json::Number>()
        .ok()
        .map(Value::Number)
        .filter(|number| permission_id_for_ui(number) == id)
        .ok_or_else(|| "Invalid permission request ID".to_string())
}

/// The JSON the UI receives for one manager event.
pub fn event_payload(event: &AcpEvent) -> Value {
    match event {
        AcpEvent::Update {
            session_id,
            update,
            protocol,
            child_session_id,
        } => {
            let mut payload = json!({
                "sessionId": session_id,
                "kind": "update",
                "update": without_images(update),
                "protocol": protocol,
            });
            if let Some(child_session_id) = child_session_id {
                payload["childSessionId"] = json!(child_session_id);
            }
            payload
        }
        AcpEvent::ChildUpdate {
            session_id,
            child_update,
        } => {
            json!({ "sessionId": session_id, "kind": "child-update", "childUpdate": without_child_images(child_update) })
        }
        AcpEvent::PermissionRequest {
            session_id,
            child_session_id,
            protocol,
            request_id,
            params,
        } => {
            let mut payload = json!({
                "sessionId": session_id,
                "kind": "permission",
                "requestId": permission_id_for_ui(request_id),
                "toolCall": without_tool_images(&params["toolCall"]),
                "options": params["options"],
            });
            if *protocol == AcpVersion::V2 {
                payload["protocol"] = json!(protocol);
                for field in ["title", "description"] {
                    if let Some(text) = params[field].as_str() {
                        payload[field] = json!(text);
                    }
                }
                if let Some(child) = child_session_id {
                    payload["childSessionId"] = json!(child);
                }
                if params["subject"].is_object() {
                    let mut subject = params["subject"].clone();
                    if let Some(tool) = subject.get_mut("toolCall") {
                        *tool = without_tool_images(tool);
                    }
                    payload["subject"] = subject;
                }
            }
            payload
        }
        AcpEvent::TurnEnded {
            session_id,
            stop_reason,
        } => match stop_reason {
            Ok(reason) => {
                json!({ "sessionId": session_id, "kind": "turn-end", "stopReason": reason })
            }
            Err(error) => json!({ "sessionId": session_id, "kind": "turn-end", "error": error }),
        },
        AcpEvent::PromptAccepted {
            session_id,
            message_id,
            local_message_id,
        } => json!({
            "sessionId": session_id,
            "kind": "prompt-accepted",
            "messageId": message_id,
            "localMessageId": local_message_id,
        }),
        AcpEvent::PromptRejected {
            session_id,
            local_message_id,
            error,
            cancelled,
        } => json!({
            "sessionId": session_id,
            "kind": "prompt-rejected",
            "localMessageId": local_message_id,
            "error": error,
            "cancelled": cancelled,
        }),
        AcpEvent::PermissionCancelled {
            session_id,
            request_id,
        } => json!({
            "sessionId": session_id,
            "kind": "permission-cancelled",
            "requestId": permission_id_for_ui(request_id),
        }),
        AcpEvent::ElicitationCancelled { session_id, key } => json!({
            "sessionId": session_id,
            "kind": "elicitation-cancelled",
            "key": key,
        }),
        AcpEvent::Exited { session_id, code } => {
            json!({ "sessionId": session_id, "kind": "exit", "code": code })
        }
        AcpEvent::Elicitation {
            session_id,
            child_session_id,
            key,
            view,
        } => {
            let mut payload = json!({ "sessionId": session_id, "kind": "elicitation", "key": key, "request": view });
            if let Some(child) = child_session_id {
                payload["childSessionId"] = json!(child);
            }
            payload
        }
        AcpEvent::ElicitationComplete { session_id, key } => {
            json!({ "sessionId": session_id, "kind": "elicitation-complete", "key": key })
        }
    }
}

/// Whether `value` is an image content block, bare or wrapped as ACP wraps a
/// tool's content (`{ type: "content", content: { type: "image" } }`).
fn is_image_block(value: &Value) -> bool {
    let is_image = |block: &Value| block["type"] == "image" && block["data"].is_string();
    is_image(value) || (value["type"] == "content" && is_image(&value["content"]))
}

fn drop_images(value: &mut Value) {
    match value {
        Value::Array(items) => {
            items.retain(|item| !is_image_block(item));
            items.iter_mut().for_each(drop_images);
        }
        Value::Object(fields) => fields.values_mut().for_each(drop_images),
        _ => {}
    }
}

/// A tool update without its images: the webview shows none (a screenshot an
/// agent took of the user's apps stays out of the page and its transcript),
/// and the text the tool returned stays. Other updates pass as they are.
fn without_images(update: &Value) -> Value {
    let is_tool_update = matches!(
        update["sessionUpdate"].as_str(),
        Some("tool_call" | "tool_call_update")
    );
    if !is_tool_update {
        return update.clone();
    }
    without_tool_images(update)
}

fn without_tool_images(update: &Value) -> Value {
    let mut stripped = update.clone();
    for key in ["content", "rawOutput"] {
        if let Some(part) = stripped.get_mut(key) {
            // Some agents send a tool's raw output as JSON inside a string.
            let unpacked = part
                .as_str()
                .filter(|text| text.contains("\"image\""))
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
                .filter(|parsed| parsed.is_object() || parsed.is_array());
            if let Some(mut parsed) = unpacked {
                if is_image_block(&parsed) {
                    parsed = Value::Null;
                } else {
                    drop_images(&mut parsed);
                }
                *part = Value::String(parsed.to_string());
            } else if is_image_block(part) {
                *part = Value::Null;
            } else {
                drop_images(part);
            }
        }
    }
    stripped
}

/// Applies [`without_images`] to the nested `update` of an `opencode/session/child_update` payload.
fn without_child_images(child_update: &Value) -> Value {
    if child_update["type"].as_str() != Some("update") {
        return child_update.clone();
    }
    let Some(nested) = child_update.get("update") else {
        return child_update.clone();
    };
    let mut stripped = child_update.clone();
    stripped["update"] = without_images(nested);
    stripped
}

/// Resolves how to launch an installed ACP agent for `profile_id` (a legacy
/// id is mapped first), at the version in `versions` when the catalog has it.
fn launch_for(profile_id: &str, versions: &BTreeMap<String, String>) -> Result<AcpLaunch, String> {
    launch_of(resolved_profile(profile_id, versions)?)
}

/// The profile `profile_id` launches from, at `versions`, on this Mac now.
fn resolved_profile(
    profile_id: &str,
    versions: &BTreeMap<String, String>,
) -> Result<AgentProfile, String> {
    with_system_tools(|catalog, tools| profile_to_launch(catalog, tools, profile_id, versions))
}

/// How to launch `profile` with the user's environment and the registry's variables.
fn launch_of(profile: AgentProfile) -> Result<AcpLaunch, String> {
    // A GUI app does not inherit the login shell's PATH, so hand the agent the
    // user's real environment (nvm, Homebrew, ...).
    let user_env = || {
        cached_user_env()
            .map(|m| m.into_iter().collect())
            .unwrap_or_default()
    };
    // Stands in for the login shell's PATH when that could not be read.
    let process_path = std::env::var("PATH").ok();
    launch_from(profile, user_env, process_path.as_deref(), |id, version| {
        registry::catalog().launch_env(id, version)
    })
}

/// The profile that launches `profile_id` (a legacy id is mapped first) from
/// `catalog` and `tools`.
fn profile_to_launch(
    catalog: &registry::Catalog,
    tools: &SystemTools,
    profile_id: &str,
    versions: &BTreeMap<String, String>,
) -> Result<AgentProfile, String> {
    let id = canonical_agent_id(profile_id);
    agent_profile_from(catalog, tools, id, versions).ok_or_else(|| {
        match catalog.unsupported_agent_name(id, versions) {
            Some(name) => format!("{name} is not available for this Mac"),
            None => format!("Unknown agent profile '{profile_id}'"),
        }
    })
}

/// How to launch `profile` over ACP, or why it cannot run. The agent gets
/// `user_env` with the profile's dirs around its `PATH` (`process_path` when
/// `user_env` has none), and then the variables `registry_env` gives for its
/// id and version; both are read only once the profile can run.
fn launch_from(
    profile: AgentProfile,
    user_env: impl FnOnce() -> BTreeMap<String, String>,
    process_path: Option<&str>,
    registry_env: impl FnOnce(&str, &str) -> BTreeMap<String, String>,
) -> Result<AcpLaunch, String> {
    if let Some(reason) = missing_reason(&profile) {
        return Err(reason);
    }
    if !profile.detected {
        return Err(format!("{} is not installed", profile.name));
    }
    let program = profile
        .acp_program_path
        .ok_or_else(|| format!("Could not locate the program that runs {}", profile.name))?;
    let mut env = user_env();
    // Zorvo's runtime and prerequisite dirs go around the user's PATH. Without
    // the login shell's env, the process PATH stands in (as in
    // `agent_profiles`) rather than leave the agent only Zorvo's dirs.
    if let Some(path) = agent_path(
        &profile.acp_path_prepend,
        env.get("PATH").map(String::as_str),
        process_path,
        &profile.acp_path_append,
    ) {
        env.insert("PATH".to_string(), path);
    }
    if let Some(version) = &profile.version {
        env.extend(registry_env(&profile.id, version));
    }
    let protocol_cache_key = Some((
        profile.id.clone(),
        profile.version.clone().unwrap_or_default(),
    ));
    Ok(AcpLaunch {
        program,
        args: profile.acp_args,
        env: env.into_iter().collect(),
        private: false,
        mcp_servers: Vec::new(),
        workflows: None,
        protocol: AcpVersion::V2,
        protocol_cache_key,
    })
}

/// `prepend`, the user's `PATH` entries, then `append`, joined with `:`;
/// `None` when there is nothing to add, so the user's `PATH` is left alone.
/// Without the login shell's `PATH` the process `PATH` stands in (as in
/// `agent_profiles`), so the agent still finds `git` and `sh`.
fn agent_path(
    prepend: &[String],
    login_path: Option<&str>,
    process_path: Option<&str>,
    append: &[String],
) -> Option<String> {
    if prepend.is_empty() && append.is_empty() {
        return None;
    }
    let user_entries = login_path
        .or(process_path)
        .unwrap_or_default()
        .split(':')
        .filter(|entry| !entry.is_empty());
    let entries: Vec<&str> = prepend
        .iter()
        .map(String::as_str)
        .chain(user_entries)
        .chain(append.iter().map(String::as_str))
        .collect();
    Some(entries.join(":"))
}

/// [`launch_for`] at the versions the user has in use.
fn launch_with_store(store: &AppStore, profile_id: &str) -> Result<AcpLaunch, String> {
    launch_for(profile_id, &versions_in_use(store))
}

/// [`launch_with_store`] for an agent that runs in `cwd`, which must be one of
/// the user's workspaces: a folder they opened, a session's folder or a
/// session worktree (remembered when it is made).
fn launch_in_workspace(store: &AppStore, cwd: &str, profile_id: &str) -> Result<AcpLaunch, String> {
    ensure_known_workspace(cwd, |path| store.is_known_workspace(path))?;
    let state = store.load_state()?;
    Ok(with_workflows(
        launch_with_store(store, profile_id)?,
        profile_id,
        state.settings.workflows,
    ))
}

/// Claude Code's registry id; its legacy id maps to it.
const CLAUDE_ACP_ID: &str = "claude-acp";
/// Qwen Code's registry id; its legacy id maps to it.
const QWEN_CODE_ID: &str = "qwen-code";
/// Qwen Code's switch for dynamic workflows, which its own settings also carry.
const QWEN_WORKFLOWS_ENV: &str = "QWEN_CODE_ENABLE_WORKFLOWS";
/// Qwen Code's override that wins over its settings and the variable above.
const QWEN_NO_WORKFLOWS_ENV: &str = "QWEN_CODE_DISABLE_WORKFLOWS";

/// `launch` with the user's Workflows switch applied, in both directions. Qwen Code takes
/// it as an environment variable (`QWEN_CODE_ENABLE_WORKFLOWS` or
/// `QWEN_CODE_DISABLE_WORKFLOWS`, never both); Claude Code as the settings its adapter
/// hands to the CLI when a session opens ([`AcpLaunch::workflows`]). Both override the
/// agent's own settings for the sessions Zorvo starts, without editing a file. Other
/// agents are left as they are.
fn with_workflows(mut launch: AcpLaunch, profile_id: &str, is_on: bool) -> AcpLaunch {
    match canonical_agent_id(profile_id) {
        QWEN_CODE_ID => {
            launch
                .env
                .retain(|(name, _)| name != QWEN_WORKFLOWS_ENV && name != QWEN_NO_WORKFLOWS_ENV);
            let variable = if is_on {
                QWEN_WORKFLOWS_ENV
            } else {
                QWEN_NO_WORKFLOWS_ENV
            };
            launch.env.push((variable.to_string(), "1".to_string()));
        }
        CLAUDE_ACP_ID => launch.workflows = Some(is_on),
        _ => {}
    }
    launch
}

/// What a private launch reports when there is no key to run on: the same
/// error text the agent process gives when credits run out.
fn credits_empty_error() -> String {
    format!("{PRIVATE_CREDITS_PREFIX}{}", json!({ "reason": "empty" }))
}

/// What an own-key launch reports when the key is no longer in the Keychain.
fn own_key_missing_error() -> String {
    format!("{PRIVATE_CREDITS_PREFIX}{}", json!({ "reason": "key" }))
}

/// The launch of a session: `base()` (today's [`launch_in_workspace`]) for
/// `None`, byte for byte. For `Some(model)` it is `base()` first (the workspace
/// and install checks), then a private Qwen Code launch on NEAR AI. Once a
/// private model is named, every failure is an error: this never falls back to a
/// plain launch, which would run the session on the user's own account.
fn session_launch(
    session_id: &str,
    base: impl FnOnce() -> Result<AcpLaunch, String>,
    private: &PrivateMode,
    profile_id: &str,
    private_model_id: Option<&str>,
    own_key: bool,
    session_cap: Option<u64>,
) -> Result<AcpLaunch, String> {
    let launch = base()?;
    let Some(model_id) = private_model_id else {
        return Ok(launch);
    };
    // Before anything is read or asked: another agent never sees a token.
    ensure_qwen(profile_id)?;
    let models = private.models_for_launch(own_key)?;
    if !offered_model(model_id, &models) {
        return Err(PrivateError::UnknownModel.into());
    }
    // A cap makes its own NEAR AI key; the key never reaches the agent, only the proxy.
    if !own_key {
        if let Some(credits) = session_cap {
            private.ensure_session_cap(session_id, credits)?;
        }
    }
    let issued = private
        .issue_proxy_token(session_id, model_id, own_key)
        .map_err(|error| match error {
            PrivateError::NoKey | PrivateError::NoDevice if own_key => own_key_missing_error(),
            PrivateError::NoKey | PrivateError::NoDevice => credits_empty_error(),
            other => other.into(),
        })?;
    let mcp_script = private.mcp_script();
    Ok(private_launch(
        launch,
        profile_id,
        model_id,
        &models,
        &issued,
        mcp_script.as_deref(),
    )?)
}

/// [`launch_in_workspace`] for a session that may be private.
#[allow(clippy::too_many_arguments)]
fn launch_for_session(
    store: &AppStore,
    private: &PrivateMode,
    session_id: &str,
    cwd: &str,
    profile_id: &str,
    private_model_id: Option<&str>,
    own_key: bool,
    session_cap: Option<u64>,
) -> Result<AcpLaunch, String> {
    session_launch(
        session_id,
        || launch_in_workspace(store, cwd, profile_id),
        private,
        profile_id,
        private_model_id,
        own_key,
        session_cap,
    )
}

/// The ACP launch of `profile_id` in `cwd`, and the same program without the registry entry's own
/// arguments (`setup_args`), which runs the agent's interactive setup. Both come from the registry
/// alone; `cwd` must be one of the user's workspaces.
fn setup_launches_in_workspace(
    store: &AppStore,
    cwd: &str,
    profile_id: &str,
) -> Result<(AcpLaunch, AcpLaunch), String> {
    ensure_known_workspace(cwd, |path| store.is_known_workspace(path))?;
    let profile = resolved_profile(profile_id, &versions_in_use(store))?;
    let setup = AgentProfile {
        acp_args: profile.setup_args.clone(),
        ..profile.clone()
    };
    Ok((launch_of(profile)?, launch_of(setup)?))
}

/// Pool scope for a non-private, non-worker, non-command-path session; `None` disables pooling/sharing.
fn pool_scope_for(
    is_private: bool,
    worker_tools: bool,
    session_tools: &SessionTools,
) -> Option<u8> {
    if is_private || worker_tools || session_tools.path == Some(ToolsPath::Command) {
        return None;
    }
    Some(if session_tools.agent_tools {
        TOOLS_SCOPE_AGENT_TOOLS
    } else if session_tools.path == Some(ToolsPath::Mcp) {
        TOOLS_SCOPE_MCP
    } else {
        TOOLS_SCOPE_NONE
    })
}

/// Pre-warms a draft agent with `spawn` + `initialize` only (never opens a session).
#[tauri::command(async)]
pub fn acp_prewarm_agent(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    profile_id: String,
    cwd: String,
) -> Result<(), String> {
    if path_for(&profile_id) == ToolsPath::Command {
        return Ok(());
    }
    let launch = launch_in_workspace(&store, &cwd, &profile_id)?;
    let state = store.load_state()?;
    let scope = if state.settings.agent_tools {
        TOOLS_SCOPE_AGENT_TOOLS
    } else if state.settings.computer_use && cfg!(target_os = "macos") {
        TOOLS_SCOPE_MCP
    } else {
        TOOLS_SCOPE_NONE
    };
    manager.prewarm(&cwd, &launch, scope)
}

/// Starts app session `session_id`. A `private_model_id` makes it a Zorvo
/// Private session on that model (Qwen Code only); the key never leaves the
/// backend.
// A command's arguments are the names the webview sends, so they stay separate.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn acp_start_session(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    private: State<'_, PrivateMode>,
    tools: State<'_, Arc<AgentTools>>,
    session_id: String,
    cwd: String,
    profile_id: String,
    agent_tools: bool,
    worker_tools: Option<bool>,
    private_model_id: Option<String>,
    private_own_key: Option<bool>,
    private_session_cap: Option<u64>,
) -> Result<StartedSession, String> {
    let launch = launch_for_session(
        &store,
        &private,
        &session_id,
        &cwd,
        &profile_id,
        private_model_id.as_deref(),
        private_own_key.unwrap_or(false),
        private_session_cap,
    )?;
    // A private session gets no agent tools: its launch already carries the credits server.
    let wants_tools = agent_tools && private_model_id.is_none();
    let is_worker = worker_tools.unwrap_or(false);
    let session_tools = tools_for_session(
        &tools,
        &store,
        &session_id,
        &profile_id,
        wants_tools,
        is_worker,
    )?;
    let pool_scope = pool_scope_for(private_model_id.is_some(), is_worker, &session_tools);
    let launch = with_tools_env(launch, &session_tools.env);
    let opened = manager.start_with_pool(
        &session_id,
        &cwd,
        &launch,
        session_tools.servers,
        pool_scope,
    );
    note_if_private(
        &private,
        private_model_id.is_some(),
        with_tools_path(
            &tools,
            &session_id,
            session_tools.path,
            session_tools.agent_tools,
            opened,
        ),
    )
}

/// Learns what an agent offers (modes, models, efforts, commands) before a
/// session starts, or that it needs a sign-in first. `needs_options` is for an
/// agent whose options are not known yet; otherwise the sign-in is what is checked.
#[tauri::command(async)]
pub fn acp_probe_agent(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    profile_id: String,
    cwd: String,
    needs_options: bool,
) -> Result<ProbedAgent, String> {
    manager.probe(
        &cwd,
        &launch_in_workspace(&store, &cwd, &profile_id)?,
        needs_options,
    )
}

/// Learns whether someone is signed in to an agent without ever opening a
/// session in it, so it is safe to run on its own (when Settings → Agents opens).
/// An agent that cannot report its sign-in comes back with `reportsStatus` false.
#[tauri::command(async)]
pub fn acp_probe_sign_in(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    profile_id: String,
    cwd: String,
) -> Result<SignInProbe, String> {
    manager.probe_sign_in(&cwd, &launch_in_workspace(&store, &cwd, &profile_id)?)
}

/// Signs in to an agent with one of the auth methods it reported.
#[tauri::command(async)]
pub fn acp_authenticate(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    profile_id: String,
    cwd: String,
    method_id: String,
    auth_id: Option<String>,
) -> Result<Value, String> {
    let launch = launch_in_workspace(&store, &cwd, &profile_id)?;
    let Some(id) = auth_id else {
        return manager
            .authenticate(&cwd, &launch, &method_id)
            .map(|_| Value::Null);
    };
    match manager.authenticate_attempt(&cwd, &launch, &method_id, &id)? {
        AcpVersion::V2 => Ok(json!({ "protocol": "v2" })),
        AcpVersion::V1 => Ok(Value::Null),
    }
}

#[tauri::command(async)]
pub fn acp_cancel_authentication(manager: State<'_, AcpManager>, auth_id: String) {
    manager.cancel_authentication(&auth_id);
}

#[tauri::command(async)]
pub fn acp_logout(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    profile_id: String,
    cwd: String,
) -> Result<Value, String> {
    let launch = launch_in_workspace(&store, &cwd, &profile_id)?;
    let methods = manager.logout(&cwd, &launch)?;
    Ok(json!({ "authMethods": methods }))
}

/// Reopens the agent's earlier session `acp_session_id` as app session
/// `session_id`, with `session/resume` or `session/load`, whichever the agent
/// offers. A private session is reopened with its `private_model_id` again; a
/// plain reopen of an id recorded as private is refused (`private_session`).
// A command's arguments are the names the webview sends, so they stay separate.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn acp_reopen_session(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    private: State<'_, PrivateMode>,
    tools: State<'_, Arc<AgentTools>>,
    session_id: String,
    cwd: String,
    profile_id: String,
    acp_session_id: String,
    agent_tools: bool,
    worker_tools: Option<bool>,
    private_model_id: Option<String>,
    private_own_key: Option<bool>,
    private_session_cap: Option<u64>,
) -> Result<StartedSession, String> {
    let wants_tools = agent_tools && private_model_id.is_none();
    let is_worker = worker_tools.unwrap_or(false);
    let session_tools = tools_for_session(
        &tools,
        &store,
        &session_id,
        &profile_id,
        wants_tools,
        is_worker,
    )?;
    let pool_scope = pool_scope_for(private_model_id.is_some(), is_worker, &session_tools);
    let opened = open_session(
        &private,
        &acp_session_id,
        private_model_id.as_deref(),
        || {
            launch_for_session(
                &store,
                &private,
                &session_id,
                &cwd,
                &profile_id,
                private_model_id.as_deref(),
                private_own_key.unwrap_or(false),
                private_session_cap,
            )
            .map(|launch| with_tools_env(launch, &session_tools.env))
        },
        |launch| {
            manager.reopen_with_pool(
                &session_id,
                &cwd,
                launch,
                &acp_session_id,
                ReopenPurpose::Continue,
                session_tools.servers.clone(),
                pool_scope,
            )
        },
    );
    with_tools_path(
        &tools,
        &session_id,
        session_tools.path,
        session_tools.agent_tools,
        opened,
    )
}

/// Imports the agent's earlier session `acp_session_id` as app session
/// `session_id`, with `session/load` when the agent offers it, so the history
/// Zorvo does not have is replayed into the chat. An import is never private,
/// so an id recorded as private is refused (`private_session`).
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // a Tauri command's parameters are what the webview sends
pub fn acp_import_session(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    private: State<'_, PrivateMode>,
    tools: State<'_, Arc<AgentTools>>,
    session_id: String,
    cwd: String,
    profile_id: String,
    acp_session_id: String,
    agent_tools: bool,
) -> Result<StartedSession, String> {
    let session_tools =
        tools_for_session(&tools, &store, &session_id, &profile_id, agent_tools, false)?;
    let pool_scope = pool_scope_for(false, false, &session_tools);
    let opened = open_session(
        &private,
        &acp_session_id,
        None,
        || {
            launch_in_workspace(&store, &cwd, &profile_id)
                .map(|launch| with_tools_env(launch, &session_tools.env))
        },
        |launch| {
            manager.reopen_with_pool(
                &session_id,
                &cwd,
                launch,
                &acp_session_id,
                ReopenPurpose::Import,
                session_tools.servers.clone(),
                pool_scope,
            )
        },
    );
    with_tools_path(
        &tools,
        &session_id,
        session_tools.path,
        session_tools.agent_tools,
        opened,
    )
}

/// Lists the agent's sessions in `cwd`, for the draft to offer them, without
/// the ones that ran privately (they are never imported).
#[tauri::command(async)]
pub fn acp_list_sessions(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    private: State<'_, PrivateMode>,
    profile_id: String,
    cwd: String,
) -> Result<ListedSessions, String> {
    let listed = manager.list_sessions(&cwd, &launch_in_workspace(&store, &cwd, &profile_id)?)?;
    Ok(without_private(listed, &private))
}

/// Forks `source_session_id` into `session_id` in `cwd`, which must be one of
/// the user's workspaces (the source's folder or worktree is).
fn fork_in_workspace(
    manager: &AcpManager,
    store: &AppStore,
    tools: &AgentTools,
    source_session_id: &str,
    session_id: &str,
    cwd: &str,
    agent_tools: bool,
) -> Result<StartedSession, String> {
    ensure_known_workspace(cwd, |path| store.is_known_workspace(path))?;
    // A fork lives in its source's process, so it cannot be given an
    // environment: it gets the MCP entry, which a command-path agent ignores.
    let session_tools = servers_for_session(tools, store, session_id, agent_tools)?;
    tools.copy_profile(source_session_id, session_id);
    let opened = manager.fork(source_session_id, session_id, cwd, session_tools.servers);
    with_tools_path(
        tools,
        session_id,
        session_tools.path,
        session_tools.agent_tools,
        opened,
    )
}

/// The opened session with the tools path it got; a session that did not open
/// forgets the token it was issued.
fn with_tools_path(
    tools: &AgentTools,
    session_id: &str,
    path: Option<ToolsPath>,
    agent_tools: bool,
    opened: Result<StartedSession, String>,
) -> Result<StartedSession, String> {
    forget_if_failed(tools, session_id, opened).map(|session| StartedSession {
        tools_path: path,
        agent_tools,
        ..session
    })
}

/// A fork of a private session lives in its source's process, so it is private
/// too and is recorded as such.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)] // a Tauri command's parameters are what the webview sends
pub fn acp_fork_session(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    private: State<'_, PrivateMode>,
    tools: State<'_, Arc<AgentTools>>,
    source_session_id: String,
    session_id: String,
    cwd: String,
    agent_tools: bool,
) -> Result<StartedSession, String> {
    let source_is_private = manager.is_private_session(&source_session_id);
    // A private source's fork gets no agent tools, as a private session does.
    let result = fork_in_workspace(
        &manager,
        &store,
        &tools,
        &source_session_id,
        &session_id,
        &cwd,
        agent_tools && !source_is_private,
    );
    if source_is_private && result.is_ok() {
        // The fork lives in the source's process: it must keep that process's token alive.
        private.share_proxy_token(&source_session_id, &session_id);
    }
    note_if_private(&private, source_is_private, result)
}

/// Runs the sign-in command of `profile_id`'s terminal method `method_id` in a
/// PTY named `terminal_id`, in `cwd`, which must be one of the user's workspaces.
fn start_terminal_sign_in(
    manager: &AcpManager,
    pty: &PtySessionManager,
    store: &AppStore,
    profile_id: &str,
    cwd: &str,
    method_id: &str,
    terminal_id: &str,
) -> Result<(), String> {
    if !is_sign_in_terminal_id(terminal_id) {
        return Err("Not a sign-in terminal id".to_string());
    }
    if pty.has_session(terminal_id) {
        return Err("That sign-in is already running".to_string());
    }
    let attempts = manager.sign_ins();
    attempts.begin(terminal_id)?;
    let result = launch_in_workspace(store, cwd, profile_id)
        .and_then(|launch| {
            manager.evict_program(&launch.program);
            manager.terminal_login_with(cwd, &launch, method_id, |connection| {
                attempts.track(terminal_id, connection)
            })
        })
        .and_then(|login| {
            if attempts.is_cancelled(terminal_id) {
                return Err(CANCELLED_MESSAGE.to_string());
            }
            pty.start_session(terminal_id, cwd, &login.program, &login.args, &login.env)
        });
    // Whatever went wrong, a sign-in the user cancelled reads as cancelled.
    let result = match result {
        Err(_) if attempts.is_cancelled(terminal_id) => Err(CANCELLED_MESSAGE.to_string()),
        other => other,
    };
    attempts.end(terminal_id);
    result
}

#[tauri::command(async)]
pub fn acp_start_terminal_sign_in(
    manager: State<'_, AcpManager>,
    pty: State<'_, PtySessionManager>,
    store: State<'_, AppStore>,
    profile_id: String,
    cwd: String,
    method_id: String,
    terminal_id: String,
) -> Result<(), String> {
    start_terminal_sign_in(
        &manager,
        &pty,
        &store,
        &profile_id,
        &cwd,
        &method_id,
        &terminal_id,
    )
}

/// Runs the agent's own interactive setup (Qwen Code: pick a provider) in a sign-in terminal, for
/// an agent whose `initialize` marks one. As [`start_terminal_sign_in`], but the UI names no
/// method: the program and its arguments come from the registry only.
fn start_agent_setup(
    manager: &AcpManager,
    pty: &PtySessionManager,
    store: &AppStore,
    profile_id: &str,
    cwd: &str,
    terminal_id: &str,
) -> Result<(), String> {
    if !is_sign_in_terminal_id(terminal_id) {
        return Err("Not a sign-in terminal id".to_string());
    }
    if pty.has_session(terminal_id) {
        return Err("That sign-in is already running".to_string());
    }
    let attempts = manager.sign_ins();
    attempts.begin(terminal_id)?;
    let result = setup_launches_in_workspace(store, cwd, profile_id)
        .and_then(|(launch, setup)| {
            manager.evict_program(&launch.program);
            manager.agent_setup_with(cwd, &launch, &setup, |connection| {
                attempts.track(terminal_id, connection)
            })
        })
        .and_then(|setup| {
            if attempts.is_cancelled(terminal_id) {
                return Err(CANCELLED_MESSAGE.to_string());
            }
            pty.start_session(terminal_id, cwd, &setup.program, &setup.args, &setup.env)
        });
    // Whatever went wrong, a setup the user cancelled reads as cancelled.
    let result = match result {
        Err(_) if attempts.is_cancelled(terminal_id) => Err(CANCELLED_MESSAGE.to_string()),
        other => other,
    };
    attempts.end(terminal_id);
    result
}

#[tauri::command(async)]
pub fn acp_start_agent_setup(
    manager: State<'_, AcpManager>,
    pty: State<'_, PtySessionManager>,
    store: State<'_, AppStore>,
    profile_id: String,
    cwd: String,
    terminal_id: String,
) -> Result<(), String> {
    start_agent_setup(&manager, &pty, &store, &profile_id, &cwd, &terminal_id)
}

/// Cancels a terminal sign-in that is still starting: the agent it reads the
/// method from is ended and no terminal starts. A running login is ended with
/// `terminate_session` instead.
#[tauri::command(async)]
pub fn acp_cancel_terminal_sign_in(manager: State<'_, AcpManager>, terminal_id: String) {
    manager.sign_ins().cancel(&terminal_id);
}

#[tauri::command(async)]
pub fn acp_prompt(
    manager: State<'_, AcpManager>,
    session_id: String,
    text: String,
    attachments: Option<Vec<String>>,
    local_message_id: Option<String>,
) -> Result<(), String> {
    manager.prompt_with_id(
        &session_id,
        &text,
        &attachments.unwrap_or_default(),
        local_message_id,
    )
}

/// Cancels the turn; returns the keys of the elicitations it answered `cancel`.
#[tauri::command(async)]
pub fn acp_cancel(
    manager: State<'_, AcpManager>,
    session_id: String,
) -> Result<Vec<String>, String> {
    manager.cancel(&session_id)
}

/// Ends the agent process a session runs on, for a Stop it does not act on;
/// every session on that process gets the usual `exit` event.
#[tauri::command(async)]
pub fn acp_end_agent(manager: State<'_, AcpManager>, session_id: String) -> Result<(), String> {
    manager.end_agent(&session_id)
}

/// Answers a permission request with one of the agent's options (`None` cancels it).
/// `answers` is only for Qwen Code's `ask_user_question`: question number to answer,
/// checked in `permission_response` and never logged.
#[tauri::command(async)]
pub fn acp_respond_permission(
    manager: State<'_, AcpManager>,
    session_id: String,
    request_id: Value,
    option_id: Option<String>,
    answers: Option<BTreeMap<String, String>>,
) -> Result<(), String> {
    manager.respond_permission(
        &session_id,
        &permission_id_from_ui(request_id)?,
        option_id.as_deref(),
        answers.as_ref(),
    )
}

/// Answers an elicitation: `accept` (with the form's `content`), `decline` or `cancel`.
#[tauri::command(async)]
pub fn acp_respond_elicitation(
    manager: State<'_, AcpManager>,
    session_id: String,
    key: String,
    action: String,
    content: Option<Value>,
) -> Result<(), String> {
    manager.respond_elicitation(&session_id, &key, &action, content)
}

/// Opens the link of an accepted URL elicitation again.
#[tauri::command(async)]
pub fn acp_reopen_elicitation_url(
    manager: State<'_, AcpManager>,
    session_id: String,
    key: String,
) -> Result<(), String> {
    manager.reopen_elicitation_url(&session_id, &key)
}

#[tauri::command(async)]
pub fn acp_set_mode(
    manager: State<'_, AcpManager>,
    session_id: String,
    mode_id: String,
) -> Result<(), String> {
    manager.set_mode(&session_id, &mode_id)
}

#[tauri::command(async)]
pub fn acp_set_model(
    manager: State<'_, AcpManager>,
    session_id: String,
    model_id: String,
) -> Result<(), String> {
    manager.set_model(&session_id, &model_id)
}

#[tauri::command(async)]
pub fn acp_set_config_option(
    manager: State<'_, AcpManager>,
    session_id: String,
    config_id: String,
    value: String,
) -> Result<Value, String> {
    manager.set_config_option(&session_id, &config_id, &value)
}

/// Deletes the agent's own session when it offers `session/delete`. The
/// session may still be active or already stopped.
#[tauri::command(async)]
pub fn acp_delete_session(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    session_id: String,
    profile_id: String,
    cwd: String,
    acp_session_id: String,
) -> Result<(), String> {
    manager.delete_session(&session_id, &cwd, &acp_session_id, || {
        launch_in_workspace(&store, &cwd, &profile_id)
    })
}

/// Cancels one item of ACP v2 background work that advertises `capabilities.cancel`.
#[tauri::command(async)]
pub fn acp_cancel_work(
    manager: State<'_, AcpManager>,
    session_id: String,
    kind: String,
    item_id: String,
    child_session_id: Option<String>,
) -> Result<(), String> {
    manager.cancel_work(&session_id, &kind, &item_id, child_session_id.as_deref())
}

/// Sets the agent's title for a session when it offers `session/set_title`.
#[tauri::command(async)]
pub fn acp_set_title(
    manager: State<'_, AcpManager>,
    store: State<'_, AppStore>,
    session_id: String,
    profile_id: String,
    cwd: String,
    acp_session_id: String,
    title: String,
) -> Result<(), String> {
    manager.set_session_title(&session_id, &cwd, &acp_session_id, &title, || {
        launch_in_workspace(&store, &cwd, &profile_id)
    })
}

/// What fills the session's context window. Only Qwen Code answers; the
/// webview asks only for its sessions and sends nothing but the session id.
#[tauri::command(async)]
pub fn acp_context_usage(
    manager: State<'_, AcpManager>,
    session_id: String,
) -> Result<crate::acp::context_usage::ContextBreakdown, String> {
    manager.context_usage(&session_id)
}

/// The agents Qwen Code runs in the background for the session. Only Qwen
/// Code answers; the webview sends nothing but the session id.
#[tauri::command(async)]
pub fn acp_agent_tasks(
    manager: State<'_, AcpManager>,
    session_id: String,
) -> Result<crate::acp::agent_tasks::AgentTasks, String> {
    manager.agent_tasks(&session_id)
}

/// The newest API error Qwen Code logged for the session since `since` (Unix
/// ms), read from Qwen's own log: it reports a failed request over ACP without
/// the error. `None` when the session is not running or the log has nothing.
#[tauri::command(async)]
pub fn acp_qwen_last_api_error(
    manager: State<'_, AcpManager>,
    session_id: String,
    since: Option<u64>,
) -> Option<QwenApiError> {
    let acp_session_id = manager.acp_session_id(&session_id)?;
    qwen_log::last_api_error(&acp_session_id, since.unwrap_or(0))
}

#[tauri::command(async)]
pub fn acp_stop_session(
    manager: State<'_, AcpManager>,
    private: State<'_, PrivateMode>,
    tools: State<'_, Arc<AgentTools>>,
    session_id: String,
) {
    private.release_proxy_token(&session_id);
    manager.stop(&session_id);
    tools.forget(&session_id);
}

#[cfg(test)]
mod tests;
