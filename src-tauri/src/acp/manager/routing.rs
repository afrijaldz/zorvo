//! Routes what an agent process sends to the app sessions it hosts, and
//! answers the requests no app session can.

use std::sync::{Arc, Mutex, Weak};
use std::thread;

use serde_json::{json, Value};

use super::elicitation_routes::{route_complete, route_create};
use super::{AcpEvent, AcpEventSink, ChildRoute, Routes, METHOD_NOT_FOUND};
use crate::acp::connection::{AcpConnection, ConnectionEvent};
use crate::acp::protocol::AcpVersion;

/// How long an unanswered permission request keeps its owner. Older entries are dropped as new ones arrive.
const PERMISSION_TTL: std::time::Duration = std::time::Duration::from_secs(30 * 60);

pub(super) fn route_event(
    routes: &Arc<Mutex<Routes>>,
    sink: &Arc<AcpEventSink>,
    connection: &Weak<AcpConnection>,
    connection_key: u64,
    event: ConnectionEvent,
) {
    match event {
        ConnectionEvent::Notification { method, params } if method == "session/update" => {
            if let Some((session_id, protocol, child_session_id)) =
                session_update_route(routes, connection_key, &params)
            {
                let is_child = child_session_id.is_some();
                if !is_child
                    && params["update"]["sessionUpdate"] == "config_option_update"
                    && params["update"]["configOptions"].is_array()
                {
                    let mut routes = routes
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    if let Some(entry) = routes.sessions.get_mut(&session_id) {
                        entry.boolean_options = crate::acp::protocol::boolean_options_of(
                            &params["update"]["configOptions"],
                        );
                    }
                }
                let is_idle = !is_child
                    && params["update"]["sessionUpdate"] == "state_update"
                    && params["update"]["state"] == "idle";
                let in_flight = if is_idle {
                    let mut routes = routes
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    routes.sessions.get_mut(&session_id).is_some_and(|entry| {
                        let in_flight = entry.protocol == AcpVersion::V2 && entry.prompt_in_flight;
                        if in_flight {
                            entry.prompt_in_flight = false;
                        }
                        in_flight
                    })
                } else {
                    false
                };
                if in_flight {
                    let update = &params["update"];
                    let stop = update["stopReason"].as_str().unwrap_or("unknown");
                    let stop_reason = if stop == "error" {
                        Err(update["error"]["message"]
                            .as_str()
                            .unwrap_or("The agent stopped with an error")
                            .to_string())
                    } else {
                        Ok(stop.to_string())
                    };
                    sink(AcpEvent::TurnEnded {
                        session_id: session_id.clone(),
                        stop_reason,
                    });
                }
                sink(AcpEvent::Update {
                    session_id,
                    update: params["update"].clone(),
                    protocol,
                    child_session_id,
                });
            }
        }
        ConnectionEvent::Notification { method, params }
            if method == "opencode/session/child_update" =>
        {
            if let Some(session_id) = child_update_session(routes, connection_key, &params) {
                sink(AcpEvent::ChildUpdate {
                    session_id,
                    child_update: params,
                });
            }
        }
        ConnectionEvent::Notification { method, params } if method == "elicitation/complete" => {
            route_complete(routes, sink, connection_key, &params)
        }
        ConnectionEvent::Notification { method, params } if method == "$/cancel_request" => {
            route_cancel_request(routes, sink, connection, connection_key, &params)
        }
        ConnectionEvent::Notification { .. } => {}
        ConnectionEvent::Request { id, method, params } if method == "elicitation/create" => {
            route_create(routes, sink, connection, connection_key, id, params)
        }
        ConnectionEvent::Request { id, method, params } => {
            let session_id = app_id_for(routes, connection_key, &params);
            route_request(routes, sink, connection, session_id, id, &method, params)
        }
        ConnectionEvent::Exited { code } => {
            let gone: Vec<String> = routes
                .lock()
                .map(|mut r| {
                    let ids: Vec<String> = r
                        .sessions
                        .iter()
                        .filter(|(_, e)| e.connection_key == connection_key)
                        .map(|(id, _)| id.clone())
                        .collect();
                    r.sessions.retain(|_, e| e.connection_key != connection_key);
                    // Also drops a session routed by its answer that never registered.
                    r.by_acp_id.retain(|(key, _), _| *key != connection_key);
                    r.children.retain(|(key, _), _| *key != connection_key);
                    r.cancellable
                        .retain(|(key, _, _, _), _| *key != connection_key);
                    // Its replay has nowhere to go any more.
                    r.replaying.retain(|(key, _), _| *key != connection_key);
                    // The replay's protocol goes with it.
                    // Nobody is left to answer: covers a session that never registered.
                    r.elicitations.take_connection(connection_key);
                    r.opening.remove(&connection_key);
                    r.pool.remove_by_key(connection_key);
                    ids
                })
                .unwrap_or_default();
            for session_id in gone {
                sink(AcpEvent::Exited { session_id, code });
            }
        }
    }
}

/// Handles an agent's `$/cancel_request`: dismiss its pending permission or
/// elicitation request, answer it with the cancellation result, and tell the
/// webview so any waiting card is settled.
fn route_cancel_request(
    routes: &Arc<Mutex<Routes>>,
    sink: &Arc<AcpEventSink>,
    connection: &Weak<AcpConnection>,
    connection_key: u64,
    params: &Value,
) {
    let Some(request_id) = params.get("requestId").cloned().filter(|id| !id.is_null()) else {
        return;
    };
    let key = request_id.to_string();
    let owners = routes
        .lock()
        .ok()
        .map(|mut routes| {
            let Some(current) = routes.permissions.remove(&key) else {
                return Vec::new();
            };
            let (matching, others): (Vec<_>, Vec<_>) =
                current.into_iter().partition(|(owner, _)| {
                    routes.sessions.get(owner).map_or_else(
                        || {
                            routes
                                .opening
                                .get(&connection_key)
                                .is_some_and(|opening| opening.contains(owner))
                        },
                        |entry| entry.connection_key == connection_key,
                    )
                });
            if !others.is_empty() {
                routes.permissions.insert(key, others);
            }
            matching
        })
        .unwrap_or_default();
    if !owners.is_empty() {
        let reply_id = request_id.clone();
        answer(connection, move |c| {
            c.respond(&reply_id, json!({ "outcome": { "outcome": "cancelled" } }))
        });
        for session_id in owners.into_iter().map(|(owner, _)| owner) {
            sink(AcpEvent::PermissionCancelled {
                session_id,
                request_id: request_id.clone(),
            });
        }
        return;
    }
    let cancelled = routes.lock().ok().and_then(|mut routes| {
        routes
            .elicitations
            .take_cancelled(connection_key, &request_id)
    });
    if let Some((key, pending)) = cancelled {
        let reply_id = pending.request_id.clone();
        answer(connection, move |c| {
            c.respond(&reply_id, json!({ "action": "cancel" }))
        });
        sink(AcpEvent::ElicitationCancelled {
            session_id: pending.app_session_id,
            key,
        });
    }
}

/// Starts routing the `session/update`s of `connection_key`'s `acp_session_id`
/// to `app_session_id` while an import's `session/load` replays. The route is
/// installed only while the session is still opening: once it was stopped
/// (from `initialize` on), its replay has nowhere to go.
pub(super) fn begin_replay(
    routes: &Arc<Mutex<Routes>>,
    connection_key: u64,
    acp_session_id: &str,
    app_session_id: &str,
    protocol: AcpVersion,
) {
    let app_session_id = app_session_id.to_string();
    if let Ok(mut routes) = routes.lock() {
        let is_opening = routes
            .opening
            .get(&connection_key)
            .is_some_and(|set| set.contains(&app_session_id));
        if !is_opening {
            return;
        }
        routes.replaying.insert(
            (connection_key, acp_session_id.to_string()),
            (app_session_id, protocol),
        );
    }
}

/// Where one `session/update` belongs: its app session, the connection's
/// protocol, and the child session id when the update came from an ACP v2
/// subagent. It also registers a child a `subagent_update` announces and keeps
/// each item's `capabilities.cancel` up to date.
fn session_update_route(
    routes: &Arc<Mutex<Routes>>,
    connection_key: u64,
    params: &Value,
) -> Option<(String, AcpVersion, Option<String>)> {
    let mut routes = routes.lock().ok()?;
    let outer = params["sessionId"].as_str()?.to_string();
    let key = (connection_key, outer.clone());
    let resolved = if let Some(session_id) = routes.by_acp_id.get(&key) {
        let protocol = routes
            .sessions
            .get(session_id)
            .map(|entry| entry.protocol)
            .unwrap_or(AcpVersion::V1);
        Some((session_id.clone(), protocol, None))
    } else if let Some((session_id, protocol)) = routes.replaying.get(&key) {
        Some((session_id.clone(), *protocol, None))
    } else {
        routes.children.get(&key).map(|child| {
            (
                child.app_session_id.clone(),
                AcpVersion::V2,
                Some(outer.clone()),
            )
        })
    }?;
    let (session_id, protocol, child_session_id) = resolved;
    let update = &params["update"];
    if protocol == AcpVersion::V2 && update["sessionUpdate"] == "subagent_update" {
        if let Some(child_id) = update["sessionId"]
            .as_str()
            .filter(|id| !id.is_empty() && **id != outer)
        {
            let child_key = (connection_key, child_id.to_string());
            let capabilities = update.get("capabilities");
            match routes.children.get_mut(&child_key) {
                Some(existing) => {
                    if existing.app_session_id == session_id {
                        if let Some(capabilities) = capabilities {
                            existing.cancel = capabilities["cancel"].is_object();
                        }
                    }
                }
                None => {
                    routes.children.insert(
                        child_key,
                        ChildRoute {
                            app_session_id: session_id.clone(),
                            cancel: capabilities.is_some_and(|value| value["cancel"].is_object()),
                        },
                    );
                }
            }
        }
    }
    if protocol == AcpVersion::V2 {
        note_cancel_capability(&mut routes, connection_key, &outer, &session_id, update);
    }
    Some((session_id, protocol, child_session_id))
}

/// Keeps the advertised `capabilities.cancel` of a tool call or terminal, the
/// only items for which a cancel request is allowed.
fn note_cancel_capability(
    routes: &mut Routes,
    connection_key: u64,
    acp_session_id: &str,
    app_session_id: &str,
    update: &Value,
) {
    let (kind, id_field) = match update["sessionUpdate"].as_str() {
        Some("tool_call_update") => ("tool_call", "toolCallId"),
        Some("terminal_update") => ("terminal", "terminalId"),
        _ => return,
    };
    let Some(item_id) = update[id_field].as_str().filter(|id| !id.is_empty()) else {
        return;
    };
    let key = (
        connection_key,
        acp_session_id.to_string(),
        kind.to_string(),
        item_id.to_string(),
    );
    let final_status = kind == "tool_call"
        && matches!(
            update["status"].as_str(),
            Some("completed" | "failed" | "cancelled")
        );
    let exited = kind == "terminal"
        && update
            .get("exitStatus")
            .is_some_and(|status| !status.is_null());
    if final_status || exited {
        routes.cancellable.remove(&key);
        return;
    }
    if let Some(capabilities) = update.get("capabilities") {
        let supported = capabilities.is_object() && capabilities["cancel"].is_object();
        if supported {
            routes.cancellable.insert(key, app_session_id.to_string());
        } else {
            routes.cancellable.remove(&key);
        }
    }
}

/// The app session an `opencode/session/child_update` belongs to, keyed by its `rootSessionId`.
fn child_update_session(
    routes: &Arc<Mutex<Routes>>,
    connection_key: u64,
    params: &Value,
) -> Option<String> {
    let root_id = params["rootSessionId"]
        .as_str()
        .or_else(|| params["sessionId"].as_str())?;
    let key = (connection_key, root_id.to_string());
    routes.lock().ok()?.by_acp_id.get(&key).cloned()
}

/// The app session a message's `sessionId` belongs to on this connection.
pub(super) fn app_id_for(
    routes: &Arc<Mutex<Routes>>,
    connection_key: u64,
    params: &Value,
) -> Option<String> {
    let acp_id = params["sessionId"].as_str()?;
    let routes = routes.lock().ok()?;
    let key = (connection_key, acp_id.to_string());
    routes.by_acp_id.get(&key).cloned().or_else(|| {
        routes
            .children
            .get(&key)
            .map(|child| child.app_session_id.clone())
    })
}

/// Answers a request from the agent or hands it to the app session it is for.
fn route_request(
    routes: &Arc<Mutex<Routes>>,
    sink: &Arc<AcpEventSink>,
    connection: &Weak<AcpConnection>,
    session_id: Option<String>,
    id: Value,
    method: &str,
    params: Value,
) {
    match (method, session_id) {
        ("session/request_permission", Some(session_id)) => {
            // Remembered so only the session it was asked for can answer it; old entries go as new ones come.
            // Request ids are per agent process, so the same id may name two sessions: keep both owners.
            if let Ok(mut routes) = routes.lock() {
                let now = std::time::Instant::now();
                routes.permissions.retain(|_, owners| {
                    owners.retain(|(_, asked_at)| now.duration_since(*asked_at) < PERMISSION_TTL);
                    !owners.is_empty()
                });
                let owners = routes.permissions.entry(id.to_string()).or_default();
                if !owners.iter().any(|(owner, _)| owner == &session_id) {
                    owners.push((session_id.clone(), now));
                }
            }
            let params = if params["toolCall"].is_object() {
                params
            } else {
                crate::acp::protocol::permission_params(params)
            };
            sink(AcpEvent::PermissionRequest {
                session_id,
                request_id: id,
                params,
            })
        }
        // No app session to ask: the agent asked before answering the
        // `session/new`, `session/load` or `session/fork` that opens it (its
        // answer routes it), or the session is unknown. It can't wait for
        // the session to open, since the agent may finish opening only after
        // this answer. `cancelled` rather than an error: it is a valid answer
        // every agent handles (ACP sends it when a turn is cancelled), it
        // grants nothing the user never saw, and it does not make the agent
        // fail the session it is opening.
        ("session/request_permission", None) => answer(connection, move |c| {
            c.respond(&id, json!({ "outcome": { "outcome": "cancelled" } }))
        }),
        // We advertise no fs/terminal capabilities, so anything else is refused.
        _ => refuse(connection, id),
    }
}

/// Answers a request from the agent, whether or not it hosts an app session
/// yet. The reply is written on its own thread, so the reader keeps reading
/// even while the agent's stdin is full. Nothing to do once the connection is
/// gone: the agent is being killed.
pub(super) fn answer(
    connection: &Weak<AcpConnection>,
    reply: impl FnOnce(&AcpConnection) -> Result<(), String> + Send + 'static,
) {
    if let Some(connection) = connection.upgrade() {
        thread::spawn(move || {
            let _ = reply(&connection);
        });
    }
}

fn refuse(connection: &Weak<AcpConnection>, id: Value) {
    answer(connection, move |c| {
        c.respond_error(&id, METHOD_NOT_FOUND, "Method not supported by Zorvo")
    });
}
