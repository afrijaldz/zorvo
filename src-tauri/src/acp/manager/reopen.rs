//! Reopens an agent's earlier session with the ACP method the agent offers.

use serde::Serialize;
use serde_json::{json, Value};

use super::routing::begin_replay;
use super::{open_request, with_launch_meta, AcpLaunch, AcpManager, OpenError, StartedSession};
use crate::acp::protocol::{config_options_for_webview, AcpVersion};

/// Why an agent's earlier session is being reopened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReopenPurpose {
    /// A Zorvo session with its transcript: resume, else load with the replay dropped.
    Continue,
    /// A session from the agent's list: load with the replay routed, else resume.
    Import,
}

/// The ACP method a reopen used, so the UI knows whether the agent replayed a
/// history it has to show.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReopenMethod {
    Resume,
    Load,
}

impl ReopenMethod {
    /// The ACP method to send.
    fn acp_method(self) -> &'static str {
        match self {
            Self::Resume => "session/resume",
            Self::Load => "session/load",
        }
    }
}

/// The error for an agent that offers neither `session/resume` nor `session/load`.
const CANNOT_REOPEN: &str = "This agent cannot resume earlier sessions";

impl AcpManager {
    /// Reopens the agent's earlier session `acp_session_id` as app session
    /// `app_session_id`, with `session/resume` or `session/load`, whichever
    /// `purpose` prefers and the agent offers.
    ///
    /// The session is registered only once the agent answers. A continue's
    /// replay is dropped; an import's, from `session/load`, is routed to
    /// `app_session_id` while it streams.
    pub fn reopen(
        &self,
        app_session_id: &str,
        cwd: &str,
        launch: &AcpLaunch,
        acp_session_id: &str,
        purpose: ReopenPurpose,
        mcp_servers: Value,
    ) -> Result<StartedSession, String> {
        self.reopen_with_pool(
            app_session_id,
            cwd,
            launch,
            acp_session_id,
            purpose,
            mcp_servers,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn reopen_with_pool(
        &self,
        app_session_id: &str,
        cwd: &str,
        launch: &AcpLaunch,
        acp_session_id: &str,
        purpose: ReopenPurpose,
        mcp_servers: Value,
        pool_tools_scope: Option<u8>,
    ) -> Result<StartedSession, String> {
        self.open(
            app_session_id,
            cwd,
            launch,
            pool_tools_scope,
            |connection, init, key| {
                let version = AcpVersion::selected(init).unwrap_or(AcpVersion::V1);
                let capabilities = crate::acp::protocol::capabilities_value(init);
                let supports_stdio = crate::acp::protocol::capabilities_of(init, version).mcp_stdio;
                // v2 has one reopen method, `session/resume`, and asks for the
                // history with `replayFrom`; v1 still chooses load or resume.
                let (method, replay) = if version == AcpVersion::V2 {
                    // A resumed parent discards the child state and capabilities it held.
                    self.clear_children(app_session_id);
                    (ReopenMethod::Resume, purpose == ReopenPurpose::Import)
                } else {
                    let Some(method) = reopen_method(&capabilities, purpose) else {
                        return Err(OpenError::Agent(CANNOT_REOPEN.to_string()));
                    };
                    (
                        method,
                        purpose == ReopenPurpose::Import && method == ReopenMethod::Load,
                    )
                };
                // An import needs the history the agent replays, so it goes to the
                // app session until the answer. Its requests stay unrouted: they
                // are answered as during any open (see `Routes::replaying`).
                let replay_routed = replay;
                if replay_routed {
                    begin_replay(&self.routes, key, acp_session_id, app_session_id, version);
                }
                let mut params = json!({
                    "sessionId": acp_session_id,
                    "cwd": cwd,
                    "mcpServers": super::mcp_servers_for(
                        version,
                        supports_stdio,
                        &launch.mcp_servers,
                        &mcp_servers,
                    ),
                });
                if version == AcpVersion::V2 && replay {
                    params["replayFrom"] = json!({ "type": "start" });
                }
                let response = open_request(
                    connection,
                    init,
                    method.acp_method(),
                    with_launch_meta(params, launch),
                    launch,
                    self.route_on_answer(
                        key,
                        app_session_id,
                        Some(acp_session_id),
                        true,
                        replay_routed,
                    ),
                )?;
                let reopened_with = if version == AcpVersion::V2 && replay {
                    // The frontend routes a replay for `load`; v2 replays through resume.
                    ReopenMethod::Load
                } else {
                    method
                };
                Ok(StartedSession {
                    // Neither answer names the session: it is the one asked for.
                    acp_session_id: acp_session_id.to_string(),
                    agent_capabilities: capabilities,
                    modes: response["modes"].clone(),
                    // A resume answer carries no models, which the UI handles.
                    models: response["models"].clone(),
                    config_options: config_options_for_webview(&response["configOptions"], version),
                    commands: response["availableCommands"].clone(),
                    reopened_with: Some(reopened_with),
                    tools_path: None,
                    agent_tools: false,
                    protocol: version,
                })
            },
        )
    }
}

/// The method to reopen with: `purpose`'s preference when the agent offers it,
/// else the other one it offers, else `None`.
pub(super) fn reopen_method(
    agent_capabilities: &Value,
    purpose: ReopenPurpose,
) -> Option<ReopenMethod> {
    // Load when Zorvo needs the history, resume when it already has it.
    let (preferred, other) = match purpose {
        ReopenPurpose::Continue => (ReopenMethod::Resume, ReopenMethod::Load),
        ReopenPurpose::Import => (ReopenMethod::Load, ReopenMethod::Resume),
    };
    [preferred, other]
        .into_iter()
        .find(|method| offers(agent_capabilities, *method))
}

/// Whether the agent's `initialize` answer allows `method`.
fn offers(agent_capabilities: &Value, method: ReopenMethod) -> bool {
    match method {
        ReopenMethod::Resume => agent_capabilities["sessionCapabilities"]["resume"].is_object(),
        ReopenMethod::Load => agent_capabilities["loadSession"] == Value::Bool(true),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn continue_prefers_resume() {
        let capabilities = json!({ "loadSession": true, "sessionCapabilities": { "resume": {} } });

        assert_eq!(
            reopen_method(&capabilities, ReopenPurpose::Continue),
            Some(ReopenMethod::Resume)
        );
    }

    #[test]
    fn continue_falls_back_to_load() {
        let capabilities = json!({ "loadSession": true });

        assert_eq!(
            reopen_method(&capabilities, ReopenPurpose::Continue),
            Some(ReopenMethod::Load)
        );
    }

    #[test]
    fn import_prefers_load() {
        let capabilities = json!({ "loadSession": true, "sessionCapabilities": { "resume": {} } });

        assert_eq!(
            reopen_method(&capabilities, ReopenPurpose::Import),
            Some(ReopenMethod::Load)
        );
    }

    #[test]
    fn import_falls_back_to_resume() {
        let capabilities = json!({ "sessionCapabilities": { "resume": {} } });

        assert_eq!(
            reopen_method(&capabilities, ReopenPurpose::Import),
            Some(ReopenMethod::Resume)
        );
    }

    #[test]
    fn neither_method_gives_none() {
        let capabilities = json!({});

        assert_eq!(reopen_method(&capabilities, ReopenPurpose::Continue), None);
        assert_eq!(reopen_method(&capabilities, ReopenPurpose::Import), None);
    }
}
