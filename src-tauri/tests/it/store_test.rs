use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::json;

use zorvo_lib::store::{
    data_dir_for, AppStore, PersistedState, PrivateModeRecord, RecentFolder, SessionRecord,
    SessionWorktreeRecord, Settings, STATE_VERSION,
};

/// Builds a root path that is unique to this process and this call, so tests
/// running in parallel (or a leftover directory from a killed run) cannot
/// collide.
fn unique_temp_root(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock is before the unix epoch")
        .as_nanos();
    std::env::temp_dir().join(format!(
        "zorvo-store-{}-{}-{}",
        tag,
        std::process::id(),
        nanos
    ))
}

/// Recursively collects every file under `root`, sorted, for assertions about
/// what a call did or did not write.
fn files_under(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else {
                found.push(path);
            }
        }
    }

    found.sort();
    found
}

fn session(id: &str, status: &str) -> SessionRecord {
    SessionRecord {
        id: id.to_string(),
        name: format!("Session {}", id),
        profile_id: "claude".to_string(),
        cwd: "/tmp/project".to_string(),
        status: status.to_string(),
        created_at: 1_700_000_000_000,
        ended_at: None,
        exit_code: None,
        model: Some("sonnet".to_string()),
        effort: None,
        permission_mode: Some("default".to_string()),
        forked_from: None,
        agent_session_id: None,
        transport: None,
        acp_session_id: None,
        worktree: None,
        pinned: false,
        archived_at: None,
        named_by_user: false,
        has_unread: false,
        history_elsewhere: false,
        compare_run_id: None,
        delegated_from: None,
        opened_by: None,
        review_comments: Vec::new(),
        artifact_comments: Vec::new(),
        private_mode: None,
        private_usage: None,
        title_source: None,
        agent_work: None,
    }
}

fn populated_state() -> PersistedState {
    PersistedState {
        version: STATE_VERSION,
        settings: Settings {
            default_agent_id: Some("claude".to_string()),
            onboarding_completed: true,
            appearance: String::new(),
            ..Settings::default()
        },
        recent_folders: vec![RecentFolder {
            name: "zorvo".to_string(),
            path: "/Users/dev/developer/zorvo".to_string(),
            last_opened_at: 1_700_000_000_123,
        }],
        sessions: vec![session("s-1", "terminated")],
        ..PersistedState::default()
    }
}

#[test]
fn a_session_keeps_who_opened_it() {
    let root = unique_temp_root("opened-by");
    fs::create_dir_all(&root).expect("create root");
    let store = AppStore::new(root.clone());
    let mut state = PersistedState::default();
    let mut opened = session("s-b", "idle");
    opened.opened_by = Some(zorvo_lib::store::OpenedByRecord {
        session_id: "s-a".to_string(),
        at: 5,
        handle: Some("session-1".to_string()),
    });
    state.sessions = vec![opened, session("s-c", "idle")];
    store.save_state(&state).expect("save state");

    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    assert_eq!(
        raw.matches("openedBy").count(),
        1,
        "saved once, in camelCase: {raw}"
    );
    let loaded = store.load_state().expect("load state");
    let link = loaded.sessions[0].opened_by.as_ref().expect("the link");
    assert_eq!((link.session_id.as_str(), link.at), ("s-a", 5));
    assert_eq!(link.handle.as_deref(), Some("session-1"));
    // A link saved before handles existed still loads.
    let older = raw.replace("\"handle\": \"session-1\"", "\"at\": 5");
    assert_ne!(older, raw, "the fixture was changed");
    fs::write(root.join("state.json"), older).expect("write state file");
    let loaded_older = store.load_state().expect("load state");
    assert!(loaded_older.sessions[0]
        .opened_by
        .as_ref()
        .expect("the link")
        .handle
        .is_none());

    // A wrong-typed link loads the session without it.
    let broken = raw.replace("\"sessionId\": \"s-a\"", "\"sessionId\": 7");
    assert_ne!(broken, raw, "the fixture was changed");
    fs::write(root.join("state.json"), broken).expect("write state file");
    let loaded = store.load_state().expect("load state");
    assert_eq!(loaded.sessions.len(), 2);
    assert!(loaded.sessions[0].opened_by.is_none());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_session_keeps_what_its_agent_made() {
    let root = unique_temp_root("agent-work");
    fs::create_dir_all(&root).expect("create root");
    let store = AppStore::new(root.clone());
    let mut state = PersistedState::default();
    let mut worked = session("s-w", "idle");
    worked.agent_work = Some(zorvo_lib::store::AgentWorkRecord {
        branches: vec!["fix/notice".to_string()],
        pull_request_urls: vec!["https://github.com/o/r/pull/259".to_string()],
    });
    state.sessions = vec![worked, session("s-x", "idle")];
    store.save_state(&state).expect("save state");

    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    assert_eq!(raw.matches("agentWork").count(), 1, "saved once: {raw}");
    assert!(raw.contains("pullRequestUrls"), "in camelCase: {raw}");
    let loaded = store.load_state().expect("load state");
    let work = loaded.sessions[0].agent_work.as_ref().expect("the work");
    assert_eq!(work.branches, ["fix/notice"]);

    // A wrong-typed record loads the session without it.
    let broken = raw.replace("\"branches\": [", "\"branches\": 7, \"x\": [");
    assert_ne!(broken, raw, "the fixture was changed");
    fs::write(root.join("state.json"), broken).expect("write state file");
    let loaded = store.load_state().expect("load state");
    assert_eq!(loaded.sessions.len(), 2);
    assert!(loaded.sessions[0].agent_work.is_none());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn missing_state_file_loads_the_default_state() {
    let root = unique_temp_root("missing-state");
    let store = AppStore::new(root.clone());

    assert!(!root.exists(), "test precondition: root must not exist");

    let state = store
        .load_state()
        .expect("a missing state file is not an error");

    assert_eq!(state.version, STATE_VERSION);
    assert_eq!(state, PersistedState::default());
    assert!(!root.join("state.json").exists(), "load must not write");

    fs::remove_dir_all(&root).ok();
}

#[test]
fn save_then_load_round_trips_settings_recent_folder_and_session() {
    let root = unique_temp_root("round-trip");
    let store = AppStore::new(root.clone());
    let state = populated_state();

    store.save_state(&state).expect("save state");
    let loaded = store.load_state().expect("load state");

    assert_eq!(loaded, state);
    assert_eq!(
        loaded.settings.default_agent_id.as_deref(),
        Some("claude"),
        "settings must survive the round trip"
    );
    assert!(loaded.settings.onboarding_completed);
    assert_eq!(loaded.recent_folders.len(), 1);
    assert_eq!(loaded.recent_folders[0].last_opened_at, 1_700_000_000_123);
    assert_eq!(loaded.sessions.len(), 1);
    assert_eq!(loaded.sessions[0].id, "s-1");

    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn state_is_written_as_camel_case_json_for_the_typescript_side() {
    let root = unique_temp_root("camel-case");
    let store = AppStore::new(root.clone());

    store.save_state(&populated_state()).expect("save state");
    let raw = fs::read_to_string(root.join("state.json")).expect("read state.json");

    for key in [
        "\"defaultAgentId\"",
        "\"onboardingCompleted\"",
        "\"recentFolders\"",
        "\"lastOpenedAt\"",
        "\"profileId\"",
        "\"createdAt\"",
        "\"exitCode\"",
        "\"permissionMode\"",
        "\"forkedFrom\"",
        "\"agentSessionId\"",
        "\"endedAt\"",
    ] {
        assert!(raw.contains(key), "state.json is missing the key {}", key);
    }
    for snake_key in [
        "\"default_agent_id\"",
        "\"recent_folders\"",
        "\"last_opened_at\"",
        "\"profile_id\"",
    ] {
        assert!(
            !raw.contains(snake_key),
            "state.json must not use the snake_case key {}",
            snake_key
        );
    }

    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn a_session_saved_as_running_loads_back_as_terminated() {
    let root = unique_temp_root("normalize-status");
    let store = AppStore::new(root.clone());
    let mut running = session("s-live", "running");
    running.ended_at = None;
    let mut finished = session("s-done", "terminated");
    finished.ended_at = Some(1_700_000_009_999);
    finished.exit_code = Some(0);

    store
        .save_state(&PersistedState {
            version: STATE_VERSION,
            settings: Settings::default(),
            recent_folders: Vec::new(),
            sessions: vec![running, finished],
            ..PersistedState::default()
        })
        .expect("save state");

    // Normalization happens on load, not on save: no agent process survives a
    // restart, but the file still records what the UI last knew.
    let raw = fs::read_to_string(root.join("state.json")).expect("read state.json");
    assert!(
        raw.contains("\"running\""),
        "save must not rewrite the status"
    );

    let loaded = store.load_state().expect("load state");

    assert_eq!(loaded.sessions[0].status, "terminated");
    assert_eq!(
        loaded.sessions[0].ended_at, None,
        "normalizing the status must not invent an ended_at"
    );
    assert_eq!(loaded.sessions[1].status, "terminated");
    assert_eq!(loaded.sessions[1].ended_at, Some(1_700_000_009_999));
    assert_eq!(loaded.sessions[1].exit_code, Some(0));

    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn a_data_folder_that_cannot_be_listed_counts_as_a_lost_state() {
    let root = unique_temp_root("unlistable");
    assert!(!AppStore::new(root.clone()).lost_state_recently());

    fs::write(&root, b"not a folder").expect("write a file in the folder's place");
    assert!(AppStore::new(root.clone()).lost_state_recently());

    fs::remove_file(&root).expect("remove the file");
}

#[test]
fn an_invalid_state_file_is_moved_aside_and_the_default_is_returned() {
    let root = unique_temp_root("corrupt-state");
    fs::create_dir_all(&root).expect("create temp root");
    let corrupt = "{ this is not json";
    fs::write(root.join("state.json"), corrupt).expect("write corrupt state.json");
    let store = AppStore::new(root.clone());

    let state = store
        .load_state()
        .expect("a corrupt state file must not fail the load");

    assert_eq!(state, PersistedState::default());
    assert_eq!(state.version, STATE_VERSION);
    assert!(
        !root.join("state.json").exists(),
        "the unreadable file must be moved out of the way, not left to fail every launch"
    );

    let moved_aside: Vec<PathBuf> = fs::read_dir(&root)
        .expect("read temp root")
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("state.json.corrupt-"))
        })
        .collect();

    assert_eq!(
        moved_aside.len(),
        1,
        "expected exactly one state.json.corrupt-* file, found {:?}",
        moved_aside
    );
    assert_eq!(
        fs::read_to_string(&moved_aside[0]).expect("read the quarantined file"),
        corrupt,
        "the original bytes must be preserved for debugging"
    );

    fs::remove_dir_all(&root).expect("remove temp root");
}

/// The one `state.json.corrupt-*` file in `root`, by name.
fn moved_aside_name(root: &Path) -> String {
    let names: Vec<String> = fs::read_dir(root)
        .expect("read temp root")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("state.json.corrupt-"))
        .collect();
    assert_eq!(
        names.len(),
        1,
        "expected one moved-aside file, found {names:?}"
    );
    names.into_iter().next().expect("one name")
}

#[test]
fn the_name_of_a_state_file_moved_aside_is_handed_out_once() {
    let root = unique_temp_root("lost-state-name");
    fs::create_dir_all(&root).expect("create temp root");
    fs::write(root.join("state.json"), "{ this is not json").expect("write corrupt state.json");
    let store = AppStore::new(root.clone());

    store.load_state().expect("load state");

    assert_eq!(store.take_lost_state_file(), Some(moved_aside_name(&root)));
    assert_eq!(
        store.take_lost_state_file(),
        None,
        "the user is told once, so a later ask must find nothing"
    );
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_state_that_loads_has_no_lost_file_to_report() {
    let root = unique_temp_root("lost-state-none");
    fs::create_dir_all(&root).expect("create temp root");
    let store = AppStore::new(root.clone());
    assert_eq!(store.take_lost_state_file(), None, "no state file yet");

    store
        .save_state(&PersistedState::default())
        .expect("save state");
    store.load_state().expect("load state");

    assert_eq!(store.take_lost_state_file(), None);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_state_file_that_is_not_utf8_is_set_aside_like_any_unreadable_one() {
    let root = unique_temp_root("non-utf8-state");
    fs::create_dir_all(&root).expect("create temp root");
    let bytes: &[u8] = b"{\"version\":2,\"recentFolders\":[{\"name\":\"\xff\xfe\",\"path\":\"/p\",\"lastOpenedAt\":1}]}";
    fs::write(root.join("state.json"), bytes).expect("write non-UTF-8 state.json");
    let store = AppStore::new(root.clone());

    let state = store
        .load_state()
        .expect("a state file that is not UTF-8 must not fail the load");

    assert_eq!(state, PersistedState::default());
    assert!(
        !root.join("state.json").exists(),
        "it must be moved out of the way"
    );
    let kept = moved_aside_name(&root);
    assert_eq!(
        fs::read(root.join(&kept)).expect("read the kept file"),
        bytes,
        "the original bytes must be kept"
    );
    assert_eq!(store.take_lost_state_file(), Some(kept));
    fs::remove_dir_all(&root).ok();
}

#[test]
fn a_state_file_missing_optional_sections_still_loads() {
    let root = unique_temp_root("partial-state");
    fs::create_dir_all(&root).expect("create temp root");
    fs::write(root.join("state.json"), r#"{"version":1,"sessions":[]}"#)
        .expect("write partial state.json");
    let store = AppStore::new(root.clone());

    let state = store
        .load_state()
        .expect("load a state file written by an older build");

    assert_eq!(state.version, 1);
    assert_eq!(state.settings, Settings::default());
    assert_eq!(state.settings.default_agent_id, None);
    assert!(!state.settings.onboarding_completed);
    assert_eq!(state.recent_folders, Vec::new());
    assert_eq!(state.sessions, Vec::new());

    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn save_transcript_reports_the_bytes_it_wrote() {
    let root = unique_temp_root("transcript-size");
    let store = AppStore::new(root.clone());
    let messages = vec![json!({ "role": "user", "content": "fix the parser" })];

    let written = store
        .save_transcript("s-1", &messages)
        .expect("save transcript");

    let on_disk = fs::metadata(root.join("transcripts").join("s-1.json"))
        .expect("transcript file")
        .len();
    assert_eq!(written as u64, on_disk);
    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn transcripts_round_trip_and_delete_idempotently() {
    let root = unique_temp_root("transcripts");
    let store = AppStore::new(root.clone());
    let messages = vec![
        json!({ "role": "user", "content": "fix the parser" }),
        json!({ "role": "assistant", "content": ["looking into it"] }),
    ];

    store
        .save_transcript("s-1", &messages)
        .expect("save transcript");
    assert_eq!(
        store.load_transcript("s-1").expect("load transcript"),
        messages
    );
    assert!(
        root.join("transcripts").join("s-1.json").exists(),
        "the transcript must live under transcripts/ named after the session"
    );

    assert_eq!(
        store
            .load_transcript("never-saved")
            .expect("load a missing transcript"),
        Vec::<serde_json::Value>::new(),
        "a missing transcript is an empty conversation, not an error"
    );

    store.delete_transcript("s-1").expect("delete transcript");
    assert!(!root.join("transcripts").join("s-1.json").exists());
    store
        .delete_transcript("s-1")
        .expect("deleting an already-deleted transcript is not an error");

    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn transcript_calls_reject_session_ids_that_would_escape_the_transcripts_dir() {
    let root = unique_temp_root("traversal");
    let store = AppStore::new(root.clone());
    let messages = vec![json!({ "role": "user", "content": "hi" })];
    let long_id = "a".repeat(65);

    let rejected = [
        ("../state", "path traversal out of transcripts/"),
        ("a/b", "nested path"),
        ("", "empty id"),
        (long_id.as_str(), "id longer than 64 chars"),
    ];

    for (id, why) in rejected {
        let loaded = store.load_transcript(id);
        assert!(loaded.is_err(), "load_transcript accepted {} ({})", id, why);
        assert!(
            loaded.unwrap_err().contains("Invalid session id"),
            "load_transcript('{}') must report an invalid session id",
            id
        );

        let saved = store.save_transcript(id, &messages);
        assert!(saved.is_err(), "save_transcript accepted {} ({})", id, why);
        assert!(
            saved.unwrap_err().contains("Invalid session id"),
            "save_transcript('{}') must report an invalid session id",
            id
        );

        let deleted = store.delete_transcript(id);
        assert!(
            deleted.is_err(),
            "delete_transcript accepted {} ({})",
            id,
            why
        );
        assert!(
            deleted.unwrap_err().contains("Invalid session id"),
            "delete_transcript('{}') must report an invalid session id",
            id
        );
    }

    // The 64-char boundary itself is legal, so the check is a length limit and
    // not a blanket rejection.
    let max_id = "a".repeat(64);
    store
        .save_transcript(&max_id, &messages)
        .expect("a 64-char id is within the allowed range");

    let transcripts = root.join("transcripts");
    assert!(
        !root.join("state.json").exists(),
        "a rejected id must not reach root/state.json"
    );
    for file in files_under(&root) {
        assert!(
            file.starts_with(&transcripts),
            "a rejected session id wrote outside transcripts/: {:?}",
            file
        );
    }
    assert_eq!(
        files_under(&transcripts),
        vec![transcripts.join(format!("{}.json", max_id))],
        "only the legal 64-char transcript may exist"
    );

    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn acp_sessions_keep_their_transport_and_agent_session_id() {
    let root = unique_temp_root("acp-session");
    let store = AppStore::new(root.clone());
    // Shaped like what the frontend saves for a Qwen Code session.
    let record: SessionRecord = serde_json::from_value(json!({
        "id": "s-acp",
        "name": "Session #4",
        "profileId": "qwen",
        "cwd": "/tmp/project",
        "status": "terminated",
        "createdAt": 1_700_000_000_000_i64,
        "transport": "acp",
        "acpSessionId": "qwen-session-123"
    }))
    .expect("deserialize session");
    let state = PersistedState {
        sessions: vec![record],
        ..populated_state()
    };

    store.save_state(&state).expect("save state");
    let loaded = store.load_state().expect("load state");
    let saved = serde_json::to_value(&loaded.sessions[0]).expect("serialize session");

    assert_eq!(saved["transport"], "acp");
    assert_eq!(saved["acpSessionId"], "qwen-session-123");

    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn keeps_the_options_each_acp_agent_reported_last() {
    let root = unique_temp_root("agent-options");
    let store = AppStore::new(root.clone());
    let mut state = populated_state();
    let options = json!({ "qwen": { "modes": { "currentModeId": "yolo", "availableModes": [] }, "configOptions": [] } });
    state.agent_options = options.as_object().cloned().expect("object");

    store.save_state(&state).expect("save state");
    let loaded = store.load_state().expect("load state");

    assert_eq!(
        loaded.agent_options["qwen"]["modes"]["currentModeId"],
        "yolo"
    );
    fs::remove_dir_all(&root).expect("remove temp root");
}

#[test]
fn knows_saved_and_just_remembered_workspaces_without_rereading_the_file() {
    let root = unique_temp_root("known-workspaces");
    let store = AppStore::new(root.join("state"));
    let saved = root.join("saved-folder");
    let opened = root.join("opened-folder");
    fs::create_dir_all(&saved).unwrap();
    fs::create_dir_all(&opened).unwrap();
    let state = PersistedState {
        recent_folders: vec![RecentFolder {
            name: "saved-folder".to_string(),
            path: saved.to_string_lossy().to_string(),
            last_opened_at: 1,
        }],
        ..PersistedState::default()
    };
    store.save_state(&state).expect("save state");

    // A folder the user just opened is known before its state save lands.
    store
        .remember_workspace(&opened.to_string_lossy())
        .expect("remember");

    assert!(store
        .is_known_workspace(&saved.canonicalize().unwrap())
        .unwrap());
    assert!(store
        .is_known_workspace(&opened.canonicalize().unwrap())
        .unwrap());
    assert!(!store.is_known_workspace(Path::new("/")).unwrap());
    assert!(store.remember_workspace("/definitely/not/here").is_err());
    fs::remove_dir_all(&root).ok();
}

#[test]
fn keeps_a_sessions_worktree_through_a_save() {
    let root = unique_temp_root("worktree");
    let store = AppStore::new(root.clone());
    let mut state = populated_state();
    state.sessions[0].worktree = Some(SessionWorktreeRecord {
        repo_path: "/Users/dev/developer/zorvo".to_string(),
        path: "/data/worktrees/zorvo/fix-login".to_string(),
        branch: "agent/fix-login".to_string(),
        start_commit: None,
    });

    store.save_state(&state).expect("save state");
    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    let loaded = store.load_state().expect("load state");

    assert_eq!(loaded, state);
    assert!(
        raw.contains("\"repoPath\""),
        "the worktree is saved in the UI's camelCase: {raw}"
    );
    fs::remove_dir_all(&root).ok();
}

#[test]
fn drops_a_malformed_worktree_but_keeps_the_saved_sessions() {
    let root = unique_temp_root("bad-worktree");
    fs::create_dir_all(&root).expect("create root");
    fs::write(
        root.join("state.json"),
        r#"{"version":1,"settings":{"defaultAgentId":"claude","onboardingCompleted":true},
            "recentFolders":[],
            "sessions":[{"id":"s-1","name":"Fix login","profileId":"claude","cwd":"/tmp/project",
                         "status":"terminated","createdAt":1,"worktree":{"path":3}}]}"#,
    )
    .expect("write state file");
    let store = AppStore::new(root.clone());

    let state = store.load_state().expect("load state");

    assert_eq!(
        state.sessions.len(),
        1,
        "the session survives its bad worktree"
    );
    assert_eq!(state.sessions[0].worktree, None);
    assert!(state.settings.onboarding_completed);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn session_record_keeps_compare_run_id_and_start_commit() {
    let mut record = session("s-1", "terminated");
    record.compare_run_id = Some("run-1".to_string());
    record.worktree = Some(SessionWorktreeRecord {
        repo_path: "/Users/dev/developer/zorvo".to_string(),
        path: "/data/worktrees/zorvo/fix-login".to_string(),
        branch: "agent/fix-login".to_string(),
        start_commit: Some("abc123".to_string()),
    });

    let value = serde_json::to_value(&record).expect("serialize");
    let back: SessionRecord = serde_json::from_value(value.clone()).expect("deserialize");

    assert_eq!(back, record);
    assert_eq!(value["compareRunId"], "run-1");
    assert_eq!(value["worktree"]["startCommit"], "abc123");
}

#[test]
fn a_bad_compare_run_id_drops_the_field_not_the_session() {
    let record: SessionRecord = serde_json::from_value(json!({
        "id": "s-1",
        "name": "Fix login",
        "profileId": "claude",
        "cwd": "/tmp/project",
        "status": "terminated",
        "createdAt": 1,
        "compareRunId": 7
    }))
    .expect("a bad compareRunId must not fail the record");

    assert_eq!(record.compare_run_id, None);
    assert_eq!(record.id, "s-1");
    assert_eq!(record.name, "Fix login");
}

#[test]
fn a_worktree_saved_before_start_commit_loads() {
    let record: SessionRecord = serde_json::from_value(json!({
        "id": "s-1",
        "name": "Fix login",
        "profileId": "claude",
        "cwd": "/tmp/project",
        "status": "terminated",
        "createdAt": 1,
        "worktree": {
            "repoPath": "/w/api",
            "path": "/data/worktrees/api/fix",
            "branch": "agent/fix"
        }
    }))
    .expect("deserialize");

    let worktree = record.worktree.expect("the worktree survives");
    assert_eq!(worktree.start_commit, None);
    assert_eq!(worktree.branch, "agent/fix");
    let saved = serde_json::to_value(&worktree).expect("serialize");
    assert!(
        saved.get("startCommit").is_none(),
        "no startCommit key is written when there is none: {saved}"
    );
}

#[test]
fn a_bad_start_commit_drops_the_field_not_the_worktree() {
    let record: SessionRecord = serde_json::from_value(json!({
        "id": "s-1",
        "name": "Fix login",
        "profileId": "claude",
        "cwd": "/tmp/project",
        "status": "terminated",
        "createdAt": 1,
        "worktree": {
            "repoPath": "/w/api",
            "path": "/data/worktrees/api/fix",
            "branch": "agent/fix",
            "startCommit": 42
        }
    }))
    .expect("deserialize");

    let worktree = record.worktree.expect("the worktree survives");
    assert_eq!(worktree.start_commit, None);
    assert_eq!(worktree.branch, "agent/fix");
    assert_eq!(worktree.path, "/data/worktrees/api/fix");
}

#[test]
fn knows_the_folder_a_saved_worktree_was_made_from() {
    let root = unique_temp_root("worktree-source");
    let source = root.join("my-app");
    fs::create_dir_all(&source).expect("create source folder");
    let store = AppStore::new(root.join("data"));
    let mut state = PersistedState {
        sessions: vec![session("s-1", "terminated")],
        ..PersistedState::default()
    };
    state.sessions[0].worktree = Some(SessionWorktreeRecord {
        repo_path: source.to_string_lossy().to_string(),
        path: root
            .join("data/worktrees/my-app/fix")
            .to_string_lossy()
            .to_string(),
        branch: "agent/fix".to_string(),
        start_commit: None,
    });
    store.save_state(&state).expect("save state");

    let fresh = AppStore::new(root.join("data"));

    assert!(fresh
        .is_known_workspace(&source.canonicalize().expect("canonical source"))
        .expect("check workspace"));
    fs::remove_dir_all(&root).ok();
}

#[test]
fn keeps_a_sessions_pin_archive_and_user_given_name() {
    let root = unique_temp_root("organize");
    let store = AppStore::new(root.clone());
    let mut state = populated_state();
    state.sessions[0].pinned = true;
    state.sessions[0].archived_at = Some(1_700_000_000_999);
    state.sessions[0].named_by_user = true;
    state.sessions[0].has_unread = true;

    store.save_state(&state).expect("save state");
    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    let loaded = store.load_state().expect("load state");

    assert_eq!(loaded, state);
    for key in [
        "\"pinned\"",
        "\"archivedAt\"",
        "\"namedByUser\"",
        "\"hasUnread\"",
    ] {
        assert!(raw.contains(key), "state.json is missing {key}: {raw}");
    }
    fs::remove_dir_all(&root).ok();
}

#[test]
fn drops_malformed_organizing_fields_but_keeps_the_saved_sessions() {
    let root = unique_temp_root("bad-organize");
    fs::create_dir_all(&root).expect("create root");
    fs::write(
        root.join("state.json"),
        r#"{"version":1,"settings":{"defaultAgentId":null,"onboardingCompleted":true},"recentFolders":[],
            "sessions":[{"id":"s-1","name":"Fix login","profileId":"claude","cwd":"/tmp/project",
                         "status":"terminated","createdAt":1,
                         "pinned":"yes","archivedAt":"2026-10-17","namedByUser":1,"hasUnread":"no"}]}"#,
    )
    .expect("write state file");
    let store = AppStore::new(root.clone());

    let state = store.load_state().expect("load state");

    assert_eq!(
        state.sessions.len(),
        1,
        "the session survives its bad fields"
    );
    assert!(!state.sessions[0].pinned);
    assert_eq!(state.sessions[0].archived_at, None);
    assert!(!state.sessions[0].named_by_user);
    assert!(!state.sessions[0].has_unread);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn worktree_roots_are_the_store_worktrees_folder_by_default() {
    let root = unique_temp_root("roots-default");
    let store = AppStore::new(root.clone());

    assert_eq!(store.worktree_roots(), vec![root.join("worktrees")]);
}

#[test]
fn worktree_roots_include_a_legacy_worktrees_folder() {
    let root = unique_temp_root("roots-legacy");
    let legacy = PathBuf::from("/data/com.agentdesktop.app/worktrees");
    let store = AppStore::new(root.clone()).with_legacy_worktrees_root(legacy.clone());

    assert_eq!(store.worktrees_root(), root.join("worktrees"));
    assert_eq!(store.worktree_roots(), vec![root.join("worktrees"), legacy]);
}

#[test]
fn settings_round_trip_appearance() {
    let root = unique_temp_root("appearance-round-trip");
    let store = AppStore::new(root.clone());
    let mut state = populated_state();
    state.settings.appearance = "light".to_string();

    store.save_state(&state).expect("save state");
    let loaded = store.load_state().expect("load state");

    assert_eq!(loaded, state);
    assert_eq!(loaded.settings.appearance, "light");
    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    assert!(
        raw.contains("\"appearance\""),
        "appearance is saved in the UI's camelCase: {raw}"
    );
    fs::remove_dir_all(&root).ok();
}

#[test]
fn settings_keep_the_secret_guard_off_and_default_it_on() {
    let root = unique_temp_root("secret-guard");
    let store = AppStore::new(root.clone());
    let mut state = populated_state();
    state.settings.secret_guard = false;

    store.save_state(&state).expect("save state");
    let loaded = store.load_state().expect("load state");

    assert!(!loaded.settings.secret_guard);
    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    assert!(raw.contains("\"secretGuard\": false"), "{raw}");

    fs::write(
        root.join("state.json"),
        r#"{"version":1,"settings":{"defaultAgentId":"claude"},"recentFolders":[],"sessions":[]}"#,
    )
    .expect("write old state");
    let old = store.load_state().expect("load old state");
    assert!(
        old.settings.secret_guard,
        "a state without it keeps the guard on"
    );
    fs::remove_dir_all(&root).ok();
}

#[test]
fn settings_keep_the_low_balance_notice_until_it_is_armed_again() {
    let root = unique_temp_root("low-balance-notified");
    let store = AppStore::new(root.clone());
    let mut state = populated_state();
    state.settings.private_low_balance_notified = true;

    store.save_state(&state).expect("save state");
    let loaded = store.load_state().expect("load state");

    assert!(loaded.settings.private_low_balance_notified);
    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    assert!(raw.contains("\"privateLowBalanceNotified\": true"), "{raw}");

    fs::write(
        root.join("state.json"),
        r#"{"version":1,"settings":{"defaultAgentId":"claude"},"recentFolders":[],"sessions":[]}"#,
    )
    .expect("write old state");
    let old = store.load_state().expect("load old state");
    assert!(
        !old.settings.private_low_balance_notified,
        "a state without it has not notified yet"
    );
    fs::remove_dir_all(&root).ok();
}

#[test]
fn state_without_appearance_loads_empty() {
    let root = unique_temp_root("no-appearance");
    fs::create_dir_all(&root).expect("create root");
    fs::write(
        root.join("state.json"),
        r#"{"version":1,"settings":{"defaultAgentId":"claude","onboardingCompleted":true},
            "recentFolders":[],"sessions":[]}"#,
    )
    .expect("write state file");
    let store = AppStore::new(root.clone());

    let state = store.load_state().expect("load state");

    assert_eq!(state.settings.appearance, "");
    assert_eq!(state.settings.default_agent_id.as_deref(), Some("claude"));
    assert!(state.settings.onboarding_completed);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn settings_keep_enabled_removed_and_versioned_agents() {
    let root = unique_temp_root("agents-in-use");
    let store = AppStore::new(root.clone());
    let mut state = populated_state();
    state.settings.enabled_agents = Some(vec!["claude-acp".to_string(), "gemini".to_string()]);
    state.settings.removed_agents = vec!["codex-acp".to_string()];
    state.settings.agent_versions =
        BTreeMap::from([("claude-acp".to_string(), "0.89.1".to_string())]);
    state.settings.notified_updates =
        BTreeMap::from([("claude-acp".to_string(), "0.90.0".to_string())]);
    state.settings.signed_in_agents = vec!["claude-acp".to_string()];

    store.save_state(&state).expect("save state");
    let loaded = store.load_state().expect("load state");

    assert_eq!(loaded, state);
    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    for key in [
        "\"enabledAgents\"",
        "\"removedAgents\"",
        "\"agentVersions\"",
        "\"notifiedUpdates\"",
        "\"signedInAgents\"",
    ] {
        assert!(raw.contains(key), "{key} is saved in camelCase: {raw}");
    }
    fs::remove_dir_all(&root).ok();

    let old_root = unique_temp_root("agents-in-use-old-file");
    fs::create_dir_all(&old_root).expect("create root");
    fs::write(
        old_root.join("state.json"),
        r#"{"version":1,"settings":{"defaultAgentId":"claude-code"},"recentFolders":[],"sessions":[]}"#,
    )
    .expect("write state file");

    let old = AppStore::new(old_root.clone())
        .load_state()
        .expect("load old state");

    assert_eq!(old.settings.enabled_agents, None);
    assert!(old.settings.removed_agents.is_empty());
    assert!(old.settings.agent_versions.is_empty());
    assert!(old.settings.notified_updates.is_empty());
    assert!(old.settings.signed_in_agents.is_empty());
    fs::remove_dir_all(&old_root).ok();
}

#[test]
fn enabled_agent_ids_defaults_to_the_three_built_ins() {
    let never_set = Settings::default();
    let chosen = Settings {
        enabled_agents: Some(vec!["opencode".to_string()]),
        ..Settings::default()
    };

    assert_eq!(
        never_set.enabled_agent_ids(),
        vec!["claude-acp", "codex-acp", "qwen-code"]
    );
    assert_eq!(chosen.enabled_agent_ids(), vec!["opencode"]);
    assert!(Settings {
        enabled_agents: Some(Vec::new()),
        ..Settings::default()
    }
    .enabled_agent_ids()
    .is_empty());
}

#[test]
fn concurrent_saves_never_share_the_scratch_file_and_leave_valid_json() {
    const WRITERS: usize = 8;
    const SAVES_PER_WRITER: usize = 40;
    let root = unique_temp_root("concurrent-saves");
    let store = AppStore::new(root.clone());

    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..WRITERS)
            .map(|writer| {
                let store = &store;
                scope.spawn(move || {
                    // Sizes differ per writer, so an interleaved write would leave broken JSON.
                    let mut state = populated_state();
                    state.sessions = (0..writer * 50 + 1)
                        .map(|n| session(&format!("w{writer}-{n}"), "terminated"))
                        .collect();
                    (0..SAVES_PER_WRITER)
                        .map(|_| store.save_state(&state))
                        .collect::<Result<Vec<_>, _>>()
                })
            })
            .collect();
        for handle in handles {
            handle
                .join()
                .expect("a writer panicked")
                .expect("a save failed");
        }
    });

    let raw = fs::read_to_string(root.join("state.json")).expect("state.json exists");
    serde_json::from_str::<serde_json::Value>(&raw).expect("state.json is valid JSON");
    assert!(
        !root.join("state.json.tmp").exists(),
        "no scratch file is left behind"
    );
    let _ = fs::remove_dir_all(&root);
}

/// A throttled save and an immediate one (or a second app instance) can write
/// the same transcript at once; each must succeed and leave a whole file.
#[test]
fn concurrent_saves_of_one_transcript_all_succeed() {
    let root = unique_temp_root("transcripts-concurrent");
    let store = std::sync::Arc::new(AppStore::new(root.clone()));
    let payloads: Vec<Vec<serde_json::Value>> = (0..8)
        .map(|n| vec![json!({ "role": "agent", "content": "x".repeat(20_000 + n) })])
        .collect();

    let handles: Vec<_> = payloads
        .iter()
        .cloned()
        .map(|messages| {
            let store = store.clone();
            std::thread::spawn(move || {
                (0..20)
                    .map(|_| store.save_transcript("s-race", &messages))
                    .collect::<Result<Vec<_>, _>>()
            })
        })
        .collect();
    for handle in handles {
        handle
            .join()
            .expect("writer thread")
            .expect("every save succeeds");
    }

    let saved = store.load_transcript("s-race").expect("load transcript");
    assert!(
        payloads.contains(&saved),
        "the file holds one whole payload"
    );
    let leftovers: Vec<_> = fs::read_dir(root.join("transcripts"))
        .expect("read transcripts dir")
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftovers.is_empty(), "no temp file is left: {leftovers:?}");
}

/// A dev build (`pnpm tauri dev`) must never write the installed app's data:
/// both share one identifier, and two processes on one data dir lose sessions.
#[test]
fn a_dev_build_keeps_its_data_beside_the_installed_apps() {
    let base = Path::new("/Users/me/Library/Application Support/xyz.zorvo.desktop");

    assert_eq!(data_dir_for(base, false), base);
    assert_eq!(
        data_dir_for(base, true),
        Path::new("/Users/me/Library/Application Support/xyz.zorvo.desktop.dev")
    );
}

#[test]
fn keeps_a_private_sessions_model_through_a_save() {
    let root = unique_temp_root("private-mode");
    let store = AppStore::new(root.clone());
    let mut state = populated_state();
    state.sessions[0].private_mode = Some(PrivateModeRecord {
        model_id: "Qwen/Qwen3.8-27B".to_string(),
        own_key: false,
        session_cap: Some(200),
    });

    store.save_state(&state).expect("save state");
    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    let loaded = store.load_state().expect("load state");

    assert_eq!(loaded, state);
    assert!(raw.contains("\"privateMode\""), "{raw}");
    assert!(raw.contains("\"modelId\""), "{raw}");
    fs::remove_dir_all(&root).ok();
}

#[test]
fn drops_a_malformed_private_mode_but_keeps_the_saved_session() {
    let root = unique_temp_root("bad-private-mode");
    fs::create_dir_all(&root).expect("create root");
    fs::write(
        root.join("state.json"),
        r#"{"version":2,"settings":{"onboardingCompleted":true},"recentFolders":[],
            "sessions":[{"id":"s-1","name":"Fix login","profileId":"qwen-code","cwd":"/tmp/project",
                         "status":"terminated","createdAt":1,"privateMode":"x"}]}"#,
    )
    .expect("write state file");
    let store = AppStore::new(root.clone());

    let state = store.load_state().expect("load state");

    assert_eq!(
        state.sessions.len(),
        1,
        "the session survives its bad privateMode"
    );
    assert_eq!(state.sessions[0].private_mode, None);
    fs::remove_dir_all(&root).ok();
}

#[test]
fn agent_tools_is_on_unless_the_state_says_off() {
    let root = unique_temp_root("agent-tools");
    fs::create_dir_all(&root).expect("create root");
    let store = AppStore::new(root.clone());
    let load = |settings: &str| {
        fs::write(
            root.join("state.json"),
            format!(r#"{{"version":1,"settings":{settings},"recentFolders":[],"sessions":[]}}"#),
        )
        .expect("write state file");
        store.load_state().expect("load state").settings
    };

    // A state written before the setting existed has it on.
    assert!(load(r#"{"onboardingCompleted":true}"#).agent_tools);
    assert!(load(r#"{"agentTools":true}"#).agent_tools);
    assert!(!load(r#"{"agentTools":false}"#).agent_tools);
    // A wrong type must not make the state unreadable, and is not a "no".
    let bad = load(r#"{"agentTools":"no","onboardingCompleted":true}"#);
    assert!(bad.agent_tools);
    assert!(bad.onboarding_completed);
    // A first run, with no state file's settings at all.
    assert!(zorvo_lib::store::Settings::default().agent_tools);

    let mut state = store.load_state().expect("load state");
    state.settings.agent_tools = false;
    store.save_state(&state).expect("save state");
    let raw = fs::read_to_string(root.join("state.json")).expect("read state file");
    assert!(
        raw.contains("\"agentTools\": false"),
        "saved in camelCase: {raw}"
    );
    assert!(!store.load_state().expect("load state").settings.agent_tools);
    fs::remove_dir_all(&root).ok();
}
