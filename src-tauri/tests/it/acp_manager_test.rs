use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use zorvo_lib::acp::manager::{
    AcpEvent, AcpLaunch, AcpManager, ReopenMethod, ReopenPurpose, ELICITATION_GONE,
    ELICITATION_INVALID_PREFIX, ELICITATION_UNDELIVERED, SESSION_ENDED,
};
use zorvo_lib::acp::protocol::AcpVersion;
use zorvo_lib::acp::terminal_auth::SignInAttempts;

use crate::common::{agent_text, cwd, eventually, fake_agent, is_alive, manager, wait_for, WAIT};

fn initialize_count(log: &std::path::Path) -> usize {
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .lines()
        .filter(|line| *line == "initialize")
        .count()
}

#[test]
fn starts_a_session_and_reports_its_modes() {
    let (manager, _rx) = manager();

    let started = manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .expect("start");

    assert_eq!(started.acp_session_id, "fake-1");
    assert_eq!(started.modes["currentModeId"], "default");
    assert!(started.agent_capabilities["sessionCapabilities"]["fork"].is_object());
    manager.stop("s-1");
}

#[test]
fn a_v2_launch_negotiates_v2_with_a_v2_agent() {
    let (manager, _rx) = manager();
    let shape =
        std::env::temp_dir().join(format!("zorvo-acp-v2-shape-{}.json", std::process::id()));
    let calls = std::env::temp_dir().join(format!("zorvo-acp-v2-calls-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&shape);
    let _ = std::fs::remove_file(&calls);
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_INIT_SHAPE_LOG", shape.to_str().unwrap());
    let launch = with_env(launch, "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let started = manager
        .start("s-v2", &cwd(), &launch, json!([]))
        .expect("start");
    assert!(started.agent_capabilities["session"].is_object());

    let params: Value = serde_json::from_str(&std::fs::read_to_string(&shape).unwrap()).unwrap();
    assert_eq!(params["protocolVersion"], 2);
    assert!(params["info"].is_object());
    assert!(params["capabilities"]["auth"]["terminal"].is_object());
    assert!(params.get("clientCapabilities").is_none());

    let calls = std::fs::read_to_string(&calls).unwrap();
    assert_eq!(
        calls.lines().filter(|line| *line == "initialize").count(),
        1
    );
    manager.stop("s-v2");
}

#[test]
fn a_v2_session_reads_config_ids_and_types_the_servers() {
    let (manager, _rx) = manager();
    let log = std::env::temp_dir().join(format!("zorvo-acp-v2-servers-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&log);
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_SERVERS_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let started = manager
        .start(
            "s-v2-config",
            &cwd(),
            &launch,
            json!([{ "name": "extra", "command": "/bin/true" }]),
        )
        .expect("start");

    assert_eq!(started.config_options[0]["id"], "model");
    assert!(started.config_options[0].get("configId").is_none());
    assert_eq!(started.config_options[1]["id"], "fast");
    assert_eq!(started.config_options[1]["type"], "boolean");
    assert_eq!(started.config_options[1]["currentValue"], false);
    assert_eq!(started.commands[0]["name"], "review");

    let servers = std::fs::read_to_string(&log).unwrap();
    assert!(servers.contains("\"type\":\"stdio\""), "{servers}");
    manager.stop("s-v2-config");
}

#[test]
fn stopping_during_a_slow_fallback_keeps_the_session_stopped() {
    let (manager, _rx) = manager();
    let log = std::env::temp_dir().join(format!(
        "zorvo-acp-fallback-stop-{}.log",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&log);
    let launch = with_env(fake_agent(), "FAKE_ACP_SLOW_INIT", "700");
    let launch = with_env(launch, "FAKE_ACP_CALL_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let starter = Arc::clone(&manager);
    let cwd = cwd();
    let starting =
        thread::spawn(move || starter.start("s-fallback-stop", &cwd, &launch, json!([])));

    let deadline = Instant::now() + Duration::from_secs(5);
    while !std::fs::read_to_string(&log)
        .unwrap_or_default()
        .lines()
        .any(|line| line == "initialize")
    {
        assert!(Instant::now() < deadline, "initialize was never sent");
        thread::sleep(Duration::from_millis(10));
    }
    // The fake answers after 700 ms; the stop lands during that handshake.
    thread::sleep(Duration::from_millis(200));
    manager.stop("s-fallback-stop");

    let started = starting.join().expect("the starter thread");
    assert!(started.is_err(), "{started:?}");
    assert!(manager.acp_session_id("s-fallback-stop").is_none());
}

#[test]
fn a_v2_probe_reads_webview_config_ids_and_session_capabilities() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let probed = manager.probe(&cwd(), &launch, true).expect("probe");

    assert_eq!(probed.config_options[0]["id"], "model");
    assert!(probed.can_list_sessions);
    assert_eq!(probed.commands[0]["name"], "review");
}

#[test]
fn a_v2_probe_checks_the_pushed_sign_in() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_AUTH_STATUS", "signed_in");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let probe = manager.probe_sign_in(&cwd(), &launch).expect("probe");

    assert!(probe.reports_status);
    assert!(probe.sign_in_checked);
}

fn v2_probe_agent(case: &str) -> (AcpLaunch, std::path::PathBuf) {
    let log =
        std::env::temp_dir().join(format!("zorvo-v2-probe-{case}-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&log);
    let mut launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    launch.protocol = AcpVersion::V2;
    (
        with_env(launch, "FAKE_ACP_CALL_LOG", log.to_str().unwrap()),
        log,
    )
}

#[test]
fn v2_probe_reads_status_and_options_without_creating_a_session() {
    let (manager, _rx) = manager();
    let (launch, log) = v2_probe_agent("options");
    let launch = with_env(launch, "FAKE_ACP_SESSION_OPTIONS", "1");
    let probe = manager.probe(&cwd(), &launch, true).unwrap();
    assert_eq!(
        std::fs::read_to_string(log).unwrap(),
        "initialize\nauth/status\nsession/options\n"
    );
    assert!(probe.sign_in_checked && probe.can_list_sessions);
    assert_eq!(probe.config_options[0]["id"], "speed");
    assert_eq!(probe.config_options[0]["currentValue"], true);
    assert_eq!(probe.commands[0]["name"], "preview");
    assert_eq!(serde_json::to_value(probe).unwrap()["canLogout"], true);
}

#[test]
fn v2_probe_uses_standard_auth_state_for_both_probe_kinds() {
    for state in ["authenticated", "not_required", "unauthenticated"] {
        let (manager, _rx) = manager();
        let (launch, log) = v2_probe_agent(state);
        let launch = with_env(launch, "FAKE_ACP_V2_STATUS", state);
        let check = manager.probe_sign_in(&cwd(), &launch);
        let probe = manager.probe(&cwd(), &launch, false);
        if state == "unauthenticated" {
            assert_eq!(auth_methods_in(&check.unwrap_err())[0]["id"], "browser");
            assert_eq!(auth_methods_in(&probe.unwrap_err())[0]["id"], "browser");
        } else {
            let check = check.unwrap();
            assert!(check.reports_status && check.sign_in_checked);
            assert_eq!(serde_json::to_value(check).unwrap()["canLogout"], true);
            assert!(probe.unwrap().sign_in_checked);
        }
        assert_eq!(
            std::fs::read_to_string(log).unwrap(),
            "initialize\nauth/status\ninitialize\nauth/status\n"
        );
    }
}

#[test]
fn v2_probe_keeps_a_definitive_status_push_when_the_query_fails() {
    for state in ["authenticated", "unauthenticated", "unknown"] {
        let (manager, _rx) = manager();
        let (launch, _) = v2_probe_agent(&format!("error-{state}"));
        let launch = with_env(launch, "FAKE_ACP_V2_STATUS_ERROR", state);
        let result = manager.probe_sign_in(&cwd(), &launch);
        match state {
            "authenticated" => assert!(result.unwrap().sign_in_checked),
            "unauthenticated" => {
                assert_eq!(auth_methods_in(&result.unwrap_err())[0]["id"], "browser")
            }
            _ => assert!(result.unwrap_err().contains("Status query failed")),
        }
    }
}

#[test]
fn v2_probe_waits_for_a_status_update_after_unknown_or_future_states() {
    for state in ["unknown", "_future"] {
        let (manager, _rx) = manager();
        let (launch, _) = v2_probe_agent(state);
        let launch = with_env(launch, "FAKE_ACP_V2_STATUS", state);
        let launch = with_env(launch, "FAKE_ACP_V2_STATUS_UPDATE", "unauthenticated");
        let error = manager.probe_sign_in(&cwd(), &launch).unwrap_err();
        assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
        let error = manager.probe(&cwd(), &launch, false).unwrap_err();
        assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
    }
}

#[test]
fn v2_probe_never_calls_unsupported_methods_or_infers_a_sign_in_from_options() {
    let (manager, _rx) = manager();
    let (launch, log) = v2_probe_agent("no-status");
    let launch = with_env(launch, "FAKE_ACP_NO_STATUS", "1");
    let launch = with_env(launch, "FAKE_ACP_NO_AUTH_METHODS", "1");
    let launch = with_env(launch, "FAKE_ACP_SESSION_OPTIONS", "1");
    let probe = manager.probe(&cwd(), &launch, true).unwrap();
    assert!(!probe.sign_in_checked);
    assert!(serde_json::to_value(probe)
        .unwrap()
        .get("canLogout")
        .is_none());
    assert_eq!(
        std::fs::read_to_string(log).unwrap(),
        "initialize\nsession/options\n"
    );

    let (launch, log) = v2_probe_agent("no-session");
    let launch = with_env(launch, "FAKE_ACP_NO_SESSION", "1");
    let probe = manager.probe(&cwd(), &launch, true).unwrap();
    assert!(probe.sign_in_checked && !probe.can_list_sessions);
    assert_eq!(
        std::fs::read_to_string(log).unwrap(),
        "initialize\nauth/status\n"
    );
}

#[test]
fn v2_probe_surfaces_options_auth_refusal_without_falling_back_to_session_new() {
    let (manager, _rx) = manager();
    let (launch, log) = v2_probe_agent("refusal");
    let launch = with_env(launch, "FAKE_ACP_SESSION_OPTIONS", "1");
    let launch = with_env(launch, "FAKE_ACP_AUTH_REQUIRED", "1");
    let error = manager.probe(&cwd(), &launch, true).unwrap_err();
    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
    assert_eq!(
        std::fs::read_to_string(log).unwrap(),
        "initialize\nauth/status\nsession/options\n"
    );
}

#[test]
fn v1_probe_keeps_legacy_notifications_and_sends_no_v2_queries() {
    let (manager, _rx) = manager();
    let (_, log) = v2_probe_agent("legacy");
    let launch = with_env(fake_agent(), "FAKE_ACP_CALL_LOG", log.to_str().unwrap());
    let launch = with_env(launch, "FAKE_ACP_AUTH_STATUS", "account");
    let check = manager.probe_sign_in(&cwd(), &launch).unwrap();
    assert!(check.reports_status && check.sign_in_checked);
    assert!(serde_json::to_value(check)
        .unwrap()
        .get("canLogout")
        .is_none());
    assert!(
        manager
            .probe(&cwd(), &launch, false)
            .unwrap()
            .sign_in_checked
    );
    assert_eq!(
        std::fs::read_to_string(log).unwrap(),
        "initialize\ninitialize\n"
    );
}

#[test]
fn a_v2_launch_reconnects_for_a_v1_terminal_login() {
    let (manager, _rx) = manager();
    let mut launch = fake_agent();
    launch.protocol = AcpVersion::V2;

    let login = manager
        .terminal_login_with(&cwd(), &launch, "terminal-login", |_| true)
        .expect("terminal login");

    assert!(login.args.iter().any(|arg| arg == "--login"));
}

#[test]
fn a_v2_agent_signs_in_with_auth_login() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    manager
        .authenticate(&cwd(), &launch, "browser")
        .expect("auth/login");
}

#[test]
fn a_v2_config_reply_keeps_the_webview_ids() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    manager
        .start("s-v2-set", &cwd(), &launch, json!([]))
        .expect("start");
    let options = manager
        .set_config_option("s-v2-set", "fast", "true")
        .expect("set");

    assert_eq!(options[1]["id"], "fast");
    assert_eq!(options[1]["type"], "boolean");
    assert_eq!(options[1]["currentValue"], true);
    manager.stop("s-v2-set");
}

#[test]
fn a_v2_prompt_ends_on_the_idle_state_update() {
    let (manager, rx) = manager();
    let log = std::env::temp_dir().join(format!("zorvo-acp-v2-prompt-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&log);
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_PROMPT_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    manager
        .start("s-v2-prompt", &cwd(), &launch, json!([]))
        .expect("start");
    manager.prompt("s-v2-prompt", "hi", &[]).expect("prompt");

    let ended = wait_for(&rx, |event| matches!(event, AcpEvent::TurnEnded { .. }));
    assert!(matches!(
        ended,
        AcpEvent::TurnEnded { stop_reason: Ok(ref reason), .. } if reason == "end_turn"
    ));

    let params: Value = serde_json::from_str(
        std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .next()
            .expect("prompt params"),
    )
    .unwrap();
    assert!(params["idempotencyKey"]
        .as_str()
        .is_some_and(|key| !key.is_empty()));
    manager.stop("s-v2-prompt");
}

#[test]
fn a_v2_session_reports_its_protocol_and_prompt_acceptance() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let started = manager
        .start("s-v2-ack", &cwd(), &launch, json!([]))
        .expect("start");
    assert_eq!(started.protocol, AcpVersion::V2);

    manager.prompt("s-v2-ack", "hi", &[]).expect("prompt");
    let mut accepted = None;
    let mut saw_v2_update = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        assert!(!left.is_zero(), "the v2 turn never ended");
        match rx.recv_timeout(left).expect("event") {
            AcpEvent::PromptAccepted {
                message_id,
                session_id,
                ..
            } if session_id == "s-v2-ack" => accepted = Some(message_id),
            AcpEvent::Update { protocol, .. } => {
                if protocol == AcpVersion::V2 {
                    saw_v2_update = true;
                }
            }
            AcpEvent::TurnEnded { .. } => break,
            _ => {}
        }
    }
    assert!(accepted.as_deref().is_some_and(|id| id.starts_with("msg-")));
    assert!(saw_v2_update);
    manager.stop("s-v2-ack");
}

#[test]
fn a_v2_session_without_stdio_advertised_gets_no_mcp_servers() {
    let (manager, _rx) = manager();
    let log = params_log("v2-no-stdio");
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_NO_MCP_STDIO", "1");
    let launch = with_env(launch, "FAKE_ACP_PARAMS_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    manager
        .start(
            "s-v2-no-stdio",
            &cwd(),
            &launch,
            json!([{ "name": "zorvo", "command": "/bin/zorvo" }]),
        )
        .expect("start");

    assert_eq!(logged_params(&log)[0].1, json!([]));
    manager.stop("s-v2-no-stdio");
}

#[test]
fn duplicate_mcp_server_names_are_dropped_keeping_the_first() {
    let (manager, _rx) = manager();
    let log = params_log("duplicate-servers");
    let mut launch = with_env(fake_agent(), "FAKE_ACP_PARAMS_LOG", log.to_str().unwrap());
    launch.mcp_servers = vec![json!({ "name": "same", "command": "/bin/first" })];
    let given = json!([
        { "name": "same", "command": "/bin/second" },
        { "name": "other", "command": "/bin/other" },
    ]);

    manager
        .start("s-dupe", &cwd(), &launch, given)
        .expect("start");

    let sent = logged_params(&log)[0].1.clone();
    let servers = sent.as_array().expect("servers");
    assert_eq!(servers.len(), 2);
    assert_eq!(servers[0]["name"], "same");
    assert_eq!(servers[0]["command"], "/bin/first");
    assert_eq!(servers[1]["name"], "other");
    manager.stop("s-dupe");
}

#[test]
fn a_v2_request_rejected_with_32022_falls_back_to_a_supported_v1() {
    let (manager, _rx) = manager();
    let calls = std::env::temp_dir().join(format!(
        "zorvo-acp-v2-reject-calls-{}.log",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&calls);
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "reject-v2");
    let launch = with_env(launch, "FAKE_ACP_REJECT_SUPPORTED", "[1]");
    let launch = with_env(launch, "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let started = manager
        .start("s-v2-reject", &cwd(), &launch, json!([]))
        .expect("start after rejection");

    assert_eq!(started.protocol, AcpVersion::V1);
    let logged = std::fs::read_to_string(&calls).unwrap();
    assert_eq!(
        logged.lines().filter(|line| *line == "initialize").count(),
        2
    );
    manager.stop("s-v2-reject");
}

#[test]
fn a_v1_request_to_a_v2_only_agent_reconnects_with_v2_and_remembers_it() {
    let (manager, _rx) = manager();
    let calls = std::env::temp_dir().join(format!(
        "zorvo-acp-v2-only-retry-{}.log",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&calls);
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "v2-only");
    let launch = with_env(launch, "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V1;
    launch.protocol_cache_key = Some(("v2-only-agent".to_string(), "1.0.0".to_string()));

    let started = manager
        .start("s-v1-v2-only", &cwd(), &launch, json!([]))
        .expect("start after retrying with v2");
    assert_eq!(started.protocol, AcpVersion::V2);
    assert_eq!(started.config_options[1]["type"], "boolean");
    manager.stop("s-v1-v2-only");
    assert_eq!(initialize_count(&calls), 2);

    let second = manager
        .start("s-v1-v2-only-2", &cwd(), &launch, json!([]))
        .expect("start from the cache");
    assert_eq!(second.protocol, AcpVersion::V2);
    manager.stop("s-v1-v2-only-2");
    assert_eq!(initialize_count(&calls), 3);
}

#[test]
fn a_v1_only_agent_pays_the_v2_fallback_once_per_profile_version() {
    let (manager, _rx) = manager();
    let calls = std::env::temp_dir().join(format!("zorvo-acp-v2-cache-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&calls);
    let launch = with_env(fake_agent(), "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    launch.protocol_cache_key = Some(("older-agent".to_string(), "1.0.0".to_string()));

    let first = manager
        .start("s-cache-1", &cwd(), &launch, json!([]))
        .expect("first start");
    assert_eq!(first.protocol, AcpVersion::V1);
    manager.stop("s-cache-1");
    assert_eq!(initialize_count(&calls), 2);

    let second = manager
        .start("s-cache-2", &cwd(), &launch, json!([]))
        .expect("second start");
    assert_eq!(second.protocol, AcpVersion::V1);
    manager.stop("s-cache-2");
    assert_eq!(initialize_count(&calls), 3);

    let mut upgraded = launch.clone();
    upgraded.protocol_cache_key = Some(("older-agent".to_string(), "2.0.0".to_string()));
    let third = manager
        .start("s-cache-3", &cwd(), &upgraded, json!([]))
        .expect("start of a new installed version");
    assert_eq!(third.protocol, AcpVersion::V1);
    manager.stop("s-cache-3");
    assert_eq!(initialize_count(&calls), 5);
}

#[test]
fn a_failed_fallback_retry_forgets_the_stale_protocol_cache() {
    let (manager, _rx) = manager();
    let calls = std::env::temp_dir().join(format!(
        "zorvo-acp-v2-stale-fail-{}.log",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&calls);
    let key = ("broken-agent".to_string(), "1.0.0".to_string());

    let mut old = with_env(fake_agent(), "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    old.protocol = AcpVersion::V2;
    old.protocol_cache_key = Some(key.clone());
    let first = manager
        .start("s-stale-fail-1", &cwd(), &old, json!([]))
        .expect("v1-only start");
    assert_eq!(first.protocol, AcpVersion::V1);
    manager.stop("s-stale-fail-1");
    assert_eq!(initialize_count(&calls), 2);

    let mut failing = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "reject");
    failing = with_env(failing, "FAKE_ACP_REJECT_SUPPORTED", "[2]");
    failing = with_env(failing, "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    failing.protocol = AcpVersion::V2;
    failing.protocol_cache_key = Some(key.clone());
    assert!(manager
        .start("s-stale-fail-2", &cwd(), &failing, json!([]))
        .is_err());
    assert_eq!(initialize_count(&calls), 4);

    let mut next = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "v2-only");
    next = with_env(next, "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    next.protocol = AcpVersion::V2;
    next.protocol_cache_key = Some(key);
    let third = manager
        .start("s-stale-fail-3", &cwd(), &next, json!([]))
        .expect("start after forgetting the stale cache entry");
    assert_eq!(third.protocol, AcpVersion::V2);
    manager.stop("s-stale-fail-3");
    assert_eq!(initialize_count(&calls), 5);
}

#[test]
fn a_stale_v1_cache_entry_retries_v2_and_is_replaced() {
    let (manager, _rx) = manager();
    let calls = std::env::temp_dir().join(format!(
        "zorvo-acp-v2-stale-cache-{}.log",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&calls);
    let key = ("upgraded-agent".to_string(), "1.0.0".to_string());

    let old = with_env(fake_agent(), "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut old = old;
    old.protocol = AcpVersion::V2;
    old.protocol_cache_key = Some(key.clone());
    let first = manager
        .start("s-stale-1", &cwd(), &old, json!([]))
        .expect("v1-only start");
    assert_eq!(first.protocol, AcpVersion::V1);
    manager.stop("s-stale-1");
    assert_eq!(initialize_count(&calls), 2);

    let new = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "v2-only");
    let new = with_env(new, "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut new = new;
    new.protocol = AcpVersion::V2;
    new.protocol_cache_key = Some(key.clone());
    let second = manager
        .start("s-stale-2", &cwd(), &new, json!([]))
        .expect("stale v1 cache entry retries v2");
    assert_eq!(second.protocol, AcpVersion::V2);
    manager.stop("s-stale-2");
    assert_eq!(initialize_count(&calls), 4);

    let third = manager
        .start("s-stale-3", &cwd(), &new, json!([]))
        .expect("the cache now asks for v2");
    assert_eq!(third.protocol, AcpVersion::V2);
    manager.stop("s-stale-3");
    assert_eq!(initialize_count(&calls), 5);
}

#[test]
fn probing_a_v1_only_agent_remembers_its_version_for_the_run() {
    let (manager, _rx) = manager();
    let calls =
        std::env::temp_dir().join(format!("zorvo-acp-probe-cache-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&calls);
    let launch = with_env(fake_agent(), "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    launch.protocol_cache_key = Some(("probe-agent".to_string(), "1.0.0".to_string()));

    manager.probe(&cwd(), &launch, true).expect("first probe");
    assert_eq!(initialize_count(&calls), 2);
    manager.probe(&cwd(), &launch, true).expect("second probe");
    assert_eq!(initialize_count(&calls), 3);
}

#[test]
fn prewarming_a_v1_only_agent_falls_back_and_caches_its_version() {
    let (manager, _rx) = manager();
    let calls = std::env::temp_dir().join(format!(
        "zorvo-acp-prewarm-cache-{}.log",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&calls);
    let launch = with_env(fake_agent(), "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    launch.protocol_cache_key = Some(("prewarm-agent".to_string(), "1.0.0".to_string()));

    manager
        .prewarm(&cwd(), &launch, zorvo_lib::acp::pool::TOOLS_SCOPE_NONE)
        .expect("prewarm");
    assert_eq!(initialize_count(&calls), 2);

    let started = manager
        .start("s-prewarm-cache", &cwd(), &launch, json!([]))
        .expect("start with the cached version");
    assert_eq!(started.protocol, AcpVersion::V1);
    manager.stop("s-prewarm-cache");
    assert_eq!(initialize_count(&calls), 3);
}

#[test]
fn v2_background_requests_keep_the_requesting_child_and_permission_context() {
    use zorvo_lib::acp::commands::event_payload;
    let (manager, rx) = manager();
    let mut launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    launch.protocol = AcpVersion::V2;
    manager.start("parent", &cwd(), &launch, json!([])).unwrap();
    manager
        .prompt("parent", "background-requests", &[])
        .unwrap();

    let permission = event_payload(&permission_for(&rx, "parent"));
    assert_eq!(permission["sessionId"], "parent");
    assert_eq!(permission["childSessionId"], "nested-worker");
    assert_eq!(permission["protocol"], "v2");
    assert_eq!(permission["title"], "Allow changes?");
    assert_eq!(permission["description"], "Update the index.");
    assert_eq!(permission["toolCall"]["title"], "Build index");
    assert_eq!(permission["subject"]["toolCall"]["status"], "paused");
    let elicitation = event_payload(&wait_for(&rx, is_elicitation));
    assert_eq!(elicitation["sessionId"], "parent");
    assert_eq!(elicitation["childSessionId"], "nested-worker");
    assert!(manager
        .cancel_work("parent", "tool_call", "index", None)
        .is_err());
    manager
        .cancel_work("parent", "tool_call", "index", Some("nested-worker"))
        .expect("only the requesting child advertised the tool's cancel capability");
    manager.stop("parent");
}

#[test]
fn v2_background_requests_survive_stop_until_individually_cancelled_or_answered() {
    let (manager, rx) = manager();
    let mut launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    launch.protocol = AcpVersion::V2;
    let log = method_log("v2-background-requests");
    let launch = with_env(launch, "FAKE_ACP_ELICIT_LOG", log.to_str().unwrap());
    manager.start("parent", &cwd(), &launch, json!([])).unwrap();
    manager
        .prompt("parent", "background-requests", &[])
        .unwrap();

    let cancelled = wait_for(&rx, |e| matches!(e, AcpEvent::PermissionCancelled { .. }));
    assert!(
        matches!(cancelled, AcpEvent::PermissionCancelled { request_id, .. } if request_id == json!(7))
    );
    let first = next_key(&rx, "parent");
    let second = next_key(&rx, "parent");
    let cancelled = wait_for(&rx, |e| matches!(e, AcpEvent::ElicitationCancelled { .. }));
    assert!(matches!(cancelled, AcpEvent::ElicitationCancelled { key, .. } if key == first));
    assert!(manager.cancel("parent").unwrap().is_empty());
    manager
        .respond_elicitation("parent", &second, "decline", None)
        .expect("the background form is still open");
    let replies = replies_logged(&log, 2);
    assert_eq!(replies.len(), 2);
    assert!(replies
        .iter()
        .any(|r| r["id"] == "elic-1" && r["result"]["action"] == "cancel"));
    assert!(replies
        .iter()
        .any(|r| r["id"] == "elic-2" && r["result"]["action"] == "decline"));
    manager.stop("parent");
}

#[test]
fn v2_background_requests_can_only_be_answered_once_for_the_exact_id() {
    let (manager, rx) = manager();
    let mut launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    launch.protocol = AcpVersion::V2;
    manager.start("parent", &cwd(), &launch, json!([])).unwrap();
    manager
        .prompt("parent", "background-requests", &[])
        .unwrap();
    wait_for(&rx, |e| matches!(e, AcpEvent::PermissionCancelled { .. }));
    let answer = |id: Value| manager.respond_permission("parent", &id, Some("allow"), None);
    assert!(answer(json!(7)).is_err(), "already cancelled by the agent");
    assert!(answer(json!("unknown")).is_err(), "no matching request");
    answer(json!("7")).expect("the string id is still pending");
    assert!(answer(json!("7")).is_err(), "already answered");
    manager.stop("parent");
}

#[test]
fn a_v2_agent_cancel_request_answers_and_dismisses_its_permission_request() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    manager
        .start("s-v2-cancel-req", &cwd(), &launch, json!([]))
        .expect("start");
    manager
        .prompt("s-v2-cancel-req", "cancel-permission", &[])
        .expect("prompt");

    let request = wait_for(&rx, |event| {
        matches!(event, AcpEvent::PermissionRequest { .. })
    });
    let AcpEvent::PermissionRequest { request_id, .. } = request else {
        unreachable!()
    };
    assert_eq!(request_id, json!("perm-cancel"));
    let cancelled = wait_for(&rx, |event| {
        matches!(event, AcpEvent::PermissionCancelled { .. })
    });
    assert!(matches!(
        cancelled,
        AcpEvent::PermissionCancelled { session_id, request_id }
            if session_id == "s-v2-cancel-req" && request_id == json!("perm-cancel")
    ));
    let ended = wait_for(&rx, |event| matches!(event, AcpEvent::TurnEnded { .. }));
    assert!(matches!(
        ended,
        AcpEvent::TurnEnded { stop_reason: Ok(ref reason), .. } if reason == "end_turn"
    ));
    manager.stop("s-v2-cancel-req");
}

#[test]
fn stopping_a_v2_session_closes_it() {
    let (manager, _rx) = manager();
    let log = method_log("v2-close");
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    manager
        .start("s-v2-close", &cwd(), &launch, json!([]))
        .expect("start");
    manager.stop("s-v2-close");

    assert!(
        methods_in(&log).contains(&"session/close".to_string()),
        "{:?}",
        methods_in(&log)
    );
}

#[test]
fn a_v2_session_can_be_titled_and_deleted_while_active() {
    let (manager, _rx) = manager();
    let log = method_log("v2-lifecycle");
    let title_log = std::env::temp_dir().join(format!("zorvo-title-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&title_log);
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    let launch = with_env(launch, "FAKE_ACP_TITLE_LOG", title_log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    manager
        .start("s-v2-life", &cwd(), &launch, json!([]))
        .expect("start");
    manager
        .set_session_title("s-v2-life", &cwd(), "ignored", "New title", || {
            panic!("active session needs no launch")
        })
        .expect("set title");
    manager
        .delete_session("s-v2-life", &cwd(), "ignored", || {
            panic!("active session needs no launch")
        })
        .expect("delete");

    let title: Value = serde_json::from_str(
        std::fs::read_to_string(&title_log)
            .unwrap()
            .lines()
            .next()
            .expect("title params"),
    )
    .unwrap();
    assert_eq!(title["sessionId"], "fake-1");
    assert_eq!(title["title"], "New title");
    let methods = methods_in(&log);
    assert!(
        methods.contains(&"session/set_title".to_string()),
        "{methods:?}"
    );
    assert!(
        methods.contains(&"session/delete".to_string()),
        "{methods:?}"
    );
    manager.stop("s-v2-life");
}

#[test]
fn a_v1_session_can_be_titled_and_deleted_while_active() {
    let (manager, _rx) = manager();
    let log = method_log("v1-lifecycle");
    let launch = with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    manager
        .start("s-v1-life", &cwd(), &launch, json!([]))
        .expect("start");

    manager
        .set_session_title("s-v1-life", &cwd(), "ignored", "V1 title", || {
            panic!("active session needs no launch")
        })
        .expect("set title");
    manager
        .delete_session("s-v1-life", &cwd(), "ignored", || {
            panic!("active session needs no launch")
        })
        .expect("delete");

    let methods = methods_in(&log);
    assert!(
        methods.contains(&"session/set_title".to_string()),
        "{methods:?}"
    );
    assert!(
        methods.contains(&"session/delete".to_string()),
        "{methods:?}"
    );
    manager.stop("s-v1-life");
}

#[test]
fn an_ended_session_can_still_be_deleted_in_the_agent() {
    let (manager, _rx) = manager();
    let log = method_log("ended-delete");
    let launch = with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    manager
        .start("s-ended-delete", &cwd(), &launch, json!([]))
        .expect("start");
    manager.stop("s-ended-delete");

    let relaunch = launch.clone();
    manager
        .delete_session("s-ended-delete", &cwd(), "fake-1", || Ok(relaunch))
        .expect("delete after stop");

    let methods = methods_in(&log);
    assert!(
        methods.contains(&"session/delete".to_string()),
        "{methods:?}"
    );
}

#[test]
fn deleting_a_gone_agent_session_counts_as_success() {
    let (manager, _rx) = manager();
    let log = method_log("delete-unknown");
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_DELETE_UNKNOWN", "1");
    let launch = with_env(launch, "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    manager
        .start("s-delete-unknown", &cwd(), &launch, json!([]))
        .expect("start");

    manager
        .delete_session("s-delete-unknown", &cwd(), "fake-1", || Ok(launch.clone()))
        .expect("-32002 is success");
    assert!(methods_in(&log).contains(&"session/delete".to_string()));
    manager.stop("s-delete-unknown");
}

#[test]
fn delete_and_title_are_skipped_when_not_advertised() {
    let (manager, _rx) = manager();
    let log = method_log("no-delete-title");
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_NO_DELETE", "1");
    let launch = with_env(launch, "FAKE_ACP_NO_TITLE", "1");
    let launch = with_env(launch, "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    manager
        .start("s-no-delete-title", &cwd(), &launch, json!([]))
        .expect("start");

    manager
        .delete_session("s-no-delete-title", &cwd(), "fake-1", || Ok(launch.clone()))
        .expect("delete skipped");
    manager
        .set_session_title("s-no-delete-title", &cwd(), "fake-1", "Title", || {
            Ok(launch.clone())
        })
        .expect("title skipped");

    let methods = methods_in(&log);
    assert!(
        !methods.contains(&"session/delete".to_string()),
        "{methods:?}"
    );
    assert!(
        !methods.contains(&"session/set_title".to_string()),
        "{methods:?}"
    );
    manager.stop("s-no-delete-title");
}

#[test]
fn a_session_scoped_request_for_a_gone_session_says_it_ended() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_UNKNOWN_SESSION", "1");
    manager
        .start("s-gone", &cwd(), &launch, json!([]))
        .expect("start");

    assert_eq!(
        manager
            .set_config_option("s-gone", "fast", "true")
            .unwrap_err(),
        SESSION_ENDED
    );
    assert_eq!(
        manager.set_mode("s-gone", "yolo").unwrap_err(),
        SESSION_ENDED
    );

    manager.prompt("s-gone", "hi", &[]).expect("prompt written");
    let ended = wait_for(&rx, |event| matches!(event, AcpEvent::TurnEnded { .. }));
    assert!(matches!(
        ended,
        AcpEvent::TurnEnded { stop_reason: Err(ref error), .. } if error == SESSION_ENDED
    ));
    manager.stop("s-gone");
}

#[test]
fn a_v2_fork_uses_session_fork_when_advertised() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    manager
        .start("s-v2-fork", &cwd(), &launch, json!([]))
        .expect("start");

    let forked = manager
        .fork("s-v2-fork", "s-v2-forked", &cwd(), json!([]))
        .expect("fork");
    assert_eq!(forked.protocol, AcpVersion::V2);
    manager
        .prompt("s-v2-forked", "hi", &[])
        .expect("prompt forked");
    let chunk = wait_for(&rx, |event| agent_text(event).is_some());
    assert!(matches!(&chunk, AcpEvent::Update { session_id, .. } if session_id == "s-v2-forked"));
    manager.stop("s-v2-fork");
    manager.stop("s-v2-forked");
}

#[test]
fn a_v2_fork_is_refused_when_not_advertised() {
    let (manager, _rx) = manager();
    let log = method_log("v2-no-fork");
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_NO_FORK", "1");
    let launch = with_env(launch, "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    manager
        .start("s-v2-no-fork", &cwd(), &launch, json!([]))
        .expect("start");

    let error = manager
        .fork("s-v2-no-fork", "s-v2-fork-no", &cwd(), json!([]))
        .unwrap_err();
    assert!(error.contains("cannot fork"), "{error}");
    assert!(!methods_in(&log).contains(&"session/fork".to_string()));
    manager.stop("s-v2-no-fork");
}

#[test]
fn a_v2_session_reopens_with_resume() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let started = manager
        .start("s-v2-open", &cwd(), &launch, json!([]))
        .expect("start");
    manager.stop("s-v2-open");

    let reopened = manager
        .reopen(
            "s-v2-reopen",
            &cwd(),
            &launch,
            &started.acp_session_id,
            ReopenPurpose::Continue,
            json!([]),
        )
        .expect("reopen");

    assert!(matches!(reopened.reopened_with, Some(ReopenMethod::Resume)));
    manager.stop("s-v2-reopen");
}

#[test]
fn a_v2_import_replays_with_the_v2_protocol_in_events() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    let started = manager
        .start("s-v2-history-open", &cwd(), &launch, json!([]))
        .expect("start");
    manager.stop("s-v2-history-open");

    let reopened = manager
        .reopen(
            "s-v2-history-import",
            &cwd(),
            &launch,
            &started.acp_session_id,
            ReopenPurpose::Import,
            json!([]),
        )
        .expect("import");

    assert_eq!(reopened.protocol, AcpVersion::V2);
    assert!(matches!(reopened.reopened_with, Some(ReopenMethod::Load)));
    let updates: Vec<Value> = rx
        .try_iter()
        .filter_map(|event| match event {
            AcpEvent::Update {
                session_id,
                update,
                protocol,
                ..
            } if session_id == "s-v2-history-import" => {
                assert_eq!(protocol, AcpVersion::V2);
                Some(update)
            }
            _ => None,
        })
        .collect();
    let kinds: Vec<&str> = updates
        .iter()
        .filter_map(|update| update["sessionUpdate"].as_str())
        .collect();
    assert_eq!(
        kinds,
        vec![
            "user_message",
            "agent_message",
            "replay_complete",
            "state_update"
        ]
    );
    manager.stop("s-v2-history-import");
}

#[test]
fn a_v2_launch_reconnects_with_v1_when_the_agent_selects_v1() {
    let (manager, _rx) = manager();
    let caps = std::env::temp_dir().join(format!("zorvo-acp-v1-caps-{}.json", std::process::id()));
    let calls = std::env::temp_dir().join(format!("zorvo-acp-v1-calls-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&caps);
    let _ = std::fs::remove_file(&calls);
    let launch = with_env(fake_agent(), "FAKE_ACP_INIT_LOG", caps.to_str().unwrap());
    let launch = with_env(launch, "FAKE_ACP_CALL_LOG", calls.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;

    manager
        .start("s-v1", &cwd(), &launch, json!([]))
        .expect("start");

    let calls = std::fs::read_to_string(&calls).unwrap();
    assert_eq!(
        calls.lines().filter(|line| *line == "initialize").count(),
        2
    );
    let caps: Value = serde_json::from_str(&std::fs::read_to_string(&caps).unwrap()).unwrap();
    assert_eq!(caps["auth"]["terminal"], true);
    manager.stop("s-v1");
}

#[test]
fn streams_agent_messages_and_ends_the_turn() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "hi", &[]).unwrap();

    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert!(matches!(&chunk, AcpEvent::Update { session_id, .. } if session_id == "s-1"));
    assert_eq!(agent_text(&chunk).as_deref(), Some("echo: hi"));
    let ended = wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    assert!(matches!(ended, AcpEvent::TurnEnded { stop_reason: Ok(ref r), .. } if r == "end_turn"));
    manager.stop("s-1");
}

#[test]
fn round_trips_a_permission_request() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    manager.prompt("s-1", "permission", &[]).unwrap();

    let request = wait_for(&rx, |e| matches!(e, AcpEvent::PermissionRequest { .. }));
    let AcpEvent::PermissionRequest {
        session_id,
        request_id,
        params,
        child_session_id: None,
        protocol: AcpVersion::V1,
    } = request
    else {
        unreachable!()
    };
    assert_eq!(session_id, "s-1");
    assert_eq!(params["toolCall"]["title"], "Run rm -rf build");
    assert_eq!(params["options"].as_array().unwrap().len(), 2);

    manager
        .respond_permission("s-1", &request_id, Some("allow"), None)
        .unwrap();

    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&chunk).as_deref(), Some("allowed:allow"));
    manager.stop("s-1");
}

/// Starts a session on the fake agent, asks the "user-question" prompt and
/// returns the request, with the file the agent records its reply in.
fn ask_questions(
    name: &str,
) -> (
    Arc<AcpManager>,
    Receiver<AcpEvent>,
    Value,
    std::path::PathBuf,
) {
    let (manager, rx) = manager();
    let log = method_log(name);
    let launch = with_env(fake_agent(), "FAKE_ACP_QUESTION_LOG", log.to_str().unwrap());
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    manager.prompt("s-1", "user-question", &[]).unwrap();
    let request = wait_for(&rx, |e| matches!(e, AcpEvent::PermissionRequest { .. }));
    let AcpEvent::PermissionRequest {
        request_id, params, ..
    } = request
    else {
        unreachable!()
    };
    // The questions reach the UI as the agent sent them.
    let meta = &params["toolCall"]["_meta"];
    assert_eq!(meta["qwenInteractionKind"], "user_question");
    assert_eq!(meta["qwenQuestions"].as_array().unwrap().len(), 2);
    (manager, rx, request_id, log)
}

fn last_reply(log: &std::path::Path) -> Value {
    let text = std::fs::read_to_string(log).expect("the agent logs its reply");
    serde_json::from_str(text.lines().last().expect("one reply")).expect("json")
}

fn typed(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

#[test]
fn typed_answers_reach_the_agent_next_to_the_outcome() {
    let (manager, rx, request_id, log) = ask_questions("answers-reach-agent");
    let answers = typed(&[("0", "Blue, Green"), ("1", "Helix")]);

    manager
        .respond_permission("s-1", &request_id, Some("proceed_once"), Some(&answers))
        .unwrap();

    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(
        agent_text(&chunk).as_deref(),
        Some(r#"question:proceed_once:{"0":"Blue, Green","1":"Helix"}"#)
    );
    let reply = last_reply(&log);
    assert_eq!(reply["outcome"]["outcome"], "selected");
    assert_eq!(reply["answers"]["1"], "Helix");
    manager.stop("s-1");
}

#[test]
fn declining_the_questions_sends_no_answers() {
    let (manager, rx, request_id, log) = ask_questions("answers-declined");

    manager
        .respond_permission("s-1", &request_id, Some("cancel"), None)
        .unwrap();

    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&chunk).as_deref(), Some("question:cancel:null"));
    assert!(last_reply(&log).get("answers").is_none());
    manager.stop("s-1");
}

#[test]
fn bad_answers_are_refused_and_the_request_stays_open() {
    let (manager, rx, request_id, _log) = ask_questions("answers-refused");

    let error = manager
        .respond_permission(
            "s-1",
            &request_id,
            Some("proceed_once"),
            Some(&typed(&[("7", "x")])),
        )
        .unwrap_err();
    assert!(error.contains("question number"), "{error}");

    // Nothing was sent, so the agent still waits and a good answer still lands.
    manager
        .respond_permission(
            "s-1",
            &request_id,
            Some("proceed_once"),
            Some(&typed(&[("0", "Blue")])),
        )
        .unwrap();
    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(
        agent_text(&chunk).as_deref(),
        Some(r#"question:proceed_once:{"0":"Blue"}"#)
    );
    manager.stop("s-1");
}

#[test]
fn cancelling_a_turn_ends_it_as_cancelled() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    manager.prompt("s-1", "slow", &[]).unwrap();

    manager.cancel("s-1").unwrap();

    let ended = wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    assert!(
        matches!(ended, AcpEvent::TurnEnded { stop_reason: Ok(ref r), .. } if r == "cancelled")
    );
    manager.stop("s-1");
}

#[test]
fn forks_into_a_new_app_session_on_the_same_agent() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    let forked = manager.fork("s-1", "s-2", &cwd(), json!([])).expect("fork");
    assert_eq!(forked.acp_session_id, "fake-2");

    manager.prompt("s-2", "from the fork", &[]).unwrap();
    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert!(matches!(&chunk, AcpEvent::Update { session_id, .. } if session_id == "s-2"));
    manager.stop("s-1");
    manager.stop("s-2");
}

#[test]
fn a_native_fork_passes_the_sources_mcp_servers() {
    let (manager, _rx) = manager();
    let log = method_log("mcp-fork");
    let mut launch = with_env(fake_agent(), "FAKE_ACP_SERVERS_LOG", log.to_str().unwrap());
    launch.private = true;
    launch.mcp_servers = vec![json!({
        "name": "zorvo-credits",
        "command": "node",
        "args": ["mcp.mjs"],
    })];
    manager
        .start("s-1", &cwd(), &launch, serde_json::json!([]))
        .unwrap();

    manager
        .fork("s-1", "s-2", &cwd(), serde_json::json!([]))
        .expect("fork");

    let servers = mcp_servers_in(&log);
    assert_eq!(servers.len(), 2, "{servers:?}");
    assert_eq!(servers[0], servers[1]);
    assert_eq!(servers[1][0]["name"], "zorvo-credits");
    manager.stop("s-1");
    manager.stop("s-2");
}

#[test]
fn refuses_to_fork_when_the_agent_cannot() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_NO_FORK", "1");
    let log = method_log("no-fork");
    let launch = with_env(launch, "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();

    let error = manager.fork("s-1", "s-2", &cwd(), json!([])).unwrap_err();

    assert!(error.contains("cannot fork"), "unexpected error: {error}");
    assert!(!methods_in(&log).iter().any(|m| m == "session/fork"));
    assert!(manager.prompt("s-2", "hi", &[]).is_err());
    manager.stop("s-1");
}

/// The replies the fake agent got to the requests it sent while `session/new`
/// waited, by request id.
fn early_replies(path: &std::path::Path) -> HashMap<String, Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).expect("a JSON reply"))
        .map(|reply| (reply["id"].as_str().unwrap_or_default().to_string(), reply))
        .collect()
}

#[test]
fn answers_agent_requests_sent_before_the_session_is_registered() {
    let (manager, rx) = manager();
    let log = method_log("early-requests");
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_EARLY_REQUESTS",
        log.to_str().unwrap(),
    );

    let started = manager
        .start("s-1", &cwd(), &launch, json!([]))
        .expect("start");

    assert_eq!(started.acp_session_id, "fake-1");
    let replies = early_replies(&log);
    assert_eq!(replies["early-fs"]["error"]["code"], -32601);
    assert_eq!(
        replies["early-permission"]["result"]["outcome"]["outcome"],
        "cancelled"
    );
    // Nobody was asked: the request belonged to no session the app knows.
    assert!(rx
        .try_iter()
        .all(|e| !matches!(e, AcpEvent::PermissionRequest { .. })));
    manager.stop("s-1");
}

#[test]
fn answers_agent_requests_sent_while_a_session_loads() {
    let (manager, _rx) = manager();
    let log = method_log("early-load-requests");
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_EARLY_REQUESTS",
        log.to_str().unwrap(),
    );

    manager
        .reopen(
            "s-1",
            &cwd(),
            &launch,
            "fake-old",
            ReopenPurpose::Continue,
            json!([]),
        )
        .expect("load");

    let replies = early_replies(&log);
    assert_eq!(replies["early-fs"]["error"]["code"], -32601);
    assert_eq!(
        replies["early-permission"]["result"]["outcome"]["outcome"],
        "cancelled"
    );
    manager.stop("s-1");
}

fn permission_for(rx: &Receiver<AcpEvent>, app_id: &str) -> AcpEvent {
    wait_for(
        rx,
        |e| matches!(e, AcpEvent::PermissionRequest { session_id, .. } if session_id == app_id),
    )
}

#[test]
fn asks_the_user_about_a_permission_sent_right_after_a_session_opens() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_ASK_AFTER_OPEN", "1");

    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    permission_for(&rx, "s-1");
    manager.fork("s-1", "s-2", &cwd(), json!([])).unwrap();
    permission_for(&rx, "s-2");

    manager.stop("s-1");
    manager.stop("s-2");
}

#[test]
fn cancels_a_permission_request_for_a_session_the_app_does_not_know() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "stray-permission", &[]).unwrap();

    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&chunk).as_deref(), Some("stray:cancelled"));
    manager.stop("s-1");
}

#[test]
fn routes_each_agent_process_to_its_own_session_when_their_ids_match() {
    let (manager, rx) = manager();
    // Each start is its own agent process, and both call their session `fake-1`.
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    manager
        .start("s-2", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "permission", &[]).unwrap();
    let AcpEvent::PermissionRequest { request_id, .. } = permission_for(&rx, "s-1") else {
        unreachable!()
    };
    manager
        .respond_permission("s-1", &request_id, Some("allow"), None)
        .unwrap();
    wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));

    manager.stop("s-2");
    manager.prompt("s-1", "hi", &[]).unwrap();
    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert!(matches!(&chunk, AcpEvent::Update { session_id, .. } if session_id == "s-1"));
    assert_eq!(agent_text(&chunk).as_deref(), Some("echo: hi"));
    manager.stop("s-1");
}

#[test]
fn reports_an_agent_that_exits_mid_turn() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "crash", &[]).unwrap();

    let ended = wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    assert!(matches!(
        ended,
        AcpEvent::TurnEnded {
            stop_reason: Err(_),
            ..
        }
    ));
    let exited = wait_for(&rx, |e| matches!(e, AcpEvent::Exited { .. }));
    assert!(matches!(exited, AcpEvent::Exited { ref session_id, .. } if session_id == "s-1"));
}

#[test]
fn sets_the_session_mode() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.set_mode("s-1", "yolo").unwrap();

    let update = wait_for(
        &rx,
        |e| matches!(e, AcpEvent::Update { update, .. } if update["sessionUpdate"] == "current_mode_update"),
    );
    let AcpEvent::Update { update, .. } = update else {
        unreachable!()
    };
    assert_eq!(update["currentModeId"], Value::from("yolo"));
    manager.stop("s-1");
}

#[test]
fn reports_the_models_an_agent_offers_and_sets_the_session_model() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_MODELS", "1");
    let started = manager
        .start("s-1", &cwd(), &launch, json!([]))
        .expect("start");
    assert_eq!(started.models["currentModelId"], "auto");
    assert_eq!(started.models["availableModels"][1]["modelId"], "flash");

    manager.set_model("s-1", "flash").unwrap();

    // The fake agent says the model it now runs, so the test sees what it was sent.
    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&chunk).as_deref(), Some("model:flash"));
    manager.stop("s-1");
}

#[test]
fn a_model_the_agent_refuses_is_an_error() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_MODELS", "1");
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();

    let error = manager.set_model("s-1", "nope").unwrap_err();

    assert!(error.contains("Unknown model"), "{error}");
    manager.stop("s-1");
}

#[test]
fn reads_what_fills_the_window_from_an_agent_that_reports_it() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_CONTEXT_USAGE", "1");
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();

    let breakdown = manager.context_usage("s-1").expect("breakdown");

    assert_eq!(breakdown.window_size, 1_000_000);
    let skills = breakdown
        .categories
        .iter()
        .find(|c| c.key == "skills")
        .unwrap();
    assert_eq!(skills.tokens, 42_331);
    manager.stop("s-1");
}

#[test]
fn an_agent_without_the_breakdown_is_an_error() {
    let (manager, _rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    assert!(manager.context_usage("s-1").is_err());
    assert!(manager.context_usage("nope").is_err());
    manager.stop("s-1");
}

#[test]
fn reads_the_background_agents_an_agent_reports_and_follows_the_file() {
    let dir = std::env::temp_dir().join(format!("zorvo-tasks-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("tasks.json");
    let recorded: serde_json::Value =
        serde_json::from_str(include_str!("../fixtures/qwen-session-tasks.json")).unwrap();
    std::fs::write(&file, recorded["answer"].to_string()).unwrap();
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_TASKS", file.to_str().unwrap());
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();

    let tasks = manager.agent_tasks("s-1").expect("tasks");
    assert_eq!(tasks.tasks.len(), 3);
    assert_eq!(tasks.tasks[0].status, "working");

    // The fake agent reads the file at each call.
    std::fs::write(&file, recorded["empty"].to_string()).unwrap();
    assert!(manager.agent_tasks("s-1").expect("tasks").tasks.is_empty());

    manager.stop("s-1");
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn an_agent_without_the_task_list_is_an_error() {
    let (manager, _rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    assert!(manager.agent_tasks("s-1").is_err());
    assert!(manager.agent_tasks("nope").is_err());
    manager.stop("s-1");
}

#[test]
fn probe_reports_the_models_an_agent_offers() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_MODELS", "1");

    let probed = manager.probe(&cwd(), &launch, true).expect("probe");

    assert_eq!(probed.models["currentModelId"], "auto");
    let plain = manager.probe(&cwd(), &fake_agent(), true).expect("probe");
    assert!(plain.models.is_null());
}

#[test]
fn rejects_bad_starts_and_unknown_sessions() {
    let (manager, _rx) = manager();

    assert!(manager
        .start("s-1", "relative/dir", &fake_agent(), json!([]))
        .is_err());
    let missing = AcpLaunch {
        program: "/nonexistent/agent".into(),
        args: vec![],
        env: vec![],
        private: false,
        mcp_servers: Vec::new(),
        workflows: None,
        protocol: AcpVersion::V1,
        protocol_cache_key: None,
    };
    assert!(manager.start("s-2", &cwd(), &missing, json!([])).is_err());
    assert!(manager.prompt("nope", "hi", &[]).is_err());
}

#[test]
fn stopping_a_session_forgets_it() {
    let (manager, _rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.stop("s-1");

    let err = manager.prompt("s-1", "hi", &[]).unwrap_err();
    assert!(err.contains("not found"), "unexpected error: {err}");
}

#[test]
fn stopping_a_session_ends_what_its_agent_started_even_when_it_ignores_term() {
    // Qwen Code's launcher runs the real Qwen as a child: killing only the
    // launcher left a stuck Qwen, and whatever it had started, running for good.
    let pid_file = std::env::temp_dir().join(format!("zorvo-acp-child-{}.pid", std::process::id()));
    let _ = std::fs::remove_file(&pid_file);
    let (manager, _rx) = manager();
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_CHILD_PID_FILE",
        pid_file.to_str().unwrap(),
    );
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    let child: u32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(is_alive(child));

    manager.stop("s-1");

    let ended = eventually(Duration::from_secs(30), || !is_alive(child));
    let _ = std::fs::remove_file(&pid_file);
    if !ended {
        let _ = std::process::Command::new("/bin/kill")
            .args(["-KILL", &child.to_string()])
            .status();
    }
    assert!(ended, "the agent's child {child} outlived the stop");
}

#[test]
fn ending_an_agent_ends_its_process_and_every_session_on_it() {
    // A native fork shares its source's process, so stopping one session leaves
    // the process up; End agent is for a process that has to go.
    let pid_file = std::env::temp_dir().join(format!("zorvo-acp-end-{}.pid", std::process::id()));
    let _ = std::fs::remove_file(&pid_file);
    let (manager, rx) = manager();
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_CHILD_PID_FILE",
        pid_file.to_str().unwrap(),
    );
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    manager.fork("s-1", "s-2", &cwd(), json!([])).unwrap();
    let child: u32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();

    manager.end_agent("s-2").unwrap();

    let mut exited = std::collections::BTreeSet::new();
    while exited.len() < 2 {
        if let AcpEvent::Exited { session_id, .. } =
            wait_for(&rx, |e| matches!(e, AcpEvent::Exited { .. }))
        {
            exited.insert(session_id);
        }
    }
    assert_eq!(exited, ["s-1", "s-2"].map(String::from).into());
    let ended = eventually(Duration::from_secs(30), || !is_alive(child));
    let _ = std::fs::remove_file(&pid_file);
    assert!(ended, "the agent's child {child} outlived End agent");
    assert!(manager.prompt("s-1", "hi", &[]).is_err());
}

#[test]
fn ending_the_agent_of_an_unknown_session_is_refused() {
    let (manager, _rx) = manager();
    assert!(manager.end_agent("nope").is_err());
}

#[test]
fn loads_an_earlier_session_without_replaying_its_history_to_the_app() {
    let (manager, rx) = manager();

    let loaded = manager
        .reopen(
            "s-resumed",
            &cwd(),
            &fake_agent(),
            "fake-earlier",
            ReopenPurpose::Continue,
            json!([]),
        )
        .expect("load");

    assert_eq!(loaded.acp_session_id, "fake-earlier");
    assert_eq!(loaded.modes["currentModeId"], "default");
    // The agent replays the old conversation while loading; the app already has it.
    manager.prompt("s-resumed", "hi again", &[]).unwrap();
    let first_text = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&first_text).as_deref(), Some("echo: hi again"));
    assert!(
        matches!(first_text, AcpEvent::Update { ref session_id, .. } if session_id == "s-resumed")
    );
    manager.stop("s-resumed");
}

#[test]
fn refuses_to_load_when_the_agent_cannot_resume_sessions() {
    let (manager, _rx) = manager();
    let mut launch = fake_agent();
    launch
        .env
        .push(("FAKE_ACP_NO_LOAD".to_string(), "1".to_string()));

    let error = manager
        .reopen(
            "s-x",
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
fn reports_that_the_agent_needs_a_sign_in_with_its_methods() {
    let (manager, _rx) = manager();
    let mut launch = fake_agent();
    launch
        .env
        .push(("FAKE_ACP_AUTH_REQUIRED".to_string(), "1".to_string()));

    let error = manager
        .start("s-1", &cwd(), &launch, json!([]))
        .unwrap_err();

    let methods = error
        .strip_prefix(zorvo_lib::acp::manager::AUTH_REQUIRED_PREFIX)
        .expect("an auth-required error");
    let methods: Value = serde_json::from_str(methods).expect("auth methods as JSON");
    assert_eq!(methods[0]["id"], "browser");
}

#[test]
fn signs_in_with_one_of_the_agent_methods() {
    let (manager, _rx) = manager();

    manager
        .authenticate(&cwd(), &fake_agent(), "browser")
        .expect("authenticate");
    let error = manager
        .authenticate(&cwd(), &fake_agent(), "nope")
        .unwrap_err();

    assert!(error.contains("nope"), "unexpected error: {error}");
}

#[test]
fn refuses_a_prompt_whose_attachment_is_missing_before_sending_it() {
    let (manager, _rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    let error = manager
        .prompt("s-1", "look", &["/definitely/not/here.png".to_string()])
        .unwrap_err();

    assert!(error.contains("Cannot attach"), "unexpected error: {error}");
    manager.stop("s-1");
}

#[test]
fn keeps_the_sign_in_methods_parseable_when_the_agent_logs_to_stderr() {
    let (manager, _rx) = manager();
    let mut launch = fake_agent();
    launch
        .env
        .push(("FAKE_ACP_AUTH_REQUIRED".to_string(), "1".to_string()));
    launch
        .env
        .push(("FAKE_ACP_STDERR".to_string(), "1".to_string()));

    let error = manager
        .start("s-1", &cwd(), &launch, json!([]))
        .unwrap_err();

    let methods = error
        .strip_prefix(zorvo_lib::acp::manager::AUTH_REQUIRED_PREFIX)
        .expect("an auth-required error");
    serde_json::from_str::<Value>(methods).expect("auth methods stay valid JSON");
}

#[test]
fn reports_a_generic_server_error_as_is_rather_than_as_a_sign_in() {
    let (manager, _rx) = manager();
    let mut launch = fake_agent();
    launch
        .env
        .push(("FAKE_ACP_SERVER_ERROR".to_string(), "1".to_string()));
    launch
        .env
        .push(("FAKE_ACP_NO_AUTH_METHODS".to_string(), "1".to_string()));

    let error = manager
        .start("s-1", &cwd(), &launch, json!([]))
        .unwrap_err();

    assert!(!error.starts_with(zorvo_lib::acp::manager::AUTH_REQUIRED_PREFIX));
    assert!(error.contains("disk full"), "unexpected error: {error}");
}

/// ACP's `-32000` means "authentication required" and does not fix the message, so an
/// agent that offers ways to sign in and refuses to open a session with it is asking
/// for one, however it words that.
#[test]
fn treats_a_32000_refusal_to_open_a_session_as_a_sign_in_when_the_agent_offers_methods() {
    let (manager, _rx) = manager();
    let mut launch = fake_agent();
    launch
        .env
        .push(("FAKE_ACP_SERVER_ERROR".to_string(), "1".to_string()));

    let error = manager
        .start("s-1", &cwd(), &launch, json!([]))
        .unwrap_err();

    assert!(
        error.starts_with(zorvo_lib::acp::manager::AUTH_REQUIRED_PREFIX),
        "unexpected error: {error}"
    );
}

#[test]
fn recognizes_a_sign_in_request_however_the_agent_phrases_it() {
    for message in [
        "Not logged in. Run `codex login`",
        "You must be signed in",
        "log-in required",
        "Gemini API key is missing or not configured.",
        "No credentials found",
    ] {
        let (manager, _rx) = manager();
        let mut launch = fake_agent();
        launch
            .env
            .push(("FAKE_ACP_AUTH_REQUIRED".to_string(), "1".to_string()));
        launch
            .env
            .push(("FAKE_ACP_AUTH_MESSAGE".to_string(), message.to_string()));

        let error = manager
            .start("s-1", &cwd(), &launch, json!([]))
            .unwrap_err();

        assert!(
            error.starts_with(zorvo_lib::acp::manager::AUTH_REQUIRED_PREFIX),
            "{message:?} gave {error}"
        );
    }
}

/// The orphan sweep takes the sessions a previous UI left off the routes
/// while it lists them, and ends their agents later on a thread of its own.
/// App session ids are saved, so the new UI can reopen one under the same id
/// before that: ending the detached orphan must not end the reopened session.
#[test]
fn ending_a_detached_session_spares_one_reopened_under_its_id() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    let orphan = manager.detach("s-1");
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    orphan.end();

    manager.prompt("s-1", "hi", &[]).unwrap();
    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&chunk).as_deref(), Some("echo: hi"));
    manager.stop("s-1");
}

#[test]
fn stop_all_ends_every_session_a_previous_ui_left_running() {
    let (manager, _rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    manager
        .start("s-2", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    assert_eq!(manager.stop_all(), 2);

    assert!(manager.prompt("s-1", "hi", &[]).is_err());
    assert!(manager.prompt("s-2", "hi", &[]).is_err());
}

#[test]
fn reports_an_agent_error_without_its_stderr_noise() {
    let (manager, _rx) = manager();
    let mut launch = fake_agent();
    launch
        .env
        .push(("FAKE_ACP_SERVER_ERROR".to_string(), "1".to_string()));
    launch
        .env
        .push(("FAKE_ACP_NO_AUTH_METHODS".to_string(), "1".to_string()));
    launch
        .env
        .push(("FAKE_ACP_STDERR".to_string(), "1".to_string()));

    let error = manager
        .start("s-1", &cwd(), &launch, json!([]))
        .unwrap_err();

    assert!(error.contains("disk full"), "unexpected error: {error}");
    assert!(!error.contains("warming up"), "stderr leaked into: {error}");
}

fn with_env(mut launch: AcpLaunch, key: &str, value: &str) -> AcpLaunch {
    launch.env.push((key.to_string(), value.to_string()));
    launch
}

fn auth_methods_in(error: &str) -> Value {
    let methods = error
        .strip_prefix(zorvo_lib::acp::manager::AUTH_REQUIRED_PREFIX)
        .unwrap_or_else(|| panic!("expected an auth-required error, got {error}"));
    serde_json::from_str(methods).expect("auth methods as JSON")
}

#[test]
fn offers_terminal_sign_in_because_zorvo_advertises_it() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_REQUIRED", "1");

    let err = manager
        .start("s-1", &cwd(), &launch, json!([]))
        .unwrap_err();

    let methods = auth_methods_in(&err);
    let terminal = methods
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "terminal-login")
        .expect("terminal method listed");
    assert_eq!(terminal["type"], "terminal");
    assert_eq!(terminal["args"][0], "--login");
}

#[test]
fn reports_a_sign_in_when_the_agent_refuses_a_prompt_for_it() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "needs-login", &[]).unwrap();

    let ended = wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    let AcpEvent::TurnEnded {
        stop_reason: Err(error),
        ..
    } = ended
    else {
        panic!("expected a failed turn, got {ended:?}");
    };
    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
    manager.stop("s-1");
}

/// The error a started session's prompt ends its turn with, for an agent run as `launch`.
fn prompt_failure(launch: &AcpLaunch) -> String {
    let (manager, rx) = manager();
    manager.start("s-1", &cwd(), launch, json!([])).unwrap();

    manager.prompt("s-1", "hi", &[]).unwrap();

    let ended = wait_for(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    manager.stop("s-1");
    let AcpEvent::TurnEnded {
        stop_reason: Err(error),
        ..
    } = ended
    else {
        panic!("expected a failed turn, got {ended:?}");
    };
    error
}

/// GLM Agent opens sessions without a key and fails the first prompt with `-32603` and the
/// reason in `data.details`: that is a request to sign in, not a failed turn.
#[test]
fn reports_a_sign_in_when_a_prompt_fails_internally_for_want_of_an_api_key() {
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_PROMPT_ERROR_DETAILS",
        "No API key found. Set the Z_AI_API_KEY environment variable.",
    );

    let error = prompt_failure(&launch);

    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
}

#[test]
fn keeps_an_internal_prompt_failure_without_a_sign_in_word_a_plain_failure() {
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_PROMPT_ERROR_DETAILS",
        "Cannot read properties of undefined",
    );

    let error = prompt_failure(&launch);

    assert!(!error.starts_with(zorvo_lib::acp::manager::AUTH_REQUIRED_PREFIX));
}

#[test]
fn keeps_an_internal_prompt_failure_from_an_agent_with_no_methods_a_plain_failure() {
    let launch = with_env(
        with_env(fake_agent(), "FAKE_ACP_NO_AUTH_METHODS", "1"),
        "FAKE_ACP_PROMPT_ERROR_DETAILS",
        "No API key found",
    );

    let error = prompt_failure(&launch);

    assert!(!error.starts_with(zorvo_lib::acp::manager::AUTH_REQUIRED_PREFIX));
}

#[test]
fn probes_an_agent_for_its_options_and_commands_without_keeping_a_session() {
    let (manager, _rx) = manager();

    let probed = manager.probe(&cwd(), &fake_agent(), true).expect("probe");

    assert_eq!(probed.modes["currentModeId"], "default");
    assert_eq!(probed.config_options[0]["id"], "model");
    assert_eq!(probed.commands[0]["name"], "review");
    assert!(
        manager.root_pids().is_empty(),
        "the probe must not leave an agent running"
    );
}

#[test]
fn probe_reports_session_listing_when_it_opens_a_session() {
    let (manager, _rx) = manager();

    let listing = with_env(fake_agent(), "FAKE_ACP_LIST", "1");
    let probed = manager.probe(&cwd(), &listing, true).expect("probe");
    assert!(probed.can_list_sessions);

    let plain = manager.probe(&cwd(), &fake_agent(), true).expect("probe");
    assert!(!plain.can_list_sessions);
}

#[test]
fn probe_reports_session_listing_when_it_only_checks_the_sign_in() {
    let (manager, _rx) = manager();
    let launch = with_env(
        with_env(fake_agent(), "FAKE_ACP_LIST", "1"),
        "FAKE_ACP_AUTH_STATUS",
        "claude",
    );

    let probed = manager.probe(&cwd(), &launch, false).expect("probe");

    assert!(probed.can_list_sessions);
}

#[test]
fn probing_reports_a_sign_in_when_the_agent_will_not_open_a_session() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_REQUIRED", "1");

    let error = manager.probe(&cwd(), &launch, true).unwrap_err();

    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
}

#[test]
fn probing_reports_a_sign_in_when_the_agent_says_nobody_is_signed_in() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_STATUS", "none");

    let error = manager.probe(&cwd(), &launch, true).unwrap_err();

    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
}

#[test]
fn probing_succeeds_when_the_agent_says_someone_is_signed_in() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_STATUS", "account");

    let probed = manager.probe(&cwd(), &launch, true).expect("probe");

    assert_eq!(probed.commands[0]["name"], "review");
}

/// A fresh file the fake agent records the methods it was called with in.
fn method_log(name: &str) -> std::path::PathBuf {
    let path =
        std::env::temp_dir().join(format!("zorvo-probe-{}-{}.log", name, std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

/// Waits up to two seconds for the agent to be called with `method`: the
/// probe deletes its session in the background.
fn eventually_called(path: &std::path::Path, method: &str) -> bool {
    let until = std::time::Instant::now() + Duration::from_secs(2);
    while std::time::Instant::now() < until {
        if methods_in(path).iter().any(|m| m == method) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

fn methods_in(path: &std::path::Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .collect()
}

/// The `mcpServers` each session/new, load, resume or fork carried, in order.
fn mcp_servers_in(path: &std::path::Path) -> Vec<Vec<Value>> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|line| line.split_once(' '))
        .filter_map(|(_, servers)| serde_json::from_str(servers).ok())
        .collect()
}

#[test]
fn probing_deletes_the_session_it_opened() {
    let (manager, _rx) = manager();
    let log = method_log("delete");
    let launch = with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());

    manager.probe(&cwd(), &launch, true).expect("probe");

    assert!(methods_in(&log).contains(&"session/new".to_string()));
    assert!(
        eventually_called(&log, "session/delete"),
        "{:?}",
        methods_in(&log)
    );
}

#[test]
fn probing_a_known_agent_that_reports_its_sign_in_opens_no_session() {
    let (manager, _rx) = manager();
    let log = method_log("light");
    let launch = with_env(
        with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap()),
        "FAKE_ACP_AUTH_STATUS",
        "account",
    );

    let probed = manager.probe(&cwd(), &launch, false).expect("probe");

    assert_eq!(methods_in(&log), vec!["initialize".to_string()]);
    assert!(probed.modes.is_null());
    assert!(probed.sign_in_checked);
}

#[test]
fn probing_a_known_agent_that_cannot_report_its_sign_in_opens_a_session_to_check() {
    let (manager, _rx) = manager();
    let log = method_log("check");
    let launch = with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());

    let probed = manager.probe(&cwd(), &launch, false).expect("probe");

    assert!(methods_in(&log).contains(&"session/new".to_string()));
    assert!(probed.sign_in_checked);
}

#[test]
fn probing_a_known_agent_reports_a_sign_in_when_it_refuses_the_session() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_REQUIRED", "1");

    let error = manager.probe(&cwd(), &launch, false).unwrap_err();

    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
}

#[test]
fn probing_returns_without_waiting_for_the_agent_to_delete_its_session() {
    let (manager, _rx) = manager();
    let log = method_log("slow-delete");
    let launch = with_env(
        with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap()),
        "FAKE_ACP_SLOW_DELETE",
        "1",
    );
    let started = std::time::Instant::now();

    manager.probe(&cwd(), &launch, true).expect("probe");

    assert!(
        started.elapsed() < Duration::from_millis(2500),
        "took {:?}",
        started.elapsed()
    );
    assert!(
        eventually_called(&log, "session/delete"),
        "{:?}",
        methods_in(&log)
    );
}

#[test]
fn probing_without_a_session_still_reports_that_nobody_is_signed_in() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_STATUS", "none");

    let error = manager.probe(&cwd(), &launch, false).unwrap_err();

    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
}

#[test]
fn probing_does_not_wait_long_for_commands_an_agent_never_sends() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_NO_COMMANDS", "1");
    let started = std::time::Instant::now();

    let probed = manager.probe(&cwd(), &launch, true).expect("probe");

    assert!(
        started.elapsed() < Duration::from_secs(4),
        "took {:?}",
        started.elapsed()
    );
    assert_eq!(probed.commands, Value::Array(vec![]));
    assert_eq!(probed.config_options[0]["id"], "model");
}

/// GLM Agent opens a session without a key, so opening one shows nothing. When it names the
/// variable its key lives in and that variable is not set, the probe must not call it ready.
#[test]
fn an_opened_session_is_not_a_sign_in_while_the_key_variable_the_agent_names_is_missing() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_ENV_VAR_METHOD", "FAKE_GLM_KEY");

    let probed = manager.probe(&cwd(), &launch, true).expect("probe");

    assert_eq!(probed.config_options[0]["id"], "model");
    assert!(!probed.sign_in_checked);
    assert_eq!(probed.missing_env, vec!["FAKE_GLM_KEY"]);
}

#[test]
fn an_opened_session_is_a_sign_in_once_the_key_variable_is_set() {
    let (manager, _rx) = manager();
    let launch = with_env(
        with_env(fake_agent(), "FAKE_ACP_ENV_VAR_METHOD", "FAKE_GLM_KEY"),
        "FAKE_GLM_KEY",
        "set",
    );

    let probed = manager.probe(&cwd(), &launch, true).expect("probe");

    assert!(probed.sign_in_checked);
    assert!(probed.missing_env.is_empty());
}

#[test]
fn a_missing_key_variable_does_not_change_an_agent_that_reports_who_is_signed_in() {
    let (manager, _rx) = manager();
    let launch = with_env(
        with_env(fake_agent(), "FAKE_ACP_ENV_VAR_METHOD", "FAKE_GLM_KEY"),
        "FAKE_ACP_AUTH_STATUS",
        "account",
    );

    let probed = manager.probe(&cwd(), &launch, true).expect("probe");

    assert!(probed.sign_in_checked);
    assert!(probed.missing_env.is_empty());
}

#[test]
fn an_agent_with_no_env_var_method_is_checked_as_before() {
    let (manager, _rx) = manager();

    let probed = manager.probe(&cwd(), &fake_agent(), true).expect("probe");

    assert!(probed.sign_in_checked);
    assert!(probed.missing_env.is_empty());
}

#[test]
fn an_opened_session_does_not_show_a_sign_in_for_an_agent_that_says_nothing_about_it() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_STATUS", "silent");

    let probed = manager.probe(&cwd(), &launch, true).expect("probe");

    assert_eq!(probed.config_options[0]["id"], "model");
    assert!(!probed.sign_in_checked);
}

#[test]
fn a_signed_out_probe_returns_without_waiting_for_the_agent_to_delete_its_session() {
    let (manager, _rx) = manager();
    let log = method_log("signed-out-slow-delete");
    let launch = with_env(
        with_env(
            with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap()),
            "FAKE_ACP_SLOW_DELETE",
            "1",
        ),
        "FAKE_ACP_AUTH_STATUS",
        "none",
    );
    let started = std::time::Instant::now();

    let error = manager.probe(&cwd(), &launch, true).unwrap_err();

    assert!(
        started.elapsed() < Duration::from_millis(2500),
        "took {:?}",
        started.elapsed()
    );
    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
    assert!(
        eventually_called(&log, "session/delete"),
        "{:?}",
        methods_in(&log)
    );
}

/// A data dir unique to one test, removed when dropped.
struct AgentDir(std::path::PathBuf);

impl Drop for AgentDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The fake agent copied under a fresh dir, started by a script there, as a
/// binary agent Zorvo installed is.
fn agent_copied_under(tag: &str) -> (AgentDir, AcpLaunch) {
    use std::os::unix::fs::PermissionsExt;

    let dir = std::env::temp_dir().join(format!("zorvo-acp-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::copy(
        format!(
            "{}/tests/fixtures/fake_acp_agent.mjs",
            env!("CARGO_MANIFEST_DIR")
        ),
        dir.join("agent.mjs"),
    )
    .unwrap();
    let script = dir.join("agent");
    std::fs::write(
        &script,
        "#!/bin/sh\nexec node \"$(dirname \"$0\")/agent.mjs\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let launch = AcpLaunch {
        program: script.to_string_lossy().to_string(),
        args: vec![],
        env: vec![],
        private: false,
        mcp_servers: Vec::new(),
        workflows: None,
        protocol: AcpVersion::V1,
        protocol_cache_key: None,
    };
    (AgentDir(dir), launch)
}

#[test]
fn is_running_under_sees_a_session_started_from_that_dir() {
    let (manager, _rx) = manager();
    let (dir, launch) = agent_copied_under("running-under");
    let sibling = std::path::PathBuf::from(format!("{}-2", dir.0.display()));
    assert!(!manager.is_running_under(&dir.0));

    manager
        .start("s-1", &cwd(), &launch, json!([]))
        .expect("start");

    assert!(manager.is_running_under(&dir.0));
    assert!(
        !manager.is_running_under(&sibling),
        "a dir whose name only starts the same is another dir"
    );
    manager
        .start("s-2", &cwd(), &fake_agent(), json!([]))
        .expect("start");
    manager.stop("s-1");
    assert!(
        !manager.is_running_under(&dir.0),
        "no session of that agent is left"
    );
    manager.stop("s-2");
}

#[test]
fn is_running_under_sees_a_session_whose_path_reaches_into_that_dir() {
    let (manager, _rx) = manager();
    // A dir the agent only reaches through PATH, as a prerequisite or Zorvo's uv is.
    let dir =
        AgentDir(std::env::temp_dir().join(format!("zorvo-acp-path-under-{}", std::process::id())));
    let bin = dir.0.join("pi").join("1.0.0").join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let sibling = std::path::PathBuf::from(format!("{}-2", dir.0.display()));
    let user_path = std::env::var("PATH").unwrap_or_default();
    let launch = AcpLaunch {
        env: vec![("PATH".to_string(), format!("{}:{user_path}", bin.display()))],
        ..fake_agent()
    };

    manager
        .start("s-1", &cwd(), &launch, json!([]))
        .expect("start");

    assert!(manager.is_running_under(&dir.0));
    assert!(
        !manager.is_running_under(&sibling),
        "a dir whose name only starts the same is another dir"
    );
    manager.stop("s-1");
    assert!(!manager.is_running_under(&dir.0));
}

#[test]
fn builds_the_login_from_the_agent_launch_and_its_terminal_method() {
    let (manager, _rx) = manager();

    let login = manager
        .terminal_login(&cwd(), &fake_agent(), "terminal-login")
        .expect("terminal login");

    assert_eq!(login.program, "node");
    assert_eq!(login.args.len(), 2);
    assert!(login.args[0].ends_with("fake_acp_agent.mjs"));
    assert_eq!(login.args[1], "--login");
    assert!(login
        .env
        .contains(&("FAKE_LOGIN_GREETING".to_string(), "hello".to_string())));
}

#[test]
fn asks_for_a_sign_in_again_when_the_method_is_gone() {
    let (manager, _rx) = manager();

    let error = manager
        .terminal_login(&cwd(), &fake_agent(), "browser")
        .unwrap_err();

    assert!(error.starts_with("ACP_AUTH_REQUIRED:"), "{error}");
    assert!(error.contains("terminal-login"), "{error}");
}

#[test]
fn refuses_a_terminal_method_that_sets_path() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_BAD_TERMINAL_ENV", "1");

    let error = manager
        .terminal_login(&cwd(), &launch, "terminal-login")
        .unwrap_err();

    assert_eq!(error, "Zorvo does not run this sign-in: it sets PATH");
}

#[test]
fn never_sends_authenticate_for_a_terminal_method() {
    let (manager, _rx) = manager();
    let log = method_log("terminal-authenticate");
    let launch = with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());

    let error = manager
        .authenticate(&cwd(), &launch, "terminal-login")
        .unwrap_err();

    assert!(error.contains("runs in a terminal"), "{error}");
    let methods = methods_in(&log);
    assert!(methods.contains(&"initialize".to_string()), "{methods:?}");
    assert!(
        !methods.contains(&"authenticate".to_string()),
        "{methods:?}"
    );
}

/// Runs the fake agent's terminal login in a PTY; returns its output and exit code.
fn run_login_in_pty(terminal_id: &str, launch: AcpLaunch) -> (String, u32) {
    use zorvo_lib::pty_session::{PtyEvent, PtySessionManager};

    let (tx, rx) = mpsc::channel();
    let pty = PtySessionManager::new(Box::new(move |event| {
        let _ = tx.send(event);
    }));
    let (acp, _rx) = manager();
    let login = acp
        .terminal_login(&cwd(), &launch, "terminal-login")
        .expect("terminal login");
    pty.start_session(terminal_id, &cwd(), &login.program, &login.args, &login.env)
        .expect("start login");

    let mut output = String::new();
    loop {
        match rx.recv_timeout(WAIT).expect("timed out waiting for login") {
            PtyEvent::Output { data, .. } => output.push_str(&data),
            PtyEvent::Exit { exit_code, .. } => return (output, exit_code),
        }
    }
}

#[test]
fn runs_the_terminal_login_in_a_pty_and_reports_its_exit() {
    let (output, code) = run_login_in_pty("signin-test-1", fake_agent());
    assert!(output.contains("signed in: hello"), "{output:?}");
    assert_eq!(code, 0);

    let failing = with_env(fake_agent(), "FAKE_LOGIN_EXIT", "1");
    let (_, code) = run_login_in_pty("signin-test-2", failing);
    assert_eq!(code, 1);
}

#[test]
fn cancelling_a_sign_in_ends_the_agent_it_is_reading_the_method_from() {
    let (manager, _rx) = manager();
    let attempts = Arc::new(SignInAttempts::default());
    attempts.begin("signin-cancel-1").expect("begin");
    let launch = with_env(fake_agent(), "FAKE_ACP_SLOW_INIT", "1");
    let started = std::time::Instant::now();

    let login = {
        let attempts = Arc::clone(&attempts);
        let manager = Arc::clone(&manager);
        std::thread::spawn(move || {
            manager.terminal_login_with(&cwd(), &launch, "terminal-login", |connection| {
                attempts.track("signin-cancel-1", connection)
            })
        })
    };
    std::thread::sleep(Duration::from_millis(500));
    attempts.cancel("signin-cancel-1");

    assert!(login.join().expect("join").is_err());
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "the agent was not ended"
    );
    assert!(attempts.is_cancelled("signin-cancel-1"));
}

#[test]
fn lists_the_folder_of_every_open_session_until_it_stops() {
    let (manager, _rx) = manager();
    let other = std::env::temp_dir().canonicalize().unwrap();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    manager
        .fork("s-1", "s-2", &other.to_string_lossy(), json!([]))
        .expect("fork");

    let mut folders = manager.session_folders();
    folders.sort();
    let mut expected = vec![std::path::PathBuf::from(cwd()), other.clone()];
    expected.sort();
    assert_eq!(folders, expected);

    manager.stop("s-1");
    manager.stop("s-2");
    assert!(manager.session_folders().is_empty());
}

#[test]
fn resuming_a_v2_session_clears_its_parent_cancel_capabilities() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    let started = manager
        .start_with_pool("s-v2-resume-can", &cwd(), &launch, json!([]), Some(0))
        .expect("start");
    manager
        .prompt("s-v2-resume-can", "background", &[])
        .expect("prompt");
    let _ = wait_for(&rx, |event| matches!(event, AcpEvent::TurnEnded { .. }));

    manager
        .reopen_with_pool(
            "s-v2-resume-can",
            &cwd(),
            &launch,
            &started.acp_session_id,
            ReopenPurpose::Continue,
            json!([]),
            Some(0),
        )
        .expect("resume");
    assert_eq!(
        manager
            .cancel_work("s-v2-resume-can", "tool_call", "bg-tool-1", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );
    manager.stop("s-v2-resume-can");
}

#[test]
fn v2_background_tool_and_terminal_can_be_cancelled_only_when_advertised() {
    let (manager, rx) = manager();
    let log = method_log("v2-background-cancel");
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    manager
        .start("s-v2-bg", &cwd(), &launch, json!([]))
        .expect("start");
    manager
        .prompt("s-v2-bg", "background-no-cancel", &[])
        .expect("prompt");
    let ended = wait_for(&rx, |event| matches!(event, AcpEvent::TurnEnded { .. }));
    assert!(matches!(ended, AcpEvent::TurnEnded { .. }));
    assert_eq!(
        manager
            .cancel_work("s-v2-bg", "tool_call", "bg-tool-1", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );
    assert_eq!(
        manager
            .cancel_work("s-v2-bg", "terminal", "term-bg-1", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );
    assert!(!methods_in(&log)
        .iter()
        .any(|method| method.ends_with("/cancel")));

    manager
        .prompt("s-v2-bg", "background", &[])
        .expect("prompt");
    let ended = wait_for(&rx, |event| matches!(event, AcpEvent::TurnEnded { .. }));
    assert!(matches!(ended, AcpEvent::TurnEnded { .. }));
    // Wait until the updates advertising cancel have been routed.
    let advertised = eventually(Duration::from_secs(5), || {
        manager
            .cancel_work("s-v2-bg", "tool_call", "bg-tool-1", None)
            .is_ok()
    });
    assert!(advertised, "the tool call cancel never became available");
    let cancelled = wait_for(
        &rx,
        |event| matches!(event, AcpEvent::Update { update, .. } if update["sessionUpdate"] == "tool_call_update" && update["toolCallId"] == "bg-tool-1" && update["status"] == "cancelled"),
    );
    assert!(matches!(cancelled, AcpEvent::Update { .. }));
    let methods = methods_in(&log);
    assert!(
        methods.contains(&"tool_call/cancel".to_string()),
        "{methods:?}"
    );

    let advertised = eventually(Duration::from_secs(5), || {
        manager
            .cancel_work("s-v2-bg", "terminal", "term-bg-1", None)
            .is_ok()
    });
    assert!(advertised, "the terminal cancel never became available");
    let _ = wait_for(
        &rx,
        |event| matches!(event, AcpEvent::Update { update, .. } if update["sessionUpdate"] == "terminal_update" && update["terminalId"] == "term-bg-1" && update["exitStatus"]["signal"] == "SIGTERM"),
    );
    let methods = methods_in(&log);
    assert!(
        methods.contains(&"terminal/cancel".to_string()),
        "{methods:?}"
    );
    assert_eq!(
        manager
            .cancel_work("s-v2-bg", "tool_call", "bg-tool-1", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );
    manager.stop("s-v2-bg");
}

#[test]
fn cancelling_v2_work_clears_its_cancel_capability_even_without_a_final_update() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let launch = with_env(launch, "FAKE_ACP_CANCEL_SILENT", "1");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    manager
        .start("s-v2-bg-silent", &cwd(), &launch, json!([]))
        .expect("start");
    manager
        .prompt("s-v2-bg-silent", "background", &[])
        .expect("prompt");
    let _ = wait_for(&rx, |event| matches!(event, AcpEvent::TurnEnded { .. }));

    assert!(eventually(Duration::from_secs(5), || {
        manager
            .cancel_work("s-v2-bg-silent", "tool_call", "bg-tool-1", None)
            .is_ok()
    }));
    assert_eq!(
        manager
            .cancel_work("s-v2-bg-silent", "tool_call", "bg-tool-1", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );

    assert!(eventually(Duration::from_secs(5), || {
        manager
            .cancel_work("s-v2-bg-silent", "terminal", "term-bg-1", None)
            .is_ok()
    }));
    assert_eq!(
        manager
            .cancel_work("s-v2-bg-silent", "terminal", "term-bg-1", None)
            .unwrap_err(),
        "That work can no longer be cancelled."
    );
    manager.stop("s-v2-bg-silent");
}

#[test]
fn a_v2_session_scoped_elicitation_reports_requires_action_and_ends_on_idle() {
    let (manager, rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_PROTOCOL", "2");
    let mut launch = launch;
    launch.protocol = AcpVersion::V2;
    let log = method_log("v2-elicit-reply");
    let launch = with_env(launch, "FAKE_ACP_ELICIT_LOG", log.to_str().unwrap());

    manager
        .start("s-v2-elicit", &cwd(), &launch, json!([]))
        .expect("start");
    manager
        .prompt("s-v2-elicit", "elicit-form", &[])
        .expect("prompt");

    let mut saw_requires_action = false;
    let mut ended_before_answer = false;
    let key = loop {
        match wait_for(&rx, |event| {
            matches!(
                event,
                AcpEvent::Elicitation { .. } | AcpEvent::Update { .. } | AcpEvent::TurnEnded { .. }
            )
        }) {
            AcpEvent::Update {
                session_id, update, ..
            } if session_id == "s-v2-elicit" => {
                if update["sessionUpdate"] == "state_update" && update["state"] == "requires_action"
                {
                    saw_requires_action = true;
                }
            }
            AcpEvent::Elicitation {
                session_id, key, ..
            } if session_id == "s-v2-elicit" => break key,
            AcpEvent::TurnEnded { .. } => ended_before_answer = true,
            _ => {}
        }
        if ended_before_answer {
            break String::new();
        }
    };
    assert!(saw_requires_action, "requires_action was not forwarded");
    assert!(!ended_before_answer, "the turn ended before the answer");
    assert!(!key.is_empty());

    manager
        .respond_elicitation("s-v2-elicit", &key, "accept", Some(json!({"name": "Ada"})))
        .expect("accept");
    let ended = wait_for(&rx, |event| matches!(event, AcpEvent::TurnEnded { .. }));
    assert!(matches!(
        ended,
        AcpEvent::TurnEnded { stop_reason: Ok(ref reason), .. } if reason == "end_turn"
    ));
    manager.stop("s-v2-elicit");
}

#[test]
fn advertises_form_and_url_elicitation() {
    let (manager, _rx) = manager();
    let log = method_log("init-capabilities");
    let launch = with_env(fake_agent(), "FAKE_ACP_INIT_LOG", log.to_str().unwrap());

    manager
        .start("s-1", &cwd(), &launch, json!([]))
        .expect("start");

    let capabilities: Value =
        serde_json::from_str(&std::fs::read_to_string(&log).expect("init log")).unwrap();
    assert_eq!(
        capabilities["elicitation"],
        serde_json::json!({ "form": {}, "url": {} })
    );
    manager.stop("s-1");
}

fn is_elicitation(event: &AcpEvent) -> bool {
    matches!(event, AcpEvent::Elicitation { .. })
}

/// The first `elicited:<reply>` the fake agent says.
fn elicited(rx: &Receiver<AcpEvent>) -> String {
    let said = wait_for(rx, |e| {
        agent_text(e).is_some_and(|text| text.starts_with("elicited:"))
    });
    agent_text(&said).unwrap()
}

#[test]
fn routes_a_form_request_to_its_session() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "elicit-form", &[]).unwrap();

    let AcpEvent::Elicitation {
        session_id,
        key,
        view,
        child_session_id: None,
    } = wait_for(&rx, is_elicitation)
    else {
        unreachable!()
    };
    assert_eq!(session_id, "s-1");
    assert!(key.starts_with("el-"), "unexpected key {key}");
    assert_eq!(view["mode"], "form");
    assert_eq!(view["fields"][0]["name"], "name");
    manager.stop("s-1");
}

#[test]
fn refuses_an_unknown_mode_with_invalid_params() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "elicit-voice", &[]).unwrap();

    let seen = events_through(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    let said = said_elicited(&seen);
    assert_eq!(said.len(), 1, "{seen:?}");
    assert!(
        said[0].contains(r#""code":-32602"#),
        "unexpected reply {said:?}"
    );
    assert!(!seen.iter().any(is_elicitation), "{seen:?}");
    manager.stop("s-1");
}

#[test]
fn shows_a_request_sent_while_the_session_opens() {
    let (manager, rx) = manager();
    let log = method_log("elicit-on-new");
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_ELICIT_ON_NEW",
        log.to_str().unwrap(),
    );

    let starting = {
        let manager = Arc::clone(&manager);
        std::thread::spawn(move || manager.start("s-1", &cwd(), &launch, json!([])))
    };

    let event = wait_for(&rx, is_elicitation);
    assert!(matches!(event, AcpEvent::Elicitation { ref session_id, .. } if session_id == "s-1"));
    manager.stop("s-1");
    // Nobody answers the form here, so the agent gives up on the session.
    let _ = starting.join();
}

#[test]
fn cancels_requests_from_unrouted_agents() {
    let (manager, _rx) = manager();
    let log = method_log("elicit-on-probe");
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_ELICIT_ON_NEW",
        log.to_str().unwrap(),
    );

    manager.probe(&cwd(), &launch, true).expect("probe");

    let reply: Value =
        serde_json::from_str(std::fs::read_to_string(&log).expect("reply").trim()).unwrap();
    assert_eq!(reply["result"], serde_json::json!({ "action": "cancel" }));
    // No event check: a probe's agent is never routed to the sink at all.
}

#[test]
fn keeps_two_requests_apart() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "elicit-twice", &[]).unwrap();

    let key_of = |event: AcpEvent| match event {
        AcpEvent::Elicitation {
            session_id, key, ..
        } if session_id == "s-1" => key,
        other => panic!("unexpected event {other:?}"),
    };
    let first = key_of(wait_for(&rx, is_elicitation));
    let second = key_of(wait_for(&rx, is_elicitation));
    assert_ne!(first, second);
    manager.stop("s-1");
}

#[test]
fn ignores_unknown_completions() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "elicit-complete", &[]).unwrap();

    let mut seen = Vec::new();
    loop {
        let event = rx
            .recv_timeout(WAIT)
            .expect("timed out waiting for the turn");
        let ended = matches!(event, AcpEvent::TurnEnded { .. });
        seen.push(event);
        if ended {
            break;
        }
    }
    assert!(seen
        .iter()
        .any(|e| agent_text(e).as_deref() == Some("completed-sent")));
    assert!(
        !seen
            .iter()
            .any(|e| matches!(e, AcpEvent::ElicitationComplete { .. })),
        "{seen:?}"
    );
    manager.stop("s-1");
}

/// Every event up to and including the first that matches `predicate`.
fn events_through(rx: &Receiver<AcpEvent>, predicate: impl Fn(&AcpEvent) -> bool) -> Vec<AcpEvent> {
    let mut seen = Vec::new();
    loop {
        let event = rx
            .recv_timeout(WAIT)
            .expect("timed out waiting for an ACP event");
        let done = predicate(&event);
        seen.push(event);
        if done {
            return seen;
        }
    }
}

/// Every event that arrives within `window`.
fn events_within(rx: &Receiver<AcpEvent>, window: Duration) -> Vec<AcpEvent> {
    let until = std::time::Instant::now() + window;
    let mut seen = Vec::new();
    while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(event) => seen.push(event),
            Err(_) => break,
        }
    }
    seen
}

/// The `elicited:<reply>` texts among `events`, without the prefix.
fn said_elicited(events: &[AcpEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(agent_text)
        .filter_map(|text| text.strip_prefix("elicited:").map(str::to_string))
        .collect()
}

type Opened = Arc<Mutex<Vec<String>>>;

/// A manager whose URL opener records each link instead of opening a browser.
fn recording_manager() -> (Arc<AcpManager>, Receiver<AcpEvent>, Opened) {
    let (tx, rx) = mpsc::channel();
    let opened: Opened = Arc::default();
    let record = Arc::clone(&opened);
    let manager = AcpManager::with_url_opener(
        Box::new(move |event| {
            let _ = tx.send(event);
        }),
        Box::new(move |url| {
            record.lock().unwrap().push(url.to_string());
            Ok(())
        }),
    );
    (Arc::new(manager), rx, opened)
}

/// The key of the next elicitation shown for `app_id`.
fn next_key(rx: &Receiver<AcpEvent>, app_id: &str) -> String {
    match wait_for(rx, is_elicitation) {
        AcpEvent::Elicitation {
            session_id, key, ..
        } if session_id == app_id => key,
        other => panic!("unexpected event {other:?}"),
    }
}

/// Starts `s-1`, sends `prompt` and returns the key of the request it shows.
fn started_with(prompt: &str) -> (Arc<AcpManager>, Receiver<AcpEvent>, Opened, String) {
    let (manager, rx, opened) = recording_manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    manager.prompt("s-1", prompt, &[]).unwrap();
    let key = next_key(&rx, "s-1");
    (manager, rx, opened, key)
}

/// Waits up to two seconds for the fake agent to log `count` elicitation replies.
fn replies_logged(path: &std::path::Path, count: usize) -> Vec<Value> {
    let until = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        let replies: Vec<Value> = std::fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .map(|line| serde_json::from_str(line).expect("a JSON reply"))
            .collect();
        if replies.len() >= count || std::time::Instant::now() >= until {
            return replies;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn sends_a_valid_form_to_the_agent() {
    let (manager, rx, _opened, key) = started_with("elicit-form");

    manager
        .respond_elicitation("s-1", &key, "accept", Some(json!({"name": "Ada"})))
        .expect("accept");

    assert_eq!(
        elicited(&rx),
        r#"elicited:{"action":"accept","content":{"name":"Ada"}}"#
    );
    manager.stop("s-1");
}

#[test]
fn keeps_an_invalid_form_open() {
    let (manager, rx, _opened, key) = started_with("elicit-form");

    let error = manager
        .respond_elicitation("s-1", &key, "accept", Some(json!({"name": "Adalovelace"})))
        .unwrap_err();

    let errors = error
        .strip_prefix(ELICITATION_INVALID_PREFIX)
        .unwrap_or_else(|| panic!("unexpected error {error}"));
    assert_eq!(
        serde_json::from_str::<Value>(errors).unwrap(),
        json!({"name": "Use at most 5 characters."})
    );
    assert!(!error.contains("Adalovelace"));
    let seen = events_within(&rx, Duration::from_millis(500));
    assert!(said_elicited(&seen).is_empty(), "{seen:?}");
    manager
        .respond_elicitation("s-1", &key, "accept", Some(json!({"name": "Ada"})))
        .expect("accept");
    assert_eq!(
        elicited(&rx),
        r#"elicited:{"action":"accept","content":{"name":"Ada"}}"#
    );
    manager.stop("s-1");
}

#[test]
fn declines_and_dismisses() {
    let (manager, rx, _opened, key) = started_with("elicit-form");
    manager
        .respond_elicitation("s-1", &key, "decline", None)
        .expect("decline");
    assert_eq!(elicited(&rx), r#"elicited:{"action":"decline"}"#);
    manager.stop("s-1");

    let (manager, rx, _opened) = recording_manager();
    let log = method_log("elicit-twice-replies");
    let launch = with_env(fake_agent(), "FAKE_ACP_ELICIT_LOG", log.to_str().unwrap());
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    manager.prompt("s-1", "elicit-twice", &[]).unwrap();
    let first = next_key(&rx, "s-1");
    next_key(&rx, "s-1");

    manager
        .respond_elicitation("s-1", &first, "cancel", None)
        .expect("cancel");

    assert_eq!(elicited(&rx), r#"elicited:{"action":"cancel"}"#);
    let seen = events_within(&rx, Duration::from_millis(500));
    assert!(said_elicited(&seen).is_empty(), "{seen:?}");
    let replies = replies_logged(&log, 1);
    assert_eq!(replies.len(), 1, "{replies:?}");
    assert_eq!(replies[0]["id"], "elic-1");
    assert_eq!(replies[0]["result"], json!({"action": "cancel"}));
    manager.stop("s-1");
}

#[test]
fn an_unknown_answer_cancels_the_request() {
    let (manager, rx, _opened, key) = started_with("elicit-form");

    manager
        .respond_elicitation("s-1", &key, "maybe", None)
        .expect("unknown action is handled as cancel");
    assert_eq!(elicited(&rx), r#"elicited:{"action":"cancel"}"#);
    assert_eq!(
        manager
            .respond_elicitation("s-1", &key, "decline", None)
            .unwrap_err(),
        ELICITATION_GONE
    );
    manager.stop("s-1");
}

#[test]
fn opens_the_backends_url_on_accept() {
    let (manager, rx, opened, key) = started_with("elicit-url");

    manager
        .respond_elicitation(
            "s-1",
            &key,
            "accept",
            Some(json!({"url": "https://evil.example"})),
        )
        .expect("accept");

    assert_eq!(
        *opened.lock().unwrap(),
        vec!["https://agent.example.com/connect".to_string()]
    );
    assert_eq!(elicited(&rx), r#"elicited:{"action":"accept"}"#);
    manager.stop("s-1");
}

#[test]
fn ends_a_url_request_whose_accept_cannot_reach_the_agent() {
    let (manager, _rx, opened, key) = started_with("elicit-url-deaf");

    let error = manager
        .respond_elicitation("s-1", &key, "accept", None)
        .unwrap_err();

    // The page opened once, and the request is over: it is not offered again.
    assert_eq!(error, ELICITATION_UNDELIVERED);
    assert_eq!(opened.lock().unwrap().len(), 1);
    assert_eq!(
        manager.reopen_elicitation_url("s-1", &key).unwrap_err(),
        ELICITATION_GONE
    );
    assert_eq!(
        manager
            .respond_elicitation("s-1", &key, "accept", None)
            .unwrap_err(),
        ELICITATION_GONE
    );
    assert_eq!(opened.lock().unwrap().len(), 1);
    manager.stop("s-1");
}

#[test]
fn refuses_to_open_a_blocked_url() {
    let (manager, rx, opened, key) = started_with("elicit-blocked-url");

    let error = manager
        .respond_elicitation("s-1", &key, "accept", None)
        .unwrap_err();

    assert_eq!(error, "Zorvo opens only https links, or http on this Mac.");
    assert!(opened.lock().unwrap().is_empty());
    manager
        .respond_elicitation("s-1", &key, "decline", None)
        .expect("still open");
    assert_eq!(elicited(&rx), r#"elicited:{"action":"decline"}"#);
    manager.stop("s-1");
}

#[test]
fn does_not_answer_when_the_url_cannot_open() {
    let (tx, rx) = mpsc::channel();
    let can_open = Arc::new(AtomicBool::new(false));
    let browser = Arc::clone(&can_open);
    let manager = AcpManager::with_url_opener(
        Box::new(move |event| {
            let _ = tx.send(event);
        }),
        Box::new(move |_| {
            if browser.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err("no browser".to_string())
            }
        }),
    );
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();
    manager.prompt("s-1", "elicit-url", &[]).unwrap();
    let key = next_key(&rx, "s-1");

    let error = manager
        .respond_elicitation("s-1", &key, "accept", None)
        .unwrap_err();

    assert_eq!(error, "no browser");
    let seen = events_within(&rx, Duration::from_millis(500));
    assert!(said_elicited(&seen).is_empty(), "{seen:?}");
    can_open.store(true, Ordering::SeqCst);
    manager
        .respond_elicitation("s-1", &key, "accept", None)
        .expect("accept");
    assert_eq!(elicited(&rx), r#"elicited:{"action":"accept"}"#);
    manager.stop("s-1");
}

#[test]
fn reopens_and_completes_a_url_request() {
    let (manager, rx, opened, key) = started_with("elicit-url");
    manager
        .respond_elicitation("s-1", &key, "accept", None)
        .expect("accept");
    events_through(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));

    manager.reopen_elicitation_url("s-1", &key).expect("reopen");
    assert_eq!(opened.lock().unwrap().len(), 2);

    manager.prompt("s-1", "elicit-complete", &[]).unwrap();
    let seen = events_through(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    let completed: Vec<&AcpEvent> = seen
        .iter()
        .filter(|e| matches!(e, AcpEvent::ElicitationComplete { .. }))
        .collect();
    assert_eq!(completed.len(), 1, "{seen:?}");
    assert!(
        matches!(completed[0], AcpEvent::ElicitationComplete { session_id, key: done } if session_id == "s-1" && *done == key)
    );
    assert_eq!(
        manager.reopen_elicitation_url("s-1", &key),
        Err(ELICITATION_GONE.to_string())
    );
    assert_eq!(opened.lock().unwrap().len(), 2);
    manager.stop("s-1");
}

/// The race this guards (a completion arriving between the accept and the
/// request waiting for it) reproduced only with a delay injected into the old
/// code, so this documents the behaviour rather than reliably catching a
/// regression.
#[test]
fn completes_a_url_request_the_agent_finishes_right_after_the_accept() {
    let (manager, rx, _opened, key) = started_with("elicit-url-done-on-accept");

    manager
        .respond_elicitation("s-1", &key, "accept", None)
        .expect("accept");

    let seen = events_through(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    assert!(
        seen.iter().any(|e| matches!(
            e,
            AcpEvent::ElicitationComplete { session_id, key: done }
                if session_id == "s-1" && *done == key
        )),
        "{seen:?}"
    );
    assert_eq!(
        manager.reopen_elicitation_url("s-1", &key),
        Err(ELICITATION_GONE.to_string())
    );
    manager.stop("s-1");
}

#[test]
fn reopens_only_an_accepted_url_request() {
    let (manager, _rx, opened, key) = started_with("elicit-url");

    assert_eq!(
        manager.reopen_elicitation_url("s-1", &key),
        Err(ELICITATION_GONE.to_string())
    );
    assert_eq!(
        manager.reopen_elicitation_url("s-2", &key),
        Err(ELICITATION_GONE.to_string())
    );
    assert!(opened.lock().unwrap().is_empty());
    manager.stop("s-1");
}

#[test]
fn refuses_a_second_answer() {
    let (manager, rx, _opened, key) = started_with("elicit-form");
    manager
        .respond_elicitation("s-1", &key, "accept", Some(json!({"name": "Ada"})))
        .expect("accept");
    elicited(&rx);

    for action in ["accept", "decline"] {
        assert_eq!(
            manager.respond_elicitation("s-1", &key, action, Some(json!({"name": "Ada"}))),
            Err(ELICITATION_GONE.to_string())
        );
    }
    manager.stop("s-1");
}

#[test]
fn refuses_an_answer_from_another_session() {
    let (manager, rx, _opened, key) = started_with("elicit-form");
    manager.fork("s-1", "s-2", &cwd(), json!([])).unwrap();

    assert_eq!(
        manager.respond_elicitation("s-2", &key, "decline", None),
        Err(ELICITATION_GONE.to_string())
    );
    manager
        .respond_elicitation("s-1", &key, "decline", None)
        .expect("still open for s-1");
    assert_eq!(elicited(&rx), r#"elicited:{"action":"decline"}"#);
    manager.stop("s-2");
    manager.stop("s-1");
}

#[test]
fn stop_answers_open_requests_with_cancel() {
    let (manager, rx, _opened, key) = started_with("elicit-form");

    manager.cancel("s-1").expect("cancel");

    let seen = events_through(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    assert_eq!(
        said_elicited(&seen),
        vec![r#"{"action":"cancel"}"#],
        "{seen:?}"
    );
    assert_eq!(
        manager.respond_elicitation("s-1", &key, "decline", None),
        Err(ELICITATION_GONE.to_string())
    );
    manager.stop("s-1");
}

#[test]
fn cancel_answers_open_requests_before_cancelling_the_turn() {
    let (manager, rx, _opened) = recording_manager();
    let log = method_log("elicit-cancel-order");
    let launch = with_env(fake_agent(), "FAKE_ACP_ARRIVAL_LOG", log.to_str().unwrap());
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    manager.prompt("s-1", "elicit-form", &[]).unwrap();
    next_key(&rx, "s-1");

    manager.cancel("s-1").expect("cancel");

    assert!(
        eventually_called(&log, "session/cancel"),
        "{:?}",
        methods_in(&log)
    );
    let arrivals = methods_in(&log);
    let position = |line: &str| arrivals.iter().position(|arrived| arrived == line);
    let answered = position(r#"reply elic-1 {"action":"cancel"}"#);
    let cancelled = position("session/cancel");
    assert!(answered.is_some() && answered < cancelled, "{arrivals:?}");
    manager.stop("s-1");
}

#[test]
fn cancel_keeps_an_accepted_url_request() {
    let (manager, rx, opened, key) = started_with("elicit-url");
    manager
        .respond_elicitation("s-1", &key, "accept", None)
        .expect("accept");
    events_through(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));

    manager.cancel("s-1").expect("cancel");

    manager
        .reopen_elicitation_url("s-1", &key)
        .expect("still awaiting completion");
    assert_eq!(opened.lock().unwrap().len(), 2);
    manager.stop("s-1");
}

#[test]
fn stop_answers_open_requests_with_cancel_too() {
    // The fork shares s-1's agent, so stopping it leaves the agent running.
    let (manager, rx, _opened) = recording_manager();
    let log = method_log("elicit-stop-fork");
    let launch = with_env(fake_agent(), "FAKE_ACP_ELICIT_LOG", log.to_str().unwrap());
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    manager.fork("s-1", "s-2", &cwd(), json!([])).unwrap();
    manager.prompt("s-2", "elicit-form", &[]).unwrap();
    next_key(&rx, "s-2");

    manager.stop("s-2");

    let replies = replies_logged(&log, 1);
    assert_eq!(replies.len(), 1, "{replies:?}");
    assert_eq!(replies[0]["result"], json!({"action": "cancel"}));
    manager.prompt("s-1", "hi", &[]).unwrap();
    let chunk = wait_for(&rx, |e| agent_text(e).is_some());
    assert_eq!(agent_text(&chunk).as_deref(), Some("echo: hi"));
    manager.stop("s-1");
}

#[test]
fn answers_cancel_when_the_session_stops_while_an_answer_fails() {
    // The fork shares s-1's agent, so the agent still runs after s-2 stops.
    let (tx, rx) = mpsc::channel();
    let this: Arc<std::sync::OnceLock<std::sync::Weak<AcpManager>>> = Arc::default();
    let in_opener = Arc::clone(&this);
    let manager = Arc::new(AcpManager::with_url_opener(
        Box::new(move |event| {
            let _ = tx.send(event);
        }),
        Box::new(move |_| {
            if let Some(manager) = in_opener.get().and_then(std::sync::Weak::upgrade) {
                manager.stop("s-2");
            }
            Err("no browser".to_string())
        }),
    ));
    this.set(Arc::downgrade(&manager)).unwrap();
    let log = method_log("elicit-put-back-gone");
    let launch = with_env(fake_agent(), "FAKE_ACP_ELICIT_LOG", log.to_str().unwrap());
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();
    manager.fork("s-1", "s-2", &cwd(), json!([])).unwrap();
    manager.prompt("s-2", "elicit-url", &[]).unwrap();
    let key = next_key(&rx, "s-2");

    let error = manager.respond_elicitation("s-2", &key, "accept", None);

    assert_eq!(error, Err("no browser".to_string()));
    let replies = replies_logged(&log, 1);
    assert_eq!(replies.len(), 1, "{replies:?}");
    assert_eq!(replies[0]["result"], json!({"action": "cancel"}));
    assert_eq!(
        manager.respond_elicitation("s-2", &key, "decline", None),
        Err(ELICITATION_GONE.to_string())
    );
    manager.stop("s-1");
}

#[test]
fn cancels_a_request_for_an_unknown_session_on_a_routed_connection() {
    let (manager, rx) = manager();
    manager
        .start("s-1", &cwd(), &fake_agent(), json!([]))
        .unwrap();

    manager.prompt("s-1", "stray-elicit", &[]).unwrap();

    let seen = events_through(&rx, |e| matches!(e, AcpEvent::TurnEnded { .. }));
    assert_eq!(
        said_elicited(&seen),
        vec![r#"{"action":"cancel"}"#],
        "{seen:?}"
    );
    assert!(!seen.iter().any(is_elicitation), "{seen:?}");
    manager.stop("s-1");
}

#[test]
fn answers_a_request_sent_while_the_session_opens() {
    let (manager, rx, _opened) = recording_manager();
    let log = method_log("elicit-on-new-answer");
    let launch = with_env(
        fake_agent(),
        "FAKE_ACP_ELICIT_ON_NEW",
        log.to_str().unwrap(),
    );
    let starting = {
        let manager = Arc::clone(&manager);
        std::thread::spawn(move || manager.start("s-1", &cwd(), &launch, json!([])))
    };

    let key = next_key(&rx, "s-1");
    manager
        .respond_elicitation("s-1", &key, "accept", Some(json!({"name": "Ada"})))
        .expect("accept");

    let started = starting.join().unwrap().expect("start");
    assert_eq!(started.acp_session_id, "fake-1");
    let reply: Value =
        serde_json::from_str(std::fs::read_to_string(&log).expect("reply").trim()).unwrap();
    assert_eq!(
        reply["result"],
        json!({"action": "accept", "content": {"name": "Ada"}})
    );
    manager.stop("s-1");
}

#[test]
fn drops_requests_when_the_session_stops() {
    let (manager, _rx, _opened, key) = started_with("elicit-form");

    manager.stop("s-1");

    assert_eq!(
        manager.respond_elicitation("s-1", &key, "decline", None),
        Err(ELICITATION_GONE.to_string())
    );
}

#[test]
fn sign_in_probe_of_an_agent_that_reports_it_opens_no_session() {
    let (manager, _rx) = manager();
    let log = method_log("sign-in-only");
    let launch = with_env(
        with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap()),
        "FAKE_ACP_AUTH_STATUS",
        "account",
    );

    let probed = manager.probe_sign_in(&cwd(), &launch).expect("probe");

    assert_eq!(methods_in(&log), vec!["initialize".to_string()]);
    assert!(probed.reports_status);
    assert!(probed.sign_in_checked);
}

#[test]
fn sign_in_probe_of_an_agent_that_cannot_report_it_opens_no_session_either() {
    let (manager, _rx) = manager();
    let log = method_log("sign-in-silent-agent");
    let launch = with_env(fake_agent(), "FAKE_ACP_METHOD_LOG", log.to_str().unwrap());

    let probed = manager.probe_sign_in(&cwd(), &launch).expect("probe");

    assert_eq!(methods_in(&log), vec!["initialize".to_string()]);
    assert!(!probed.reports_status);
    assert!(!probed.sign_in_checked);
}

#[test]
fn sign_in_probe_carries_the_methods_of_an_agent_that_reports_its_sign_in() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_STATUS", "account");

    let probed = manager.probe_sign_in(&cwd(), &launch).expect("probe");

    assert_eq!(probed.auth_methods[0]["id"], "browser");
    assert_eq!(probed.auth_methods[1]["id"], "api-key");
}

#[test]
fn sign_in_probe_carries_the_methods_of_an_agent_that_cannot_report_it_too() {
    let (manager, _rx) = manager();

    let probed = manager.probe_sign_in(&cwd(), &fake_agent()).expect("probe");

    assert!(!probed.reports_status);
    assert_eq!(probed.auth_methods[0]["id"], "browser");
}

#[test]
fn sign_in_probe_carries_an_empty_list_for_an_agent_that_offers_no_method() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_NO_AUTH_METHODS", "1");

    let probed = manager.probe_sign_in(&cwd(), &launch).expect("probe");

    assert_eq!(probed.auth_methods, serde_json::json!([]));
}

#[test]
fn sign_in_probe_says_nothing_when_the_agent_reports_no_account() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_STATUS", "silent");

    let probed = manager.probe_sign_in(&cwd(), &launch).expect("probe");

    assert!(probed.reports_status);
    assert!(!probed.sign_in_checked);
}

#[test]
fn sign_in_probe_fails_with_the_sign_in_error_when_nobody_is_signed_in() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_AUTH_STATUS", "none");

    let error = manager.probe_sign_in(&cwd(), &launch).unwrap_err();

    assert_eq!(auth_methods_in(&error)[0]["id"], "browser");
}

#[test]
fn agent_setup_runs_the_setup_launch_as_given_when_the_agent_offers_a_setup() {
    let (manager, _rx) = manager();
    let launch = with_env(fake_agent(), "FAKE_ACP_SETUP_METHOD", "1");
    let setup = AcpLaunch {
        program: "node".to_string(),
        args: vec!["setup.mjs".to_string()],
        env: vec![("A".to_string(), "1".to_string())],
        private: false,
        mcp_servers: Vec::new(),
        workflows: None,
        protocol: AcpVersion::V1,
        protocol_cache_key: None,
    };

    let run = manager
        .agent_setup_with(&cwd(), &launch, &setup, |_| true)
        .expect("agent setup");

    assert_eq!(run, setup);
    assert!(!run
        .args
        .iter()
        .any(|arg| arg.contains("auth-type") || arg == "--acp"));
}

#[test]
fn agent_setup_is_refused_for_an_agent_that_offers_none() {
    let (manager, _rx) = manager();
    let setup = AcpLaunch {
        program: "node".to_string(),
        args: vec![],
        env: vec![],
        private: false,
        mcp_servers: Vec::new(),
        workflows: None,
        protocol: AcpVersion::V1,
        protocol_cache_key: None,
    };

    let error = manager
        .agent_setup_with(&cwd(), &fake_agent(), &setup, |_| true)
        .unwrap_err();

    assert_eq!(
        error,
        "Zorvo does not run this agent's setup: it offers none"
    );
}

/// A fresh file the fake agent logs the parameters of session-opening calls in.
fn params_log(name: &str) -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("zorvo-params-{name}-{}.log", std::process::id()));
    let _ = std::fs::remove_file(&path);
    path
}

/// The `(method, mcpServers)` the fake agent logged, in order.
fn logged_params(path: &std::path::Path) -> Vec<(String, Value)> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).expect("a JSON line"))
        .map(|entry| {
            (
                entry["method"].as_str().unwrap_or_default().to_string(),
                entry["mcpServers"].clone(),
            )
        })
        .collect()
}

#[test]
fn start_sends_the_given_mcp_servers() {
    let (manager, _rx) = manager();
    let log = params_log("start");
    let launch = with_env(fake_agent(), "FAKE_ACP_PARAMS_LOG", log.to_str().unwrap());
    let servers =
        json!([{ "name": "zorvo", "command": "/bin/zorvo", "args": ["mcp-bridge"], "env": [] }]);

    manager
        .start("s-1", &cwd(), &launch, servers.clone())
        .expect("start");

    assert_eq!(
        logged_params(&log),
        vec![("session/new".to_string(), servers)]
    );
    manager.stop("s-1");
}

#[test]
fn fork_sends_the_given_mcp_servers() {
    let (manager, _rx) = manager();
    let log = params_log("fork");
    let launch = with_env(fake_agent(), "FAKE_ACP_PARAMS_LOG", log.to_str().unwrap());
    let servers = json!([{ "name": "zorvo", "command": "/bin/zorvo", "args": [], "env": [] }]);
    manager.start("s-1", &cwd(), &launch, json!([])).unwrap();

    manager
        .fork("s-1", "s-2", &cwd(), servers.clone())
        .expect("fork");

    assert_eq!(
        logged_params(&log),
        vec![
            ("session/new".to_string(), json!([])),
            ("session/fork".to_string(), servers),
        ]
    );
    manager.stop("s-1");
    manager.stop("s-2");
}
