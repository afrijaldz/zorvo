//! ACP v2 reports foreground intervals independently of prompt responses.

use crate::common::{cwd, fake_agent, fake_agent_with, manager, wait_for, WAIT};
use serde_json::json;
use zorvo_lib::acp::commands::event_payload;
use zorvo_lib::acp::manager::{AcpEvent, AcpLaunch, ReopenPurpose};
use zorvo_lib::acp::protocol::AcpVersion;

fn agent() -> AcpLaunch {
    AcpLaunch {
        protocol: AcpVersion::V2,
        ..fake_agent_with(&[("FAKE_ACP_PROTOCOL", "2")])
    }
}

#[test]
fn only_active_to_idle_completes_work_including_agent_initiated_intervals() {
    let (manager, rx) = manager();
    manager.start("s", &cwd(), &agent(), json!([])).unwrap();
    manager.prompt("s", "v2-snapshots", &[]).unwrap();

    let mut ended = Vec::new();
    loop {
        match rx.recv_timeout(WAIT).expect("snapshot or completion") {
            AcpEvent::TurnEnded { stop_reason, .. } => ended.push(stop_reason.unwrap()),
            AcpEvent::Update { update, .. } if update["title"] == "snapshots sent" => break,
            _ => {}
        }
    }
    manager.stop("s");
    assert_eq!(ended, ["end_turn", "unknown"]);
}

#[test]
fn an_uninserted_prompt_does_not_complete_a_turn() {
    let (manager, rx) = manager();
    manager.start("s", &cwd(), &agent(), json!([])).unwrap();
    manager
        .prompt_with_id("s", "v2-rejected", &[], Some("local-rejected".into()))
        .unwrap();
    let event = rx.recv_timeout(WAIT).expect("rejection");
    let payload = event_payload(&event);
    assert_eq!(payload["kind"], "prompt-rejected");
    assert_eq!(payload["localMessageId"], "local-rejected");
    assert_eq!(payload["error"], "Prompt cancelled");
    assert_eq!(payload["cancelled"], true);
    loop {
        match rx.recv_timeout(WAIT).expect("sentinel") {
            AcpEvent::TurnEnded { .. } => panic!("rejected prompt created a turn"),
            AcpEvent::Update { update, .. } if update["title"] == "rejection sent" => break,
            _ => {}
        }
    }
    manager.stop("s");
}

#[test]
fn ordinary_prompt_errors_are_distinct_from_cancellation() {
    let (manager, rx) = manager();
    manager.start("s", &cwd(), &agent(), json!([])).unwrap();
    manager
        .prompt_with_id("s", "v2-invalid", &[], Some("invalid".into()))
        .unwrap();
    let event = rx.recv_timeout(WAIT).expect("rejection");
    assert_eq!(
        event_payload(&event),
        json!({
            "sessionId": "s", "kind": "prompt-rejected", "localMessageId": "invalid",
            "error": "Invalid prompt", "cancelled": false
        })
    );
    manager.stop("s");
}

#[test]
fn an_invalid_success_reports_a_protocol_error_for_that_submission() {
    let (manager, rx) = manager();
    manager.start("s", &cwd(), &agent(), json!([])).unwrap();
    for text in ["v2-missing-message-id", "v2-invalid-message-id"] {
        manager
            .prompt_with_id("s", text, &[], Some(text.to_string()))
            .unwrap();
        let event = rx.recv_timeout(WAIT).expect("protocol error");
        let payload = event_payload(&event);
        assert_eq!(payload["kind"], "prompt-rejected");
        assert_eq!(payload["localMessageId"], text);
        assert_eq!(payload["cancelled"], false);
        assert!(payload["error"].as_str().unwrap().contains("message ID"));
        assert!(matches!(
            rx.recv_timeout(WAIT).expect("notice"),
            AcpEvent::Update { update, .. } if update["title"] == "missing id"
        ));
    }
    manager.stop("s");
}

#[test]
fn a_disconnect_without_a_reply_does_not_confirm_or_reject_insertion() {
    let (manager, rx) = manager();
    manager.start("s", &cwd(), &agent(), json!([])).unwrap();
    manager.prompt("s", "v2-disconnect", &[]).unwrap();
    assert!(matches!(
        rx.recv_timeout(WAIT).expect("agent exit"),
        AcpEvent::Exited { code: Some(3), .. }
    ));
}

#[test]
fn resumed_foreground_work_finishes_independently_of_a_rejected_prompt() {
    let (manager, rx) = manager();
    let mut launch = agent();
    launch
        .env
        .push(("FAKE_ACP_RESUME_STATE".into(), "running".into()));
    manager
        .reopen(
            "s",
            &cwd(),
            &launch,
            "existing",
            ReopenPurpose::Continue,
            json!([]),
        )
        .unwrap();
    manager.prompt("s", "v2-rejected", &[]).unwrap();
    let rejection = wait_for(&rx, |e| !matches!(e, AcpEvent::Update { .. }));
    assert_eq!(event_payload(&rejection)["kind"], "prompt-rejected");
    let end = wait_for(&rx, |e| !matches!(e, AcpEvent::Update { .. }));
    assert_eq!(event_payload(&end)["stopReason"], "cancelled");
    manager.stop("s");
}

#[test]
fn delayed_responses_keep_their_original_local_submission_ids() {
    let (manager, rx) = manager();
    manager.start("s", &cwd(), &agent(), json!([])).unwrap();
    manager
        .prompt_with_id("s", "v2-delayed", &[], Some("local-a".into()))
        .unwrap();
    wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    manager
        .prompt_with_id("s", "v2-follow-up", &[], Some("local-b".into()))
        .unwrap();
    for (local, remote) in [("local-b", "msg-3"), ("local-a", "msg-1")] {
        let event = wait_for(&rx, |e| matches!(e, AcpEvent::PromptAccepted { .. }));
        let payload = event_payload(&event);
        assert_eq!(payload["localMessageId"], local);
        assert_eq!(payload["messageId"], remote);
    }
    manager.stop("s");
}

#[test]
fn v1_still_completes_on_the_prompt_response() {
    let (manager, rx) = manager();
    manager
        .start("s", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    manager
        .prompt_with_id("s", "hello", &[], Some("local".into()))
        .unwrap();
    let payload = event_payload(&wait_for(&rx, |e| !matches!(e, AcpEvent::Update { .. })));
    assert_eq!(
        payload,
        json!({"kind":"turn-end", "sessionId":"s", "stopReason":"end_turn"})
    );
    manager.stop("s");
}
