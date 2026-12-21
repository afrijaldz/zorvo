//! Routes what an agent process sends to the app sessions it hosts, and
//! answers the requests no app session can.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread;

use serde_json::{json, Value};

use super::elicitation_routes::{route_complete, route_create};
use super::{AcpEvent, AcpEventSink, ChildRoute, Routes, METHOD_NOT_FOUND};
use crate::acp::connection::{AcpConnection, ConnectionEvent};
use crate::acp::protocol::AcpVersion;

pub(super) fn route_event(
    routes: &Arc<Mutex<Routes>>,
    sink: &Arc<AcpEventSink>,
    connection: &Weak<AcpConnection>,
    connection_key: u64,
    event: ConnectionEvent,
) {
    match event {
        ConnectionEvent::Notification { method, mut params } if method == "session/update" => {
            let Ok(mut routes) = routes.lock() else {
                return;
            };
            if let Some((session_id, protocol, child_session_id)) =
                session_update_route(&mut routes, connection_key, &mut params)
            {
                let is_child = child_session_id.is_some();
                if !is_child
                    && params["update"]["sessionUpdate"] == "config_option_update"
                    && params["update"]["configOptions"].is_array()
                {
                    if let Some(entry) = routes.sessions.get_mut(&session_id) {
                        entry.boolean_options = crate::acp::protocol::boolean_options_of(
                            &params["update"]["configOptions"],
                        );
                    }
                }
                let ended = !is_child
                    && protocol == AcpVersion::V2
                    && params["update"]["sessionUpdate"] == "state_update"
                    && ends_foreground(&mut routes, connection_key, &session_id, &params["update"]);
                drop(routes);
                if ended {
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
        ConnectionEvent::Notification { method, params }
            if method == "auth/status_update" && params["state"] == "unauthenticated" =>
        {
            // Keep the process alive until the routes lock is released.
            let _agent = connection.upgrade();
            if let Ok(mut routes) = routes.lock() {
                routes.signed_out(connection_key);
            }
        }
        ConnectionEvent::Notification { .. } => {}
        ConnectionEvent::Request { id, method, params } if method == "elicitation/create" => {
            route_create(routes, sink, connection, connection_key, id, params)
        }
        ConnectionEvent::Request { id, method, params } => route_request(
            routes,
            sink,
            connection,
            connection_key,
            id,
            &method,
            params,
        ),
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
                    r.foreground.retain(|(key, _)| *key != connection_key);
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
                    r.permissions.retain(|(key, _), _| *key != connection_key);
                    r.opening.remove(&connection_key);
                    r.authenticated.remove(&connection_key);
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

/// Only an observed transition from active work to idle ends a turn.
/// Restoring a known state after loss of observability resets the baseline.
fn ends_foreground(
    routes: &mut Routes,
    connection_key: u64,
    session_id: &str,
    update: &Value,
) -> bool {
    let key = (connection_key, session_id.to_string());
    match update["state"].as_str() {
        Some("running" | "requires_action") => {
            routes.foreground.insert(key);
            false
        }
        Some("idle") => routes.foreground.remove(&key),
        Some("unknown") => {
            routes.foreground.remove(&key);
            false
        }
        _ => false,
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
    let permission = routes.lock().ok().and_then(|mut routes| {
        routes
            .permissions
            .remove(&(connection_key, request_id.clone()))
    });
    if let Some(owner) = permission {
        let reply_id = request_id.clone();
        answer(connection, move |c| {
            c.respond(&reply_id, json!({ "outcome": { "outcome": "cancelled" } }))
        });
        sink(AcpEvent::PermissionCancelled {
            session_id: owner.app_session_id,
            request_id,
        });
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

/// Route a v1 import or a v2 resume before sending the request. Do not
/// resurrect a session that was stopped during initialization.
pub(super) fn begin_resume(
    routes: &Arc<Mutex<Routes>>,
    connection_key: u64,
    acp_session_id: &str,
    app_session_id: &str,
    protocol: AcpVersion,
    replay: bool,
    delivered: Option<Arc<AtomicBool>>,
) {
    let Ok(mut routes) = routes.lock() else {
        return;
    };
    if !routes
        .opening
        .get(&connection_key)
        .is_some_and(|set| set.contains(app_session_id))
    {
        return;
    }
    if protocol == AcpVersion::V2 {
        // Discard the old snapshot in the same critical section that starts
        // routing the new one. Stopping during initialization must win.
        routes
            .foreground
            .retain(|(_, owner)| owner != app_session_id);
        routes
            .children
            .retain(|_, child| child.app_session_id != app_session_id);
        routes
            .cancellable
            .retain(|_, owner| owner != app_session_id);
        routes
            .permissions
            .retain(|_, request| request.app_session_id != app_session_id);
    }
    routes.replaying.insert(
        (connection_key, acp_session_id.to_owned()),
        super::ResumeRoute {
            app_session_id: app_session_id.to_owned(),
            protocol,
            completed_streams: (protocol == AcpVersion::V2 && replay).then(Default::default),
            delivered,
        },
    );
}

/// Record delivery on the root resume even for events from its child streams.
/// A request has no update body, but is just as unsafe to retry.
pub(super) fn note_resume_event(
    routes: &mut Routes,
    connection_key: u64,
    app_session_id: &str,
    event: Option<(&str, &mut Value)>,
) {
    let Some((_, route)) = routes.replaying.iter_mut().find(|((key, _), route)| {
        *key == connection_key
            && route.app_session_id == app_session_id
            && route.protocol == AcpVersion::V2
    }) else {
        return;
    };
    if let Some(delivered) = &route.delivered {
        delivered.store(true, Ordering::Relaxed);
    }
    let (Some(completed), Some((outer, update))) = (&mut route.completed_streams, event) else {
        return;
    };
    // Only announcements after the immediate parent's own marker confirm
    // child state and permissions. Earlier announcements still route history.
    if update["sessionUpdate"] == "replay_complete" {
        completed.insert(outer.to_string());
    } else if update["sessionUpdate"] == "subagent_update" && !completed.contains(outer) {
        if let Some(fields) = update.as_object_mut() {
            fields.remove("state");
            fields.remove("capabilities");
        }
    }
}

/// Where one `session/update` belongs: its app session, the connection's
/// protocol, and the child session id when the update came from an ACP v2
/// subagent. It also registers a child a `subagent_update` announces and keeps
/// each item's `capabilities.cancel` up to date.
fn session_update_route(
    routes: &mut Routes,
    connection_key: u64,
    params: &mut Value,
) -> Option<(String, AcpVersion, Option<String>)> {
    let outer = params["sessionId"].as_str()?.to_string();
    let key = (connection_key, outer.clone());
    let resolved = if let Some(route) = routes.replaying.get(&key) {
        Some((route.app_session_id.clone(), route.protocol, None))
    } else if let Some(session_id) = routes.by_acp_id.get(&key) {
        let protocol = routes
            .sessions
            .get(session_id)
            .map(|entry| entry.protocol)
            .unwrap_or(AcpVersion::V1);
        Some((session_id.clone(), protocol, None))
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
    if protocol != AcpVersion::V2 {
        return Some((session_id, protocol, child_session_id));
    }
    let update = params.get_mut("update")?;
    note_resume_event(routes, connection_key, &session_id, Some((&outer, update)));
    if update["sessionUpdate"] == "subagent_update" {
        note_child(routes, connection_key, &session_id, &outer, update);
    }
    note_cancel_capability(
        routes,
        connection_key,
        &outer,
        &session_id,
        update["sessionUpdate"].as_str(),
        update,
    );
    Some((session_id, protocol, child_session_id))
}

/// A historical announcement still routes the child's own stream. Only an
/// explicit capabilities patch changes the child's current cancellation grant.
fn note_child(
    routes: &mut Routes,
    connection_key: u64,
    session_id: &str,
    outer: &str,
    update: &Value,
) {
    let Some(child_id) = update["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty() && *id != outer)
    else {
        return;
    };
    let child = routes
        .children
        .entry((connection_key, child_id.to_owned()))
        .or_insert_with(|| ChildRoute {
            app_session_id: session_id.to_owned(),
            cancel: false,
        });
    if child.app_session_id == session_id {
        if let Some(capabilities) = update.get("capabilities") {
            child.cancel = capabilities["cancel"].is_object();
        }
    }
}

/// Keeps the advertised `capabilities.cancel` of a tool call or terminal, the
/// only items for which a cancel request is allowed.
fn note_cancel_capability(
    routes: &mut Routes,
    connection_key: u64,
    acp_session_id: &str,
    app_session_id: &str,
    update_kind: Option<&str>,
    update: &Value,
) {
    let (kind, id_field) = match update_kind {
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
    let mut routes = routes.lock().ok()?;
    if let Some(route) = routes
        .replaying
        .get(&key)
        .filter(|route| route.protocol == AcpVersion::V2)
    {
        let owner = route.app_session_id.clone();
        note_resume_event(&mut routes, connection_key, &owner, None);
        return Some(owner);
    }
    routes.by_acp_id.get(&key).cloned()
}

/// A child uses the parent's chat but keeps its own ACP session identity.
pub(super) struct RequestRoute {
    pub app_session_id: String,
    pub child_session_id: Option<String>,
    protocol: AcpVersion,
}

pub(super) fn request_route(
    routes: &Routes,
    connection_key: u64,
    params: &Value,
) -> Option<RequestRoute> {
    let acp_id = params["sessionId"].as_str()?;
    let key = (connection_key, acp_id.to_string());
    if let Some(resuming) = routes
        .replaying
        .get(&key)
        .filter(|route| route.protocol == AcpVersion::V2)
    {
        return Some(RequestRoute {
            app_session_id: resuming.app_session_id.clone(),
            child_session_id: None,
            protocol: resuming.protocol,
        });
    }
    if let Some(id) = routes.by_acp_id.get(&key) {
        return Some(RequestRoute {
            app_session_id: id.clone(),
            child_session_id: None,
            protocol: routes
                .sessions
                .get(id)
                .map_or(AcpVersion::V1, |entry| entry.protocol),
        });
    }
    routes.children.get(&key).map(|child| RequestRoute {
        app_session_id: child.app_session_id.clone(),
        child_session_id: Some(acp_id.to_string()),
        protocol: AcpVersion::V2,
    })
}

/// Register and resolve the owner under one lock so detaching a session
/// cannot leave a stale request for the next user of the same app id.
fn route_request(
    routes: &Arc<Mutex<Routes>>,
    sink: &Arc<AcpEventSink>,
    connection: &Weak<AcpConnection>,
    connection_key: u64,
    id: Value,
    method: &str,
    params: Value,
) {
    if method != "session/request_permission" {
        return refuse(connection, id);
    }
    let route = routes.lock().ok().and_then(|mut routes| {
        let route = request_route(&routes, connection_key, &params)?;
        routes.permissions.insert(
            (connection_key, id.clone()),
            super::PendingPermission {
                app_session_id: route.app_session_id.clone(),
                connection: connection.clone(),
            },
        );
        if route.protocol == AcpVersion::V2 {
            note_resume_event(&mut routes, connection_key, &route.app_session_id, None);
            note_permission_capability(&mut routes, connection_key, &route, &params);
        }
        Some(route)
    });
    let Some(route) = route else {
        // No known session can answer, including a v1 load during replay.
        return answer(connection, move |c| {
            c.respond(&id, json!({ "outcome": { "outcome": "cancelled" } }))
        });
    };
    let params = match route.protocol {
        AcpVersion::V2 => crate::acp::protocol::permission_params(params),
        AcpVersion::V1 => params,
    };
    sink(AcpEvent::PermissionRequest {
        session_id: route.app_session_id,
        child_session_id: route.child_session_id,
        protocol: route.protocol,
        request_id: id,
        params,
    })
}

/// A v2 permission subject patches the stored tool just like a tool update.
fn note_permission_capability(
    routes: &mut Routes,
    connection_key: u64,
    route: &RequestRoute,
    params: &Value,
) {
    let subject = &params["subject"];
    if subject["type"] != "tool_call" || !subject["toolCall"].is_object() {
        return;
    }
    if let Some(acp_id) = params["sessionId"].as_str() {
        note_cancel_capability(
            routes,
            connection_key,
            acp_id,
            &route.app_session_id,
            Some("tool_call_update"),
            &subject["toolCall"],
        );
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
