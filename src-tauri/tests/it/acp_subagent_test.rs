use serde_json::{json, Value};
use zorvo_lib::acp::manager::{AcpEvent, AcpLaunch};
use zorvo_lib::acp::protocol::AcpVersion;

use crate::common::{cwd, fake_agent, manager, WAIT};

fn marked_as(agent: &str) -> AcpLaunch {
    let mut launch = fake_agent();
    launch
        .env
        .push(("FAKE_ACP_SUBAGENT".to_string(), agent.to_string()));
    launch
}

/// Runs the fake agent's "subagent" prompt and returns the updates of the turn, in order.
fn subagent_updates(agent: &str) -> Vec<Value> {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &marked_as(agent), json!([]))
        .unwrap();
    manager.prompt("s-1", "subagent", &[]).unwrap();

    let mut updates = Vec::new();
    loop {
        match rx
            .recv_timeout(WAIT)
            .expect("timed out waiting for the turn to end")
        {
            AcpEvent::Update { update, .. } => updates.push(update),
            AcpEvent::TurnEnded { .. } => break,
            _ => {}
        }
    }
    manager.stop("s-1");
    updates
}

fn tool_call<'a>(updates: &'a [Value], id: &str) -> &'a Value {
    updates
        .iter()
        .find(|update| update["sessionUpdate"] == "tool_call" && update["toolCallId"] == id)
        .unwrap_or_else(|| panic!("no tool call {id}"))
}

#[test]
fn relays_a_qwen_subagents_meta_unchanged() {
    let updates = subagent_updates("qwen");

    let parent = tool_call(&updates, "sub-parent");
    let meta = &tool_call(&updates, "sub-c1")["_meta"];
    assert_eq!(meta["parentToolCallId"], parent["toolCallId"]);
    assert_eq!(meta["subagentType"], "general-purpose");
    let text = updates
        .iter()
        .find(|update| update["sessionUpdate"] == "agent_message_chunk")
        .expect("the subagent's text");
    assert_eq!(text["_meta"]["parentToolCallId"], parent["toolCallId"]);
}

#[test]
fn relays_a_claude_subagents_meta_unchanged() {
    let updates = subagent_updates("claude");

    let parent = tool_call(&updates, "sub-parent");
    let meta = &tool_call(&updates, "sub-c1")["_meta"];
    assert_eq!(meta["claudeCode"]["parentToolUseId"], parent["toolCallId"]);
}

#[test]
fn advertises_and_routes_opencode_child_session_updates_after_turn_end() {
    let (manager, rx) = manager();
    let log = std::env::temp_dir().join(format!(
        "zorvo-opencode-child-cap-{}.json",
        std::process::id()
    ));
    let mut launch = marked_as("opencode");
    launch.env.push((
        "FAKE_ACP_INIT_LOG".to_string(),
        log.to_string_lossy().into_owned(),
    ));

    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    let capabilities: Value =
        serde_json::from_str(&std::fs::read_to_string(&log).expect("init log")).unwrap();
    assert_eq!(
        capabilities["_meta"]["opencode/child-session-updates"],
        json!(true)
    );

    manager.prompt("s-1", "subagent", &[]).unwrap();

    let mut saw_turn_end = false;
    let mut child_updates = Vec::new();
    let mut after_turn_end = Vec::new();
    while !child_updates
        .iter()
        .any(|u: &Value| u["type"] == "status" && u["status"] == "completed")
    {
        match rx
            .recv_timeout(WAIT)
            .expect("timed out waiting for opencode child updates")
        {
            AcpEvent::TurnEnded { .. } => saw_turn_end = true,
            AcpEvent::ChildUpdate {
                session_id,
                child_update,
            } => {
                assert_eq!(session_id, "s-1");
                if saw_turn_end {
                    after_turn_end.push(child_update.clone());
                }
                child_updates.push(child_update);
            }
            _ => {}
        }
    }
    manager.stop("s-1");
    let _ = std::fs::remove_file(&log);

    assert!(saw_turn_end);
    assert!(child_updates
        .iter()
        .any(|u| u["type"] == "status" && u["status"] == "running"));
    assert!(after_turn_end
        .iter()
        .any(|u| u["type"] == "update" && u["update"]["toolCallId"] == "ses_child_1:call_1"));
    assert!(after_turn_end
        .iter()
        .any(|u| u["type"] == "status" && u["status"] == "completed"));
}

#[test]
fn a_v2_subagent_announces_a_child_and_attributes_its_updates_and_request() {
    let (manager, rx) = manager();
    let mut launch = marked_as("none");
    launch
        .env
        .push(("FAKE_ACP_PROTOCOL".to_string(), "2".to_string()));
    launch.protocol = AcpVersion::V2;
    manager
        .start("s-v2-sub", &cwd(), &launch, json!([]))
        .unwrap();
    manager.prompt("s-v2-sub", "subagent", &[]).unwrap();

    let mut parent_announced = false;
    let mut child_updates: Vec<String> = Vec::new();
    let mut parent_message = false;
    let permission = loop {
        let event = rx
            .recv_timeout(WAIT)
            .expect("timed out waiting for subagent traffic");
        match event {
            AcpEvent::Update {
                session_id,
                update,
                child_session_id,
                ..
            } => {
                assert_eq!(session_id, "s-v2-sub");
                if update["sessionUpdate"] == "subagent_update" {
                    assert_eq!(update["sessionId"], "sess-child-1");
                    assert!(child_session_id.is_none());
                    parent_announced = true;
                } else if update["sessionUpdate"] == "session_message" {
                    if child_session_id.is_none() {
                        parent_message = true;
                    } else {
                        assert_eq!(child_session_id.as_deref(), Some("sess-child-1"));
                        child_updates.push("session_message".to_string());
                    }
                } else if child_session_id.as_deref() == Some("sess-child-1") {
                    child_updates.push(
                        update["sessionUpdate"]
                            .as_str()
                            .unwrap_or_default()
                            .to_string(),
                    );
                }
            }
            AcpEvent::PermissionRequest {
                session_id,
                child_session_id,
                protocol,
                request_id,
                params,
            } => {
                assert_eq!(session_id, "s-v2-sub");
                assert_eq!(child_session_id.as_deref(), Some("sess-child-1"));
                assert_eq!(protocol, AcpVersion::V2);
                assert_eq!(params["toolCall"]["title"], "Run child tool?");
                break request_id;
            }
            AcpEvent::PromptAccepted { .. } | AcpEvent::TurnEnded { .. } => {}
            other => panic!("unexpected event {other:?}"),
        }
    };
    assert!(parent_announced, "the child was never announced");
    assert!(
        parent_message,
        "the parent's session_message was not routed"
    );
    assert!(child_updates.contains(&"agent_message_chunk".to_string()));
    assert!(child_updates.contains(&"tool_call_update".to_string()));

    manager
        .respond_permission("s-v2-sub", &permission, Some("allow"), None)
        .expect("answer the child's permission request");
    let mut saw_child_answer = false;
    loop {
        match rx
            .recv_timeout(WAIT)
            .expect("timed out waiting for the turn end")
        {
            AcpEvent::Update {
                child_session_id,
                update,
                ..
            } if child_session_id.as_deref() == Some("sess-child-1")
                && update["content"]["text"] == "child:selected" =>
            {
                saw_child_answer = true;
            }
            AcpEvent::TurnEnded { .. } => break,
            _ => {}
        }
    }
    assert!(
        saw_child_answer,
        "the child's update after the answer was not routed"
    );
    manager.stop("s-v2-sub");
}

#[test]
fn a_v2_child_can_be_cancelled_only_while_its_cancel_capability_is_advertised() {
    let (manager, rx) = manager();
    let log =
        std::env::temp_dir().join(format!("zorvo-v2-child-cancel-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&log);
    let mut launch = marked_as("none");
    launch
        .env
        .push(("FAKE_ACP_PROTOCOL".to_string(), "2".to_string()));
    launch.env.push((
        "FAKE_ACP_METHOD_LOG".to_string(),
        log.to_string_lossy().into_owned(),
    ));
    launch.protocol = AcpVersion::V2;
    manager
        .start("s-v2-cancel", &cwd(), &launch, json!([]))
        .unwrap();

    manager
        .prompt("s-v2-cancel", "subagent-no-cancel", &[])
        .unwrap();
    let _ = crate::common::wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    assert_eq!(
        manager
            .cancel_work("s-v2-cancel", "subagent", "sess-child-nocancel", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );

    manager.prompt("s-v2-cancel", "subagent-hold", &[]).unwrap();
    let _ = crate::common::wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    manager
        .cancel_work("s-v2-cancel", "subagent", "sess-child-hold", None)
        .expect("cancel the advertised child");
    let logged = crate::common::eventually(std::time::Duration::from_secs(2), || {
        std::fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .any(|line| line == "session/cancel")
    });
    let methods: Vec<String> = std::fs::read_to_string(&log)
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect();
    assert!(logged, "{methods:?}");
    assert_eq!(
        manager
            .cancel_work("s-v2-cancel", "subagent", "unknown-child", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );
    manager.stop("s-v2-cancel");
    let _ = std::fs::remove_file(&log);
}

#[test]
fn resuming_a_v2_parent_discards_its_child_routes() {
    let (manager, rx) = manager();
    let mut launch = marked_as("none");
    launch
        .env
        .push(("FAKE_ACP_PROTOCOL".to_string(), "2".to_string()));
    launch.protocol = AcpVersion::V2;
    let started = manager
        .start_with_pool("s-v2-resume-child", &cwd(), &launch, json!([]), Some(0))
        .expect("start");
    manager
        .prompt("s-v2-resume-child", "subagent-hold", &[])
        .unwrap();
    let _ = crate::common::wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    manager
        .cancel_work("s-v2-resume-child", "subagent", "sess-child-hold", None)
        .expect("the child is cancelable before the resume");

    manager
        .reopen_with_pool(
            "s-v2-resume-child",
            &cwd(),
            &launch,
            &started.acp_session_id,
            zorvo_lib::acp::manager::ReopenPurpose::Continue,
            json!([]),
            Some(0),
        )
        .expect("resume the parent");
    assert_eq!(
        manager
            .cancel_work("s-v2-resume-child", "subagent", "sess-child-hold", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );
    manager.stop("s-v2-resume-child");
}
