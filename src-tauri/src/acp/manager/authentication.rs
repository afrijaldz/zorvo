//! Agent-handled authentication. Only the agent ever holds credentials.
//! A v2 login can be valid for just this connection, including when Zorvo
//! needs to retry the session that first asked the user to sign in.

use super::{
    auth_methods_of, auth_required_error, is_terminal_method, AcpConnection, AcpLaunch, AcpManager,
    AcpVersion, OpenError, PoolKey, PooledConnection, PooledKind, Routes, AUTHENTICATE_TIMEOUT,
    SESSION_REQUEST_TIMEOUT, TERMINAL_METHOD_MESSAGE,
};
use crate::pty_session::validate_cwd;
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc, Weak};
use std::time::Instant;

// No session tools are installed until the first real session opens.
// Keep this slot distinct from live, idle and prewarmed session scopes.
const LOGIN_SCOPE: u8 = u8::MAX;
const CANCELLED: &str = "Sign-in cancelled.";
const MAX_EARLY_CANCELLATIONS: usize = 64;

fn valid_attempt_id(id: &str) -> bool {
    id.starts_with("auth:") && (6..=160).contains(&id.len())
}

#[derive(Default)]
pub(super) struct Login {
    connection: Weak<AcpConnection>,
    request_id: Option<u64>,
    cancelled: bool,
}

pub(super) struct Authenticated {
    key: PoolKey,
    connection: Weak<AcpConnection>,
    init: Value,
}

impl Routes {
    /// Old chats can finish on their original identity but must never supply
    /// the connection for a new chat after the user switches accounts.
    fn retire_launch(&mut self, key: &PoolKey) -> Vec<Arc<AcpConnection>> {
        for entry in self.sessions.values_mut() {
            if entry
                .pool_key
                .as_ref()
                .is_some_and(|old| old.same_launch(key))
            {
                entry.pool_key = None;
            }
        }
        self.authenticated.retain(|_, agent| agent.key != *key);
        self.pool.evict_launch(key)
    }

    fn retire_connection(&mut self, connection_key: u64) {
        self.authenticated.remove(&connection_key);
        for entry in self
            .sessions
            .values_mut()
            .filter(|entry| entry.connection_key == connection_key)
        {
            entry.pool_key = None;
        }
        self.pool.remove_by_key(connection_key);
    }

    pub(super) fn signed_out(&mut self, connection_key: u64) {
        if self
            .authenticated
            .get(&connection_key)
            .is_some_and(|agent| {
                crate::acp::protocol::capabilities_of(&agent.init, AcpVersion::V2).auth_status
            })
        {
            self.retire_connection(connection_key);
        }
    }

    pub(super) fn accepts_login_url(&self, id: &str, params: &Value) -> bool {
        self.logins.get(id).is_some_and(|attempt| {
            !attempt.cancelled
                && params["mode"] == "url"
                && params["sessionId"].is_null()
                && attempt
                    .request_id
                    .is_some_and(|parent| params["requestId"].as_u64() == Some(parent))
        })
    }
}

fn check_method(init: &Value, method: &str, version: AcpVersion) -> Result<(), String> {
    if is_terminal_method(init, method) {
        return Err(TERMINAL_METHOD_MESSAGE.into());
    }
    if version == AcpVersion::V2 {
        let mut offered = init["authMethods"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|item| item["methodId"] == method);
        if method.is_empty()
            || !offered.next().is_some_and(|item| item["type"] == "agent")
            || offered.next().is_some()
        {
            return Err(auth_required_error(&auth_methods_of(init)));
        }
    }
    Ok(())
}

impl AcpManager {
    /// Callers without an external attempt id still receive scoped URL events.
    pub fn authenticate(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
        method_id: &str,
    ) -> Result<(), String> {
        let id = self.next_connection_key.fetch_add(1, Ordering::SeqCst);
        self.authenticate_attempt(cwd, launch, method_id, &format!("auth:{id}"))
            .map(|_| ())
    }

    pub fn authenticate_attempt(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
        method_id: &str,
        id: &str,
    ) -> Result<AcpVersion, String> {
        validate_cwd(cwd)?;
        if launch.private || !valid_attempt_id(id) {
            return Err("Invalid sign-in attempt.".into());
        }
        {
            let mut routes = self.routes.lock().map_err(|_| "Session lock poisoned")?;
            if let Some(pos) = routes.cancelled_logins.iter().position(|item| item == id) {
                routes.cancelled_logins.remove(pos);
                return Err(CANCELLED.into());
            }
            if routes.logins.contains_key(id) || routes.sessions.contains_key(id) {
                return Err("Sign-in is already in progress.".into());
            }
            routes.logins.insert(id.into(), Login::default());
        }
        let opened = self.spawn_negotiated(id, cwd, launch);
        let (connection, key, init) = match opened {
            Ok(opened) => opened,
            Err(error) => {
                if let Ok(mut routes) = self.routes.lock() {
                    routes.logins.remove(id);
                }
                return Err(error);
            }
        };
        let result = self.login_request(&connection, id, &init, method_id);
        self.cleanup_failed_open(key, id);
        let attempt = self
            .routes
            .lock()
            .map_err(|_| "Session lock poisoned")?
            .logins
            .remove(id);
        if attempt.is_none_or(|entry| entry.cancelled) {
            connection.kill();
            return Err(CANCELLED.into());
        }
        if result == Ok(AcpVersion::V2) && connection.is_alive() {
            self.park_authenticated(cwd, launch, connection, key, init)?;
        } else {
            connection.kill();
            if result.is_ok() {
                // A v1 login persists outside this process. Refresh stale
                // prewarmed agents only after the agent has accepted it.
                let key = PoolKey::from_launch(cwd, launch, LOGIN_SCOPE);
                let stale = self
                    .routes
                    .lock()
                    .map_err(|_| "Session lock poisoned")?
                    .pool
                    .evict_launch(&key);
                for old in stale {
                    old.kill();
                }
            }
        }
        result
    }

    fn login_request(
        &self,
        connection: &AcpConnection,
        id: &str,
        init: &Value,
        method_id: &str,
    ) -> Result<AcpVersion, String> {
        let version = AcpVersion::selected(init)?;
        check_method(init, method_id, version)?;
        let params = json!({ "methodId": method_id });
        if version == AcpVersion::V1 {
            connection.request("authenticate", params, AUTHENTICATE_TIMEOUT)?;
        } else {
            connection
                .request_with_id_hook("auth/login", params, AUTHENTICATE_TIMEOUT, |request_id| {
                    if let Ok(mut routes) = self.routes.lock() {
                        if let Some(attempt) = routes.logins.get_mut(id) {
                            attempt.request_id = Some(request_id);
                        }
                    }
                })
                .map_err(|_| "The agent could not complete sign-in. Please try again.")?;
        }
        Ok(version)
    }

    /// Make a close during initialize (including protocol fallback) interruptible.
    pub(super) fn bind_login(&self, id: &str, connection: &Arc<AcpConnection>) -> bool {
        let Ok(mut routes) = self.routes.lock() else {
            return false;
        };
        let Some(attempt) = routes.logins.get_mut(id) else {
            return false;
        };
        attempt.connection = Arc::downgrade(connection);
        !attempt.cancelled
    }

    pub fn cancel_authentication(&self, id: &str) {
        if !valid_attempt_id(id) {
            return;
        }
        let Some((connection, request)) = self.routes.lock().ok().and_then(|mut routes| {
            let Some(attempt) = routes.logins.get_mut(id) else {
                // A close can arrive during workspace lookup, before registration.
                if routes.cancelled_logins.len() == MAX_EARLY_CANCELLATIONS {
                    routes.cancelled_logins.pop_front();
                }
                routes.cancelled_logins.push_back(id.into());
                return None;
            };
            attempt.cancelled = true;
            let result = (attempt.connection.upgrade(), attempt.request_id.take());
            routes.elicitations.take_session(id);
            Some(result)
        }) else {
            return;
        };
        if let Some(connection) = connection {
            if let Some(request_id) = request {
                let _ = connection.notify("$/cancel_request", json!({ "requestId": request_id }));
            }
            connection.kill();
        }
    }

    pub(super) fn park_authenticated(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
        connection: Arc<AcpConnection>,
        connection_key: u64,
        init: Value,
    ) -> Result<(), String> {
        let key = PoolKey::from_launch(cwd, launch, LOGIN_SCOPE);
        let evicted = {
            let mut routes = self.routes.lock().map_err(|_| "Session lock poisoned")?;
            let now = Instant::now();
            let mut evicted = routes.retire_launch(&key);
            routes.authenticated.insert(
                connection_key,
                Authenticated {
                    key: key.clone(),
                    connection: Arc::downgrade(&connection),
                    init: init.clone(),
                },
            );
            evicted.extend(routes.pool.park(
                PooledConnection {
                    connection,
                    connection_key,
                    key,
                    init,
                    kind: PooledKind::WarmIdle,
                    parked_at: now,
                },
                now,
            ));
            evicted
        };
        for old in evicted {
            old.kill();
        }
        self.ensure_reaper();
        Ok(())
    }

    pub(super) fn take_login(&self, cwd: &str, launch: &AcpLaunch) -> Option<PooledConnection> {
        if launch.private || self.routes.lock().ok()?.authenticated.is_empty() {
            return None;
        }
        let key = PoolKey::from_launch(cwd, launch, LOGIN_SCOPE);
        let (claimed, expired) = self.routes.lock().ok()?.pool.claim(&key, Instant::now());
        for old in expired {
            old.kill();
        }
        claimed.filter(|entry| entry.connection.is_alive())
    }

    /// Check a connection that signed in here, including after it moved
    /// from the login slot to the session pool. Never wait under the lock.
    pub(super) fn check_login_for_open(
        &self,
        connection: &AcpConnection,
        key: u64,
        init: &Value,
        claimed_login: bool,
    ) -> Result<(), OpenError> {
        let routes = || {
            self.routes
                .lock()
                .map_err(|_| OpenError::Agent("Session lock poisoned".into()))
        };
        if !claimed_login && !routes()?.authenticated.contains_key(&key) {
            return Ok(());
        }
        // A failed or inconclusive query leaves the session request to
        // determine whether sign-in is required. A sign-out push wins too.
        let status = connection.request(
            "auth/status",
            json!({}),
            crate::acp::probe::AUTH_STATUS_TIMEOUT,
        );
        let mut routes = routes()?;
        if status.is_ok_and(|reply| reply["state"] == "unauthenticated") {
            routes.retire_connection(key);
        }
        if routes.authenticated.contains_key(&key) {
            return Ok(());
        }
        drop(routes);
        // Process exit also forgets the login. Keep the normal transport
        // retry for a broken pooled connection instead of asking to sign in.
        if !connection.is_alive() {
            return Err(OpenError::Transport(
                "The agent exited before opening the session.".into(),
            ));
        }
        let methods = auth_methods_of(init);
        Err(OpenError::Agent(auth_required_error(&methods)))
    }

    pub(in crate::acp) fn authenticated_agent(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
    ) -> Option<(Arc<AcpConnection>, Value)> {
        if launch.private {
            return None;
        }
        let key = PoolKey::from_launch(cwd, launch, LOGIN_SCOPE);
        self.routes
            .lock()
            .ok()?
            .authenticated
            .iter()
            .filter_map(|(id, agent)| {
                let connection = agent.connection.upgrade()?;
                (agent.key == key && connection.is_alive()).then_some((
                    *id,
                    connection,
                    &agent.init,
                ))
            })
            .max_by_key(|(id, _, _)| *id)
            .map(|(_, connection, init)| (connection, init.clone()))
    }

    /// A status response may be the only indication a login expired. Match
    /// the exact process so a late answer cannot retire a newer login.
    pub(in crate::acp) fn login_expired(&self, connection: &Arc<AcpConnection>) {
        if let Ok(mut routes) = self.routes.lock() {
            let weak = Arc::downgrade(connection);
            let id = routes
                .authenticated
                .iter()
                .find_map(|(id, agent)| agent.connection.ptr_eq(&weak).then_some(*id));
            if let Some(id) = id {
                routes.retire_connection(id);
            }
        }
    }

    /// Saved-session operations borrow the login without claiming its pool
    /// slot. A freshly spawned agent is killed by AcpConnection::drop when
    /// the caller drops the only Arc, including on early returns.
    pub(in crate::acp) fn session_agent(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
    ) -> Result<(Arc<AcpConnection>, Value), String> {
        match self.authenticated_agent(cwd, launch) {
            Some(agent) => Ok(agent),
            None => self.connect(cwd, launch),
        }
    }

    /// Sign out on the connection that signed in, if still present. An agent
    /// with persistent sign-in can also advertise logout on a fresh connection.
    pub fn logout(&self, cwd: &str, launch: &AcpLaunch) -> Result<Value, String> {
        validate_cwd(cwd)?;
        if launch.private {
            return Err("This agent cannot sign out.".into());
        }
        let key = PoolKey::from_launch(cwd, launch, LOGIN_SCOPE);
        let agents: Vec<_> = self
            .routes
            .lock()
            .map_err(|_| "Session lock poisoned")?
            .authenticated
            .iter()
            .filter_map(|(id, agent)| {
                let conn = agent.connection.upgrade()?;
                (agent.key == key && conn.is_alive()).then(|| (*id, conn, agent.init.clone()))
            })
            .collect();
        if agents.is_empty() {
            let (connection, init) = self.connect(cwd, launch)?;
            let result = send_logout(&connection, &init);
            connection.kill();
            return result;
        }
        let mut methods = Value::Null;
        for (id, connection, init) in agents {
            methods = send_logout(&connection, &init)?;
            let mut routes = self.routes.lock().map_err(|_| "Session lock poisoned")?;
            routes.retire_connection(id);
        }
        Ok(methods)
    }
}

fn send_logout(connection: &AcpConnection, init: &Value) -> Result<Value, String> {
    if AcpVersion::selected(init)? != AcpVersion::V2
        || init["authMethods"].as_array().is_none_or(Vec::is_empty)
    {
        return Err("The agent does not offer sign-out.".into());
    }
    connection
        .request("auth/logout", json!({}), SESSION_REQUEST_TIMEOUT)
        .map_err(|_| "The agent could not complete sign-out. Please try again.")?;
    Ok(auth_methods_of(init))
}
