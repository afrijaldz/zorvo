//! Asks an ACP agent what it offers before the user starts a session with it.
//!
//! Some agents open sessions while signed out and refuse only the first prompt.
//! A probe lets the composer offer the agent's own choices and ask for a
//! sign-in before the user writes a message.
//!
//! Opening a session is not free: the agent may run the user's session hooks
//! and record the session in its history. Prefer ACP v2's read-only
//! `auth/status` and `session/options`. A session is opened only when
//! needed, and deleted afterwards: to learn the options of an agent that never
//! ran, or to learn whether someone is signed in to an agent that cannot say
//! so on its own. An agent that reports its sign-in (Claude Code) and whose
//! options are known is only asked who is signed in.

use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use std::sync::Arc;

use serde_json::{json, Value};

use super::connection::AcpConnection;
use super::key_env::missing_key_variables;
use super::manager::{
    auth_methods_of, auth_required_error, failure_message, open_request, with_launch_meta,
    AcpLaunch, AcpManager, OpenError,
};
use super::protocol::{
    auth_status_reported, capabilities_of, config_options_for_webview, AcpVersion,
};
use crate::pty_session::validate_cwd;

/// The result of probing with a throwaway session: the options and sign-in
/// answer, then the method and id that remove the session.
type ProbeOutcome = Result<
    (
        Result<ProbedAgent, OpenError>,
        Option<(&'static str, Value)>,
    ),
    OpenError,
>;

/// How long to wait for the sign-in status the agent pushes on its own.
/// Claude Code's comes from a CLI check that it caps at five seconds.
pub(super) const AUTH_STATUS_TIMEOUT: Duration = Duration::from_secs(6);
/// How long to wait, once the session opened, for its slash commands. Agents
/// send them at once; one that has none must not hold the options back.
const COMMANDS_TIMEOUT: Duration = Duration::from_secs(2);
/// Deleting the throwaway session is a courtesy; a slow agent is not waited on.
const DISCARD_TIMEOUT: Duration = Duration::from_secs(5);
/// The extension notification that says who the agent is signed in as.
const AUTH_STATUS_UPDATE: &str = "_auth/status_update";
/// The same notification in ACP v2.
const AUTH_STATUS_UPDATE_V2: &str = "auth/status_update";

/// What an agent offers in a new session, from a session or a read-only query.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbedAgent {
    pub modes: Value,
    /// The models of an agent that reports `models` (null otherwise).
    pub models: Value,
    pub config_options: Value,
    /// The slash commands, as the agent's `available_commands_update` lists them.
    pub commands: Value,
    /// Whether the agent showed someone is signed in: it opened a session, or
    /// reported an account. False when it said nothing either way.
    pub sign_in_checked: bool,
    /// The names (never the values) of the key variables the agent's `env_var` sign-in
    /// methods need and that are not set for it. Only for an agent that cannot report
    /// its sign-in: opening a session proves nothing for it, so with a name here the
    /// sign-in is unconfirmed (`sign_in_checked` is false), not known to be missing.
    pub missing_env: Vec<String>,
    /// Whether the agent can list its own sessions (`session/list`).
    pub can_list_sessions: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_logout: bool,
}

/// What a sign-in-only probe saw. It never opens a session in the agent.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInProbe {
    /// Whether the agent supports auth/status or the legacy status push.
    pub reports_status: bool,
    /// Whether sign-in was confirmed or the agent requires none.
    pub sign_in_checked: bool,
    /// The sign-in methods `initialize` listed, always an array. The UI validates them as it does
    /// the ones a sign-in refusal carries, so a signed-in agent can be signed in to again without a session.
    pub auth_methods: Value,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub can_logout: bool,
}

fn can_logout(init: &Value, version: AcpVersion) -> bool {
    version == AcpVersion::V2
        && init["authMethods"]
            .as_array()
            .is_some_and(|methods| !methods.is_empty())
}

impl ProbedAgent {
    fn without_options(init: &Value, version: AcpVersion, checked: bool) -> Self {
        Self {
            modes: Value::Null,
            models: Value::Null,
            config_options: json!([]),
            commands: json!([]),
            sign_in_checked: checked,
            missing_env: Vec::new(),
            can_list_sessions: capabilities_of(init, version).list,
            can_logout: can_logout(init, version),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AuthState {
    Ready,
    SignedOut,
    Unknown,
}

impl AuthState {
    fn from_v2(status: &Value) -> Self {
        match status["state"].as_str() {
            Some("authenticated" | "not_required") => Self::Ready,
            Some("unauthenticated") => Self::SignedOut,
            _ => Self::Unknown,
        }
    }
}

/// The query response and status updates are recorded in wire order. No
/// account details from the agent enter the probe result or the channel.
enum Pushed {
    Commands(Value),
    Standard(AuthState),
    Legacy(AuthState),
}

fn from_notification(method: &str, params: &Value) -> Option<Pushed> {
    match method {
        "session/update" if params["update"]["sessionUpdate"] == "available_commands_update" => {
            Some(Pushed::Commands(
                params["update"]["availableCommands"].clone(),
            ))
        }
        AUTH_STATUS_UPDATE_V2 if params.get("state").is_some() => {
            Some(Pushed::Standard(AuthState::from_v2(params)))
        }
        AUTH_STATUS_UPDATE | AUTH_STATUS_UPDATE_V2 => {
            let kind = params["authStatus"]["kind"].as_str()?;
            Some(Pushed::Legacy(match kind {
                "none" => AuthState::SignedOut,
                "" => AuthState::Unknown,
                _ => AuthState::Ready,
            }))
        }
        _ => None,
    }
}

struct ProbeConnection {
    /// A login can be scoped to one live connection. A probe may borrow it
    /// for read-only queries, never for a throwaway session.
    borrowed: bool,
    connection: Arc<AcpConnection>,
    init: Value,
    updates: Receiver<Pushed>,
    version: AcpVersion,
    auth_until: Option<Instant>,
    standard_status: bool,
    initial_state: Option<AuthState>,
}

/// What a probe waits for, and until when.
struct Awaited {
    commands_until: Option<Instant>,
    auth_until: Option<Instant>,
    standard_status: bool,
}

impl AcpManager {
    fn connect_probe(&self, cwd: &str, launch: &AcpLaunch) -> Result<ProbeConnection, String> {
        let started = Instant::now();
        let (tx, updates) = mpsc::channel();
        let cached = self.authenticated_agent(cwd, launch);
        let borrowed = cached.is_some();
        let (connection, init) = match cached {
            Some(agent) => agent,
            None => {
                let notifications = tx.clone();
                self.connect_with(cwd, launch, move |method, params| {
                    if let Some(pushed) = from_notification(method, params) {
                        let _ = notifications.send(pushed);
                    }
                })?
            }
        };
        let version = AcpVersion::selected(&init)?;
        let standard_status =
            version == AcpVersion::V2 && capabilities_of(&init, version).auth_status;
        let auth_until = (borrowed || auth_status_reported(&init, version))
            .then(|| started + AUTH_STATUS_TIMEOUT);
        let initial_state = if standard_status {
            let response = connection.request_with(
                "auth/status",
                json!({}),
                AUTH_STATUS_TIMEOUT,
                move |status| {
                    let _ = tx.send(Pushed::Standard(AuthState::from_v2(status)));
                },
            );
            // Some agents push a definitive status and then reject the query.
            // Only fresh connections route later notifications through this channel.
            let state = settle(
                &updates,
                &Awaited {
                    commands_until: None,
                    auth_until: auth_until.filter(|_| !borrowed && response.is_ok()),
                    standard_status: true,
                },
            )
            .1;
            if let (Err(error), None | Some(AuthState::Unknown)) = (response, state) {
                if !borrowed {
                    connection.kill();
                }
                return Err(error);
            }
            state
        } else {
            borrowed.then_some(AuthState::Ready)
        };
        if borrowed && initial_state == Some(AuthState::SignedOut) {
            self.login_expired(&connection);
        }
        Ok(ProbeConnection {
            borrowed,
            auth_until,
            initial_state,
            connection,
            init,
            updates,
            version,
            standard_status,
        })
    }

    /// Asks for sign-in and draft options. Prefer read-only queries. A
    /// throwaway session is opened only when the agent cannot answer otherwise.
    pub fn probe(
        &self,
        cwd: &str,
        launch: &AcpLaunch,
        needs_options: bool,
    ) -> Result<ProbedAgent, String> {
        validate_cwd(cwd)?;
        let probe = self.connect_probe(cwd, launch)?;
        let caps = capabilities_of(&probe.init, probe.version);
        let status_only = !caps.session
            || (probe.borrowed && !caps.session_options)
            || (!needs_options && probe.auth_until.is_some());
        let initial = if status_only {
            probe.status()
        } else {
            probe.initial_state
        };
        if let Err(error) = signed_in(&probe.init, initial) {
            return Err(probe.failure(error));
        }
        if status_only {
            let result = ProbedAgent::without_options(
                &probe.init,
                probe.version,
                initial == Some(AuthState::Ready),
            );
            probe.finish(None);
            return Ok(result);
        }
        match probe.options(cwd, launch) {
            Ok((outcome, discard)) => {
                probe.finish(discard);
                outcome.map_err(failure_message_without_stderr)
            }
            Err(error) => Err(probe.failure(error)),
        }
    }

    /// Checks sign-in without creating a session or consuming an authenticated connection.
    pub fn probe_sign_in(&self, cwd: &str, launch: &AcpLaunch) -> Result<SignInProbe, String> {
        validate_cwd(cwd)?;
        let probe = self.connect_probe(cwd, launch)?;
        let state = probe.status();
        let result = signed_in(&probe.init, state).map(|()| SignInProbe {
            reports_status: probe.auth_until.is_some(),
            sign_in_checked: state == Some(AuthState::Ready),
            auth_methods: auth_methods_of(&probe.init),
            can_logout: can_logout(&probe.init, probe.version),
        });
        probe.finish(None);
        result.map_err(failure_message_without_stderr)
    }
}

impl ProbeConnection {
    fn finish(self, discard: Option<(&'static str, Value)>) {
        if !self.borrowed {
            finish_in_background(self.connection, discard);
        }
    }

    fn failure(self, error: OpenError) -> String {
        if self.borrowed {
            failure_message_without_stderr(error)
        } else {
            failure_message(&self.connection, error)
        }
    }

    fn status(&self) -> Option<AuthState> {
        if self.standard_status || self.borrowed {
            return self.initial_state;
        }
        self.auth_until?;
        settle(
            &self.updates,
            &Awaited {
                commands_until: None,
                auth_until: self.auth_until,
                standard_status: self.standard_status,
            },
        )
        .1
    }

    fn options(&self, cwd: &str, launch: &AcpLaunch) -> ProbeOutcome {
        let caps = capabilities_of(&self.init, self.version);
        let (method, params) = if caps.session_options {
            ("session/options", json!({ "cwd": cwd }))
        } else {
            ("session/new", json!({ "cwd": cwd, "mcpServers": [] }))
        };
        let session = open_request(
            &self.connection,
            &self.init,
            method,
            with_launch_meta(params, launch),
            launch,
            |_| {},
        )?;
        // Read-only discovery has no session to push more commands or to discard.
        let wait_commands = !caps.session_options
            && (self.version == AcpVersion::V1 || !session["availableCommands"].is_array());
        let awaited = Awaited {
            commands_until: wait_commands.then(|| Instant::now() + COMMANDS_TIMEOUT),
            auth_until: self
                .auth_until
                .filter(|_| !self.standard_status && !self.borrowed),
            standard_status: self.standard_status,
        };
        let (commands, latest) = settle(&self.updates, &awaited);
        let state = latest.or(self.initial_state);
        let commands = commands
            .or_else(|| {
                session["availableCommands"]
                    .is_array()
                    .then(|| session["availableCommands"].clone())
            })
            .unwrap_or_else(|| json!([]));
        // A successful preview does not prove sign-in. For agents that may
        // only refuse the first prompt, retain the key-presence check.
        let missing_env = if self.auth_until.is_some() {
            Vec::new()
        } else {
            missing_key_variables(&auth_methods_of(&self.init), &launch.env, |name| {
                std::env::var(name).ok()
            })
        };
        let probed = ProbedAgent {
            modes: session["modes"].clone(),
            models: session["models"].clone(),
            config_options: config_options_for_webview(&session["configOptions"], self.version),
            commands,
            sign_in_checked: (!caps.session_options
                && self.auth_until.is_none()
                && missing_env.is_empty())
                || state == Some(AuthState::Ready),
            missing_env,
            can_list_sessions: caps.list,
            can_logout: can_logout(&self.init, self.version),
        };
        let discard = discard_method(&self.init, self.version)
            .filter(|_| !caps.session_options)
            .map(|method| (method, session["sessionId"].clone()));
        Ok((signed_in(&self.init, state).map(|()| probed), discard))
    }
}

/// The message of an answer the agent gave itself (the sign-in error the UI parses).
fn failure_message_without_stderr(error: OpenError) -> String {
    match error {
        OpenError::Agent(message) | OpenError::Transport(message) => message,
    }
}

/// Fails with the sign-in error when the agent said nobody is signed in.
fn signed_in(init: &Value, state: Option<AuthState>) -> Result<(), OpenError> {
    if state == Some(AuthState::SignedOut) {
        return Err(OpenError::Agent(auth_required_error(&auth_methods_of(
            init,
        ))));
    }
    Ok(())
}

/// Ends the agent; first, off the caller's thread, deletes the throwaway
/// session, so the options are not held back while the agent tears it down.
fn finish_in_background(connection: Arc<AcpConnection>, discard: Option<(&'static str, Value)>) {
    let Some((method, session_id)) = discard else {
        connection.kill();
        return;
    };
    std::thread::spawn(move || {
        discard_session(&connection, method, &session_id);
        connection.kill();
    });
}

/// How to remove a throwaway session: delete it from the agent's history, or
/// at least close it; nothing when the agent offers neither.
fn discard_method(init: &Value, version: AcpVersion) -> Option<&'static str> {
    let capabilities = capabilities_of(init, version);
    if capabilities.delete {
        Some("session/delete")
    } else if capabilities.close {
        Some("session/close")
    } else {
        None
    }
}

/// Removes the throwaway session. A failure only leaves it as it was.
fn discard_session(connection: &AcpConnection, method: &str, session_id: &Value) {
    let _ = connection.request(method, json!({ "sessionId": session_id }), DISCARD_TIMEOUT);
}

/// Collects the pushes `awaited` names until each arrived or its deadline
/// passed. The latest of each wins.
fn settle(rx: &Receiver<Pushed>, awaited: &Awaited) -> (Option<Value>, Option<AuthState>) {
    let mut commands = None;
    let mut status = None;
    let apply = |pushed, commands: &mut Option<Value>, status: &mut Option<AuthState>| match pushed
    {
        Pushed::Commands(value) => *commands = Some(value),
        Pushed::Standard(state) if awaited.standard_status => *status = Some(state),
        Pushed::Legacy(state) if !awaited.standard_status && awaited.auth_until.is_some() => {
            *status = Some(state)
        }
        _ => {}
    };
    loop {
        let now = Instant::now();
        let still = |until: Option<Instant>, got: bool| until.filter(|u| !got && *u > now);
        let next_deadline = [
            still(awaited.commands_until, commands.is_some()),
            still(
                awaited.auth_until,
                matches!(status, Some(AuthState::Ready | AuthState::SignedOut)),
            ),
        ]
        .into_iter()
        .flatten()
        .min();
        let Some(deadline) = next_deadline else {
            break;
        };
        match rx.recv_timeout(deadline - now) {
            Ok(pushed) => apply(pushed, &mut commands, &mut status),
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    // Pushes that came in together with the last one awaited.
    for pushed in rx.try_iter() {
        apply(pushed, &mut commands, &mut status);
    }
    (commands, status)
}
