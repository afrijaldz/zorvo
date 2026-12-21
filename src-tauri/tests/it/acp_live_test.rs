//! Opt-in checks against a real installed adapter. See docs/development.md.
//! Use the same v2-first negotiation, event routing and run cache as the app.
use crate::common::manager;
use serde_json::{json, Value};
use std::sync::{mpsc::Receiver, Arc};
use std::time::{Duration, Instant};
use zorvo_lib::acp::manager::{AcpEvent, AcpLaunch, AcpManager, ReopenPurpose, StartedSession};
use zorvo_lib::acp::protocol::{capabilities_of, AcpVersion, AgentCapabilities};

const CHAT: &str = "live-chat";
const LOCAL_ID: &str = "live-prompt";

struct Live {
    manager: Arc<AcpManager>,
    rx: Receiver<AcpEvent>,
    cwd: String,
    launch: AcpLaunch,
    expected: AcpVersion,
}

impl Live {
    fn new() -> Self {
        let expected = match std::env::var("ZORVO_ACP_EXPECT").as_deref() {
            Ok("1") => AcpVersion::V1,
            Ok("2") => AcpVersion::V2,
            _ => panic!("Set ZORVO_ACP_EXPECT to 1 or 2. See docs/development.md"),
        };
        let argv = std::env::var("ZORVO_ACP_LIVE")
            .unwrap_or_else(|_| panic!("Set ZORVO_ACP_LIVE to a JSON argument array"));
        let mut command = serde_json::from_str::<Vec<String>>(&argv)
            .unwrap_or_else(|_| panic!("ZORVO_ACP_LIVE must be a JSON array of strings"))
            .into_iter();
        let program = command
            .next()
            .filter(|s| !s.trim().is_empty())
            .expect("Missing agent executable");
        let launch = AcpLaunch {
            program,
            args: command.collect(),
            env: Vec::new(),
            private: false,
            mcp_servers: Vec::new(),
            workflows: None,
            protocol: AcpVersion::V2,
            protocol_cache_key: Some(("live".into(), "installed".into())),
        };
        let mut random = [0u8; 8];
        getrandom::fill(&mut random).unwrap();
        let dir =
            std::env::temp_dir().join(format!("zorvo-acp-{:016x}", u64::from_ne_bytes(random)));
        std::fs::create_dir(&dir).unwrap();
        let cwd = dir
            .canonicalize()
            .unwrap()
            .into_os_string()
            .into_string()
            .unwrap();
        let (manager, rx) = manager();
        Self {
            manager,
            rx,
            cwd,
            launch,
            expected,
        }
    }

    fn start(&self) -> (StartedSession, AgentCapabilities) {
        let started = checked(
            "open",
            self.manager.start(CHAT, &self.cwd, &self.launch, json!([])),
        );
        assert_eq!(
            started.protocol, self.expected,
            "unexpected negotiated version"
        );
        assert!(!started.acp_session_id.is_empty(), "empty session ID");
        let init = match started.protocol {
            AcpVersion::V1 => json!({"agentCapabilities": started.agent_capabilities}),
            AcpVersion::V2 => json!({"capabilities": started.agent_capabilities}),
        };
        let caps = capabilities_of(&init, started.protocol);
        assert!(caps.session);
        eprintln!(
            "open {:?}, controls={}, list={}, options={}, status={}",
            started.protocol,
            controls(&started.config_options),
            caps.list,
            caps.session_options,
            caps.auth_status
        );
        (started, caps)
    }

    fn turn(&self) -> Option<String> {
        checked(
            "send",
            self.manager.prompt_with_id(
                CHAT,
                "Reply with the single word OK. Do not use any tools.",
                &[],
                Some(LOCAL_ID.into()),
            ),
        );
        let until = Instant::now() + Duration::from_secs(90);
        let mut turn = Turn::default();
        while !turn.finished(self.expected) {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                panic!("timed out waiting for a complete turn");
            }
            let event = self
                .rx
                .recv_timeout(left)
                .expect("no complete turn before the deadline");
            turn.observe(event, self.expected);
        }
        assert!(turn.reply.has_ok(), "expected an OK assistant reply");
        eprintln!("turn passed, end_turn and assistant reply received");
        turn.accepted
    }

    fn replay(&self, session: &str, caps: AgentCapabilities, accepted: Option<String>) {
        self.manager.stop(CHAT);
        if !(caps.resume || caps.load_session) {
            eprintln!("reopen unsupported");
            return;
        }
        let reopened = checked(
            "reopen",
            self.manager.reopen(
                "replay",
                &self.cwd,
                &self.launch,
                session,
                ReopenPurpose::Import,
                json!([]),
            ),
        );
        assert_eq!(reopened.protocol, self.expected);
        assert!(
            reopened.acp_session_id == session,
            "different session reopened"
        );
        let mut history = History::default();
        for event in self.rx.try_iter() {
            if let AcpEvent::Update {
                session_id,
                child_session_id: None,
                update,
                protocol,
            } = event
            {
                if session_id == "replay" {
                    assert_eq!(protocol, self.expected);
                    history.observe(&update, protocol, accepted.as_deref());
                }
            }
        }
        if self.expected == AcpVersion::V2 {
            eprintln!(
                "replay prompt ID matched={}, complete={}, current state={}",
                history.prompt, history.complete, history.snapshot
            );
            assert!(history.complete, "missing replay_complete");
            assert!(history.snapshot, "missing current state after replay");
            assert!(
                history.prompt,
                "the accepted prompt was missing from the replay"
            );
        }
        if self.expected == AcpVersion::V2 || caps.load_session {
            assert!(
                history.reply.has_ok(),
                "the reopened history did not replay the reply"
            );
        }
        eprintln!("reopened, replayed reply={}", history.reply.has_ok());
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.manager.stop_all();
        if std::fs::remove_dir_all(&self.cwd).is_err() {
            eprintln!("could not remove the temporary test workspace");
        }
    }
}

// Never print raw agent errors, status accounts, session IDs or replies.
fn checked<T>(stage: &str, result: Result<T, String>) -> T {
    result.unwrap_or_else(|error| {
        let reason = if error.starts_with("ACP_AUTH_REQUIRED:") {
            "sign-in required"
        } else if error.contains("timed out") {
            "timeout"
        } else if error.contains("not found") {
            "not found"
        } else {
            "agent or transport error"
        };
        panic!("{stage} failed ({reason})");
    })
}

fn controls(options: &Value) -> usize {
    let Some(list) = options.as_array() else {
        return 0;
    };
    for option in list {
        assert!(
            option["id"].as_str().is_some_and(|s| !s.is_empty()),
            "missing normalized config ID"
        );
        if option["type"] == "boolean" {
            assert!(
                option["currentValue"].is_boolean(),
                "boolean option lost its type"
            );
        }
    }
    list.len()
}

/// Only the parent's history, delivered synchronously before reopen returns.
#[derive(Default)]
struct History {
    reply: Reply,
    prompt: bool,
    complete: bool,
    snapshot: bool,
}

impl History {
    fn observe(&mut self, update: &Value, version: AcpVersion, accepted: Option<&str>) {
        if version == AcpVersion::V2 {
            match update["sessionUpdate"].as_str() {
                Some("replay_complete") => {
                    assert!(!self.complete, "duplicate replay_complete");
                    self.complete = true;
                }
                Some("state_update") => {
                    assert!(self.complete, "state reported before replay_complete");
                    self.snapshot = matches!(
                        update["state"].as_str(),
                        Some("idle" | "running" | "requires_action" | "unknown")
                    );
                }
                Some("user_message" | "user_message_chunk") if !self.complete => {
                    self.prompt |= accepted.is_some() && update["messageId"].as_str() == accepted;
                }
                _ => {}
            }
        }
        if !self.complete {
            self.reply.update(update, version);
        }
    }
}

#[derive(Default)]
struct Reply(std::collections::HashMap<String, String>);

impl Reply {
    fn update(&mut self, update: &Value, version: AcpVersion) {
        let id = update["messageId"].as_str().unwrap_or_default();
        if version == AcpVersion::V2 && id.is_empty() {
            return;
        }
        let content = &update["content"];
        match update["sessionUpdate"].as_str() {
            Some("agent_message") if update.get("content") == Some(&Value::Null) => {
                self.0.remove(id);
            }
            Some("agent_message") if content.is_array() => {
                let text = content
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str())
                    .collect();
                self.0.insert(id.into(), text);
            }
            Some("agent_message_chunk") if content["type"] == "text" => {
                if let Some(chunk) = content["text"].as_str() {
                    self.0.entry(id.into()).or_default().push_str(chunk);
                }
            }
            _ => {}
        }
    }

    fn has_ok(&self) -> bool {
        self.0.values().any(|text| text.trim() == "OK")
    }
}

#[derive(Default)]
struct Turn {
    accepted: Option<String>,
    ended: bool,
    idle: bool,
    reply: Reply,
}

impl Turn {
    fn finished(&self, version: AcpVersion) -> bool {
        self.ended && (version == AcpVersion::V1 || (self.accepted.is_some() && self.idle))
    }

    fn observe(&mut self, event: AcpEvent, version: AcpVersion) {
        match event {
            AcpEvent::PromptAccepted {
                session_id,
                message_id,
                local_message_id,
            } => {
                assert_eq!(version, AcpVersion::V2);
                assert_eq!(session_id, CHAT);
                assert_eq!(local_message_id.as_deref(), Some(LOCAL_ID));
                assert!(self.accepted.is_none() && !message_id.is_empty());
                self.accepted = Some(message_id);
            }
            AcpEvent::Update {
                session_id,
                protocol,
                child_session_id: None,
                update,
            } => {
                assert_eq!(session_id, CHAT);
                assert_eq!(protocol, version);
                if update["sessionUpdate"] == "state_update" {
                    self.idle = update["state"] == "idle";
                }
                self.reply.update(&update, version);
            }
            AcpEvent::TurnEnded {
                session_id,
                stop_reason,
            } => {
                assert_eq!(session_id, CHAT);
                assert!(!self.ended);
                assert!(
                    checked("turn", stop_reason) == "end_turn",
                    "turn did not finish normally"
                );
                self.ended = true;
            }
            AcpEvent::PromptRejected { error, .. } => checked("prompt", Err(error)),
            AcpEvent::PermissionRequest { .. } | AcpEvent::Elicitation { .. } => {
                panic!("the test never grants consent")
            }
            AcpEvent::Exited { .. } => panic!("the agent exited during the turn"),
            _ => {}
        }
    }
}

#[test]
#[ignore = "requires a real ACP adapter and may create a session"]
fn discovery_and_open() {
    let live = Live::new();
    let status = checked(
        "status",
        live.manager.probe_sign_in(&live.cwd, &live.launch),
    );
    eprintln!(
        "status reported={}, confirmed={}",
        status.reports_status, status.sign_in_checked
    );
    let preview = checked(
        "discovery",
        live.manager.probe(&live.cwd, &live.launch, true),
    );
    eprintln!("preview controls={}", controls(&preview.config_options));
    let (_, caps) = live.start();
    if caps.list {
        let listing = checked("list", live.manager.list_sessions(&live.cwd, &live.launch));
        assert!(
            !listing.incomplete,
            "session listing failed partway through"
        );
        eprintln!("list passed");
    }
}

#[test]
#[ignore = "sends one real prompt and may consume provider quota"]
fn turn_and_replay() {
    let live = Live::new();
    let (started, caps) = live.start();
    let accepted = live.turn();
    live.replay(&started.acp_session_id, caps, accepted);
}
