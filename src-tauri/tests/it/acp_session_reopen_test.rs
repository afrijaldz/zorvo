//! Reopening an agent's earlier session: the backend picks `session/resume`
//! when the agent offers it and `session/load` when it does not, and refuses
//! when it offers neither.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Weak};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::common::{
    agent_text, called_methods, cwd, fake_agent, fake_agent_with, manager, wait_for,
};
use zorvo_lib::acp::manager::{AcpEvent, AcpLaunch, AcpManager, ReopenMethod, ReopenPurpose};
use zorvo_lib::acp::protocol::AcpVersion;

fn v2_resume(events: Value, env: &[(&str, &str)]) -> AcpLaunch {
    let mut launch = fake_agent_with(env);
    launch.protocol = AcpVersion::V2;
    launch.env.push(("FAKE_ACP_PROTOCOL".into(), "2".into()));
    launch
        .env
        .push(("FAKE_ACP_RESUME_EVENTS".into(), events.to_string()));
    launch
}

#[test]
fn v2_continue_routes_current_state_and_permissions_before_the_response() {
    let (manager, rx) = manager();
    let launch = v2_resume(
        json!([[null, {
            "sessionUpdate": "tool_call_update", "toolCallId": "background",
            "status": "in_progress", "capabilities": { "cancel": {} }
        }]]),
        &[
            ("FAKE_ACP_RESUME_STATE", "requires_action"),
            ("FAKE_ACP_RESUME_PERMISSION", "1"),
            (
                "FAKE_ACP_RESUME_BACKGROUND",
                r#"[{"type":"tool_call","toolCallId":"background"}]"#,
            ),
        ],
    );
    manager
        .reopen(
            "app",
            &cwd(),
            &launch,
            "root",
            ReopenPurpose::Continue,
            json!([]),
        )
        .unwrap();
    let events: Vec<_> = rx.try_iter().collect();
    let [AcpEvent::Update {
        session_id,
        update: tool,
        protocol: AcpVersion::V2,
        ..
    }, AcpEvent::PermissionRequest {
        session_id: owner,
        request_id,
        ..
    }, AcpEvent::Update {
        update: state,
        protocol: AcpVersion::V2,
        ..
    }] = events.as_slice()
    else {
        panic!("unexpected synchronization events: {events:?}");
    };
    assert_eq!(session_id, "app");
    assert_eq!(owner, "app");
    assert_eq!(request_id, "resume-permission");
    assert_eq!(tool["toolCallId"], "background");
    assert_eq!(state["state"], "requires_action");
    assert_eq!(state["background"][0]["toolCallId"], "background");
    manager
        .respond_permission("app", &json!("resume-permission"), Some("allow"), None)
        .unwrap();
    manager
        .cancel_work("app", "tool_call", "background", None)
        .unwrap();
    manager.stop("app");
}

fn child_announcement(id: &str) -> Value {
    json!({
        "sessionUpdate": "subagent_update", "sessionId": id, "title": id,
        "state": { "state": "running" }, "capabilities": { "cancel": {} }
    })
}

#[test]
fn v2_import_trusts_only_current_capabilities_after_each_parents_marker() {
    let (manager, rx) = manager();
    let marker = json!({"sessionUpdate": "replay_complete"});
    let launch = v2_resume(
        json!([
            [null, child_announcement("child")],
            [null, marker],
            ["child", child_announcement("historical")],
            ["historical", marker],
            ["child", marker],
            ["child", child_announcement("current")],
            ["current", marker],
        ]),
        &[],
    );
    manager
        .reopen(
            "app",
            &cwd(),
            &launch,
            "root",
            ReopenPurpose::Import,
            json!([]),
        )
        .unwrap();
    let announcements: Vec<_> = rx
        .try_iter()
        .filter_map(|event| match event {
            AcpEvent::Update { update, .. } if update["sessionUpdate"] == "subagent_update" => {
                Some(update)
            }
            _ => None,
        })
        .collect();
    assert_eq!(announcements.len(), 3);
    for historical in &announcements[..2] {
        let child = historical["sessionId"].as_str().unwrap();
        assert_eq!(historical["title"], child);
        assert!(historical.get("state").is_none() && historical.get("capabilities").is_none());
        assert!(manager.cancel_work("app", "subagent", child, None).is_err());
    }
    assert_eq!(announcements[2], child_announcement("current"));
    manager
        .cancel_work("app", "subagent", "current", None)
        .unwrap();
    manager.stop("app");
}

#[test]
fn v2_import_defers_child_cancel_until_the_resume_succeeds() {
    // The event sink runs on the reader thread, so its cancellation attempt
    // deterministically precedes the agent's resume response.
    let (tx, rx) = mpsc::channel();
    let manager = Arc::new_cyclic(|weak: &Weak<AcpManager>| {
        let weak = weak.clone();
        AcpManager::new(Box::new(move |event| {
            if matches!(event, AcpEvent::Update { ref update, .. } if update["sessionUpdate"] == "subagent_update")
            {
                let result = weak
                    .upgrade()
                    .unwrap()
                    .cancel_work("app", "subagent", "child", None);
                tx.send(result).unwrap();
            }
        }))
    });
    let marker = json!({"sessionUpdate": "replay_complete"});
    let launch = v2_resume(
        json!([
            [null, marker],
            [null, child_announcement("child")],
            ["child", marker],
            ["child", {"sessionUpdate": "terminal_update", "terminalId": "tty", "capabilities": {"cancel": {}}}],
        ]),
        &[],
    );
    manager
        .start_with_pool("app", &cwd(), &launch, json!([]), Some(0))
        .unwrap();
    manager
        .reopen_with_pool(
            "app",
            &cwd(),
            &launch,
            "imported",
            ReopenPurpose::Import,
            json!([]),
            Some(0),
        )
        .unwrap();
    assert!(rx.try_recv().unwrap().is_err());
    manager
        .cancel_work("app", "subagent", "child", None)
        .unwrap();
    manager
        .cancel_work("app", "terminal", "tty", Some("child"))
        .unwrap();
    manager.stop("app");
}

#[test]
fn v2_failed_resume_discards_child_and_work_capabilities_on_a_shared_connection() {
    let (manager, rx) = manager();
    let launch = v2_resume(
        json!([
            [null, child_announcement("child")],
            ["child", {"sessionUpdate": "terminal_update", "terminalId": "tty", "capabilities": {"cancel": {}}}],
        ]),
        &[("FAKE_ACP_RESUME_FAIL", "1")],
    );
    let started = manager
        .start_with_pool("app", &cwd(), &launch, json!([]), Some(0))
        .unwrap();
    manager
        .reopen_with_pool(
            "app",
            &cwd(),
            &launch,
            &started.acp_session_id,
            ReopenPurpose::Continue,
            json!([]),
            Some(0),
        )
        .unwrap_err();
    assert!(manager
        .cancel_work("app", "subagent", "child", None)
        .is_err());
    assert!(manager
        .cancel_work("app", "terminal", "tty", Some("child"))
        .is_err());
    // The old session is still registered on the shared process.
    manager.prompt("app", "still live", &[]).unwrap();
    let echo = wait_for(&rx, |event| agent_text(event).is_some());
    assert_eq!(agent_text(&echo).as_deref(), Some("echo: still live"));
    manager.stop("app");
}

#[test]
fn v2_pool_retries_only_before_a_resume_surfaces_events() {
    let history = json!([[null, {
        "sessionUpdate": "agent_message", "messageId": "past", "content": []
    }]]);
    for (name, events, failure, permission, retry) in [
        ("history", history, "error", "", false),
        ("request", json!([]), "error", "1", false),
        ("form", json!([]), "error", "", false),
        ("disconnect", json!([]), "exit", "1", false),
        ("silent", json!([]), "error", "", true),
    ] {
        let (manager, rx) = manager();
        let log = call_log(name);
        let launch = v2_resume(
            events,
            &[
                ("FAKE_ACP_CALL_LOG", log.to_str().unwrap()),
                ("FAKE_ACP_RESUME_PERMISSION", permission),
                (
                    "FAKE_ACP_RESUME_ELICIT",
                    if name == "form" { "1" } else { "" },
                ),
                ("FAKE_ACP_RESUME_FAIL_WARM", failure),
            ],
        );
        manager
            .start_with_pool("host", &cwd(), &launch, json!([]), Some(0))
            .unwrap();
        let resumed = manager.reopen_with_pool(
            "app",
            &cwd(),
            &launch,
            "imported",
            if name == "history" {
                ReopenPurpose::Import
            } else {
                ReopenPurpose::Continue
            },
            json!([]),
            Some(0),
        );
        assert_eq!(resumed.is_ok(), retry, "{name}: {resumed:?}");
        let calls = called_methods(&log);
        assert_eq!(
            calls
                .iter()
                .filter(|method| *method == "session/resume")
                .count(),
            if retry { 2 } else { 1 },
            "{name}"
        );
        if !permission.is_empty() {
            assert_eq!(
                rx.try_iter()
                    .filter(|event| matches!(event, AcpEvent::PermissionRequest { .. }))
                    .count(),
                1
            );
            assert!(manager
                .respond_permission("app", &json!("resume-permission"), Some("allow"), None)
                .is_err());
        } else if name == "form" {
            assert!(rx
                .try_iter()
                .any(|event| matches!(event, AcpEvent::Elicitation { .. })));
        }
        manager.stop("app");
        manager.stop("host");
        std::fs::remove_file(log).unwrap();
    }
}

/// A fresh file the fake agent records the methods it was called with in.
/// Named per test, since the tests of this file run in parallel.
fn call_log(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("zorvo-reopen-{name}-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

/// The text of any message chunk, user or agent, for any other event `None`.
fn chunk_text(event: &AcpEvent) -> Option<String> {
    match event {
        AcpEvent::Update { update, .. }
            if matches!(
                update["sessionUpdate"].as_str(),
                Some("user_message_chunk") | Some("agent_message_chunk")
            ) =>
        {
            update["content"]["text"].as_str().map(str::to_string)
        }
        _ => None,
    }
}

/// The events that arrive until `window` passes or the channel goes quiet.
fn events_within(rx: &Receiver<AcpEvent>, window: Duration) -> Vec<AcpEvent> {
    let deadline = Instant::now() + window;
    let mut events = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return events;
        }
        match rx.recv_timeout(left) {
            Ok(event) => events.push(event),
            Err(_) => return events,
        }
    }
}

/// The replies the fake agent got to the requests it sent while a session
/// opened, from the file `FAKE_ACP_EARLY_REQUESTS` named, by request id.
fn early_replies(path: &Path) -> HashMap<String, Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).expect("a JSON reply"))
        .map(|reply| (reply["id"].as_str().unwrap_or_default().to_string(), reply))
        .collect()
}

#[test]
fn continues_with_resume_when_offered() {
    let (manager, rx) = manager();
    let log = call_log("resume");
    let launch = fake_agent_with(&[
        ("FAKE_ACP_RESUME", "1"),
        ("FAKE_ACP_CALL_LOG", log.to_str().unwrap()),
    ]);

    let reopened = manager
        .reopen(
            "s-resume",
            &cwd(),
            &launch,
            "fake-earlier",
            ReopenPurpose::Continue,
            json!([]),
        )
        .expect("reopen");

    assert_eq!(reopened.reopened_with, Some(ReopenMethod::Resume));
    assert_eq!(reopened.acp_session_id, "fake-earlier");
    assert_eq!(reopened.modes["currentModeId"], "default");
    let methods = called_methods(&log);
    assert!(
        methods.contains(&"session/resume".to_string()),
        "no resume in {methods:?}"
    );
    assert!(
        !methods.contains(&"session/load".to_string()),
        "load was called too: {methods:?}"
    );

    // The reopened session works, and nothing was replayed into it first.
    manager.prompt("s-resume", "hi again", &[]).unwrap();
    let first_text = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&first_text).as_deref(), Some("echo: hi again"));
    manager.stop("s-resume");
}

#[test]
fn continues_with_load_and_drops_the_replay() {
    let (manager, rx) = manager();
    let log = call_log("load");
    let launch = fake_agent_with(&[("FAKE_ACP_CALL_LOG", log.to_str().unwrap())]);

    let reopened = manager
        .reopen(
            "s-load",
            &cwd(),
            &launch,
            "fake-earlier",
            ReopenPurpose::Continue,
            json!([]),
        )
        .expect("reopen");

    assert_eq!(reopened.reopened_with, Some(ReopenMethod::Load));
    assert!(
        called_methods(&log).contains(&"session/load".to_string()),
        "{:?}",
        called_methods(&log)
    );
    // The agent replayed the old conversation before answering; the app
    // already has it, so none of it was routed.
    let replayed: Vec<AcpEvent> = rx.try_iter().collect();
    assert!(
        replayed.is_empty(),
        "the replay reached the app: {replayed:?}"
    );

    manager.prompt("s-load", "hi again", &[]).unwrap();
    let first_text = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&first_text).as_deref(), Some("echo: hi again"));
    manager.stop("s-load");
}

#[test]
fn refuses_to_continue_without_resume_or_load() {
    let (manager, _rx) = manager();
    let launch = fake_agent_with(&[("FAKE_ACP_NO_LOAD", "1")]);

    let error = manager
        .reopen(
            "s-neither",
            &cwd(),
            &launch,
            "fake-earlier",
            ReopenPurpose::Continue,
            json!([]),
        )
        .unwrap_err();

    assert!(error.contains("cannot resume"), "unexpected error: {error}");
}

#[test]
fn import_routes_the_replay_to_the_app_session() {
    let (manager, rx) = manager();

    let reopened = manager
        .reopen(
            "s-imp",
            &cwd(),
            &fake_agent(),
            "fake-earlier",
            ReopenPurpose::Import,
            json!([]),
        )
        .expect("import");

    assert_eq!(reopened.reopened_with, Some(ReopenMethod::Load));
    // The agent replayed the conversation before answering. It belongs to the
    // app session, with the user's turn before the agent's.
    let replay: Vec<(String, String)> = rx
        .try_iter()
        .filter_map(|event| match event {
            AcpEvent::Update {
                session_id, update, ..
            } if session_id == "s-imp" => Some((
                update["sessionUpdate"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                update["content"]["text"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        replay,
        vec![
            (
                "user_message_chunk".to_string(),
                "earlier question".to_string()
            ),
            (
                "agent_message_chunk".to_string(),
                "replayed history".to_string()
            ),
        ]
    );
    manager.stop("s-imp");
}

#[test]
fn import_answers_requests_sent_during_the_replay() {
    let (manager, rx) = manager();
    let log = call_log("import-early-requests");
    let launch = fake_agent_with(&[("FAKE_ACP_EARLY_REQUESTS", log.to_str().unwrap())]);

    let started = Instant::now();
    let reopened = manager
        .reopen(
            "s-imp-early",
            &cwd(),
            &launch,
            "fake-earlier",
            ReopenPurpose::Import,
            json!([]),
        )
        .expect("the import must not wait on requests sent during the replay");
    let elapsed = started.elapsed();

    assert_eq!(reopened.reopened_with, Some(ReopenMethod::Load));
    // The fake agent gives up on its requests after twenty seconds.
    assert!(
        elapsed < Duration::from_secs(10),
        "the import took {elapsed:?}"
    );
    let replies = early_replies(&log);
    assert_eq!(replies["early-fs"]["error"]["code"], -32601);
    assert_eq!(
        replies["early-permission"]["result"]["outcome"]["outcome"],
        "cancelled"
    );
    // The permission request was answered as during any open, not shown as a
    // card the app session could not answer before it is registered.
    assert!(
        rx.try_iter()
            .all(|event| !matches!(event, AcpEvent::PermissionRequest { .. })),
        "a request during the replay reached the app"
    );
    manager.stop("s-imp-early");
}

#[test]
fn stopping_an_import_mid_replay_drops_the_rest() {
    let (manager, rx) = manager();
    let launch = fake_agent_with(&[("FAKE_ACP_SLOW_REPLAY", "1")]);
    let importing = {
        let manager = std::sync::Arc::clone(&manager);
        let cwd = cwd();
        thread::spawn(move || {
            manager.reopen(
                "s-imp",
                &cwd,
                &launch,
                "fake-earlier",
                ReopenPurpose::Import,
                json!([]),
            )
        })
    };

    let first = wait_for(&rx, |event| {
        matches!(event, AcpEvent::Update { session_id, update, .. }
            if session_id == "s-imp" && update["sessionUpdate"] == "user_message_chunk")
    });
    assert_eq!(chunk_text(&first).as_deref(), Some("earlier question"));
    assert!(!importing.is_finished(), "the replay already finished");
    manager.stop("s-imp");

    // The fake agent sends "late history" three seconds in and answers only
    // after it. The stop landed first, so the answer must not register the
    // session: it comes back as an error instead.
    let reopened = importing.join().expect("the import thread");
    assert!(
        reopened.is_err(),
        "a stopped import must not register: {reopened:?}"
    );

    let late: Vec<AcpEvent> = events_within(&rx, Duration::from_secs(4))
        .into_iter()
        .filter(|event| chunk_text(event).as_deref() == Some("late history"))
        .collect();
    assert!(late.is_empty(), "the stopped import still routed {late:?}");

    manager
        .reopen(
            "s-imp2",
            &cwd(),
            &fake_agent(),
            "fake-earlier",
            ReopenPurpose::Import,
            json!([]),
        )
        .expect("a new import still works");
    manager.stop("s-imp2");
}

#[test]
fn does_not_route_a_replay_after_the_import_was_stopped() {
    let (manager, rx) = manager();
    let log = call_log("import-stopped-opening");
    let launch = fake_agent_with(&[
        ("FAKE_ACP_SLOW_INIT", "1500"),
        ("FAKE_ACP_CALL_LOG", log.to_str().unwrap()),
    ]);
    let importing = {
        let manager = std::sync::Arc::clone(&manager);
        let cwd = cwd();
        thread::spawn(move || {
            manager.reopen(
                "s-imp-stop",
                &cwd,
                &launch,
                "fake-earlier",
                ReopenPurpose::Import,
                json!([]),
            )
        })
    };

    // The stop lands between `initialize` and the replay route: the import is
    // still waiting for the fake agent's slow initialize to answer.
    let deadline = Instant::now() + Duration::from_secs(5);
    while !called_methods(&log).contains(&"initialize".to_string()) {
        assert!(Instant::now() < deadline, "initialize was never sent");
        thread::sleep(Duration::from_millis(10));
    }
    manager.stop("s-imp-stop");

    let reopened = importing.join().expect("the import thread");
    assert!(
        reopened.is_err(),
        "a stopped import must not register: {reopened:?}"
    );

    // The history the agent replayed during the load had nowhere to go: the
    // route was never installed for the session stopped while it opened.
    let routed: Vec<AcpEvent> = events_within(&rx, Duration::from_secs(3))
        .into_iter()
        .filter(
            |event| matches!(event, AcpEvent::Update { session_id, .. } if session_id == "s-imp-stop"),
        )
        .collect();
    assert!(
        routed.is_empty(),
        "the stopped import still routed {routed:?}"
    );
}

#[test]
fn import_with_only_resume_has_no_replay() {
    let (manager, rx) = manager();
    let log = call_log("import-resume");
    let launch = fake_agent_with(&[
        ("FAKE_ACP_RESUME", "1"),
        ("FAKE_ACP_NO_LOAD", "1"),
        ("FAKE_ACP_CALL_LOG", log.to_str().unwrap()),
    ]);

    let reopened = manager
        .reopen(
            "s-imp-resume",
            &cwd(),
            &launch,
            "fake-earlier",
            ReopenPurpose::Import,
            json!([]),
        )
        .expect("import");

    assert_eq!(reopened.reopened_with, Some(ReopenMethod::Resume));
    let methods = called_methods(&log);
    assert!(
        methods.contains(&"session/resume".to_string()),
        "no resume in {methods:?}"
    );
    assert!(
        !methods.contains(&"session/load".to_string()),
        "load was called too: {methods:?}"
    );
    let updates: Vec<AcpEvent> = events_within(&rx, Duration::from_secs(1))
        .into_iter()
        .filter(|event| matches!(event, AcpEvent::Update { session_id, .. } if session_id == "s-imp-resume"))
        .collect();
    assert!(updates.is_empty(), "a resume replayed {updates:?}");
    manager.stop("s-imp-resume");
}

#[test]
fn load_and_resume_send_the_given_mcp_servers() {
    let servers = json!([{ "name": "zorvo", "command": "/bin/zorvo", "args": [], "env": [] }]);
    for (flags, expected) in [
        (vec![], "session/load"),
        (vec![("FAKE_ACP_RESUME", "1")], "session/resume"),
    ] {
        let (manager, _rx) = manager();
        let log = call_log(&format!("params-{expected}").replace('/', "-"));
        let mut env = flags;
        env.push(("FAKE_ACP_PARAMS_LOG", log.to_str().unwrap()));
        let launch = fake_agent_with(&env);

        manager
            .reopen(
                "s-1",
                &cwd(),
                &launch,
                "fake-earlier",
                ReopenPurpose::Continue,
                servers.clone(),
            )
            .expect("reopen");

        let logged: Vec<Value> = std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).expect("a JSON line"))
            .collect();
        assert_eq!(logged.len(), 1, "{logged:?}");
        assert_eq!(logged[0]["method"], expected);
        assert_eq!(logged[0]["mcpServers"], servers);
        manager.stop("s-1");
    }
}
