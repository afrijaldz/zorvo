//! JSON-RPC 2.0 framing for the Agent Client Protocol.
//!
//! ACP speaks newline-delimited JSON-RPC over the agent's stdin/stdout: every
//! message is one JSON object on one line. This module only builds and
//! classifies lines; it does no IO, so it is fully unit-testable.

use serde_json::{json, Value};

const JSONRPC_VERSION: &str = "2.0";

/// One message read from the agent.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    /// The agent's answer to a request we sent. We only send numeric ids.
    Response {
        id: u64,
        /// `Ok(result)` or `Err(error object)`.
        result: Result<Value, Value>,
    },
    /// The agent asks us to do something and waits for our response.
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    /// Fire-and-forget message from the agent, e.g. `session/update`.
    Notification { method: String, params: Value },
}

fn to_line(message: Value) -> String {
    // serde_json never emits raw newlines inside strings, so one message is one line.
    message.to_string()
}

pub fn request(id: u64, method: &str, params: Value) -> String {
    to_line(json!({ "jsonrpc": JSONRPC_VERSION, "id": id, "method": method, "params": params }))
}

pub fn notification(method: &str, params: Value) -> String {
    to_line(json!({ "jsonrpc": JSONRPC_VERSION, "method": method, "params": params }))
}

/// A successful response preserves the agent's original string or integer ID.
pub fn response(id: &Value, result: Value) -> String {
    to_line(json!({ "jsonrpc": JSONRPC_VERSION, "id": id, "result": result }))
}

pub fn error_response(id: &Value, code: i64, message: &str) -> String {
    to_line(json!({
        "jsonrpc": JSONRPC_VERSION,
        "id": id,
        "error": { "code": code, "message": message },
    }))
}

/// The wire response is optional. Replying to a broken response could trigger
/// an error loop, and notifications never have a request ID to answer.
pub(super) struct InvalidFrame {
    pub reply: Option<(Value, i64)>,
    pub message: &'static str,
}

impl InvalidFrame {
    fn invalid_request(id: Option<Value>) -> Self {
        Self {
            reply: Some((id.unwrap_or(Value::Null), -32600)),
            message: "Invalid request",
        }
    }

    const INVALID_RESPONSE: Self = Self {
        reply: None,
        message: "Invalid response",
    };
}

/// Classify one JSON-RPC line. The stdio reader also needs the error reply.
pub fn parse_incoming(line: &str) -> Result<Incoming, String> {
    parse_frame(line.as_bytes()).map_err(|error| error.message.to_owned())
}

pub(super) fn parse_frame(line: &[u8]) -> Result<Incoming, InvalidFrame> {
    let Value::Object(mut fields) = serde_json::from_slice(line).map_err(|_| InvalidFrame {
        reply: Some((Value::Null, -32700)),
        message: "Parse error",
    })?
    else {
        // ACP rejects a whole batch once, including an empty array.
        return Err(InvalidFrame::invalid_request(None));
    };

    let id = fields.remove("id");
    let version_ok = fields.get("jsonrpc").and_then(Value::as_str) == Some(JSONRPC_VERSION);
    let has_result = fields.contains_key("result") || fields.contains_key("error");
    if !fields.contains_key("method") && (has_result || id.is_some()) {
        if !version_ok {
            return Err(InvalidFrame::INVALID_RESPONSE);
        }
        return parse_response(id, fields);
    }

    if id
        .as_ref()
        .is_some_and(|id| !id.is_string() && !id.is_i64() && !id.is_u64())
    {
        return Err(InvalidFrame::invalid_request(None));
    }
    let Some(Value::String(method)) = fields.remove("method") else {
        return Err(InvalidFrame::invalid_request(id));
    };
    if !version_ok || has_result {
        return Err(InvalidFrame::invalid_request(id));
    }

    let params = match fields.remove("params") {
        None => Value::Null,
        Some(value @ (Value::Array(_) | Value::Object(_))) => value,
        Some(_) => {
            return Err(InvalidFrame {
                reply: id.map(|id| (id, -32602)),
                message: "Invalid params",
            })
        }
    };
    Ok(match id {
        Some(id) => Incoming::Request { id, method, params },
        None => Incoming::Notification { method, params },
    })
}

/// Zorvo sends unsigned numeric IDs. A malformed response cannot consume a
/// pending request, even if its ID happens to match.
fn parse_response(
    id: Option<Value>,
    mut fields: serde_json::Map<String, Value>,
) -> Result<Incoming, InvalidFrame> {
    let id = id
        .as_ref()
        .and_then(Value::as_u64)
        .ok_or(InvalidFrame::INVALID_RESPONSE)?;
    let result = match (fields.remove("result"), fields.remove("error")) {
        (Some(result), None) => Ok(result),
        (None, Some(error))
            if error["message"].is_string()
                && (error["code"].is_i64() || error["code"].is_u64()) =>
        {
            Err(error)
        }
        _ => return Err(InvalidFrame::INVALID_RESPONSE),
    };
    Ok(Incoming::Response { id, result })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_batch_is_rejected() {
        assert!(parse_incoming("[]").is_err());
    }

    #[test]
    fn a_request_with_a_null_id_is_rejected() {
        assert!(
            parse_incoming(r#"{"jsonrpc":"2.0","id":null,"method":"session/update"}"#).is_err()
        );
    }

    #[test]
    fn our_requests_use_a_numeric_id() {
        let line = request(7, "initialize", json!({}));
        let value: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(value["id"], 7);
        assert!(value["id"].is_u64());
    }
}
