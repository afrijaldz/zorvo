//! The pull request for a session's branch, and how its checks stand, read
//! through the GitHub CLI the user has already signed in to. The app never
//! asks for or stores a token.

use std::collections::HashMap;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::env_resolver;
use crate::files::ensure_known_workspace;
use crate::git_info::{branch_of, has_github_remote};
use crate::store::AppStore;

/// How a pull request's checks stand, counted.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckCounts {
    pub passing: u32,
    pub failing: u32,
    pub pending: u32,
    /// Checks that did not run (`NEUTRAL` or `SKIPPED`), as GitHub lists them apart from the rest.
    pub skipped: u32,
}

/// The fields `session_pull_request` asks gh for.
const SESSION_PULL_REQUEST_FIELDS: &str =
    "number,title,url,state,isDraft,statusCheckRollup,mergeStateStatus";
/// The fields `workspace_pull_requests` asks gh for.
const WORKSPACE_PULL_REQUEST_FIELDS: &str =
    "number,title,url,state,isDraft,headRefName,statusCheckRollup,mergeStateStatus";

/// A branch's pull request as the UI shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestStatus {
    /// The branch it was looked up for, so the UI shows it only beside that branch.
    pub branch: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    /// `open`, `merged` or `closed`.
    pub state: String,
    pub is_draft: bool,
    pub checks: CheckCounts,
    /// GitHub's `mergeStateStatus` (`CLEAN`, `BLOCKED`, `DIRTY`, …), when gh gave one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_state: Option<String>,
}

/// Where one check stands: a CheckRun has a status and a conclusion, a
/// commit status context only a state.
fn check_bucket(check: &Value) -> Option<&'static str> {
    let field = |name: &str| {
        check
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_uppercase()
    };
    let (status, conclusion, state) = (field("status"), field("conclusion"), field("state"));
    if !state.is_empty() {
        return match state.as_str() {
            "SUCCESS" => Some("passing"),
            "FAILURE" | "ERROR" => Some("failing"),
            "PENDING" | "EXPECTED" => Some("pending"),
            _ => None,
        };
    }
    if status != "COMPLETED" {
        return Some("pending");
    }
    match conclusion.as_str() {
        "SUCCESS" => Some("passing"),
        "NEUTRAL" | "SKIPPED" => Some("skipped"),
        "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE" | "STALE" => {
            Some("failing")
        }
        _ => None,
    }
}

/// One pull request of `gh pr list --json …` output, its checks counted, shown beside `branch`.
fn pull_request_of(pr: &Value, branch: &str) -> PullRequestStatus {
    let mut checks = CheckCounts::default();
    for check in pr
        .get("statusCheckRollup")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        match check_bucket(check) {
            Some("passing") => checks.passing += 1,
            Some("failing") => checks.failing += 1,
            Some("pending") => checks.pending += 1,
            Some("skipped") => checks.skipped += 1,
            _ => {}
        }
    }
    let text = |name: &str| {
        pr.get(name)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    PullRequestStatus {
        branch: branch.to_string(),
        number: pr.get("number").and_then(Value::as_u64).unwrap_or(0),
        title: text("title"),
        url: text("url"),
        state: text("state").to_ascii_lowercase(),
        is_draft: pr.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        checks,
        merge_state: pr
            .get("mergeStateStatus")
            .and_then(Value::as_str)
            .filter(|state| !state.is_empty())
            .map(str::to_string),
    }
}

/// The first pull request in `gh pr list --json …` output, or None when the
/// branch has none.
pub fn parse_pull_request(listed: &str, branch: &str) -> Result<Option<PullRequestStatus>, String> {
    let parsed: Value =
        serde_json::from_str(listed).map_err(|e| format!("Unexpected answer from gh: {e}"))?;
    Ok(parsed
        .as_array()
        .and_then(|list| list.first())
        .map(|pr| pull_request_of(pr, branch)))
}

/// Every pull request in `gh pr list --json …,headRefName,…` output, each shown
/// beside its head branch; one without a head branch cannot be matched and is left out.
pub fn parse_workspace_pull_requests(listed: &str) -> Result<Vec<PullRequestStatus>, String> {
    let parsed: Value =
        serde_json::from_str(listed).map_err(|e| format!("Unexpected answer from gh: {e}"))?;
    let Some(list) = parsed.as_array() else {
        return Err("Unexpected answer from gh: not a list".to_string());
    };
    Ok(list
        .iter()
        .filter_map(|pr| {
            let branch = pr.get("headRefName").and_then(Value::as_str)?;
            (!branch.is_empty()).then(|| pull_request_of(pr, branch))
        })
        .collect())
}

/// True for gh's answer about a repository that is not on GitHub: no remote
/// at all, or remotes on other hosts.
fn is_not_on_github(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("no git remotes found") || error.contains("point to a known github host")
}

/// Longest a gh call may take: on a stalled network it is stopped, rather
/// than left running with a thread waiting on it at every refresh.
const GH_TIMEOUT: Duration = Duration::from_secs(20);
const GH_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// What a finished gh run printed.
pub(crate) struct GhOutput {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Runs gh in `dir` with stdin closed, stopping it after `GH_TIMEOUT`: its
/// output, None for a repository that is not on GitHub, or its error.
fn run_gh(gh: &Path, dir: &Path, args: &[String]) -> Result<Option<String>, String> {
    run_gh_within(gh, dir, args, GH_TIMEOUT)
}

fn run_gh_within(
    gh: &Path,
    dir: &Path,
    args: &[String],
    timeout: Duration,
) -> Result<Option<String>, String> {
    let output = capture_gh(gh, dir, args, timeout)?;
    if !output.success {
        let error = output.stderr.trim().to_string();
        // A repository with no GitHub remote has no pull requests: nothing to show, not a failure.
        return if is_not_on_github(&error) {
            Ok(None)
        } else {
            Err(error)
        };
    }
    Ok(Some(output.stdout))
}

/// True for the error `capture_gh` returns when it stopped a gh that did not
/// answer in time; kept here, beside the message it matches.
pub(crate) fn is_timeout_error(error: &str) -> bool {
    error.starts_with("gh did not answer within")
}

/// Variables of the user's shell that Zorvo must not hand to gh: they colour
/// its `--json` output, redirect it to another repository, or add debug lines,
/// and Zorvo parses what gh prints.
const DROPPED_ENV: [&str; 5] = [
    "CLICOLOR_FORCE",
    "GH_FORCE_TTY",
    "GH_REPO",
    "GH_DEBUG",
    "DEBUG",
];

/// gh as Zorvo runs it: the user's login environment (so their `GH_TOKEN`,
/// `GITHUB_TOKEN`, `GH_CONFIG_DIR` and proxy settings count), without the
/// variables in `DROPPED_ENV`, with colour and prompts off.
fn gh_command(gh: &Path, user_env: &HashMap<String, String>) -> Command {
    let mut command = crate::spawn::command(gh);
    command.envs(user_env);
    // After `envs`, and also for what the app itself inherited.
    for name in DROPPED_ENV {
        command.env_remove(name);
    }
    command.env("NO_COLOR", "1").env("GH_PROMPT_DISABLED", "1");
    command
}

/// Runs gh in `dir` with stdin closed, in the user's login environment (see
/// `gh_command`), and stops it after `timeout`. Whether it succeeded is the
/// caller's to read from the output.
pub(crate) fn capture_gh(
    gh: &Path,
    dir: &Path,
    args: &[String],
    timeout: Duration,
) -> Result<GhOutput, String> {
    let user_env = env_resolver::cached_user_env().unwrap_or_default();
    capture_gh_in(gh, dir, args, timeout, &user_env)
}

fn capture_gh_in(
    gh: &Path,
    dir: &Path,
    args: &[String],
    timeout: Duration,
    user_env: &HashMap<String, String>,
) -> Result<GhOutput, String> {
    let mut child = gh_command(gh, user_env)
        .current_dir(dir)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Could not run gh: {e}"))?;
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        let _ = child.kill();
        return Err("Could not read gh's output".to_string());
    };
    let (stdout, stderr) = (
        env_resolver::drain_in_background(stdout),
        env_resolver::drain_in_background(stderr),
    );
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child
            .try_wait()
            .map_err(|e| format!("Could not run gh: {e}"))?
        {
            Some(status) => break status,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "gh did not answer within {} seconds",
                    timeout.as_secs()
                ));
            }
            None => thread::sleep(GH_POLL_INTERVAL),
        }
    };
    let text = |rx| match env_resolver::recv_by_deadline(rx, deadline) {
        Some(Ok(bytes)) => String::from_utf8_lossy(&bytes).into_owned(),
        _ => String::new(),
    };
    Ok(GhOutput {
        success: status.success(),
        stdout: text(&stdout),
        stderr: text(&stderr),
    })
}

/// The pull request whose head is `branch` in the repository at `dir`, newest
/// first, merged and closed ones included; None when there is none, or when
/// the GitHub CLI is not installed (the status is then not shown at all).
pub fn branch_pull_request(
    gh: &Path,
    dir: &Path,
    branch: &str,
) -> Result<Option<PullRequestStatus>, String> {
    if branch.trim().is_empty() {
        return Ok(None);
    }
    let args = [
        "pr",
        "list",
        "--state",
        "all",
        "--limit",
        "1",
        &format!("--head={branch}"),
        "--json",
        SESSION_PULL_REQUEST_FIELDS,
    ]
    .map(String::from);
    match run_gh(gh, dir, &args)? {
        Some(listed) => parse_pull_request(&listed, branch),
        None => Ok(None),
    }
}

/// The pull request for the branch checked out in a session's folder right
/// now, read with the user's GitHub CLI. The branch is read here, not passed
/// in, so one the agent just created or switched to counts at once.
#[tauri::command(async)]
pub fn session_pull_request(
    store: State<'_, AppStore>,
    path: String,
) -> Result<Option<PullRequestStatus>, String> {
    ensure_known_workspace(&path, |p| store.is_known_workspace(p))?;
    let Some(gh) = env_resolver::find_binary_in_user_path("gh") else {
        return Ok(None);
    };
    let Some(branch) = branch_of(Path::new(&path)) else {
        return Ok(None);
    };
    branch_pull_request(&gh, Path::new(&path), &branch)
}

/// One of the user's pull requests in a repository, as its list shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestSummary {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// `open`, `merged` or `closed`.
    pub state: String,
    pub is_draft: bool,
}

/// How many of the user's pull requests the list reads, newest first: one
/// more than it shows (30), so it can tell there are others.
const LISTED_PULL_REQUESTS: &str = "31";

/// Every pull request in `gh pr list --json number,title,url,state,isDraft`
/// output, in the order gh gave them (newest first).
pub fn parse_pull_request_list(listed: &str) -> Result<Vec<PullRequestSummary>, String> {
    let parsed: Value =
        serde_json::from_str(listed).map_err(|e| format!("Unexpected answer from gh: {e}"))?;
    let Some(list) = parsed.as_array() else {
        return Err("Unexpected answer from gh: not a list".to_string());
    };
    Ok(list
        .iter()
        .map(|pr| {
            let text = |name: &str| {
                pr.get(name)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            };
            PullRequestSummary {
                number: pr.get("number").and_then(Value::as_u64).unwrap_or(0),
                title: text("title"),
                url: text("url"),
                state: text("state").to_ascii_lowercase(),
                is_draft: pr.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
            }
        })
        .collect())
}

/// The pull requests the signed-in user opened in the repository at a
/// session's folder, newest first, merged and closed ones included. None
/// when the GitHub CLI is not installed or the repository is not on GitHub
/// (the list is then not shown at all).
#[tauri::command(async)]
pub fn repo_pull_requests(
    store: State<'_, AppStore>,
    path: String,
) -> Result<Option<Vec<PullRequestSummary>>, String> {
    ensure_known_workspace(&path, |p| store.is_known_workspace(p))?;
    let Some(gh) = env_resolver::find_binary_in_user_path("gh") else {
        return Ok(None);
    };
    let args = [
        "pr",
        "list",
        "--state",
        "all",
        "--author",
        "@me",
        "--limit",
        LISTED_PULL_REQUESTS,
        "--json",
        "number,title,url,state,isDraft",
    ]
    .map(String::from);
    run_gh(&gh, Path::new(&path), &args)?
        .map(|listed| parse_pull_request_list(&listed))
        .transpose()
}

/// The arguments `workspace_pull_requests` runs gh with: the 100 newest pull
/// requests of every author and state, with their head branch and checks.
pub const WORKSPACE_PULL_REQUEST_ARGS: [&str; 8] = [
    "pr",
    "list",
    "--state",
    "all",
    "--limit",
    "100",
    "--json",
    WORKSPACE_PULL_REQUEST_FIELDS,
];

/// A folder's pull requests for the sidebar, with the branch the folder has
/// checked out, so a session there can be matched without a second call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePullRequests {
    pub branch: Option<String>,
    pub pull_requests: Vec<PullRequestStatus>,
}

/// The 100 newest pull requests of the repository at `dir`, newest first.
pub fn list_workspace_pull_requests(
    gh: &Path,
    dir: &Path,
) -> Result<Option<WorkspacePullRequests>, String> {
    let args = WORKSPACE_PULL_REQUEST_ARGS.map(String::from);
    let Some(listed) = run_gh(gh, dir, &args)? else {
        return Ok(None);
    };
    Ok(Some(WorkspacePullRequests {
        branch: branch_of(dir),
        pull_requests: parse_workspace_pull_requests(&listed)?,
    }))
}

/// The pull requests of a session folder's repository, one gh call for every
/// session in it. None, and gh is never run, when the repository has no
/// github.com remote or gh is not installed.
#[tauri::command(async)]
pub fn workspace_pull_requests(
    store: State<'_, AppStore>,
    path: String,
) -> Result<Option<WorkspacePullRequests>, String> {
    ensure_known_workspace(&path, |p| store.is_known_workspace(p))?;
    let dir = Path::new(&path);
    if !has_github_remote(dir) {
        return Ok(None);
    }
    let Some(gh) = env_resolver::find_binary_in_user_path("gh") else {
        return Ok(None);
    };
    list_workspace_pull_requests(&gh, dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stand-in for gh: a shell script with `body`, in a fresh folder.
    #[cfg(unix)]
    fn fake_gh(name: &str, body: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("fake-gh-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create fake gh folder");
        let gh = dir.join("gh");
        std::fs::write(&gh, format!("#!/bin/sh\n{body}\n")).expect("write fake gh");
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755))
            .expect("make fake gh runnable");
        gh
    }

    /// The environment gh really receives: what the user's shell exports, minus
    /// what would colour its output, redirect it to another repository or add
    /// debug lines, with colour and prompts off.
    #[cfg(unix)]
    #[test]
    fn runs_gh_in_the_login_environment_without_what_breaks_its_output() {
        let out = std::env::temp_dir().join(format!("gh-env-{}.txt", std::process::id()));
        let gh = fake_gh("env", &format!("env > '{}'", out.display()));
        let user_env: HashMap<String, String> = [
            ("CLICOLOR_FORCE", "1"),
            ("GH_FORCE_TTY", "120"),
            ("GH_REPO", "other/repo"),
            ("GH_DEBUG", "api"),
            ("DEBUG", "1"),
            ("GH_CONFIG_DIR", "/shell/gh"),
            ("GH_TOKEN", "set-in-the-shell"),
            ("GITHUB_TOKEN", "also-set-in-the-shell"),
            ("HTTPS_PROXY", "http://proxy.example:3128"),
        ]
        .into_iter()
        .map(|(name, value)| (name.to_string(), value.to_string()))
        .collect();

        let output = capture_gh_in(
            &gh,
            &std::env::temp_dir(),
            &[],
            Duration::from_secs(10),
            &user_env,
        )
        .expect("run gh");

        assert!(output.success);
        let seen: HashMap<String, String> = std::fs::read_to_string(&out)
            .expect("gh recorded its environment")
            .lines()
            .filter_map(|line| line.split_once('='))
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect();
        for name in DROPPED_ENV {
            assert!(!seen.contains_key(name), "{name} reached gh");
        }
        assert_eq!(seen.get("NO_COLOR").map(String::as_str), Some("1"));
        assert_eq!(
            seen.get("GH_PROMPT_DISABLED").map(String::as_str),
            Some("1")
        );
        // What the user's shell sets for gh itself still counts.
        assert_eq!(
            seen.get("GH_CONFIG_DIR").map(String::as_str),
            Some("/shell/gh")
        );
        assert_eq!(
            seen.get("GH_TOKEN").map(String::as_str),
            Some("set-in-the-shell")
        );
        assert_eq!(
            seen.get("GITHUB_TOKEN").map(String::as_str),
            Some("also-set-in-the-shell")
        );
        assert_eq!(
            seen.get("HTTPS_PROXY").map(String::as_str),
            Some("http://proxy.example:3128")
        );
        let _ = std::fs::remove_file(&out);
    }

    #[test]
    fn removes_the_dropped_variables_from_what_the_app_itself_inherited() {
        let command = gh_command(Path::new("gh"), &HashMap::new());

        for name in DROPPED_ENV {
            assert!(
                command
                    .get_envs()
                    .any(|(key, value)| key == name && value.is_none()),
                "{name} is not removed"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn stops_a_gh_that_does_not_answer_in_time() {
        let gh = fake_gh("hangs", "sleep 30");
        let started = Instant::now();

        let result = run_gh_within(&gh, &std::env::temp_dir(), &[], Duration::from_millis(200));

        let error = result.expect_err("a timeout");
        assert!(error.contains("did not answer"));
        assert!(is_timeout_error(&error));
        assert!(!is_timeout_error("Could not run gh: not found"));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn reads_gh_output_and_takes_a_repository_off_github_as_none() {
        let listing = fake_gh("lists", "echo '[]'");
        let off_github = fake_gh("off-github", "echo 'no git remotes found' >&2; exit 1");
        let failing = fake_gh("fails", "echo 'gh auth login' >&2; exit 4");
        let dir = std::env::temp_dir();

        assert_eq!(
            run_gh(&listing, &dir, &[]).expect("run"),
            Some("[]\n".to_string())
        );
        assert_eq!(run_gh(&off_github, &dir, &[]).expect("run"), None);
        assert_eq!(
            run_gh(&failing, &dir, &[]).expect_err("a failure"),
            "gh auth login"
        );
    }

    /// Every argument gh is run with for the sidebar, as the fake gh received them.
    #[cfg(unix)]
    #[test]
    fn runs_gh_with_exactly_the_sidebar_list_arguments() {
        let out = std::env::temp_dir().join(format!("gh-args-{}.txt", std::process::id()));
        let gh = fake_gh(
            "workspace-args",
            &format!("printf '%s\\n' \"$@\" > '{}'; echo '[]'", out.display()),
        );

        let listed = list_workspace_pull_requests(&gh, &std::env::temp_dir())
            .expect("run")
            .expect("on GitHub");

        let args = std::fs::read_to_string(&out).expect("read args");
        let _ = std::fs::remove_file(&out);
        assert_eq!(
            args.lines().collect::<Vec<_>>(),
            [
                "pr",
                "list",
                "--state",
                "all",
                "--limit",
                "100",
                "--json",
                "number,title,url,state,isDraft,headRefName,statusCheckRollup,mergeStateStatus",
            ]
        );
        assert!(listed.pull_requests.is_empty());
    }

    #[test]
    fn keeps_the_merge_state_gh_reports() {
        let listed = r#"[
            {"number":1,"title":"A","url":"u","state":"OPEN","isDraft":false,"headRefName":"a","mergeStateStatus":"CLEAN"},
            {"number":2,"title":"B","url":"u","state":"OPEN","isDraft":false,"headRefName":"b"}]"#;

        let list = parse_workspace_pull_requests(listed).expect("parse");

        assert_eq!(list[0].merge_state.as_deref(), Some("CLEAN"));
        assert_eq!(list[1].merge_state, None);
        let json = serde_json::to_value(&list[0]).unwrap();
        assert_eq!(json["mergeState"], "CLEAN");
        assert!(serde_json::to_value(&list[1])
            .unwrap()
            .get("mergeState")
            .is_none());
    }

    #[test]
    fn asks_gh_for_the_merge_state() {
        assert!(WORKSPACE_PULL_REQUEST_FIELDS.contains("mergeStateStatus"));
        assert!(SESSION_PULL_REQUEST_FIELDS.contains("mergeStateStatus"));
    }

    #[test]
    fn files_each_listed_pull_request_under_its_head_branch() {
        let listed = r#"[
            {"number":250,"title":"Session row","url":"https://github.com/o/r/pull/250","state":"OPEN","isDraft":false,
             "headRefName":"feat/row","statusCheckRollup":[{"status":"COMPLETED","conclusion":"FAILURE"},{"state":"SUCCESS"}]},
            {"number":248,"title":"Release","url":"https://github.com/o/r/pull/248","state":"MERGED","isDraft":false,"headRefName":"release/0.13.1"},
            {"number":7,"title":"No head","url":"https://github.com/o/r/pull/7","state":"OPEN","isDraft":false}]"#;

        let list = parse_workspace_pull_requests(listed).expect("parse");

        assert_eq!(
            list.len(),
            2,
            "a pull request without a head branch cannot be matched"
        );
        assert_eq!(list[0].branch, "feat/row");
        assert_eq!(list[0].number, 250);
        assert_eq!(
            list[0].checks,
            CheckCounts {
                passing: 1,
                failing: 1,
                pending: 0,
                skipped: 0
            }
        );
        assert_eq!(list[1].branch, "release/0.13.1");
        assert_eq!(list[1].state, "merged");
        assert!(parse_workspace_pull_requests("{}").is_err());
    }

    #[test]
    fn reads_every_pull_request_in_a_list() {
        let listed = r#"[
            {"number":14,"title":"PR status","url":"https://github.com/o/r/pull/14","state":"MERGED","isDraft":false},
            {"number":15,"title":"Draft","url":"https://github.com/o/r/pull/15","state":"OPEN","isDraft":true}]"#;

        let list = parse_pull_request_list(listed).expect("parse");

        assert_eq!(list.len(), 2);
        assert_eq!(list[0].number, 14);
        assert_eq!(list[0].state, "merged");
        assert_eq!(list[1].title, "Draft");
        assert!(list[1].is_draft);
    }

    #[test]
    fn reads_an_empty_list_and_rejects_an_answer_that_is_not_one() {
        assert_eq!(parse_pull_request_list("[]").expect("parse"), vec![]);
        assert!(parse_pull_request_list("{}").is_err());
        assert!(parse_pull_request_list("not json").is_err());
    }

    #[test]
    fn reads_a_pull_request_and_counts_its_checks() {
        let listed = r#"[{"number":13,"title":"Unread marks","url":"https://github.com/o/r/pull/13",
            "state":"OPEN","isDraft":false,"statusCheckRollup":[
              {"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"},
              {"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"},
              {"__typename":"CheckRun","status":"IN_PROGRESS","conclusion":""},
              {"__typename":"StatusContext","state":"PENDING"},
              {"__typename":"StatusContext","state":"SUCCESS"}]}]"#;

        let pr = parse_pull_request(listed, "feat/x")
            .expect("parse")
            .expect("a pull request");

        assert_eq!(pr.branch, "feat/x");
        assert_eq!(pr.number, 13);
        assert_eq!(pr.state, "open");
        assert!(!pr.is_draft);
        assert_eq!(
            pr.checks,
            CheckCounts {
                passing: 2,
                failing: 1,
                pending: 2,
                skipped: 0
            }
        );
    }

    #[test]
    fn treats_a_repository_off_github_as_having_no_pull_requests() {
        assert!(is_not_on_github("no git remotes found"));
        assert!(is_not_on_github(
            "none of the git remotes configured for this repository point to a known GitHub host"
        ));
        assert!(!is_not_on_github(
            "To get started with GitHub CLI, please run:  gh auth login"
        ));
    }

    #[test]
    fn has_no_pull_request_for_an_empty_list() {
        assert_eq!(parse_pull_request("[]", "feat/x").expect("parse"), None);
    }

    #[test]
    fn reports_an_answer_it_cannot_read() {
        assert!(parse_pull_request("not json", "feat/x").is_err());
    }

    #[test]
    fn counts_skipped_and_neutral_checks_apart_and_cancelled_as_failing() {
        let listed = r#"[{"number":1,"title":"t","url":"u","state":"MERGED","isDraft":false,"statusCheckRollup":[
              {"status":"COMPLETED","conclusion":"SKIPPED"},
              {"status":"COMPLETED","conclusion":"NEUTRAL"},
              {"status":"COMPLETED","conclusion":"CANCELLED"}]}]"#;

        let pr = parse_pull_request(listed, "feat/x")
            .expect("parse")
            .expect("a pull request");

        assert_eq!(pr.state, "merged");
        assert_eq!(
            pr.checks,
            CheckCounts {
                passing: 0,
                failing: 1,
                pending: 0,
                skipped: 2
            }
        );
    }
}
