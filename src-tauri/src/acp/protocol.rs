//! ACP protocol versions and the capabilities Zorvo reads from `initialize`.
//!
//! One connection speaks exactly one version, chosen by the agent from the
//! version Zorvo requests. The rest of the client asks this module what the
//! agent supports instead of reading the wire shape itself.

use serde_json::{json, Value};

/// The ACP major versions Zorvo speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AcpVersion {
    V1,
    V2,
}

impl AcpVersion {
    /// The `protocolVersion` a request asks for.
    pub const fn requested(self) -> u64 {
        match self {
            Self::V1 => 1,
            Self::V2 => 2,
        }
    }

    /// The version an `initialize` answer selected.
    pub fn selected(init: &Value) -> Result<Self, String> {
        match init["protocolVersion"].as_u64() {
            Some(1) => Ok(Self::V1),
            Some(2) => Ok(Self::V2),
            Some(other) => Err(format!(
                "The agent selected ACP version {other}, which Zorvo does not speak"
            )),
            None => Err("The agent did not say which ACP version it selected".to_string()),
        }
    }
}

/// What the agent said it can do, normalized across v1 and v2.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AgentCapabilities {
    /// The agent supports the baseline session methods.
    pub session: bool,
    /// The agent can report configuration options without opening a session.
    pub session_options: bool,
    /// v1 only: `session/load`.
    pub load_session: bool,
    pub resume: bool,
    pub close: bool,
    pub list: bool,
    pub delete: bool,
    pub fork: bool,
    pub title: bool,
    pub additional_directories: bool,
    pub system_prompt: bool,
    pub prompt_image: bool,
    pub prompt_embedded_context: bool,
    pub mcp_stdio: bool,
    pub mcp_http: bool,
    pub auth_status: bool,
}

/// The capabilities in an `initialize` answer, read in that version's shape.
pub fn capabilities_of(init: &Value, version: AcpVersion) -> AgentCapabilities {
    match version {
        AcpVersion::V1 => v1_capabilities(&init["agentCapabilities"]),
        AcpVersion::V2 => v2_capabilities(&init["capabilities"]),
    }
}

/// The capabilities object from an `initialize` answer, in that version's field.
pub fn capabilities_value(init: &Value) -> Value {
    match AcpVersion::selected(init) {
        Ok(AcpVersion::V2) => init["capabilities"].clone(),
        _ => init["agentCapabilities"].clone(),
    }
}

/// The config options in a session response, in the shape the webview reads.
/// v2 names the option `configId`; the webview uses `id`. Boolean options keep
/// their boolean `currentValue` and carry no `options` array.
pub fn config_options_for_webview(value: &Value, version: AcpVersion) -> Value {
    if version == AcpVersion::V1 {
        return value.clone();
    }
    let Some(list) = value.as_array() else {
        return value.clone();
    };
    Value::Array(
        list.iter()
            .map(|option| {
                let Some(object) = option.as_object() else {
                    return option.clone();
                };
                let mut object = object.clone();
                if let Some(id) = object.remove("configId") {
                    object.insert("id".to_string(), id);
                }
                Value::Object(object)
            })
            .collect(),
    )
}

/// A v2 permission request in the shape the webview's card already reads: a
/// `toolCall` with a title, built from `title` and the optional `subject`.
pub fn permission_params(params: Value) -> Value {
    let mut params = params;
    let title = params["title"].as_str().unwrap_or("Permission").to_string();
    let subject = &params["subject"];
    let mut tool_call = match subject["type"].as_str() {
        Some("tool_call") => subject
            .get("toolCall")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})),
        Some("command") => {
            let command = subject["command"].as_str().unwrap_or_default();
            let cwd = subject["cwd"].as_str().unwrap_or_default();
            let text = if cwd.is_empty() {
                command.to_string()
            } else {
                format!("{command}\n\n{cwd}")
            };
            json!({
                "toolCallId": subject["toolCallId"].clone(),
                "title": title,
                "kind": "execute",
                "status": "pending",
                "rawInput": { "command": command, "cwd": cwd },
                "content": [{ "type": "content", "content": { "type": "text", "text": text } }],
            })
        }
        _ => json!({ "title": title, "status": "pending" }),
    };
    if tool_call["title"].as_str().is_none() {
        tool_call["title"] = json!(title);
    }
    params["toolCall"] = tool_call;
    params
}

/// The ids of the config options an agent reports as booleans, in either
/// version's field (`id` after normalization, `configId` on the raw wire).
pub fn boolean_options_of(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|options| {
            options
                .iter()
                .filter(|option| option["type"] == "boolean")
                .filter_map(|option| {
                    option["id"]
                        .as_str()
                        .or_else(|| option["configId"].as_str())
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Whether the agent supports a status query or the legacy status push.
pub fn auth_status_reported(init: &Value, version: AcpVersion) -> bool {
    match version {
        AcpVersion::V1 => init["agentCapabilities"]["_meta"]["authStatus"].is_object(),
        AcpVersion::V2 => {
            capabilities_of(init, version).auth_status
                || init["capabilities"]["_meta"]["authStatus"].is_object()
        }
    }
}

fn is_marker(value: &Value) -> bool {
    value.is_object()
}

fn v1_capabilities(agent: &Value) -> AgentCapabilities {
    let sessions = &agent["sessionCapabilities"];
    AgentCapabilities {
        session: true,
        session_options: false,
        load_session: agent["loadSession"] == Value::Bool(true),
        resume: is_marker(&sessions["resume"]),
        close: is_marker(&sessions["close"]),
        list: is_marker(&sessions["list"]),
        delete: is_marker(&sessions["delete"]),
        fork: is_marker(&sessions["fork"]),
        title: is_marker(&sessions["title"]),
        additional_directories: is_marker(&sessions["additionalDirectories"]),
        system_prompt: is_marker(&sessions["systemPrompt"]),
        prompt_image: agent["promptCapabilities"]["image"] == Value::Bool(true),
        prompt_embedded_context: agent["promptCapabilities"]["embeddedContext"]
            == Value::Bool(true),
        mcp_stdio: true,
        mcp_http: agent["mcpCapabilities"]["http"] == Value::Bool(true),
        auth_status: is_marker(&agent["auth"]["status"]),
    }
}

fn v2_capabilities(capabilities: &Value) -> AgentCapabilities {
    let session = &capabilities["session"];
    let prompt = &session["prompt"];
    let mcp = &session["mcp"];
    AgentCapabilities {
        session: is_marker(session),
        session_options: is_marker(&session["options"]),
        load_session: false,
        resume: is_marker(session),
        close: is_marker(session),
        list: is_marker(session),
        delete: is_marker(&session["delete"]),
        fork: is_marker(&session["fork"]),
        title: is_marker(&session["title"]),
        additional_directories: is_marker(&session["additionalDirectories"]),
        system_prompt: is_marker(&session["systemPrompt"]),
        prompt_image: is_marker(&prompt["image"]),
        prompt_embedded_context: is_marker(&prompt["embeddedContext"]),
        mcp_stdio: is_marker(&mcp["stdio"]),
        mcp_http: is_marker(&mcp["http"]),
        auth_status: is_marker(&capabilities["auth"]["status"]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_version_the_agent_selected() {
        assert_eq!(
            AcpVersion::selected(&json!({ "protocolVersion": 1 })),
            Ok(AcpVersion::V1)
        );
        assert_eq!(
            AcpVersion::selected(&json!({ "protocolVersion": 2 })),
            Ok(AcpVersion::V2)
        );
        assert!(AcpVersion::selected(&json!({})).is_err());
        assert!(AcpVersion::selected(&json!({ "protocolVersion": 3 })).is_err());
    }

    #[test]
    fn reads_v1_capabilities_from_the_old_shape() {
        let init = json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "loadSession": true,
                "promptCapabilities": { "image": true, "embeddedContext": true },
                "mcpCapabilities": { "http": true },
                "sessionCapabilities": {
                    "list": {},
                    "resume": {},
                    "close": {},
                    "delete": {},
                    "fork": {},
                    "title": {},
                    "additionalDirectories": {},
                    "systemPrompt": {}
                },
                "auth": { "status": {} }
            }
        });

        let caps = capabilities_of(&init, AcpVersion::V1);
        assert!(caps.session);
        assert!(caps.load_session);
        assert!(caps.resume && caps.close && caps.list);
        assert!(caps.delete && caps.fork && caps.title);
        assert!(caps.additional_directories && caps.system_prompt);
        assert!(caps.prompt_image && caps.prompt_embedded_context);
        assert!(caps.mcp_stdio && caps.mcp_http);
        assert!(caps.auth_status);
    }

    #[test]
    fn reads_v2_capabilities_from_the_flat_shape() {
        let init = json!({
            "protocolVersion": 2,
            "capabilities": {
                "session": {
                    "prompt": { "image": {}, "embeddedContext": {} },
                    "mcp": { "stdio": {}, "http": {} },
                    "delete": {},
                    "fork": {},
                    "title": {},
                    "additionalDirectories": {},
                    "systemPrompt": { "mode": { "override": {} } }
                },
                "auth": { "status": {} }
            }
        });

        let caps = capabilities_of(&init, AcpVersion::V2);
        assert!(caps.session);
        assert!(!caps.load_session);
        assert!(caps.resume && caps.close && caps.list);
        assert!(caps.delete && caps.fork && caps.title);
        assert!(caps.additional_directories && caps.system_prompt);
        assert!(caps.prompt_image && caps.prompt_embedded_context);
        assert!(caps.mcp_stdio && caps.mcp_http);
        assert!(caps.auth_status);
    }

    #[test]
    fn omits_what_the_answer_does_not_advertise() {
        let caps = capabilities_of(&json!({ "capabilities": {} }), AcpVersion::V2);
        assert_eq!(caps, AgentCapabilities::default());
    }

    #[test]
    fn reads_v2_config_ids_as_the_webviews_ids() {
        let options = json!([
            { "configId": "model", "id": "old", "type": "select", "options": [] },
            { "configId": "fast", "type": "boolean", "currentValue": false }
        ]);
        let read = config_options_for_webview(&options, AcpVersion::V2);
        assert_eq!(read[0]["id"], "model");
        assert!(read[0].get("configId").is_none());
        assert_eq!(read[1]["id"], "fast");
        assert_eq!(read[1]["currentValue"], false);
    }

    #[test]
    fn reads_boolean_option_ids_from_both_shapes() {
        let v1 = json!([{ "id": "model", "type": "select" }, { "id": "fast" }]);
        assert!(boolean_options_of(&v1).is_empty());

        let v2 = json!([
            { "configId": "fast", "type": "boolean" },
            { "id": "ultracode", "type": "boolean" }
        ]);
        assert_eq!(boolean_options_of(&v2), vec!["fast", "ultracode"]);
    }

    #[test]
    fn reads_a_v2_permission_as_a_tool_call_card() {
        let tool = permission_params(json!({
            "title": "Run this?",
            "subject": { "type": "tool_call", "toolCall": { "toolCallId": "c1" } },
            "options": [{ "optionId": "allow", "name": "Allow" }]
        }));
        assert_eq!(tool["toolCall"]["toolCallId"], "c1");
        assert_eq!(tool["toolCall"]["title"], "Run this?");
        assert_eq!(tool["options"][0]["optionId"], "allow");

        let command = permission_params(json!({
            "title": "Run the tests?",
            "subject": { "type": "command", "command": "cargo test", "cwd": "/w" }
        }));
        assert_eq!(command["toolCall"]["kind"], "execute");
        assert!(command["toolCall"]["content"][0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("cargo test"));

        let bare = permission_params(json!({ "title": "Allow?", "options": [] }));
        assert_eq!(bare["toolCall"]["title"], "Allow?");

        let malformed = permission_params(json!({
            "title": "Allow?",
            "subject": { "type": "tool_call", "toolCall": "not an object" }
        }));
        assert_eq!(malformed["toolCall"]["title"], "Allow?");
    }
}
