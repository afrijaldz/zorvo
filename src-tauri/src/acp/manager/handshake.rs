//! The free functions around opening a connection: the `initialize`
//! handshake, the request that opens a session and how its refusal reads, and
//! the small helpers over `initialize`'s answer.

use std::sync::Arc;

use serde_json::{json, Value};

use super::elicitation_routes;
use super::private_errors::private_credits_error;
use super::routing::answer;
use super::sign_in::{is_auth_required, offers_sign_in};
use super::{
    AcpLaunch, OpenError, StartedSession, AUTH_REQUIRED_PREFIX, HANDSHAKE_TIMEOUT, METHOD_NOT_FOUND,
};
use crate::acp::connection::{error_message, AcpConnection, ConnectionEvent, EventSink};
use crate::acp::protocol::AcpVersion;
use crate::acp::terminal_auth::{terminal_method, TerminalMethodError};

/// Opens a session for `launch`; an "authentication required" answer becomes
/// an error carrying [`AUTH_REQUIRED_PREFIX`] and the agent's auth methods,
/// and a Zorvo Private launch's credit or key refusal a `PRIVATE_CREDITS:` one
/// (see [`agent_error`]). A successful answer also goes to `on_answer`, on the
/// reader thread.
pub(in crate::acp) fn open_request(
    connection: &AcpConnection,
    init: &Value,
    method: &str,
    params: Value,
    launch: &AcpLaunch,
    on_answer: impl FnOnce(&Value) + Send + 'static,
) -> Result<Value, OpenError> {
    match connection
        .request_raw_with(method, params, HANDSHAKE_TIMEOUT, on_answer)
        .map_err(OpenError::Transport)?
    {
        Ok(result) => Ok(result),
        Err(error) => Err(OpenError::Agent(agent_error(
            method,
            init,
            &error,
            launch.private,
        ))),
    }
}

/// The error a request the agent refused reads as: for a `private` launch
/// whose credits are used up or whose key was refused, `PRIVATE_CREDITS:`
/// (never a sign-in, since NEAR AI has none to offer); else the sign-in error
/// the UI parses when it is about signing in; else `<method> failed: <its message>`.
pub(in crate::acp) fn agent_error(
    method: &str,
    init: &Value,
    error: &Value,
    private: bool,
) -> String {
    if let Some(credits) = private.then(|| private_credits_error(error)).flatten() {
        return credits;
    }
    // The client can safely start a fresh session for this code, independent
    // of how the agent spells or localizes the message.
    if method == "session/resume"
        && AcpVersion::selected(init) == Ok(AcpVersion::V2)
        && error["code"].as_i64() == Some(super::UNKNOWN_SESSION)
    {
        return "session/resume failed: Session not found".into();
    }
    let auth_methods = auth_methods_of(init);
    // An agent can also require authentication to preview a session's options.
    let may_need_sign_in = matches!(
        method,
        "session/new" | "session/load" | "session/resume" | "session/options"
    );
    if is_auth_required(error, may_need_sign_in && offers_sign_in(&auth_methods)) {
        auth_required_error(&auth_methods)
    } else {
        format!("{} failed: {}", method, error_message(error))
    }
}

/// Whether `method_id` is a `type: "terminal"` method, which only a terminal can run.
pub(super) fn is_terminal_method(init: &Value, method_id: &str) -> bool {
    // Refused or not, a method found here is one only a terminal can run.
    !matches!(
        terminal_method(init, method_id),
        Err(TerminalMethodError::NotOffered)
    )
}

/// The sign-in methods `initialize` reported, always as a JSON array.
/// The sign-in methods in an `initialize` answer, in the shape the webview and
/// the terminal login read: v2's `methodId` and `{name, value}` env entries
/// become `id` and an object.
pub(in crate::acp) fn auth_methods_of(init: &Value) -> Value {
    let methods = match &init["authMethods"] {
        Value::Array(methods) => methods.clone(),
        _ => Vec::new(),
    };
    if AcpVersion::selected(init) != Ok(AcpVersion::V2) {
        return Value::Array(methods);
    }
    Value::Array(methods.into_iter().map(normalize_v2_auth_method).collect())
}

fn normalize_v2_auth_method(method: Value) -> Value {
    let Some(object) = method.as_object() else {
        return method;
    };
    let mut object = object.clone();
    if let Some(method_id) = object.remove("methodId") {
        object.insert("id".to_string(), method_id);
    }
    if object.get("type").and_then(Value::as_str).is_none() {
        object.insert("type".to_string(), json!("agent"));
    }
    if let Some(Value::Array(env)) = object.get("env").cloned() {
        let mut map = serde_json::Map::new();
        for entry in env {
            if let (Some(name), Some(value)) = (entry["name"].as_str(), entry["value"].as_str()) {
                map.insert(name.to_string(), json!(value));
            }
        }
        object.insert("env".to_string(), Value::Object(map));
    }
    Value::Object(object)
}

/// The error the UI reads as "sign in first": [`AUTH_REQUIRED_PREFIX`] and the methods.
pub(in crate::acp) fn auth_required_error(auth_methods: &Value) -> String {
    format!("{}{}", AUTH_REQUIRED_PREFIX, auth_methods)
}

/// Ends a connection that failed to open and says why. A transport failure
/// gets the agent's stderr tail; an agent's own answer (sign-in JSON
/// included, which the UI parses) is kept as it is.
pub(in crate::acp) fn failure_message(connection: &AcpConnection, error: OpenError) -> String {
    let stderr = connection.stderr_tail();
    connection.kill();
    match error {
        OpenError::Agent(message) => message,
        OpenError::Transport(message) if stderr.is_empty() => message,
        OpenError::Transport(message) => format!("{}\n{}", message, stderr),
    }
}

/// Spawns an agent that hosts no app session (a sign-in or a probe). Its
/// requests are refused here (an elicitation is cancelled), so the agent
/// never waits on us; its notifications go to `on_notification`.
pub(in crate::acp) fn spawn_unrouted(
    cwd: &str,
    launch: &AcpLaunch,
    on_notification: impl Fn(&str, &Value) + Send + Sync + 'static,
) -> Result<Arc<AcpConnection>, String> {
    AcpConnection::spawn(
        &launch.program,
        &launch.args,
        cwd,
        &launch.env,
        |connection| -> EventSink {
            Arc::new(move |event| match event {
                ConnectionEvent::Request { id, method, .. } if method == "elicitation/create" => {
                    elicitation_routes::cancel_request(&connection, id)
                }
                ConnectionEvent::Request { id, .. } => answer(&connection, move |c| {
                    c.respond_error(&id, METHOD_NOT_FOUND, "Not available here")
                }),
                ConnectionEvent::Notification { method, params } => {
                    on_notification(&method, &params)
                }
                ConnectionEvent::Exited { .. } => {}
            })
        },
    )
}

/// Why `initialize` failed: a transport failure or the agent's message, plus
/// the supported list of a `-32022` rejection when it carried one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::acp) struct InitializeError {
    pub message: String,
    pub supported: Option<Vec<u64>>,
}

impl InitializeError {
    fn other(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            supported: None,
        }
    }

    /// Whether a `-32022` rejection listed `version` as supported.
    pub fn supports(&self, version: AcpVersion) -> bool {
        self.supported
            .as_ref()
            .is_some_and(|list| list.contains(&version.requested()))
    }

    /// The other ACP version a `-32022` rejection says it supports, if any.
    pub fn fallback(&self, requested: AcpVersion) -> Option<AcpVersion> {
        match requested {
            AcpVersion::V2 if self.supports(AcpVersion::V1) => Some(AcpVersion::V1),
            AcpVersion::V1 if self.supports(AcpVersion::V2) => Some(AcpVersion::V2),
            _ => None,
        }
    }
}

/// Initializes ACP and returns the agent's answer: capabilities and auth methods.
///
/// The request is written for `requested`; the answer names the version the
/// agent selected, which may be lower. Callers that need v1 client
/// capabilities (terminal authentication) reconnect with v1 when a v2 request
/// is answered with v1.
pub(in crate::acp) fn initialize(
    connection: &AcpConnection,
    requested: AcpVersion,
) -> Result<Value, InitializeError> {
    let params = match requested {
        AcpVersion::V1 => json!({
            "protocolVersion": AcpVersion::V1.requested(),
            "clientCapabilities": {
                "fs": { "readTextFile": false, "writeTextFile": false },
                "terminal": false,
                "auth": { "terminal": true },
                "elicitation": { "form": {}, "url": {} },
                // OpenCode's compaction updates, with their summary and failure states.
                "session": { "compaction": {} },
                "_meta": { "opencode/child-session-updates": true },
            },
            "clientInfo": { "name": "zorvo", "version": env!("CARGO_PKG_VERSION") },
        }),
        AcpVersion::V2 => json!({
            "protocolVersion": AcpVersion::V2.requested(),
            "info": { "name": "zorvo", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": {
                "auth": { "terminal": {} },
                "elicitation": { "form": {}, "url": {} },
                // OpenCode's child-session updates remain an extension in v2.
                "_meta": { "opencode/child-session-updates": true },
            },
        }),
    };
    let init = connection
        .request_raw("initialize", params, HANDSHAKE_TIMEOUT)
        .map_err(InitializeError::other)?
        .map_err(|error| {
            let supported = if error["code"].as_i64() == Some(-32022) {
                error["data"]["supported"]
                    .as_array()
                    .map(|values| values.iter().filter_map(Value::as_u64).collect())
            } else {
                None
            };
            InitializeError {
                message: error_message(&error),
                supported,
            }
        })?;
    AcpVersion::selected(&init).map_err(InitializeError::other)?;
    Ok(init)
}

pub(super) fn started_session(
    response: Value,
    agent_capabilities: Value,
    protocol: AcpVersion,
) -> Result<StartedSession, String> {
    let acp_session_id = response["sessionId"]
        .as_str()
        .ok_or("The agent did not return a session id")?
        .to_string();
    Ok(StartedSession {
        acp_session_id,
        agent_capabilities,
        modes: response["modes"].clone(),
        models: response["models"].clone(),
        config_options: response["configOptions"].clone(),
        commands: response["availableCommands"].clone(),
        reopened_with: None,
        tools_path: None,
        agent_tools: false,
        protocol,
    })
}
