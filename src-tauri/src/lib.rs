pub mod acp;
pub mod agent_tools;
pub mod app_update;
pub mod appearance;
pub mod artifacts;
pub mod attachment_paths;
pub mod attachment_view;
pub mod attachments;
pub mod background_processes;
pub mod branch_state;
pub mod branches;
pub mod browser;
pub mod browser_commands;
pub mod browser_upload;
pub mod changes;
pub mod checkpoints;
pub mod computer_use;
pub mod data_migration;
pub mod diff_stats;
pub mod env_resolver;
pub mod file_preview;
pub mod files;
pub mod fork_handoff;
pub mod git_info;
pub mod github;
pub mod installer;
pub mod instruction_files;
pub mod media;
pub mod navigation_guard;
pub mod pasted_images;
pub mod private_mode;
pub mod profiles;
pub mod pty_session;
pub mod pull_requests;
pub mod registry;
pub mod spawn;
pub mod store;
pub mod user_profile;
pub mod windows;
pub mod workspace_files;
pub mod workspace_terminal;
pub mod workspaces;
pub mod worktrees;

use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

use acp::commands::{event_payload, ACP_EVENT};
use acp::manager::{AcpEvent, AcpManager};
use acp::terminal_auth::{sign_in_event_payload, SIGN_IN_TERMINAL_EVENT};
use installer::commands::{clean_up_at_start, versions_in_use, AppInstaller};
use installer::layout::ToolsDir;
use profiles::{agent_profiles, AgentProfile};
use pty_session::{PtyEvent, PtySessionManager};
use registry::{Catalog, AGENT_PROFILES_CHANGED};
use store::{AppStore, PersistedState};
use workspace_terminal::{event_payload as workspace_terminal_payload, pty_event_route, PtyRoute};
use workspaces::{default_workspace_root, list_workspaces_in, Workspace};

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
//
// Commands without `async` run on the main thread in Tauri 2. Commands that may
// resolve the login-shell environment or wait on a child process are marked
// `async` so they run on the async runtime and cannot freeze the window.
//
// `send_input` stays sync deliberately. It carries the keystrokes of a sign-in
// terminal and of a workspace shell, where typing order matters most. It only
// enqueues them to the PTY's writer thread, which drains the queue in order, so
// it never blocks on a full PTY input buffer. Marking it `async` would run
// keystrokes on a thread pool, where concurrent calls could reach the PTY out
// of order.

#[tauri::command]
fn send_input(
    state: State<'_, PtySessionManager>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    state.write_stdin(&session_id, &data)
}

#[tauri::command]
fn resize_session(
    state: State<'_, PtySessionManager>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    state.resize(&session_id, cols, rows)
}

/// The agents the app can run, at the versions the user has in use. With
/// `refresh`, the login shell's PATH and the global npm packages are read
/// afresh and the registry is refetched, so an agent installed or published
/// while the app runs is found. A failed fetch keeps the cached catalog.
#[tauri::command(async)]
fn get_agent_profiles(
    store: State<'_, AppStore>,
    refresh: Option<bool>,
) -> Result<Vec<AgentProfile>, String> {
    if refresh.unwrap_or(false) {
        // A failed re-read leaves detection on the process PATH; it is not fatal.
        let env = env_resolver::refresh_user_env().unwrap_or_else(|error| {
            eprintln!("Could not re-read the login shell environment: {error}");
            Default::default()
        });
        registry::refresh_catalog(registry::catalog(), &env, true);
    }
    Ok(agent_profiles(&versions_in_use(&store)))
}

/// Re-reads the login shell's environment and nothing else, so a key exported in the shell's
/// startup files after Zorvo started reaches the next agent that starts. Unlike
/// `get_agent_profiles` with `refresh` it fetches no registry and runs no `npm`. The webview
/// sends nothing and gets nothing back: the environment itself never leaves the backend.
#[tauri::command(async)]
fn refresh_login_env() -> Result<(), String> {
    env_resolver::refresh_user_env().map(drop)
}

/// Every agent in the registry with where it stands on this Mac, for the
/// catalog screen. Unlike the profiles it includes agents that are waiting out
/// the seven-day wait or have no build for this Mac.
#[tauri::command(async)]
fn get_agent_catalog(
    store: State<'_, AppStore>,
) -> Result<registry::catalog_view::AgentCatalog, String> {
    let versions = versions_in_use(&store);
    Ok(profiles::with_system_tools(|catalog, tools| {
        catalog.catalog_view(tools, &versions)
    }))
}

/// The agents' logos as `{id: data URL}` (SVG). The webview makes no network
/// requests, so the backend caches them from the registry CDN and ships a copy.
#[tauri::command(async)]
fn get_agent_icons() -> std::collections::BTreeMap<String, String> {
    registry::catalog().icon_data_urls()
}

/// Reads the global npm packages and, when the last fetch is a day old,
/// the registry, on its own thread so startup never waits on `npm` or the
/// network. The UI is told to reload its profiles only when they changed.
/// Then deletes the installs no enabled agent uses any more.
fn refresh_catalog_in_background(app: AppHandle) {
    std::thread::spawn(move || {
        // Also warms the login-shell environment for the first session spawn.
        let env = env_resolver::cached_user_env().unwrap_or_else(|error| {
            eprintln!("Could not read the login shell environment: {error}");
            Default::default()
        });
        if registry::refresh_catalog(registry::catalog(), &env, false) {
            let _ = app.emit(AGENT_PROFILES_CHANGED, ());
        }
        clean_up_at_start(&app);
    });
}

/// Lists the project folders under `$HOME/developer` the UI can spawn into.
///
/// Reading the directory touches the filesystem, so this stays off the main thread.
#[tauri::command(async)]
fn list_workspaces() -> Result<Vec<Workspace>, String> {
    match default_workspace_root() {
        Some(root) => Ok(list_workspaces_in(&root)),
        None => Err("HOME is not set, cannot locate workspaces".to_string()),
    }
}

#[tauri::command(async)]
fn terminate_session(
    state: State<'_, PtySessionManager>,
    session_id: String,
) -> Result<(), String> {
    state.kill_session(&session_id)
}

/// Loads the persisted app state, or the default state on a first launch.
///
/// The event for a tool call the webview has to answer, and the one that
/// says a call ended without an answer (a timeout, the agent's cancel, or its
/// session stopping).
const AGENT_TOOL_CALL_EVENT: &str = "agent-tool-call";
const AGENT_TOOL_CALL_ENDED_EVENT: &str = "agent-tool-call-ended";

/// Starts the tool server the agents reach through the bridge. When it cannot
/// start (the socket cannot be bound), the app runs without it: one line on
/// stderr, and a disabled instance that gives every session no server.
fn start_agent_tools(app: &AppHandle, data_dir: &std::path::Path) -> Arc<agent_tools::AgentTools> {
    let calls = app.clone();
    let ended = app.clone();
    let started = std::env::current_exe()
        .map_err(|e| format!("cannot find the running program: {e}"))
        .and_then(|bridge| {
            agent_tools::AgentTools::start(
                data_dir,
                bridge,
                move |call| {
                    let _ = calls.emit(AGENT_TOOL_CALL_EVENT, call);
                },
                move |call_id| {
                    browser_commands::call_ended(&ended, &call_id);
                    let _ = ended.emit(
                        AGENT_TOOL_CALL_ENDED_EVENT,
                        serde_json::json!({ "callId": call_id }),
                    );
                },
            )
        });
    started.unwrap_or_else(|error| {
        eprintln!("Zorvo's agent tools are off: {error}");
        agent_tools::AgentTools::disabled()
    })
}

/// Starts what answers computer-use calls and joins it to the tool server.
/// Its events go to the webview; an agent's name comes from the registry.
fn start_screen_server(
    app: &AppHandle,
    state: Arc<computer_use::ComputerUse>,
) -> Arc<computer_use::ScreenServer> {
    let events = app.clone();
    let names = app.clone();
    let mut hooks = computer_use::Hooks::system(move |event, payload| {
        use computer_use::server::{
            ACTIVITY_EVENT, CHANGED_EVENT, NOTICE_EVENT, REQUEST_ENDED_EVENT, REQUEST_EVENT,
        };
        // Each event is emitted under its own name, never a name passed in.
        let _ = match event {
            REQUEST_EVENT => events.emit(REQUEST_EVENT, payload),
            REQUEST_ENDED_EVENT => events.emit(REQUEST_ENDED_EVENT, payload),
            CHANGED_EVENT => events.emit(CHANGED_EVENT, payload),
            NOTICE_EVENT => events.emit(NOTICE_EVENT, payload),
            ACTIVITY_EVENT => {
                computer_use::pill::note(&events, payload.clone());
                events.emit(ACTIVITY_EVENT, payload)
            }
            _ => Ok(()),
        };
    });
    // The pill stays while a read runs, and counts down from its end.
    let pill_owner = app.clone();
    hooks.read_ended = Box::new(move || computer_use::pill::ended(&pill_owner));
    hooks.agent_name = Box::new(move |profile_id| {
        let versions = names
            .state::<store::AppStore>()
            .load_state()
            .map(|state| state.settings.agent_versions)
            .unwrap_or_default();
        profiles::agent_name(profile_id, &versions)
    });
    let server = computer_use::ScreenServer::new(state, hooks);
    server.attach(&app.state::<Arc<agent_tools::AgentTools>>());
    server
}

/// Ends every agent and terminal a previous UI left running, and closes the native views it
/// placed (`close_native_views`). The UI calls this
/// when it loads: a webview reload leaves the backend (and its agents) running,
/// but the new UI knows none of them and shows their sessions as ended, so they
/// would only linger, holding sessions the UI may resume in a new process.
/// Workspace shells go with the processes under them: the new UI has no tabs
/// for them. Returns how many sessions are being ended.
///
/// Sync on purpose, like `send_input`: sync commands run on the main thread in
/// the order the webview sent them, so the list is taken before any session
/// the new UI starts later is registered, and only the listed ones are ended.
/// The ending itself (`ps`, kills) runs on its own thread, off the main one.
#[tauri::command]
fn end_orphaned_sessions(
    app: AppHandle,
    pty: State<'_, PtySessionManager>,
    acp: State<'_, acp::manager::AcpManager>,
    private: State<'_, private_mode::service::PrivateMode>,
    tools: State<'_, Arc<agent_tools::AgentTools>>,
) -> usize {
    // The new page starts with no artifact box and no Browser panel; nothing it asks for later
    // can be closed by this, since the closes run on the main thread in the order they come.
    close_native_views(&app);
    #[cfg(all(target_os = "macos", debug_assertions))]
    browser::frontend_ready(&app);
    let terminals = pty.session_ids();
    // Agent sessions are taken off the routes here, not just listed: the new UI
    // reopens a saved session under the same app session id, and that one
    // must not be what the thread below ends. (PTY ids are never reused.)
    let agent_ids = acp.session_ids();
    let agents: Vec<_> = agent_ids
        .iter()
        .map(|id| {
            private.release_proxy_token(id);
            (id.clone(), acp.detach(id))
        })
        .collect();
    // The new UI reopens these under the same ids and is issued fresh tokens.
    agent_ids.iter().for_each(|id| {
        tools.forget(id);
        browser_commands::forget(&app, id);
    });
    let count = terminals.len() + agents.len();
    std::thread::spawn(move || {
        workspace_terminal::end_sessions(&app.state::<PtySessionManager>(), &terminals);
        // A capped session keeps its limit, as it does on Stop: the new UI reopens it under the
        // same id, and ending the limit here would race that reopen and delete the key it just
        // took over. A session nobody reopens is swept by the Worker after 24 hours.
        agents.into_iter().for_each(|(_, session)| session.end());
    });
    count
}

/// Reads the state file from disk, so it stays off the main thread.
#[tauri::command(async)]
fn load_app_state(store: State<'_, AppStore>) -> Result<PersistedState, String> {
    store.load_state()
}

/// The name of the file an unreadable `state.json` was moved aside as in this run, once, so
/// the window can tell the user where their old sessions are.
#[tauri::command]
fn take_lost_state_file(store: State<'_, AppStore>) -> Option<String> {
    store.take_lost_state_file()
}

/// Persists the app state atomically, replacing the previous file.
#[tauri::command(async)]
fn save_app_state(
    store: State<'_, AppStore>,
    computer_use: State<'_, Arc<computer_use::ComputerUse>>,
    screen: State<'_, Arc<computer_use::ScreenServer>>,
    state: PersistedState,
) -> Result<(), String> {
    store.save_state(&state)?;
    // The gate reads the switch on every call, so it follows each save. Off
    // stops computer use at once, and ends what every session was allowed.
    let is_on = state.settings.computer_use && cfg!(target_os = "macos");
    computer_use.set_enabled(is_on);
    if !is_on {
        screen.switched_off();
    }
    Ok(())
}

/// Loads a session's chat transcript, empty when the session has no messages yet.
#[tauri::command(async)]
fn load_transcript(
    store: State<'_, AppStore>,
    session_id: String,
) -> Result<Vec<serde_json::Value>, String> {
    store.load_transcript(&session_id)
}

/// Saves a session's chat transcript, replacing the previous copy atomically, and
/// returns how many bytes it wrote.
#[tauri::command(async)]
fn save_transcript(
    store: State<'_, AppStore>,
    session_id: String,
    messages: Vec<serde_json::Value>,
) -> Result<usize, String> {
    store.save_transcript(&session_id, &messages)
}

/// Deletes a session's chat transcript; an already-missing transcript succeeds.
#[tauri::command(async)]
fn delete_transcript(
    app: AppHandle,
    store: State<'_, AppStore>,
    session_id: String,
) -> Result<(), String> {
    browser_commands::forget(&app, &session_id);
    browser::close_session(&app, session_id.clone());
    store.delete_transcript(&session_id)
}

/// Writes a fork handoff document under the app data dir and returns its absolute path.
///
/// The frontend then starts a new session whose first prompt points the agent at it.
#[tauri::command(async)]
fn write_fork_handoff(
    app: AppHandle,
    handoff_id: String,
    content: String,
) -> Result<String, String> {
    let root = app_data_dir(&app).map_err(|e| format!("Cannot locate the app data dir: {e}"))?;
    let path = fork_handoff::write_handoff(&root, &handoff_id, &content)?;
    path.into_os_string()
        .into_string()
        .map_err(|p| format!("Handoff path is not valid UTF-8: {}", p.to_string_lossy()))
}

/// The bundled MCP script in a packaged app, with the source tree as a dev fallback.
fn private_mcp_script(app: &AppHandle) -> Option<std::path::PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join("resources/zorvo-private-mcp.mjs"));
        candidates.push(dir.join("_up_/resources/zorvo-private-mcp.mjs"));
    }
    candidates.push(
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources/zorvo-private-mcp.mjs"),
    );
    candidates.into_iter().find(|path| path.is_file())
}

/// The app's data dir; a debug build (`pnpm tauri dev`) gets its own, so
/// testing never writes the installed app's sessions.
fn app_data_dir(app: &AppHandle) -> tauri::Result<std::path::PathBuf> {
    let base = app.path().app_data_dir()?;
    Ok(store::data_dir_for(&base, cfg!(debug_assertions)))
}

/// Tells the user that their Agent Desktop sessions were not brought over.
///
/// A failed copy must not stop the app from starting, but a Finder-launched
/// app has no visible stderr, so the error is shown in a native dialog.
fn report_migration_failure(app: &AppHandle, error: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    eprintln!("Could not copy data from Agent Desktop: {error}");
    app.dialog()
        .message(format!(
            "Zorvo could not bring over your sessions from Agent Desktop. \
             It will try again the next time it opens.\n\n{error}"
        ))
        .title("Sessions not copied")
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
}

/// WKWebView turns `--flag` into an en dash and straight quotes into curly
/// ones unless the app's defaults say otherwise.
#[cfg(target_os = "macos")]
const WEB_TEXT_SUBSTITUTION_KEYS: [&str; 4] = [
    "WebAutomaticDashSubstitutionEnabled",
    "WebAutomaticQuoteSubstitutionEnabled",
    "WebAutomaticTextReplacementEnabled",
    "WebAutomaticSpellingCorrectionEnabled",
];

/// Registers the WebView text-substitution defaults as off for the whole app.
#[cfg(target_os = "macos")]
fn disable_web_text_substitutions() {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{NSDictionary, NSNumber, NSString, NSUserDefaults};

    let keys: Vec<Retained<NSString>> = WEB_TEXT_SUBSTITUTION_KEYS
        .iter()
        .map(|key| NSString::from_str(key))
        .collect();
    let values: Vec<Retained<AnyObject>> = keys
        .iter()
        .map(|_| Retained::from(NSNumber::new_bool(false)))
        .collect();
    let key_refs: Vec<&NSString> = keys.iter().map(|key| &**key).collect();
    let value_refs: Vec<&AnyObject> = values.iter().map(|value| &**value).collect();
    let registration = NSDictionary::<NSString, AnyObject>::from_slices(&key_refs, &value_refs);

    // SAFETY: the dictionary is keyed by NSString and holds objects, as the
    // method requires; registered values are never written to the user's defaults.
    unsafe { NSUserDefaults::standardUserDefaults().registerDefaults(&registration) };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Every process Zorvo starts gives up its macOS grants (spawn module).
    if let Ok(exe) = std::env::current_exe() {
        spawn::set_trampoline(exe);
    }
    #[cfg(target_os = "macos")]
    disable_web_text_substitutions();

    let app_handle_holder: Arc<std::sync::Mutex<Option<AppHandle>>> =
        Arc::new(std::sync::Mutex::new(None));
    let holder_clone = Arc::clone(&app_handle_holder);

    let manager = PtySessionManager::new(Box::new(move |event| {
        if let Ok(guard) = holder_clone.lock() {
            if let Some(app) = guard.as_ref() {
                let session_id = match &event {
                    PtyEvent::Output { session_id, .. } | PtyEvent::Exit { session_id, .. } => {
                        session_id
                    }
                };
                // Only sign-in terminals (an agent's, or GitHub's) and workspace shells start a PTY; any
                // other id has no listener.
                match pty_event_route(session_id) {
                    Some(PtyRoute::SignIn) => {
                        let _ = app.emit(SIGN_IN_TERMINAL_EVENT, sign_in_event_payload(&event));
                    }
                    Some(PtyRoute::GithubSignIn) => {
                        let _ = app.emit(github::SIGN_IN_EVENT, sign_in_event_payload(&event));
                    }
                    Some(PtyRoute::Workspace) => {
                        let _ = app.emit(
                            workspace_terminal::EVENT,
                            workspace_terminal_payload(&event),
                        );
                    }
                    None => {}
                }
            }
        }
    }));

    let acp_holder = Arc::clone(&app_handle_holder);
    // The loopback proxy private launches talk to. It starts on the first private launch; its
    // tokens go when their session exits, and the listener goes with the app.
    let private_proxy = Arc::new(private_mode::proxy::PrivateProxy::new());
    let proxy_for_events = Arc::clone(&private_proxy);
    let acp_manager = AcpManager::new(Box::new(move |event| {
        if let AcpEvent::Exited { session_id, .. } = &event {
            proxy_for_events.release(session_id);
        }
        if let Some(app) = acp_holder.lock().ok().and_then(|guard| guard.clone()) {
            // An agent that exited makes no more calls: whatever still holds its
            // session's token (a process it left behind) must not speak for it.
            if let AcpEvent::Exited { session_id, .. } = &event {
                if let Some(tools) = app.try_state::<Arc<agent_tools::AgentTools>>() {
                    tools.forget(session_id);
                }
                browser_commands::forget(&app, session_id);
            }
            let payload = event_payload(&event);
            if payload["sessionId"]
                .as_str()
                .is_some_and(|id| id.starts_with("auth:"))
            {
                // Login consent is ephemeral and only belongs in the sign-in window.
                let _ = app.emit_to("main", "acp-auth-event", payload);
            } else {
                let _ = app.emit(ACP_EVENT, payload);
            }
        }
    }));
    // Agent tools accept a session's token only from its agent process or
    // below it, so they learn each session's process as it starts.
    let process_holder = Arc::clone(&app_handle_holder);
    acp_manager.set_process_listener(Arc::new(move |session_id, pid| {
        let Some(app) = process_holder.lock().ok().and_then(|guard| guard.clone()) else {
            return;
        };
        let Some(process) = agent_tools::peer::ProcessId::of(pid as i32) else {
            return;
        };
        if let Some(tools) = app.try_state::<Arc<agent_tools::AgentTools>>() {
            tools.bind_process(session_id, process);
        }
    }));
    let proxy_for_setup = Arc::clone(&private_proxy);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(navigation_guard::plugin())
        // Videos for the main webview: only tokens a command made, read in byte ranges off the
        // main thread (`media.rs`).
        .register_asynchronous_uri_scheme_protocol(media::SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            std::thread::spawn(move || {
                let tokens = app.state::<media::MediaTokens>();
                responder.respond(media::respond(&tokens, &request));
            });
        })
        .manage(manager)
        .manage(acp_manager)
        .manage(app_update::PendingAppUpdate::default())
        .setup(move |app| {
            if let Ok(mut guard) = app_handle_holder.lock() {
                *guard = Some(app.handle().clone());
            }

            // Persistence lives in the platform app-data directory, which only
            // exists once the app handle does, so the store is built here.
            let data_dir = app_data_dir(app.handle()).map_err(|e| {
                format!(
                    "Failed to resolve the app data directory for persisted state: {}",
                    e
                )
            })?;
            // Before anything resolves a profile, so Zorvo's installs are seen.
            installer::set_tools_dir(ToolsDir::new(&data_dir));
            app.manage(AppInstaller::new(ToolsDir::new(&data_dir)));
            // Reads two small files; fetching and `npm` wait for the thread below.
            registry::install(Catalog::open(data_dir.clone(), registry::BUNDLED_HISTORY));
            // An agent's top-up ask goes to the main window only; a popout gets it in its snapshot.
            let topup_app = app.handle().clone();
            proxy_for_setup
                .topup_requests()
                .set_sink(Box::new(move |request| {
                    let _ = topup_app.emit_to(
                        "main",
                        // The literal the contract test reads; `TOPUP_REQUEST_EVENT` holds the same name.
                        "private-topup-request",
                        request,
                    );
                }));
            // Builds clients only. The UI's first `private_status`, sent at start for
            // every user, reads the Keychain items; the Worker is asked only once this
            // Mac has a device.
            app.manage(private_mode::commands::private_mode_for(
                &data_dir,
                proxy_for_setup,
                private_mcp_script(app.handle()),
            ));
            app.manage(start_agent_tools(app.handle(), &data_dir));
            let computer_use_dir = data_dir.clone();
            let (store, migration) = data_migration::open_store(data_dir);
            // Scratch files a crashed save left behind can be a whole transcript each; no transcript is touched.
            store.clean_stale_transcripts(std::time::Duration::from_secs(24 * 60 * 60));
            app.manage(store);
            app.manage(browser_commands::BrowserPermissions::default());
            app.manage(Arc::new(browser::history::BrowserHistory::new(
                app.state::<store::AppStore>().root(),
            )));
            // Off until the saved switch says otherwise; no driver starts here.
            let computer_use_on = app
                .state::<store::AppStore>()
                .load_state()
                .is_ok_and(|state| state.settings.computer_use && cfg!(target_os = "macos"));
            let screen_state = Arc::new(computer_use::ComputerUse::new(
                computer_use_dir.clone(),
                computer_use_on,
            ));
            app.manage(Arc::clone(&screen_state));
            app.manage(computer_use::pill::Pill::default());
            app.manage(start_screen_server(app.handle(), screen_state));
            // Images left for command-path agents by sessions long gone.
            std::thread::spawn(move || computer_use::images::sweep_old(&computer_use_dir));
            let artifact_store = Arc::new(artifacts::store::ArtifactStore::new(
                app.state::<store::AppStore>().root().join("artifacts"),
            ));
            let known_workspaces = app.handle().clone();
            let thumbs_dir = app.state::<store::AppStore>().root().join("canvas-thumbs");
            // Pictures of canvas artboards, and those no shown canvas listed for a month.
            let swept = thumbs_dir.clone();
            std::thread::spawn(move || {
                let _ = std::fs::create_dir_all(&swept);
                artifacts::render::sweep_thumbs(&swept, std::time::SystemTime::now());
            });
            app.manage(artifacts::commands::Thumbs::default());
            let served = Arc::new(artifacts::protocol::Served {
                store: Arc::clone(&artifact_store),
                thumbs: thumbs_dir,
                is_known: Arc::new(move |path| {
                    known_workspaces
                        .state::<store::AppStore>()
                        .is_known_workspace(path)
                        .unwrap_or(false)
                }),
            });
            app.manage(Arc::clone(&served));
            app.manage(artifact_store);
            // Motion renders: one worker thread, and `render_motion`/`render_status` answered by it.
            let motion_renderer =
                artifacts::motion_render::MotionRenderer::start(app.handle().clone(), served);
            artifacts::motion_tools::MotionServer::new(Arc::clone(&motion_renderer))
                .attach(&app.state::<Arc<agent_tools::AgentTools>>());
            app.manage(motion_renderer);
            app.manage(media::MediaTokens::default());
            if let Err(error) = migration {
                report_migration_failure(app.handle(), &error);
            }

            // Apply the saved appearance before any window content is shown. A
            // load error leaves the system theme; the UI reports load failures.
            if let Ok(state) = app.state::<store::AppStore>().load_state() {
                app.handle()
                    .set_theme(appearance::theme_for(&state.settings.appearance));
            }

            // Pasted images older than a month; off the main thread, since it lists a folder.
            let pasted = pasted_images::pasted_dir(&app.state::<store::AppStore>());
            std::thread::spawn(move || {
                pasted_images::sweep_old(
                    &pasted,
                    std::time::SystemTime::now(),
                    pasted_images::MAX_AGE,
                );
            });

            // Artifact folders of sessions that no longer exist. Skipped when the
            // state cannot be read, was lost not long ago or lists no session: all
            // would look orphaned.
            let known_sessions =
                artifacts::commands::sessions_to_keep(&app.state::<store::AppStore>());
            if let Some(known_sessions) = known_sessions {
                let artifacts =
                    Arc::clone(app.state::<Arc<artifacts::store::ArtifactStore>>().inner());
                std::thread::spawn(move || {
                    artifacts.sweep_orphans(
                        &known_sessions,
                        std::time::SystemTime::now(),
                        artifacts::commands::SWEEP_MIN_AGE,
                    );
                });
            }

            #[cfg(debug_assertions)]
            if std::env::var_os("ZORVO_BROWSER_SMOKE_URL").is_some() {
                let app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let result = tokio::time::timeout(
                        std::time::Duration::from_secs(120),
                        browser::smoke(&app),
                    )
                    .await
                    .unwrap_or_else(|_| {
                        Err("Native browser smoke exceeded its 120-second deadline.".into())
                    });
                    let passed = result.as_ref().is_ok_and(|value| value["status"] == "pass");
                    if let Ok(path) = std::env::var("ZORVO_BROWSER_SMOKE_OUTPUT") {
                        let _ = std::fs::write(
                            path,
                            serde_json::to_vec_pretty(&result).unwrap_or_default(),
                        );
                    }
                    app.exit(if passed { 0 } else { 1 });
                });
            }
            refresh_catalog_in_background(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            browser_commands::browser_execute,
            browser_commands::browser_pick,
            browser_commands::browser_site_info,
            browser_commands::browser_site_clear,
            browser_commands::browser_new_tab,
            browser_commands::browser_zoom,
            browser_commands::browser_history,
            browser_commands::browser_history_clear,
            browser_commands::browser_agent_execute,
            browser_commands::browser_permission,
            browser_commands::browser_file_permission,
            browser_commands::browser_close_session,
            browser_commands::browser_catalog,
            browser_commands::browser_permission_status,
            browser::browser_bounds,
            artifacts::commands::artifact_show,
            artifacts::visual_commands::visual_show,
            artifacts::visual_commands::visual_read,
            artifacts::visual_commands::visual_sweep,
            artifacts::visual_commands::visual_copy_session,
            artifacts::visual_commands::visual_paths,
            artifacts::visual_commands::visual_export,
            artifacts::visual_commands::visual_copy_image,
            artifacts::commands::artifact_list,
            artifacts::commands::canvas_show,
            artifacts::ds_commands::design_systems_list,
            artifacts::ds_commands::design_system_show,
            artifacts::ds_commands::ds_read,
            artifacts::ds_commands::ds_forget,
            artifacts::ds_commands::ds_view_show,
            artifacts::ds_commands::ds_view_apply,
            artifacts::ds_commands::ds_source_state,
            artifacts::ds_commands::ds_comment_mode,
            artifacts::ds_commands::ds_view_marks,
            artifacts::motion_commands::motion_show,
            artifacts::motion_commands::video_show,
            artifacts::motion_commands::motion_read,
            artifacts::motion_commands::motion_view_show,
            artifacts::motion_commands::motion_view_apply,
            artifacts::motion_commands::motion_view_command,
            artifacts::motion_commands::motion_export,
            artifacts::motion_commands::motion_render_cancel,
            artifacts::motion_commands::media_forget,
            media::media_url_for_file,
            media::media_url_for_video,
            media::media_url_for_render,
            artifacts::commands::canvas_read,
            artifacts::commands::canvas_thumbs,
            artifacts::commands::canvas_export,
            artifacts::commands::canvas_forget,
            artifacts::commands::artifact_rename,
            artifacts::commands::artifact_delete,
            artifacts::commands::artifact_delete_session,
            artifacts::commands::artifact_export,
            artifacts::commands::artifact_view_show,
            artifacts::commands::canvas_view_show,
            artifacts::commands::canvas_view_apply,
            artifacts::commands::canvas_view_command,
            artifacts::commands::artifact_view_bounds,
            artifacts::commands::artifact_view_hide,
            artifacts::commands::artifact_view_close,
            artifacts::commands::artifact_comment_mode,
            artifacts::commands::artifact_view_marks,
            artifacts::commands::canvas_comment_mode,
            artifacts::commands::canvas_view_marks,
            app_update::app_update_check,
            app_update::app_update_install,
            app_update::app_update_restart,
            app_update::app_restart,
            computer_use::commands::computer_use_status,
            computer_use::commands::computer_use_request_permissions,
            computer_use::commands::computer_use_open_pane,
            computer_use::commands::computer_use_reset_permissions,
            computer_use::commands::computer_use_answer,
            computer_use::commands::computer_use_state,
            computer_use::commands::computer_use_revoke,
            computer_use::commands::computer_use_pill_state,
            get_agent_profiles,
            refresh_login_env,
            get_agent_catalog,
            get_agent_icons,
            list_workspaces,
            send_input,
            workspace_terminal::workspace_terminal_open,
            workspace_terminal::workspace_terminal_close,
            workspace_terminal::workspace_terminal_is_busy,
            resize_session,
            terminate_session,
            end_orphaned_sessions,
            background_processes::background_processes,
            background_processes::stop_background_process,
            load_app_state,
            take_lost_state_file,
            save_app_state,
            load_transcript,
            save_transcript,
            delete_transcript,
            windows::open_session_window,
            windows::reveal_in_finder,
            windows::reveal_file_in_finder,
            windows::open_external_url,
            files::list_directory,
            files::open_path,
            files::read_workspace_file,
            file_preview::read_workspace_preview,
            files::remember_workspace,
            attachments::attachment_preview,
            attachment_view::read_attachment_file,
            attachment_view::read_attachment_preview,
            pasted_images::save_pasted_image,
            workspace_files::workspace_files,
            git_info::workspace_details,
            branches::list_branches,
            branches::switch_branch,
            pull_requests::session_pull_request,
            pull_requests::repo_pull_requests,
            pull_requests::workspace_pull_requests,
            changes::session_changes,
            changes::session_file_diff,
            diff_stats::session_diff_targets,
            diff_stats::session_diff_stats,
            branch_state::session_branch_state,
            diff_stats::session_diff_stats_since,
            changes::commit_session_changes,
            changes::discard_session_change,
            checkpoints::create_turn_checkpoint,
            checkpoints::restore_turn_checkpoint,
            worktrees::create_session_worktree,
            worktrees::remove_session_worktree,
            attachment_paths::worktree_attachment_paths,
            user_profile::get_user_profile,
            github::github_status,
            github::github_start_sign_in,
            write_fork_handoff,
            acp::commands::acp_prewarm_agent,
            acp::commands::acp_start_session,
            acp::commands::acp_reopen_session,
            acp::commands::acp_import_session,
            acp::commands::acp_list_sessions,
            acp::commands::acp_authenticate,
            acp::commands::acp_cancel_authentication,
            acp::commands::acp_logout,
            acp::commands::acp_probe_agent,
            acp::commands::acp_probe_sign_in,
            acp::commands::acp_fork_session,
            acp::commands::acp_start_terminal_sign_in,
            acp::commands::acp_start_agent_setup,
            acp::commands::acp_cancel_terminal_sign_in,
            acp::commands::acp_prompt,
            acp::commands::acp_cancel,
            acp::commands::acp_end_agent,
            acp::commands::acp_respond_permission,
            acp::commands::acp_respond_elicitation,
            acp::commands::acp_reopen_elicitation_url,
            acp::commands::acp_set_mode,
            acp::commands::acp_set_model,
            acp::commands::acp_set_config_option,
            acp::commands::acp_delete_session,
            acp::commands::acp_set_title,
            acp::commands::acp_cancel_work,
            acp::commands::acp_qwen_last_api_error,
            acp::commands::acp_context_usage,
            acp::commands::acp_agent_tasks,
            instruction_files::instruction_files,
            acp::commands::acp_stop_session,
            agent_tools::commands::agent_tool_respond,
            installer::commands::install_agent,
            installer::commands::update_agent,
            installer::commands::install_runtime,
            installer::commands::cancel_agent_install,
            installer::commands::remove_agent_install,
            private_mode::commands::private_status,
            private_mode::commands::private_check_own_key,
            private_mode::commands::private_set_own_key,
            private_mode::commands::private_remove_own_key,
            private_mode::commands::private_stock,
            private_mode::commands::private_models,
            private_mode::commands::private_create_topup,
            private_mode::commands::private_open_checkout,
            private_mode::commands::private_topup_status,
            private_mode::commands::private_cancel_topup,
            private_mode::commands::private_redeem_promo,
            private_mode::commands::private_recovery_code,
            private_mode::commands::private_mark_recovery,
            private_mode::commands::private_recover,
            private_mode::commands::private_forget_device,
            private_mode::commands::private_verify,
            private_mode::commands::private_session_usage,
            private_mode::commands::private_raise_session_cap,
            private_mode::commands::private_take_session_cap_reset,
            private_mode::commands::private_answer_topup_request,
            private_mode::commands::private_forget_session
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Workspace shells go with their whole process tree, so a `nohup`ed
            // job they started does not outlive Zorvo; other sessions are only killed.
            if let tauri::RunEvent::Exit = event {
                let pty = app.state::<PtySessionManager>();
                workspace_terminal::end_all_sessions(&pty);
                app.state::<Arc<agent_tools::AgentTools>>().shutdown();
                app.state::<Arc<computer_use::ComputerUse>>().stop_driver();
                close_native_views(app);
            }
        });
}

/// Closes every native view drawn over the main webview: the artifact view and the Browser
/// panel's pages. They belong to the page that placed them, so they go when Zorvo exits and
/// when a reloaded page starts; otherwise a view stays drawn over the new page at its old
/// place, with no box under it and nothing that could close it.
fn close_native_views(app: &AppHandle) {
    artifacts::view::close(app);
    browser::close_all(app);
}

/// The native views have no test window to be drawn in here, so these read the wiring itself: a
/// reload that left the artifact view on screen came from the sweep closing only some of them.
#[cfg(test)]
mod native_view_tests {
    const SOURCE: &str = include_str!("lib.rs");

    /// The body of the top-level `fn name`, up to the closing brace at the start of a line.
    fn body_of(name: &str) -> &'static str {
        let start = [format!("\nfn {name}("), format!("\npub fn {name}(")]
            .iter()
            .find_map(|head| SOURCE.find(head.as_str()))
            .unwrap_or_else(|| panic!("no fn {name} in lib.rs"));
        let rest = &SOURCE[start..];
        let end = rest.find("\n}\n").expect("the end of the fn");
        &rest[..end]
    }

    #[test]
    fn a_reloaded_page_and_an_exit_close_the_same_native_views() {
        assert!(body_of("end_orphaned_sessions").contains("close_native_views(&app);"));
        assert!(body_of("run").contains("close_native_views(app);"));
        let closes = body_of("close_native_views");
        for call in ["artifacts::view::close(app);", "browser::close_all(app);"] {
            assert!(
                closes.contains(call),
                "close_native_views does not call {call}"
            );
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::{disable_web_text_substitutions, WEB_TEXT_SUBSTITUTION_KEYS};
    use objc2_foundation::{NSNumber, NSString, NSUserDefaults};

    #[test]
    fn web_view_text_substitutions_are_registered_off() {
        disable_web_text_substitutions();

        let defaults = NSUserDefaults::standardUserDefaults();
        for key in WEB_TEXT_SUBSTITUTION_KEYS {
            let value = defaults.objectForKey(&NSString::from_str(key));
            let is_false = value
                .and_then(|value| value.downcast::<NSNumber>().ok())
                .map(|number| number.boolValue());
            assert_eq!(is_false, Some(false), "{key} should be registered as false");
        }
    }
}
