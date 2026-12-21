use serde_json::json;

use super::*;
use crate::acp::protocol::AcpVersion;

#[test]
fn a_child_update_during_v2_resume_prevents_a_duplicate_retry() {
    let manager = AcpManager::new(Box::new(|_| {}));
    manager.set_opening(1, "app", true);
    let delivered = Arc::new(AtomicBool::new(false));
    routing::begin_resume(
        &manager.routes,
        1,
        "saved",
        "app",
        AcpVersion::V2,
        false,
        Some(Arc::clone(&delivered)),
    );
    let sink = manager.connection_sink(1, Weak::new());
    sink(crate::acp::connection::ConnectionEvent::Notification {
        method: "opencode/session/child_update".into(),
        params: json!({ "rootSessionId": "saved" }),
    });
    assert!(delivered.load(Ordering::Relaxed));
}

#[test]
fn a_timed_out_resume_leaves_no_route_even_if_its_answer_races_cleanup() {
    for answered_first in [true, false] {
        let manager = AcpManager::new(Box::new(|_| {}));
        manager.set_opening(1, "sibling", true);
        manager.route_on_answer(1, "sibling", Some("other"), AcpVersion::V2)(&json!({}));
        manager.set_opening(1, "app", true);
        routing::begin_resume(
            &manager.routes,
            1,
            "saved",
            "app",
            AcpVersion::V2,
            true,
            None,
        );
        let answer = manager.route_on_answer(1, "app", Some("saved"), AcpVersion::V2);
        if answered_first {
            answer(&json!({}));
            manager.cleanup_failed_open(1, "app");
        } else {
            manager.cleanup_failed_open(1, "app");
            answer(&json!({}));
        }
        let routes = manager.routes.lock().unwrap();
        let failed = (1, "saved".to_string());
        let other = (1, "other".to_string());
        assert!(!routes.by_acp_id.contains_key(&failed));
        assert!(!routes.replaying.contains_key(&failed));
        assert_eq!(routes.replaying[&other].app_session_id, "sibling");
    }
}

/// A session may answer only the permission requests asked for it, even when it shares a connection.
#[test]
fn a_permission_request_can_only_be_answered_by_its_own_session() {
    let manager = AcpManager::new(Box::new(|_| {}));
    manager.routes.lock().unwrap().permissions.insert(
        (1, json!("req-7")),
        PendingPermission {
            app_session_id: "s-owner".to_string(),
            connection: Weak::new(),
        },
    );

    let wrong = manager.respond_permission("s-other", &json!("req-7"), Some("allow_once"), None);
    assert_eq!(
        wrong,
        Err("That request belongs to another session".to_string())
    );

    // The owner passes the check; with no such session it fails on the connection instead.
    let owner = manager.respond_permission("s-owner", &json!("req-7"), Some("allow_once"), None);
    assert!(owner.is_err());
    assert!(!owner.unwrap_err().contains("another session"));
}

/// Two agent processes may both number their first request "0": each session answers only its own.
#[test]
fn two_sessions_may_share_a_request_id() {
    let manager = AcpManager::new(Box::new(|_| {}));
    for (key, session) in [(1, "s-a"), (2, "s-b")] {
        manager.routes.lock().unwrap().permissions.insert(
            (key, json!("0")),
            PendingPermission {
                app_session_id: session.to_string(),
                connection: Weak::new(),
            },
        );
    }

    for session in ["s-a", "s-b"] {
        let answer = manager.respond_permission(session, &json!("0"), Some("allow_once"), None);
        assert!(answer.is_err());
        assert!(!answer.unwrap_err().contains("another session"));
    }
    // Neither answer left the process (no connection), so both owners stay for a retry.
    assert_eq!(manager.routes.lock().unwrap().permissions.len(), 2);
}

fn credits_error() -> Value {
    json!({ "code": -32603, "message": "Internal error",
            "data": { "details": "402 api_key_limit_exceeded" } })
}

fn init_with_methods() -> Value {
    json!({ "authMethods": [{ "id": "browser", "name": "Browser" }] })
}

#[test]
fn a_private_launch_reports_a_credit_refusal_of_a_session_request_as_private_credits() {
    for method in ["session/new", "session/load", "session/resume"] {
        let message = agent_error(method, &init_with_methods(), &credits_error(), true);

        assert_eq!(
            message, "PRIVATE_CREDITS:{\"reason\":\"empty\"}",
            "{method}"
        );
    }
}

#[test]
fn a_private_launch_reports_a_refused_key_as_the_key_reason() {
    let error = json!({ "code": -32603, "message": "Internal error",
                        "data": { "details": "401 Invalid or expired API key" } });

    let message = agent_error("session/new", &init_with_methods(), &error, true);

    assert_eq!(message, "PRIVATE_CREDITS:{\"reason\":\"key\"}");
}

/// An agent with no sign-in methods: since main's `-32603` rule, "api_key" in the
/// details reads as a sign-in for an agent that offers methods, whatever the launch.
#[test]
fn an_ordinary_launch_keeps_the_agents_error_text() {
    let message = agent_error("session/new", &json!({}), &credits_error(), false);

    assert_eq!(
        message,
        "session/new failed: Internal error (402 api_key_limit_exceeded)"
    );
}

#[test]
fn a_private_launch_keeps_the_old_rules_for_other_errors() {
    let sign_in = json!({ "code": -32000, "message": "Authentication required" });
    let plain = json!({ "code": -32603, "message": "Internal error" });

    let needs_sign_in = agent_error("session/new", &init_with_methods(), &sign_in, true);
    let failed = agent_error("session/new", &init_with_methods(), &plain, true);

    assert!(
        needs_sign_in.starts_with(AUTH_REQUIRED_PREFIX),
        "{needs_sign_in}"
    );
    assert_eq!(failed, "session/new failed: Internal error");
}

#[test]
fn a_workflows_launch_opens_with_claude_workflows_on_or_off() {
    let mut launch = AcpLaunch {
        program: "npx".to_string(),
        args: Vec::new(),
        env: Vec::new(),
        private: false,
        mcp_servers: Vec::new(),
        workflows: Some(true),
        protocol: AcpVersion::V1,
        protocol_cache_key: None,
    };

    let on = with_launch_meta(json!({ "cwd": "/w" }), &launch);
    assert_eq!(
        on["_meta"]["claudeCode"]["options"]["settings"]["enableWorkflows"],
        true
    );
    assert_eq!(on["cwd"], "/w");

    launch.workflows = Some(false);
    let off = with_launch_meta(json!({ "cwd": "/w" }), &launch);
    assert_eq!(
        off["_meta"]["claudeCode"]["options"]["settings"]["enableWorkflows"],
        false
    );

    launch.workflows = None;
    assert!(with_launch_meta(json!({ "cwd": "/w" }), &launch)
        .get("_meta")
        .is_none());
}

#[test]
fn v2_auth_methods_read_as_the_old_shape() {
    let init = json!({
        "protocolVersion": 2,
        "authMethods": [{
            "methodId": "terminal-login",
            "type": "terminal",
            "name": "Sign in",
            "args": ["--login"],
            "env": [{ "name": "ACP_LOGIN", "value": "1" }]
        }]
    });

    let methods = auth_methods_of(&init);
    assert_eq!(methods[0]["id"], "terminal-login");
    assert_eq!(methods[0]["type"], "terminal");
    assert_eq!(methods[0]["env"]["ACP_LOGIN"], "1");
    assert!(methods[0].get("methodId").is_none());
}

#[test]
fn v2_config_values_carry_their_type_and_v1_stays_text() {
    let v1 = config_option_params(AcpVersion::V1, false, "s", "model", "smart").unwrap();
    assert!(v1.get("type").is_none());
    assert_eq!(v1["value"], "smart");

    let v2 = config_option_params(AcpVersion::V2, true, "s", "fast", "true").unwrap();
    assert_eq!(v2["type"], "boolean");
    assert_eq!(v2["value"], true);

    let v2id = config_option_params(AcpVersion::V2, false, "s", "model", "smart").unwrap();
    assert_eq!(v2id["type"], "id");
    assert!(config_option_params(AcpVersion::V2, true, "s", "fast", "yes").is_err());
}

#[test]
fn a_poisoned_protocol_cache_still_reads_and_writes() {
    let manager = AcpManager::new(Box::new(|_| {}));
    let key = ("demo-agent".to_string(), "1.0.0".to_string());
    let mut launch = AcpLaunch {
        program: "npx".to_string(),
        args: Vec::new(),
        env: Vec::new(),
        private: false,
        mcp_servers: Vec::new(),
        workflows: None,
        protocol: AcpVersion::V1,
        protocol_cache_key: Some(key),
    };
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = manager.protocol_cache.lock().unwrap();
        panic!("poison the cache");
    }));

    manager.remember_protocol(&launch, AcpVersion::V2);
    assert_eq!(manager.initial_protocol(&launch), AcpVersion::V2);

    launch.protocol_cache_key = None;
    assert_eq!(manager.initial_protocol(&launch), AcpVersion::V1);
}

#[test]
fn debug_of_a_launch_shows_env_names_only_never_values() {
    let launch = AcpLaunch {
        program: "npx".to_string(),
        args: vec!["--acp".to_string()],
        env: vec![
            ("OPENAI_API_KEY".to_string(), "sk-secret".to_string()),
            ("PATH".to_string(), "/usr/bin".to_string()),
        ],
        private: true,
        mcp_servers: Vec::new(),
        workflows: None,
        protocol: AcpVersion::V1,
        protocol_cache_key: None,
    };

    let text = format!("{launch:?} {launch:#?}");

    assert!(!text.contains("sk-secret"), "{text}");
    assert!(!text.contains("/usr/bin"), "{text}");
    assert!(text.contains("OPENAI_API_KEY"), "{text}");
    assert!(text.contains("npx") && text.contains("--acp"), "{text}");
    assert!(text.contains("private: true"), "{text}");
}

#[test]
fn a_credit_refusal_that_arrives_as_32000_is_not_a_sign_in_for_a_private_launch() {
    let error = json!({ "code": -32000, "message": "402 api_key_limit_exceeded" });

    let message = agent_error("session/new", &init_with_methods(), &error, true);

    assert_eq!(message, "PRIVATE_CREDITS:{\"reason\":\"empty\"}");
}
