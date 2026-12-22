//! One running ACP agent process and the JSON-RPC traffic with it.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};

use super::jsonrpc::{self, Incoming};

/// Lines of the agent's stderr kept for error messages.
const STDERR_TAIL_LINES: usize = 40;
/// How often the reader checks whether the agent has exited after stdout closed.
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(50);
/// How long `write_line` waits for the writer thread to report a dead pipe before
/// assuming the line is simply queued behind a slow write. While the pipe is full this
/// bounds the reader thread's wait per message; it never blocks without a limit.
const WRITE_ACK_TIMEOUT_MS: u64 = 250;

/// What the reader thread reports besides responses to our own requests.
#[derive(Debug, Clone)]
pub enum ConnectionEvent {
    Notification {
        method: String,
        params: Value,
    },
    /// The agent asks us something and waits for `respond`.
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Exited {
        code: Option<i32>,
    },
}

pub type EventSink = Arc<dyn Fn(ConnectionEvent) + Send + Sync>;
type ResponseHandler = Box<dyn FnOnce(Result<Value, Value>) + Send>;

/// A spawned agent speaking newline-delimited JSON-RPC on stdin/stdout.
pub struct AcpConnection {
    /// The program the agent was started with, as given.
    program: String,
    /// The `PATH` entries of its launch env; empty when it inherited ours.
    path_entries: Vec<String>,
    /// Sends one JSON-RPC line to the writer thread, which owns stdin and keeps
    /// lines in order. The send itself never blocks on the pipe; a short wait for
    /// the writer's answer turns a dead pipe into an error, so a caller still
    /// learns the agent cannot be reached.
    input_tx: mpsc::Sender<(Vec<u8>, mpsc::Sender<bool>)>,
    /// Shared with the reader thread, which reaps the process once it exits.
    child: Arc<Mutex<Child>>,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<u64, ResponseHandler>>>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl AcpConnection {
    /// Starts the agent. Its stdout is read on a background thread; every
    /// message that is not a response to us goes to the sink `make_sink`
    /// builds. It gets the connection before the first message can arrive, so
    /// the sink can answer every request; held weakly, it never keeps the
    /// agent alive.
    pub fn spawn(
        program: &str,
        args: &[String],
        cwd: &str,
        env: &[(String, String)],
        make_sink: impl FnOnce(Weak<Self>) -> EventSink,
    ) -> Result<Arc<Self>, String> {
        let child_path = env
            .iter()
            .rev()
            .find(|(key, _)| key == "PATH")
            .map(|(_, value)| std::ffi::OsStr::new(value.as_str()));
        crate::spawn::find_program(program, child_path)
            .map_err(|e| format!("Failed to start agent '{}': {}", program, e))?;
        let mut child = crate::spawn::command(program)
            .args(args)
            .current_dir(cwd)
            .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start agent '{}': {}", program, e))?;

        let stdin = child
            .stdin
            .take()
            .ok_or("Failed to open the agent's stdin")?;
        let stdout = child
            .stdout
            .take()
            .ok_or("Failed to open the agent's stdout")?;
        let stderr = child
            .stderr
            .take()
            .ok_or("Failed to open the agent's stderr")?;

        let connection = Arc::new(Self {
            program: program.to_string(),
            path_entries: path_entries_of(env),
            input_tx: {
                let (input_tx, input_rx) = mpsc::channel::<(Vec<u8>, mpsc::Sender<bool>)>();
                let mut stdin = stdin;
                thread::Builder::new()
                    .name("acp-writer".to_string())
                    .spawn(move || {
                        while let Ok((bytes, ack)) = input_rx.recv() {
                            if stdin.write_all(&bytes).is_err() {
                                let _ = ack.send(false);
                                break;
                            }
                            if stdin.flush().is_err() {
                                let _ = ack.send(false);
                                break;
                            }
                            let _ = ack.send(true);
                        }
                    })
                    .map_err(|e| format!("Failed to start the agent's writer thread: {}", e))?;
                input_tx
            },
            child: Arc::new(Mutex::new(child)),
            next_id: AtomicU64::new(1),
            pending: Arc::new(Mutex::new(HashMap::new())),
            stderr_tail: Arc::new(Mutex::new(VecDeque::new())),
        });

        let sink = make_sink(Arc::downgrade(&connection));
        connection.spawn_stderr_reader(stderr);
        connection.spawn_stdout_reader(stdout, sink);
        Ok(connection)
    }

    fn spawn_stderr_reader(&self, stderr: impl std::io::Read + Send + 'static) {
        let tail = Arc::clone(&self.stderr_tail);
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Ok(mut tail) = tail.lock() {
                    if tail.len() == STDERR_TAIL_LINES {
                        tail.pop_front();
                    }
                    tail.push_back(line);
                }
            }
        });
    }

    fn spawn_stdout_reader(
        self: &Arc<Self>,
        stdout: impl std::io::Read + Send + 'static,
        sink: EventSink,
    ) {
        let connection = Arc::downgrade(self);
        let pending = Arc::clone(&self.pending);
        let child = Arc::clone(&self.child);
        thread::spawn(move || {
            // Decode each frame independently. Invalid UTF-8 on one line must
            // never be mistaken for EOF and fail all pending requests.
            for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                match jsonrpc::parse_frame(&line) {
                    Ok(Incoming::Response { id, result }) => {
                        let handler = pending.lock().ok().and_then(|mut p| p.remove(&id));
                        if let Some(handler) = handler {
                            handler(result);
                        }
                    }
                    Ok(Incoming::Request { id, method, params }) => {
                        sink(ConnectionEvent::Request { id, method, params })
                    }
                    Ok(Incoming::Notification { method, params }) => {
                        sink(ConnectionEvent::Notification { method, params })
                    }
                    Err(error) => {
                        if let (Some((id, code)), Some(connection)) =
                            (error.reply, connection.upgrade())
                        {
                            // Use the same ordered writer as every other response.
                            let _ = connection.respond_error(&id, code, error.message);
                        }
                    }
                }
            }

            // stdout closed: the agent is gone. Fail every request still waiting.
            let waiting: Vec<ResponseHandler> = pending
                .lock()
                .map(|mut p| p.drain().map(|(_, h)| h).collect())
                .unwrap_or_default();
            for handler in waiting {
                handler(Err(
                    json!({ "message": "The agent exited before answering" }),
                ));
            }
            // Poll instead of a blocking `wait()`: the child lock must stay free
            // for `kill()`, which may run while the process still lingers. The
            // thread owns its own handle, so the process is reaped even after
            // the connection was dropped (no zombie is left behind).
            let code = loop {
                match child.lock().map(|mut c| c.try_wait()) {
                    Ok(Ok(Some(status))) => break status.code(),
                    Ok(Ok(None)) => thread::sleep(EXIT_POLL_INTERVAL),
                    _ => break None,
                }
            };
            sink(ConnectionEvent::Exited { code });
        });
    }

    fn write_line(&self, line: &str) -> Result<(), String> {
        let mut bytes = Vec::with_capacity(line.len() + 1);
        bytes.extend_from_slice(line.as_bytes());
        bytes.push(b'\n');
        let (ack_tx, ack_rx) = mpsc::channel::<bool>();
        self.input_tx
            .send((bytes, ack_tx))
            .map_err(|_| "Failed to write to the agent: its input is closed".to_string())?;
        // A dead pipe answers at once; a slow agent may still be draining this line, which is fine.
        // A dropped ack means the writer thread ended before it wrote this line: the input is gone.
        match ack_rx.recv_timeout(Duration::from_millis(WRITE_ACK_TIMEOUT_MS)) {
            Ok(true) => Ok(()),
            Ok(false) => Err("Failed to write to the agent: its input is closed".to_string()),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(()),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("Failed to write to the agent: its input is closed".to_string())
            }
        }
    }

    /// Sends a request; `on_done` runs on the reader thread with the result.
    pub fn send_request(
        &self,
        method: &str,
        params: Value,
        on_done: ResponseHandler,
    ) -> Result<(), String> {
        self.send_request_with_id(method, params, |_| {}, on_done)
            .map(|_| ())
    }

    /// Like [`send_request`](Self::send_request), returning the request id.
    fn send_request_with_id(
        &self,
        method: &str,
        params: Value,
        before_send: impl FnOnce(u64),
        on_done: ResponseHandler,
    ) -> Result<u64, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.pending
            .lock()
            .map_err(|_| "Pending-request lock poisoned".to_string())?
            .insert(id, on_done);
        // The peer can send a request referring to this ID as soon as it reads the line.
        before_send(id);
        let written = self.write_line(&jsonrpc::request(id, method, params));
        if written.is_err() {
            self.forget_request(id);
        }
        written.map(|_| id)
    }

    fn forget_request(&self, id: u64) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&id);
        }
    }

    /// Sends a request and blocks until the agent answers or `timeout` passes.
    pub fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        self.request_with(method, params, timeout, |_| {})
    }

    /// Like [`request`](Self::request); `on_answer` gets a successful answer
    /// on the reader thread, before the agent's next message is read.
    pub fn request_with(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_answer: impl FnOnce(&Value) + Send + 'static,
    ) -> Result<Value, String> {
        self.request_raw_with(method, params, timeout, on_answer)?
            .map_err(|error| format!("{} failed: {}", method, error_message(&error)))
    }

    /// Like [`request`](Self::request), but keeps the agent's JSON-RPC error
    /// object (inner `Err`) apart from transport failures and timeouts.
    pub fn request_raw(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Result<Value, Value>, String> {
        self.request_raw_with(method, params, timeout, |_| {})
    }

    /// Like [`request_raw`](Self::request_raw), with the `on_answer` of
    /// [`request_with`](Self::request_with).
    pub fn request_raw_with(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_answer: impl FnOnce(&Value) + Send + 'static,
    ) -> Result<Result<Value, Value>, String> {
        self.request_raw_with_hooks(method, params, timeout, |_| {}, on_answer)
    }

    /// Register the parent request ID before the agent can send an elicitation.
    pub(in crate::acp) fn request_with_id_hook(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        before_send: impl FnOnce(u64),
    ) -> Result<Value, String> {
        self.request_raw_with_hooks(method, params, timeout, before_send, |_| {})?
            .map_err(|error| format!("{} failed: {}", method, error_message(&error)))
    }

    fn request_raw_with_hooks(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        before_send: impl FnOnce(u64),
        on_answer: impl FnOnce(&Value) + Send + 'static,
    ) -> Result<Result<Value, Value>, String> {
        let (tx, rx) = mpsc::channel();
        let id = self.send_request_with_id(
            method,
            params,
            before_send,
            Box::new(move |result| {
                if let Ok(answer) = &result {
                    on_answer(answer);
                }
                let _ = tx.send(result);
            }),
        )?;
        rx.recv_timeout(timeout).map_err(|_| {
            // Nobody waits for this answer any more; don't keep its handler around.
            self.forget_request(id);
            format!("{} timed out after {:?}", method, timeout)
        })
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.write_line(&jsonrpc::notification(method, params))
    }

    pub fn respond(&self, id: &Value, result: Value) -> Result<(), String> {
        self.write_line(&jsonrpc::response(id, result))
    }

    pub fn respond_error(&self, id: &Value, code: i64, message: &str) -> Result<(), String> {
        self.write_line(&jsonrpc::error_response(id, code, message))
    }

    /// The last lines the agent wrote to stderr, for error messages.
    pub fn stderr_tail(&self) -> String {
        self.stderr_tail
            .lock()
            .map(|tail| tail.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default()
    }

    /// The program the agent was started with.
    pub fn program(&self) -> &str {
        &self.program
    }

    /// The dirs on the `PATH` it was started with, through which it can run
    /// other installed tools (a prerequisite, Zorvo's uv or Node).
    pub fn path_entries(&self) -> &[String] {
        &self.path_entries
    }

    /// The agent's pid while it runs; none once it has exited, when the pid
    /// may already belong to another process.
    pub fn pid(&self) -> Option<u32> {
        let mut child = self.child.lock().ok()?;
        match child.try_wait() {
            Ok(None) => Some(child.id()),
            _ => None,
        }
    }

    /// True while the agent process is still running.
    pub fn is_alive(&self) -> bool {
        self.pid().is_some()
    }

    /// Ends the agent and everything it started. An agent may run its real
    /// process as a child (Qwen Code's launcher does), and a stuck one ignores
    /// TERM: killing only the process Zorvo started left it, and what it ran,
    /// going for good. The tree is read while the agent still holds it; what
    /// survives TERM gets KILL after a grace period.
    pub fn kill(&self) {
        let Ok(mut child) = self.child.lock() else {
            return;
        };
        if matches!(child.try_wait(), Ok(None)) {
            if let Err(error) = crate::background_processes::end_tree(child.id(), true) {
                eprintln!("Could not end what the agent started: {error}");
            }
        }
        let _ = child.kill();
    }
}

impl Drop for AcpConnection {
    /// An agent must not outlive the app session that started it.
    fn drop(&mut self) {
        self.kill();
    }
}

/// The human-readable part of a JSON-RPC error object.
pub fn error_message(error: &Value) -> String {
    let message = error["message"].as_str().unwrap_or("unknown error");
    match error["data"]["details"]
        .as_str()
        .or_else(|| error["data"].as_str())
    {
        Some(details) => format!("{} ({})", message, details),
        None => message.to_string(),
    }
}

/// The non-empty entries of the `PATH` in `env`.
fn path_entries_of(env: &[(String, String)]) -> Vec<String> {
    env.iter()
        .filter(|(key, _)| key == "PATH")
        .flat_map(|(_, value)| value.split(':'))
        .filter(|entry| !entry.is_empty())
        .map(str::to_string)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_id_is_registered_before_an_immediate_elicitation() {
        let script = r#"
            require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
                const { id } = JSON.parse(line);
                console.log(JSON.stringify({ jsonrpc: '2.0', id: 'link', method: 'elicitation/create', params: { requestId: id } }));
                console.log(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
            });
        "#;
        let (tx, rx) = mpsc::channel();
        let login_id = Arc::new(Mutex::new(None));
        let registered = login_id.clone();
        let connection =
            AcpConnection::spawn("node", &["-e".into(), script.into()], ".", &[], |_| {
                Arc::new(move |event| {
                    if let ConnectionEvent::Request { params, .. } = event {
                        let _ = tx.send((params["requestId"].clone(), *registered.lock().unwrap()));
                    }
                })
            })
            .unwrap();
        connection
            .request_with_id_hook("auth/login", json!({}), Duration::from_secs(10), |id| {
                *login_id.lock().unwrap() = Some(id);
            })
            .unwrap();
        let (request_id, registered) = rx.try_recv().unwrap();
        assert_eq!(request_id.as_u64(), registered);
    }
}
