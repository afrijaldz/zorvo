//! A login scoped to a single process, with no persistent credentials.
use crate::common::{called_methods, cwd, fake_agent, manager};
use serde_json::json;
use std::path::PathBuf;
use std::sync::{mpsc, Arc};
use zorvo_lib::acp::manager::{AcpEvent, AcpLaunch, AcpManager, ReopenPurpose};
use zorvo_lib::acp::protocol::AcpVersion;

fn agent(scenario: &str) -> (AcpLaunch, PathBuf) {
    let log = std::env::temp_dir().join(format!(
        "zorvo-login-{}-{}-{scenario}",
        std::process::id(),
        std::thread::current().name().unwrap()
    ));
    let _ = std::fs::remove_file(&log);
    (
        AcpLaunch {
            args: vec![format!(
                "{}/tests/fixtures/fake_acp_auth.mjs",
                env!("CARGO_MANIFEST_DIR")
            )],
            env: vec![
                ("AUTH_LOG".into(), log.to_string_lossy().into_owned()),
                ("AUTH_CASE".into(), scenario.into()),
            ],
            protocol: AcpVersion::V2,
            ..fake_agent()
        },
        log,
    )
}

#[test]
fn session_capability_is_required_before_create_resume_or_replay() {
    let (manager, _) = manager();
    let (launch, log) = agent("no-session");
    let create = manager.start("new", &cwd(), &launch, json!([]));
    for purpose in [ReopenPurpose::Continue, ReopenPurpose::Import] {
        let result = manager.reopen("open", &cwd(), &launch, "saved", purpose, json!([]));
        assert!(result
            .unwrap_err()
            .contains("does not support ACP sessions"));
    }
    assert!(create
        .unwrap_err()
        .contains("does not support ACP sessions"));
    assert_eq!(called_methods(&log), ["initialize"; 3]);
}

#[test]
fn login_checks_the_selected_method_on_the_actual_connection() {
    for scenario in ["empty", "missing", "stale", "future", "terminal"] {
        let (manager, _) = manager();
        let (launch, log) = agent(scenario);
        assert!(
            manager.authenticate(&cwd(), &launch, "browser").is_err(),
            "{scenario}"
        );
        assert_eq!(called_methods(&log), ["initialize"], "{scenario}");
    }
}

#[test]
fn authenticated_connection_survives_until_start_or_resume_and_handles_live_requests() {
    for resume in [false, true] {
        let (manager, _) = manager();
        let (launch, log) = agent("scoped");
        manager.authenticate(&cwd(), &launch, "browser").unwrap();
        if resume {
            manager
                .reopen(
                    "app",
                    &cwd(),
                    &launch,
                    "saved",
                    ReopenPurpose::Continue,
                    json!([]),
                )
                .unwrap();
        } else {
            manager.start("app", &cwd(), &launch, json!([])).unwrap();
        }
        let open = if resume {
            "session/resume"
        } else {
            "session/new"
        };
        assert_eq!(called_methods(&log), ["initialize", "auth/login", open]);
        manager.stop("app");
    }
}

#[test]
fn login_routes_only_its_own_url_and_waits_for_explicit_approval() {
    let (tx, rx) = mpsc::channel();
    let (opened, visits) = mpsc::channel();
    let manager = Arc::new(AcpManager::with_url_opener(
        Box::new(move |event| {
            let _ = tx.send(event);
        }),
        Box::new(move |url| {
            opened.send(url.to_string()).unwrap();
            Ok(())
        }),
    ));
    let (launch, _) = agent("url");
    let login = {
        let manager = manager.clone();
        let launch = launch.clone();
        std::thread::spawn(move || manager.authenticate(&cwd(), &launch, "browser"))
    };
    let AcpEvent::Elicitation {
        session_id,
        key,
        view,
        ..
    } = rx.recv_timeout(crate::common::WAIT).unwrap()
    else {
        panic!("expected URL");
    };
    assert!(session_id.starts_with("auth:"));
    assert_eq!(view["mode"], "url");
    assert_eq!(view["host"], "example.com");
    assert!(manager.session_ids().is_empty());
    assert!(manager
        .respond_elicitation("other", &key, "accept", None)
        .is_err());
    assert!(visits.try_recv().is_err());
    manager
        .respond_elicitation(&session_id, &key, "accept", None)
        .unwrap();
    assert_eq!(
        visits.recv().unwrap(),
        "https://example.com/authorize?code=never-display"
    );
    login.join().unwrap().unwrap();
    assert!(
        matches!(rx.try_recv(), Ok(AcpEvent::ElicitationComplete { key: done, .. }) if done == key)
    );
    assert!(manager.reopen_elicitation_url(&session_id, &key).is_err());
    manager.start("real", &cwd(), &launch, json!([])).unwrap();
    manager.stop("real");
}

#[test]
fn an_authenticated_agent_cannot_be_used_by_a_different_profile() {
    let (manager, _) = manager();
    let (launch, log) = agent("scoped");
    let other = AcpLaunch {
        protocol_cache_key: Some(("unrelated".into(), "1".into())),
        ..launch.clone()
    };
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    assert!(manager.start("wrong", &cwd(), &other, json!([])).is_err());
    manager.start("right", &cwd(), &launch, json!([])).unwrap();
    assert_eq!(
        called_methods(&log),
        [
            "initialize",
            "auth/login",
            "initialize",
            "session/new",
            "session/new"
        ]
    );
    manager.stop("right");
}

#[test]
fn cancellation_releases_the_login_and_invalidates_its_links() {
    let (manager, rx) = manager();
    let (launch, _) = agent("cancel");
    let login = {
        let manager = manager.clone();
        std::thread::spawn(move || {
            manager.authenticate_attempt(&cwd(), &launch, "browser", "auth:test")
        })
    };
    let AcpEvent::Elicitation {
        session_id, key, ..
    } = rx.recv_timeout(crate::common::WAIT).unwrap()
    else {
        panic!("expected URL");
    };
    assert_eq!(session_id, "auth:test");
    manager.cancel_authentication("auth:test");
    assert!(login.join().unwrap().is_err());
    assert!(manager
        .respond_elicitation(&session_id, &key, "decline", None)
        .is_err());
}

#[test]
fn logout_is_negotiated_and_never_sent_to_v1_or_agents_without_methods() {
    let (manager, _) = manager();
    for scenario in ["empty", "missing"] {
        let (launch, log) = agent(scenario);
        assert!(manager.logout(&cwd(), &launch).is_err());
        assert_eq!(called_methods(&log), ["initialize"]);
    }
    assert!(manager.logout(&cwd(), &fake_agent()).is_err());
    let (launch, log) = agent("scoped");
    assert_eq!(manager.logout(&cwd(), &launch).unwrap()[0]["id"], "browser");
    assert_eq!(called_methods(&log), ["initialize", "auth/logout"]);
}

#[test]
fn logout_uses_the_authenticated_process_and_does_not_drop_it_on_failure() {
    for scenario in ["scoped", "logout-fails"] {
        let (manager, _) = manager();
        let (launch, log) = agent(scenario);
        manager.authenticate(&cwd(), &launch, "browser").unwrap();
        assert!(
            manager
                .probe_sign_in(&cwd(), &launch)
                .unwrap()
                .sign_in_checked
        );
        assert!(
            manager
                .probe(&cwd(), &launch, false)
                .unwrap()
                .sign_in_checked
        );
        let refused = scenario == "logout-fails";
        assert_eq!(manager.logout(&cwd(), &launch).is_err(), refused);
        assert_eq!(
            called_methods(&log),
            ["initialize", "auth/login", "auth/logout"]
        );
        assert_eq!(
            manager.start("next", &cwd(), &launch, json!([])).is_ok(),
            refused
        );
        manager.stop("next");
    }
}

#[test]
fn discovery_after_login_reads_options_without_consuming_the_connection() {
    let (manager, _) = manager();
    let (launch, log) = agent("options");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    let preview = manager.probe(&cwd(), &launch, true).unwrap();
    assert_eq!(preview.config_options[0]["id"], "signed-model");
    assert!(preview.sign_in_checked);
    manager.start("next", &cwd(), &launch, json!([])).unwrap();
    assert_eq!(
        called_methods(&log),
        [
            "initialize",
            "auth/login",
            "auth/status",
            "session/options",
            "auth/status",
            "session/new"
        ]
    );
    manager.stop("next");
}

#[test]
fn a_missing_session_does_not_discard_the_login_needed_for_a_fresh_start() {
    let (manager, _) = manager();
    let (launch, log) = agent("gone");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    let error = manager
        .reopen(
            "app",
            &cwd(),
            &launch,
            "lost",
            ReopenPurpose::Continue,
            json!([]),
        )
        .unwrap_err();
    assert!(
        error.starts_with("session/resume failed:") && error.contains("not found"),
        "{error}"
    );
    manager.start("app", &cwd(), &launch, json!([])).unwrap();
    assert_eq!(
        called_methods(&log),
        ["initialize", "auth/login", "session/resume", "session/new"]
    );
    manager.stop("app");
}

#[test]
fn cancellation_that_beats_the_workspace_lookup_does_not_launch_the_agent() {
    let (manager, _) = manager();
    let (launch, log) = agent("scoped");
    manager.cancel_authentication("auth:early");
    assert!(manager
        .authenticate_attempt(&cwd(), &launch, "browser", "auth:early")
        .is_err());
    assert!(called_methods(&log).is_empty());
}

#[test]
fn logout_matches_a_live_session_without_ending_it_or_spawning_a_second_process() {
    let (manager, _) = manager();
    let (launch, log) = agent("scoped");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    manager.start("real", &cwd(), &launch, json!([])).unwrap();
    manager.logout(&cwd(), &launch).unwrap();
    assert_eq!(
        called_methods(&log),
        ["initialize", "auth/login", "session/new", "auth/logout"]
    );
    assert_eq!(manager.acp_session_id("real").as_deref(), Some("signed-in"));
    manager.stop("real");
}

#[test]
fn listing_borrows_the_signed_in_connection_without_consuming_it() {
    let (manager, _) = manager();
    let (launch, log) = agent("scoped");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    manager.list_sessions(&cwd(), &launch).unwrap();
    manager.start("real", &cwd(), &launch, json!([])).unwrap();
    assert_eq!(
        called_methods(&log),
        ["initialize", "auth/login", "session/list", "session/new"]
    );
    manager.stop("real");
}

#[test]
fn login_failure_does_not_expose_agent_url_or_credentials() {
    let (manager, _) = manager();
    let (launch, _) = agent("sensitive-error");
    let error = manager
        .authenticate(&cwd(), &launch, "browser")
        .unwrap_err();
    assert!(!error.contains("secret"));
}

#[test]
fn a_status_update_invalidates_the_signed_in_connection() {
    let (manager, _) = manager();
    let (launch, log) = agent("expiry");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    manager.list_sessions(&cwd(), &launch).unwrap();
    assert!(manager.start("new", &cwd(), &launch, json!([])).is_err());
    assert_eq!(
        called_methods(&log),
        [
            "initialize",
            "auth/login",
            "session/list",
            "initialize",
            "session/new"
        ]
    );
}

#[test]
fn signing_in_again_retires_previous_processes_without_closing_live_chats() {
    let (manager, _) = manager();
    let (launch, _) = agent("identity");
    let open = |id| {
        manager
            .start_with_pool(id, &cwd(), &launch, json!([]), Some(0))
            .unwrap()
            .acp_session_id
    };
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    let first = open("first");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    let second = open("second");
    assert_ne!(first, second);
    manager.stop("second");
    assert_eq!(open("third"), second);
    assert_eq!(manager.acp_session_id("first"), Some(first));
    manager.stop("first");
    manager.stop("third");
}

#[test]
fn a_different_profile_using_the_same_program_keeps_its_own_login() {
    let (manager, _) = manager();
    let (launch, _) = agent("identity");
    let other = AcpLaunch {
        protocol_cache_key: Some(("second".into(), "1".into())),
        ..launch.clone()
    };
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    manager.cancel_authentication("auth:cancel");
    assert!(manager
        .authenticate_attempt(&cwd(), &other, "browser", "auth:cancel")
        .is_err());
    manager.authenticate(&cwd(), &other, "browser").unwrap();
    let first = manager.start("first", &cwd(), &launch, json!([])).unwrap();
    let second = manager.start("second", &cwd(), &other, json!([])).unwrap();
    assert_ne!(first.acp_session_id, second.acp_session_id);
    manager.stop("first");
    manager.stop("second");
}

#[test]
fn an_expired_login_is_detected_before_creating_or_resuming_a_session() {
    for resume in [false, true] {
        let (manager, _) = manager();
        let (launch, log) = agent("expired-query");
        manager.authenticate(&cwd(), &launch, "browser").unwrap();
        let result = if resume {
            manager.reopen(
                "app",
                &cwd(),
                &launch,
                "saved",
                ReopenPurpose::Continue,
                json!([]),
            )
        } else {
            manager.start("app", &cwd(), &launch, json!([]))
        };
        let error = result.unwrap_err();
        assert!(error.starts_with("ACP_AUTH_REQUIRED:") && error.contains("browser"));
        assert_eq!(
            called_methods(&log),
            ["initialize", "auth/login", "auth/status"]
        );
        assert!(manager.session_ids().is_empty());
    }
}

#[test]
fn a_connection_shared_by_live_sessions_rechecks_its_login() {
    let (manager, _) = manager();
    let (launch, log) = agent("options");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    manager
        .start_with_pool("first", &cwd(), &launch, json!([]), Some(0))
        .unwrap();
    manager
        .reopen_with_pool(
            "second",
            &cwd(),
            &launch,
            "saved",
            ReopenPurpose::Continue,
            json!([]),
            Some(0),
        )
        .unwrap();
    assert_eq!(
        called_methods(&log),
        [
            "initialize",
            "auth/login",
            "auth/status",
            "session/new",
            "auth/status",
            "session/resume",
        ]
    );
    manager.stop("second");
    manager.stop("first");
}

#[test]
fn a_signed_out_query_retires_the_cached_login_even_without_a_push() {
    let (manager, _) = manager();
    let (launch, log) = agent("expired-query");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    assert!(manager.probe_sign_in(&cwd(), &launch).is_err());
    assert!(manager.start("new", &cwd(), &launch, json!([])).is_err());
    assert_eq!(
        called_methods(&log),
        [
            "initialize",
            "auth/login",
            "auth/status",
            "initialize",
            "session/new"
        ]
    );
}

#[test]
fn editing_saved_sessions_borrows_the_login_for_the_next_chat() {
    let (manager, _) = manager();
    let (launch, log) = agent("metadata");
    manager.authenticate(&cwd(), &launch, "browser").unwrap();
    manager
        .set_session_title("saved", &cwd(), "old", "Work", || Ok(launch.clone()))
        .unwrap();
    manager
        .delete_session("saved", &cwd(), "old", || Ok(launch.clone()))
        .unwrap();
    manager.start("next", &cwd(), &launch, json!([])).unwrap();
    assert_eq!(
        called_methods(&log),
        [
            "initialize",
            "auth/login",
            "session/set_title",
            "session/delete",
            "session/new"
        ]
    );
    manager.stop("next");
}
