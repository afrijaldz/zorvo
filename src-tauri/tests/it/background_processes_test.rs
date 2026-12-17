use std::collections::HashMap;
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use crate::common::{eventually, is_alive};
use zorvo_lib::background_processes::{
    display_command, parse_etime, parse_lsof_ports, parse_ps, scan, select_tasks, stop, subtree_of,
    subtrees_of, terminate, ProcessRow, TaskProcess,
};

fn row(pid: u32, ppid: u32, command: &str) -> ProcessRow {
    ProcessRow {
        pid,
        ppid,
        // Not its own group: only the tests that say so are group leaders.
        pgid: 1,
        elapsed_secs: 60,
        command: command.to_string(),
    }
}

/// An agent (10) running a dev server through a shell (11), an MCP server
/// (20) and an interactive shell (30) that itself runs a shell (31); 40 is
/// outside every session.
fn tree() -> Vec<ProcessRow> {
    vec![
        row(1, 0, "/sbin/launchd"),
        // The agent has run longer than anything it started.
        ProcessRow {
            elapsed_secs: 600,
            ..row(10, 1, "/usr/bin/agent --acp")
        },
        row(11, 10, "/bin/zsh -c npm run dev"),
        row(12, 11, "npm run dev"),
        row(13, 12, "node vite"),
        row(20, 10, "node mcp-server.js"),
        row(30, 10, "-zsh"),
        row(31, 30, "bash -c ls"),
        row(40, 1, "/bin/zsh -c make"),
    ]
}

#[test]
fn parses_elapsed_times() {
    assert_eq!(parse_etime("05:07"), Some(307));
    assert_eq!(parse_etime("1:02:03"), Some(3723));
    assert_eq!(parse_etime("2-01:00:00"), Some(176_400));
    assert_eq!(parse_etime("x"), None);
}

#[test]
fn parses_ps_rows() {
    let rows = parse_ps(
        "  10     1     9   01:00 /usr/bin/agent --acp\n  11    10    11   00:30 /bin/zsh -c npm run dev\n",
    );
    assert_eq!(
        rows,
        vec![
            ProcessRow {
                pid: 10,
                ppid: 1,
                pgid: 9,
                elapsed_secs: 60,
                command: "/usr/bin/agent --acp".to_string(),
            },
            ProcessRow {
                pid: 11,
                ppid: 10,
                pgid: 11,
                elapsed_secs: 30,
                command: "/bin/zsh -c npm run dev".to_string(),
            },
        ]
    );
}

#[test]
fn selects_the_outermost_shells_under_each_root() {
    let tasks = select_tasks(&tree(), &[("s1".to_string(), 10)]);

    let pids: Vec<u32> = tasks.iter().map(|t| t.pid).collect();
    assert_eq!(pids, vec![11, 30]);
    assert!(tasks.iter().all(|t| t.session_id == "s1"));
    let dev = &tasks[0];
    assert_eq!(dev.subtree, vec![13, 12, 11]);
    assert_eq!(dev.command, "/bin/zsh -c npm run dev");
    assert_eq!(dev.elapsed_secs, 60);
}

#[test]
fn looks_through_a_shell_that_launched_the_agent_itself() {
    // An adapter that starts its CLI with `sh -c`: the shell is as old as the
    // agent, and only what the CLI runs later is a task.
    let rows = vec![
        ProcessRow {
            elapsed_secs: 600,
            ..row(10, 1, "node adapter.js --acp")
        },
        ProcessRow {
            elapsed_secs: 600,
            ..row(11, 10, "/bin/sh -c claude --print")
        },
        ProcessRow {
            elapsed_secs: 599,
            ..row(12, 11, "node claude --print")
        },
        ProcessRow {
            elapsed_secs: 30,
            ..row(13, 12, "/bin/zsh -c npm run dev")
        },
    ];

    let tasks = select_tasks(&rows, &[("s1".to_string(), 10)]);

    let pids: Vec<u32> = tasks.iter().map(|t| t.pid).collect();
    assert_eq!(pids, vec![13]);
}

#[test]
fn looks_through_a_launcher_shell_deeper_down_and_a_little_later() {
    // adapter -> npm exec -> sh -c cli: npm takes a moment to start the shell.
    let rows = vec![
        ProcessRow {
            elapsed_secs: 600,
            ..row(10, 1, "node adapter.js --acp")
        },
        ProcessRow {
            elapsed_secs: 599,
            ..row(11, 10, "npm exec @acme/agent-cli")
        },
        ProcessRow {
            elapsed_secs: 598,
            ..row(12, 11, "sh -c agent-cli --acp")
        },
        ProcessRow {
            elapsed_secs: 598,
            ..row(13, 12, "node agent-cli --acp")
        },
        ProcessRow {
            elapsed_secs: 30,
            ..row(14, 13, "/bin/zsh -c npm run dev")
        },
    ];

    let tasks = select_tasks(&rows, &[("s1".to_string(), 10)]);

    let pids: Vec<u32> = tasks.iter().map(|t| t.pid).collect();
    assert_eq!(pids, vec![14]);
}

#[test]
fn skips_opencode_acp_transport_and_still_lists_work_launched_under_it() {
    let rows = parse_ps(
        "10 1 10 01:30 /Applications/Agent Tools/opencode acp --cwd /project\n\
         11 10 11 01:30 /Applications/Agent Tools/opencode serve --stdio --port 0\n\
         16 11 16 00:30 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge\n\
         12 11 12 00:15 node vite\n\
         13 11 13 00:10 /Applications/Agent Tools/opencode serve --stdio --port 0\n\
         14 10 14 00:08 /Applications/Agent Tools/opencode serve --port 8080\n\
         15 10 15 00:05 /bin/zsh -c npm run dev\n",
    );
    let roots = [("session".to_owned(), 10)];
    assert!(select_tasks(&rows[..3], &roots).is_empty());
    let tasks = select_tasks(&rows, &roots);
    let pids: Vec<_> = tasks.iter().map(|t| t.pid).collect();
    assert_eq!(pids, [12, 13, 14, 15]);
}

#[test]
fn skips_opencode_startup_mcp_servers_and_pty_daemon() {
    // OpenCode 2.4.3 as observed live: `opencode serve --stdio --port 0` starts
    // every configured local stdio MCP server in its own process group right
    // alongside Zorvo's bridge, and later spawns `opencode-pty daemon` for PTYs.
    let rows = parse_ps(
        "10 1 10 32:40 /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/opencode/2.4.3/opencode acp\n\
         11 10 11 32:40 /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/opencode/2.4.3/opencode serve --stdio --port 0\n\
         12 11 12 32:39 /Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python /Users/me/.agents/skills/antislop-human/contrast-mcp.py\n\
         13 11 13 32:39 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge\n\
         14 11 14 22:35 /Users/me/.cache/opencode/bin/opencode-pty/0.6.0/opencode-pty daemon --runtime-dir /Users/me/.local/state/opencode/pty --name abc\n",
    );
    let roots = [("session".to_owned(), 10)];
    assert!(select_tasks(&rows, &roots).is_empty());

    // A real shell running inside `opencode-pty daemon` is still found.
    let with_pty_shell = parse_ps(
        "10 1 10 32:40 /tools/opencode acp\n\
         11 10 11 32:40 /tools/opencode serve --stdio --port 0\n\
         14 11 14 22:35 /Users/me/.cache/opencode/bin/opencode-pty/0.6.0/opencode-pty daemon --name abc\n\
         15 14 15 00:20 /bin/zsh -c pnpm dev\n",
    );
    assert_eq!(
        select_tasks(&with_pty_shell, &roots)
            .iter()
            .map(|t| t.pid)
            .collect::<Vec<_>>(),
        [15]
    );

    // When `session/new` runs well after `opencode acp` starts, MCP servers launch
    // in the same wave as `zorvo mcp-bridge`; real commands started later still show.
    let delayed_init = parse_ps(
        "10 1 10 01:30 /tools/opencode acp\n\
         11 10 11 01:30 /tools/opencode serve --stdio --port 0\n\
         12 11 12 00:30 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge\n\
         13 11 13 00:29 /usr/bin/python3 /Users/me/.agents/skills/antislop-human/contrast-mcp.py\n\
         14 11 14 00:10 node vite\n",
    );
    assert_eq!(
        select_tasks(&delayed_init, &roots)
            .iter()
            .map(|t| t.pid)
            .collect::<Vec<_>>(),
        [14]
    );

    // A user running `opencode-pty daemon` from a shell is still a task.
    let from_shell = parse_ps(
        "10 1 10 01:30 /tools/opencode acp\n\
         11 10 11 01:30 /tools/opencode serve --stdio --port 0\n\
         12 11 12 00:15 /bin/zsh -c /tools/opencode-pty daemon --name x\n\
         13 12 13 00:15 /tools/opencode-pty daemon --name x\n",
    );
    assert_eq!(
        select_tasks(&from_shell, &roots)
            .iter()
            .map(|t| t.pid)
            .collect::<Vec<_>>(),
        [12]
    );

    // Even when Zorvo's own bridge is absent (e.g. tools disabled), a startup MCP
    // server launched with the agent itself is skipped while later commands show.
    let without_bridge = parse_ps(
        "10 1 10 05:00 /tools/opencode acp\n\
         11 10 11 05:00 /tools/opencode serve --stdio --port 0\n\
         12 11 12 04:59 /usr/bin/python3 /Users/me/.agents/skills/antislop-human/contrast-mcp.py\n\
         13 11 13 00:10 node vite\n",
    );
    assert_eq!(
        select_tasks(&without_bridge, &roots)
            .iter()
            .map(|t| t.pid)
            .collect::<Vec<_>>(),
        [13]
    );
}

#[test]
fn skips_opencode_mcp_launchers_and_scripts_started_in_the_launch_wave() {
    let rows = parse_ps(
        r#"10 1 10 60:00 /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/opencode/2.5.1/opencode acp
11 10 11 60:00 /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/opencode/2.5.1/opencode serve --stdio --port 0
12 11 12 59:55 /Users/me/.local/bin/browse mcp
13 11 13 59:55 /Users/me/.local/bin/lightpanda mcp
14 11 14 59:55 /Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python /Users/me/developer/Claude-BugHunter/mcp/hackerone/server.py
15 11 15 59:54 /usr/bin/python3 /Users/me/.agents/skills/antislop-human/contrast-mcp.py
16 11 16 59:52 /Users/me/.local/bin/node /Users/me/.local/share/fnm/node-versions/v24.22.2/installation/lib/node_modules/rea-agents/scripts/rea.mjs mcp
17 11 17 59:51 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge
18 11 18 59:40 /bin/zsh -c npm run dev
19 18 19 59:40 npm run dev
"#,
    );
    let tasks = select_tasks(&rows, &[("session".to_owned(), 10)]);
    assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [18]);
}

#[test]
fn skips_opencode_mcp_launchers_without_a_bridge_near_start() {
    let rows = parse_ps(
        "10 1 10 60:00 /tools/opencode acp\n\
         11 10 11 60:00 /tools/opencode serve --stdio --port 0\n\
         12 11 12 59:55 /Users/me/.local/bin/browse mcp\n\
         13 11 13 59:55 /usr/bin/python3 /project/src/mcp/server.py\n\
         14 11 14 59:40 node vite\n",
    );
    let tasks = select_tasks(&rows, &[("session".to_owned(), 10)]);
    assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [14]);
}

#[test]
fn skips_opencode_mcp_servers_that_start_tens_of_seconds_after_the_agent() {
    // Observed live on OpenCode 2.5.1: MCP servers started 24 s after `opencode acp`
    // and `opencode serve`, with no sibling `zorvo mcp-bridge` near that wave.
    let rows = parse_ps(
        "10 1 10 60:00 /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/opencode/2.5.1/opencode acp\n\
         11 10 11 60:00 /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/opencode/2.5.1/opencode serve --stdio --port 0\n\
         12 11 12 59:36 /Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python /Users/me/.agents/skills/antislop-human/contrast-mcp.py\n\
         13 11 13 59:36 /Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python /Users/me/developer/Claude-BugHunter/mcp/hackerone/server.py\n\
         14 11 14 59:36 /Users/me/.local/bin/node /Users/me/.local/share/fnm/node-versions/v24.22.2/installation/lib/node_modules/rea-agents/scripts/rea.mjs mcp\n\
         15 11 15 59:36 /Users/me/.local/bin/lightpanda mcp\n\
         16 11 16 59:36 /Users/me/.local/bin/browse mcp\n\
         17 11 17 59:22 /Users/me/.cache/opencode/bin/opencode-pty/0.6.0/opencode-pty daemon --name abc\n\
         18 17 18 00:10 /bin/zsh -c npm run dev\n\
         19 11 19 00:05 node vite\n",
    );
    let tasks = select_tasks(&rows, &[("session".to_owned(), 10)]);
    assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [18, 19]);
}

#[test]
fn keeps_mcp_named_user_commands_run_through_opencode_pty_daemon() {
    let rows = parse_ps(
        "10 1 10 60:00 /tools/opencode acp\n\
         11 10 11 60:00 /tools/opencode serve --stdio --port 0\n\
         12 11 12 59:36 /Users/me/.local/bin/browse mcp\n\
         13 11 13 59:36 /usr/bin/python3 /Users/me/developer/Claude-BugHunter/mcp/hackerone/server.py\n\
         17 11 17 59:22 /Users/me/.cache/opencode/bin/opencode-pty/0.6.0/opencode-pty daemon --name abc\n\
         18 17 18 00:10 /bin/zsh -c /Users/me/.local/bin/browse mcp\n\
         19 17 19 00:05 /usr/bin/python3 /project/src/mcp/server.py\n",
    );
    let tasks = select_tasks(&rows, &[("session".to_owned(), 10)]);
    assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [18, 19]);
}

#[test]
fn does_not_treat_a_process_older_than_the_agent_as_launch_wave() {
    let rows = parse_ps(
        "10 1 10 60:00 /tools/opencode acp\n\
         11 10 11 60:01 /tools/opencode serve --stdio --port 0\n\
         12 11 12 60:01 /Users/me/.local/bin/browse mcp\n",
    );
    let tasks = select_tasks(&rows, &[("session".to_owned(), 10)]);
    assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [12]);
}

#[test]
fn does_not_call_a_late_sibling_of_the_bridge_a_session_helper() {
    let rows = parse_ps(
        "10 1 10 60:00 /tools/opencode acp\n\
         11 10 11 60:00 /tools/opencode serve --stdio --port 0\n\
         12 11 12 30:00 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge\n\
         13 11 13 29:54 node build.mjs\n",
    );
    let tasks = select_tasks(&rows, &[("session".to_owned(), 10)]);
    assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [13]);
}

#[test]
fn keeps_real_opencode_work_that_mentions_mcp_after_the_launch_wave() {
    let rows = parse_ps(
        r#"10 1 10 60:00 /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/opencode/2.5.1/opencode acp
11 10 11 60:00 /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/opencode/2.5.1/opencode serve --stdio --port 0
12 11 12 30:00 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge
13 11 13 10:00 /bin/zsh -c node scripts/mcp-server.js
14 13 13 10:00 node scripts/mcp-server.js
15 11 15 10:10 /usr/bin/python3 /project/src/mcp/server.py
16 11 16 10:05 node /project/tools/mcp-launcher.py
"#,
    );
    let tasks = select_tasks(&rows, &[("session".to_owned(), 10)]);
    assert_eq!(
        tasks.iter().map(|t| t.pid).collect::<Vec<_>>(),
        [13, 15, 16]
    );
}

#[test]
fn skips_git_fsmonitor_daemon_wrappers_and_still_lists_real_shells() {
    let rows = parse_ps(
        r#"10 1 10 10:00:00 /usr/bin/claude --sdk
11 10 11 09:59:30 /bin/sh -c exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper sh /opt/homebrew/bin/git -c protocol.ext.allow=never -c core.alternateRefsCommand=f() { git --git-dir="$1" for-each-ref --format='%(objectname)'; }; f fsmonitor--daemon run
12 11 11 09:59:30 /opt/homebrew/bin/git -c protocol.ext.allow=never fsmonitor--daemon run
13 10 13 00:10:00 /bin/zsh -c npm run dev
14 13 13 00:10:00 npm run dev
15 10 15 00:05:00 /bin/zsh -c git fsmonitor--daemon run
16 15 15 00:05:00 /opt/homebrew/bin/git fsmonitor--daemon run
"#,
    );
    let tasks = select_tasks(&rows, &[("s1".to_owned(), 10)]);
    assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [13, 15]);
}

#[test]
fn skips_mcp_servers_in_their_own_process_groups() {
    let rows = parse_ps(
        r#"10 1 10 10:00:00 node /tools/claude --sdk
20 10 20 00:30:00 npm exec @modelcontextprotocol/server-pdf --stdio
21 10 21 00:30:00 node /Users/me/.npm/_npx/x/node_modules/.bin/mcp-pdf-server --stdio
22 10 22 00:29:50 /usr/bin/python3 /Users/me/.claude/plugins/cache/foo/mcp/hackerone/server.py
23 10 23 00:10:00 /bin/zsh -c rg mcp src
24 23 23 00:10:00 rg mcp src
25 10 25 00:12:00 /bin/zsh -c node scripts/mcp-server.js
26 25 25 00:12:00 node scripts/mcp-server.js
27 10 27 00:11:00 /bin/zsh -c python tools/mcp-launcher.py
28 27 27 00:11:00 python tools/mcp-launcher.py
29 10 29 00:09:00 /usr/bin/python3 /project/src/mcp/server.py
30 10 30 00:08:00 node /project/scripts/mcp-server.js
31 10 31 00:07:00 python /project/tools/mcp-launcher.py
32 10 32 00:30:00 /bin/sh -c npm exec @modelcontextprotocol/server-pdf --stdio
33 10 33 00:30:00 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge
34 32 34 00:30:00 node /Users/me/.npm/_npx/x/node_modules/.bin/mcp-pdf-server --stdio
"#,
    );
    let tasks = select_tasks(&rows, &[("s1".to_owned(), 10)]);
    assert_eq!(
        tasks.iter().map(|t| t.pid).collect::<Vec<_>>(),
        [23, 25, 27, 29, 30, 31]
    );
}

#[test]
fn skips_user_mcp_server_started_alongside_codex_bridge() {
    let folder = "/Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/codex-acp/2.6.0/vendor/bin";
    let rows = parse_ps(&format!(
        "10 1 10 04:07 node /tools/codex-acp\n\
         11 10 10 04:07 {folder}/codex app-server\n\
         12 11 12 04:06 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge\n\
         13 11 13 04:05 /usr/bin/python3 /Users/me/.agents/skills/antislop-human/contrast-mcp.py\n\
         14 11 14 00:10 node /project/node_modules/.bin/vitest\n"
    ));
    let roots = [("session".to_owned(), 10)];
    let pids: Vec<_> = select_tasks(&rows, &roots).iter().map(|t| t.pid).collect();
    assert_eq!(pids, [14]);
}

#[test]
fn looks_through_the_internal_bridge_to_find_real_tasks() {
    let rows = parse_ps(
        "10 1 10 01:30 /tools/opencode acp\n\
         11 10 11 01:30 /tools/opencode serve --stdio --port 0\n\
         12 11 12 00:30 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge\n\
         13 12 13 00:10 node build.mjs\n",
    );
    let tasks = select_tasks(&rows, &[("session".to_owned(), 10)]);
    assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [13]);
}

#[test]
fn keeps_similarly_named_user_servers_and_bridges() {
    for parent in [
        "/tools/opencode acp-other",
        "/tools/other-opencode acp",
        "/different/opencode acp",
        "/tools/opencode run acp",
    ] {
        let mut root = row(10, 1, parent);
        root.elapsed_secs = 600;
        let mut server = row(11, 10, "/tools/opencode serve --stdio --port 0");
        server.pgid = 11;
        let tasks = select_tasks(&[root, server], &[("session".to_owned(), 10)]);
        assert_eq!(tasks.iter().map(|t| t.pid).collect::<Vec<_>>(), [11]);
    }
    // A bridge someone runs from a shell is a command like any other.
    let rows = parse_ps(
        "10 1 10 01:30 /tools/agent --acp\n\
         11 10 11 00:20 /bin/zsh -c zorvo mcp-bridge\n\
         12 11 12 00:10 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge\n",
    );
    assert_eq!(
        select_tasks(&rows, &[("session".to_owned(), 10)])[0].pid,
        11
    );
}

#[test]
fn looks_through_codex_own_bridge_and_helper_and_still_lists_its_commands() {
    // Codex 2.6.0 as it runs: a Node launcher, `codex app-server`, and under it Zorvo's
    // bridge and `codex-code-mode-host`, each leading a group of its own.
    let folder = "/Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/codex-acp/2.6.0/vendor/bin";
    let rows = parse_ps(&format!(
        "10 1 10 04:07 node /Users/me/Library/Application Support/xyz.zorvo.desktop/tools/agents/codex-acp/2.6.0/bin/codex-acp\n\
         11 10 10 04:07 {folder}/codex app-server\n\
         12 11 12 04:06 /Applications/Zorvo.app/Contents/MacOS/zorvo mcp-bridge\n\
         13 11 13 03:50 {folder}/codex-code-mode-host\n"
    ));
    let roots = [("session".to_owned(), 10)];
    assert!(select_tasks(&rows, &roots).is_empty());

    let with_work = parse_ps(&format!(
        "10 1 10 04:07 node /tools/codex-acp\n\
         11 10 10 04:07 {folder}/codex app-server\n\
         13 11 13 03:50 {folder}/codex-code-mode-host\n\
         14 13 14 00:20 /bin/zsh -lc pnpm dev\n\
         15 11 15 00:10 node /project/node_modules/.bin/vitest\n"
    ));
    let pids: Vec<_> = select_tasks(&with_work, &roots)
        .iter()
        .map(|t| t.pid)
        .collect();
    assert_eq!(pids, [14, 15]);
}

#[test]
fn keeps_a_program_that_only_shares_a_folder_or_a_name_start() {
    for child in [
        // Another program in the agent's folder.
        "/tools/bin/git status",
        // A name that starts the same but is not the agent's with a suffix.
        "/tools/bin/codexa",
        // The same name in another folder.
        "/other/bin/codex-code-mode-host",
        // The agent's own program, run as a command.
        "/tools/bin/codex exec build",
    ] {
        let mut root = row(10, 1, "/tools/bin/codex app-server");
        root.elapsed_secs = 600;
        let mut task = row(11, 10, child);
        task.pgid = 11;
        let tasks = select_tasks(&[root, task], &[("session".to_owned(), 10)]);
        assert_eq!(
            tasks.iter().map(|t| t.pid).collect::<Vec<_>>(),
            [11],
            "{child}"
        );
    }
}

#[test]
fn lists_a_command_that_replaced_its_shell() {
    // Qwen Code's shell tool starts the command in its own group, and bash
    // execs a simple command, so `pnpm test:unit` is the group leader and no
    // shell is left under the agent.
    let rows = vec![
        ProcessRow {
            elapsed_secs: 600,
            ..row(10, 1, "npm exec @qwen-code/qwen-code@0.25.1")
        },
        ProcessRow {
            elapsed_secs: 600,
            ..row(11, 10, "node /app/cli-entry.js --acp")
        },
        ProcessRow {
            pgid: 12,
            elapsed_secs: 30,
            ..row(12, 11, "node /app/pnpm test:unit")
        },
        // An MCP server, like the agent's own CLI, inherits the agent's group.
        ProcessRow {
            elapsed_secs: 600,
            ..row(13, 11, "npm exec @playwright/mcp")
        },
    ];

    let tasks = select_tasks(&rows, &[("s1".to_string(), 10)]);

    let pids: Vec<u32> = tasks.iter().map(|t| t.pid).collect();
    assert_eq!(pids, vec![12]);
    assert_eq!(tasks[0].subtree, vec![12]);
}

#[test]
fn lists_a_group_leader_once_and_stops_at_its_subtree() {
    let rows = vec![
        row(10, 1, "node agent"),
        ProcessRow {
            pgid: 11,
            elapsed_secs: 30,
            ..row(11, 10, "bash -c npm run dev")
        },
        ProcessRow {
            pgid: 11,
            elapsed_secs: 30,
            ..row(12, 11, "node vite")
        },
    ];

    let tasks = select_tasks(&rows, &[("s1".to_string(), 10)]);

    let pids: Vec<u32> = tasks.iter().map(|t| t.pid).collect();
    assert_eq!(pids, vec![11]);
    assert_eq!(tasks[0].subtree, vec![12, 11]);
}

#[cfg(target_os = "macos")]
#[test]
fn lists_a_command_that_replaced_its_shell_in_a_real_tree() {
    // Qwen Code's shell tool starts the command in its own process group and
    // bash execs it; `setsid` and `exec` reproduce that shape with no shell.
    // perl is a real binary; `/usr/bin/python3` is the Command Line Tools shim,
    // which can take seconds to start on a cold machine.
    let root = Command::new("/bin/sh")
        .args([
            "-c",
            "/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); exec q(sleep), q(30)' & wait",
        ])
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn the root");
    let guard = TreeGuard(root);
    let roots = [("s1".to_string(), guard.0.id())];

    let mut task = None;
    let found = eventually(PROCESS_WAIT, || {
        task = scan(&roots, false)
            .expect("scan")
            .into_iter()
            .find(|t| t.command.starts_with("sleep"));
        task.is_some()
    });

    assert!(found, "the command that replaced its shell never showed up");
    assert_eq!(task.expect("task").session_id, "s1");
}

#[test]
fn never_lists_a_process_outside_every_root() {
    let tasks = select_tasks(&tree(), &[("s1".to_string(), 10)]);
    assert!(tasks.iter().all(|t| t.pid != 40));

    assert!(select_tasks(&tree(), &[]).is_empty());
}

#[test]
fn a_root_shared_by_two_sessions_lists_each_task_once() {
    let roots = [("s1".to_string(), 10), ("s2".to_string(), 10)];

    let tasks = select_tasks(&tree(), &roots);

    let pids: Vec<u32> = tasks.iter().map(|t| t.pid).collect();
    assert_eq!(pids, vec![11, 30]);
    assert!(tasks.iter().all(|t| t.session_id == "s1"));
}

#[test]
fn shows_the_command_a_shell_was_asked_to_run() {
    let claude_code = "/bin/zsh -c -l source /Users/x/.claude/shell-snapshots/snap.sh && eval 'npm run dev' \\< /dev/null && pwd -P >| /tmp/cwd";
    assert_eq!(display_command(claude_code), "npm run dev");
    assert_eq!(display_command("bash -c \"pnpm test\""), "pnpm test");
}

#[test]
fn reads_the_script_after_combined_shell_flags() {
    assert_eq!(
        display_command("/bin/bash -lc \"npm run dev\""),
        "npm run dev"
    );
    assert_eq!(display_command("zsh -ic 'pnpm test'"), "pnpm test");
    assert_eq!(display_command("bash -lic make"), "make");
}

#[test]
fn shows_each_line_of_a_multi_line_command_on_one_line() {
    let raw = "bash -c cd web\\012pnpm dev";
    assert_eq!(display_command(raw), "cd web pnpm dev");
}

#[test]
fn undoes_quote_escaping_in_an_eval_argument() {
    let raw = "/bin/zsh -c source /tmp/snap.sh && eval 'echo '\"'\"'hi'\"'\"'' \\< /dev/null";
    assert_eq!(display_command(raw), "echo 'hi'");
}

#[test]
fn caps_a_long_command_at_300_characters() {
    let raw = format!("bash -c {}", "a".repeat(500));

    let shown = display_command(&raw);

    assert_eq!(shown.chars().count(), 300);
    assert!(shown.ends_with('…'));
}

#[test]
fn parses_listening_ports_per_pid() {
    let ports = parse_lsof_ports("p11\nn*:5173\np13\nn127.0.0.1:3000\n");

    assert_eq!(ports, HashMap::from([(11, vec![5173]), (13, vec![3000])]));
}

#[test]
fn refuses_to_stop_a_process_that_is_not_a_task() {
    let roots = [("s1".to_string(), std::process::id())];

    let error = stop(&roots, 1).expect_err("launchd is not a task");

    assert!(error.contains("is no longer running"), "{error}");
}

/// How long a test waits for a real process to start, show up or end. A
/// passing test returns at once, so the cap only matters on a loaded runner,
/// where hundreds of tests share the machine. A process the test expects to be
/// killed sleeps for longer than this, so ending on its own cannot pass for a kill.
const PROCESS_WAIT: Duration = Duration::from_secs(30);

/// A spawned process tree that is killed, descendants first, however the
/// test ends.
struct TreeGuard(Child);

impl Drop for TreeGuard {
    fn drop(&mut self) {
        let root = self.0.id();
        if let Ok(output) = Command::new("/bin/ps")
            .args(["-axo", "pid=,ppid=,pgid=,etime=,command="])
            .output()
        {
            let rows = parse_ps(&String::from_utf8_lossy(&output.stdout));
            let mut stack = vec![root];
            let mut descendants = Vec::new();
            while let Some(parent) = stack.pop() {
                for child in rows.iter().filter(|r| r.ppid == parent) {
                    descendants.push(child.pid);
                    stack.push(child.pid);
                }
            }
            for pid in descendants.iter().rev() {
                let _ = Command::new("/bin/kill")
                    .args(["-KILL", &pid.to_string()])
                    .stderr(Stdio::null())
                    .status();
            }
        }
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[cfg(target_os = "macos")]
#[test]
fn stops_a_running_task_and_everything_it_started() {
    let root = Command::new("/bin/sh")
        .args(["-c", "sleep 4; /bin/sh -c 'sleep 120; :' & wait"])
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn the root");
    let guard = TreeGuard(root);
    let roots = [("s1".to_string(), guard.0.id())];

    let mut task = None;
    let found = eventually(PROCESS_WAIT, || {
        task = scan(&roots, false).expect("scan").into_iter().next();
        task.is_some()
    });
    assert!(found, "the inner shell never showed up as a task");
    let task = task.expect("task");
    assert_eq!(task.session_id, "s1");
    let sleeper = eventually(PROCESS_WAIT, || {
        let output = Command::new("/bin/ps")
            .args(["-axo", "pid=,ppid=,pgid=,etime=,command="])
            .output()
            .expect("run ps");
        parse_ps(&String::from_utf8_lossy(&output.stdout))
            .iter()
            .any(|r| r.ppid == task.pid && r.command.starts_with("sleep"))
    });
    assert!(sleeper, "the task never started sleep");
    let output = Command::new("/bin/ps")
        .args(["-axo", "pid=,ppid=,pgid=,etime=,command="])
        .output()
        .expect("run ps");
    let sleep_pid = parse_ps(&String::from_utf8_lossy(&output.stdout))
        .into_iter()
        .find(|r| r.ppid == task.pid && r.command.starts_with("sleep"))
        .expect("sleep")
        .pid;

    stop(&roots, task.pid).expect("stop the task");

    assert!(
        eventually(PROCESS_WAIT, || !is_alive(task.pid) && !is_alive(sleep_pid)),
        "the task or its sleep is still running"
    );
}

/// Every process, from `ps`.
fn ps_rows() -> Vec<ProcessRow> {
    let output = Command::new("/bin/ps")
        .args(["-axo", "pid=,ppid=,pgid=,etime=,command="])
        .output()
        .expect("run ps");
    parse_ps(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(target_os = "macos")]
#[test]
fn kills_a_task_that_ignores_term_even_when_part_of_it_already_exited() {
    // A process that has exited and been reaped: signalling it fails.
    let mut gone = Command::new("/usr/bin/true").spawn().expect("spawn true");
    gone.wait().expect("reap true");
    let gone_pid = gone.id();
    // The shell and its sleep both ignore TERM, so only KILL ends them.
    let shell = Command::new("/bin/sh")
        .args(["-c", "trap '' TERM; sleep 120; :"])
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn the shell");
    let mut guard = TreeGuard(shell);
    let shell_pid = guard.0.id();

    let mut rows = Vec::new();
    let started = eventually(PROCESS_WAIT, || {
        rows = ps_rows();
        rows.iter()
            .any(|r| r.ppid == shell_pid && r.command.starts_with("sleep"))
    });
    assert!(started, "the shell never started sleep");
    let sleep_pid = rows
        .iter()
        .find(|r| r.ppid == shell_pid && r.command.starts_with("sleep"))
        .expect("sleep")
        .pid;
    let task = TaskProcess {
        pid: shell_pid,
        session_id: "s1".to_string(),
        command: "/bin/sh -c trap '' TERM; sleep 120; :".to_string(),
        elapsed_secs: 0,
        subtree: vec![gone_pid, sleep_pid, shell_pid],
    };

    terminate(&task, &rows).expect("stop the task");

    assert!(
        eventually(PROCESS_WAIT, || {
            matches!(guard.0.try_wait(), Ok(Some(_))) && !is_alive(sleep_pid)
        }),
        "the shell or its sleep is still running"
    );
}

#[cfg(target_os = "macos")]
#[test]
fn reports_the_port_a_task_listens_on() {
    let root = Command::new("/bin/sh")
        .args([
            "-c",
            "sleep 4; /bin/sh -c 'python3 -m http.server 0 --bind 127.0.0.1; :' & wait",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn the root");
    let guard = TreeGuard(root);
    let roots = [("s1".to_string(), guard.0.id())];

    let listening = eventually(PROCESS_WAIT, || {
        scan(&roots, true)
            .expect("scan")
            .iter()
            .any(|task| !task.ports.is_empty())
    });
    let without_ports = scan(&roots, false).expect("scan");

    assert!(listening, "the server's port never showed up");
    assert!(!without_ports.is_empty());
    assert!(without_ports.iter().all(|task| task.ports.is_empty()));
}

#[test]
fn subtree_of_lists_descendants_children_first_and_the_root_last() {
    let rows = vec![
        row(100, 1, "/bin/zsh -l"),
        row(101, 100, "npm run dev"),
        row(102, 101, "node vite"),
        row(200, 1, "/usr/bin/unrelated"),
    ];

    assert_eq!(subtree_of(&rows, 100), vec![102, 101, 100]);
    assert_eq!(subtree_of(&rows, 101), vec![102, 101]);
    assert_eq!(subtree_of(&rows, 200), vec![200]);
    // A root ps does not list is not running: nothing to signal.
    assert_eq!(subtree_of(&rows, 999), Vec::<u32>::new());
}

#[test]
fn subtrees_of_lists_each_root_once_with_children_before_parents() {
    let rows = vec![
        row(1, 0, "/sbin/launchd"),
        row(100, 1, "-zsh"),
        row(101, 100, "node server.js"),
        row(102, 101, "node worker.js"),
        row(200, 1, "-zsh"),
        row(201, 200, "sleep 300"),
    ];

    // Two separate shells, their trees one after the other.
    assert_eq!(
        subtrees_of(&rows, &[100, 200]),
        vec![102, 101, 100, 201, 200]
    );
    // A root inside another's tree, in either order, is listed once and after its children.
    assert_eq!(subtrees_of(&rows, &[100, 101]), vec![102, 101, 100]);
    assert_eq!(subtrees_of(&rows, &[101, 100]), vec![102, 101, 100]);
    // The same root twice, and a root that is not running: a pid ps no longer
    // lists may already belong to another process, so it is never signalled.
    assert_eq!(subtrees_of(&rows, &[200, 200, 999]), vec![201, 200]);
    assert_eq!(subtrees_of(&rows, &[]), Vec::<u32>::new());
}
