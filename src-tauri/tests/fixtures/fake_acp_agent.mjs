// A tiny ACP agent for integration tests. It speaks newline-delimited
// JSON-RPC on stdin/stdout and reacts to a few magic prompts:
//   "permission" -> asks the client for permission, then reports the choice
//   "user-question" -> asks as Qwen Code's ask_user_question does: a permission request with
//                    two questions (_meta.qwenInteractionKind "user_question") and the options
//                    Submit ("proceed_once") and Cancel ("cancel"); says "question:<outcome>:<answers
//                    as JSON>" when answered. FAKE_ACP_QUESTION_LOG names a file the whole reply
//                    (its result) is appended to, as one JSON line
//   "slow"       -> waits until the client sends session/cancel
//   "crash"      -> exits with code 3 mid-turn
//   "needs-login" -> refuses the prompt until the user signs in
//   "stray-permission" -> asks permission for a session that does not exist, reports the answer
//   "elicit-form" -> asks for a name (at most five characters) through a form
//   "elicit-url"  -> asks the user to open https://agent.example.com/connect (elicitationId "gh-1")
//   "elicit-voice" -> asks in a mode no client knows
//   "elicit-twice" -> asks for two forms at once, "elic-1" and "elic-2"
//   "elicit-blocked-url" -> asks the user to open http://agent.example.com/connect, which Zorvo blocks
//   "stray-elicit" -> asks for a form for session "nope", which does not exist
//     (each elicit-* prompt says "elicited:<reply as JSON>" per reply, then ends the turn;
//     FAKE_ACP_ELICIT_LOG names a file each reply is appended to, as one JSON line)
//   "elicit-complete" -> sends elicitation/complete for "gh-1" and "nope", then says "completed-sent"
//   "elicit-url-done-on-accept" -> as "elicit-url", but sends elicitation/complete for "gh-1"
//     the moment the accept arrives, before anything else
//   "elicit-url-deaf" -> closes its stdin, then asks as "elicit-url", so no answer can reach it
//   --login      -> the terminal sign-in: prints a greeting and exits
//   anything else -> echoes the text back as an agent message chunk
// Environment flags add capabilities and record what it was called with:
//   FAKE_ACP_SUBAGENT=qwen|claude -> a prompt "subagent" announces an "agent" tool call and sends one
//                         child tool call and one child text chunk, each marked with its parent
//                         in that agent's `_meta` shape, then ends the turn
//   FAKE_ACP_RESUME   -> advertises sessionCapabilities.resume and answers session/resume
//   FAKE_ACP_LIST     -> advertises sessionCapabilities.list and answers session/list
//   FAKE_ACP_LIST_PAGES -> names a JSON file of pages (arrays of SessionInfo); without it
//                         session/list answers no sessions
//   FAKE_ACP_LIST_FAIL_AT=<n> -> page n answers with a server error
//   FAKE_ACP_AUTH_REQUIRED -> session/new and session/list refuse with an auth-required error
//   FAKE_ACP_PROMPT_ERROR_DETAILS=<text> -> refuses a plain prompt with -32603 "Internal error"
//                         and <text> in data.details, as GLM Agent does without an API key
//   FAKE_ACP_CALL_LOG -> appends every received method name to the file it names
//   FAKE_ACP_SERVERS_LOG -> appends "<method> <mcpServers JSON>" for every session/new, load, resume or fork
//   FAKE_ACP_SLOW_INIT=<ms> -> answers initialize only after that many milliseconds
//                         (ten seconds when set without a delay)
//   FAKE_ACP_SLOW_REPLAY -> session/load sends another chunk three seconds later, then answers
//   FAKE_ACP_MODELS   -> session/new reports models ("auto", "flash", "pro"; "auto" current) and
//                         answers session/set_model, saying "model:<id>" or refusing an unknown id
//   FAKE_ACP_WRITE_FILES -> a JSON object of relative paths and contents, written into the
//                         session's folder when a "permission" prompt is answered "allow",
//                         and by "crash" just before it exits
//   FAKE_ACP_PRIVATE_ERROR=<401|402> -> every session/prompt is refused as Qwen Code reports NEAR AI's
//                         HTTP status: -32603 "Internal error" with data.details "402 api_key_limit_exceeded"
//                         (credits used up) or "401 Invalid or expired API key"
//   FAKE_ACP_PRIVATE_REFUSE=<methods> -> with FAKE_ACP_PRIVATE_ERROR, also refuses each method in
//                         the comma-separated list (session/new, session/load, session/resume,
//                         session/fork) the same way
//   FAKE_ACP_PARAMS_LOG -> appends {method, mcpServers} (one JSON line) for every session/new,
//                         session/load, session/resume and session/fork it receives
//   FAKE_ACP_MCP_CALL + FAKE_ACP_MCP_LOG -> a prompt "mcp" makes the agent act as an MCP client:
//                         it spawns the first mcpServers entry its session was opened with, runs
//                         initialize, notifications/initialized, tools/list and the tools/call
//                         {tool, args} the flag holds, appends each result to the log (one JSON
//                         line each), says "mcp:<tools/call text>" and ends the turn; a session
//                         opened with no server says "mcp:none"
//   FAKE_ACP_ENV_LOG -> at start, appends one JSON line {socket, token, tools}: whether
//                         ZORVO_MCP_SOCKET, ZORVO_MCP_TOKEN and ZORVO_TOOLS are set (never their values)
//   FAKE_ACP_TOOLS_COMMAND + FAKE_ACP_MCP_LOG -> a prompt "tools" makes the agent run the program
//                         in ZORVO_TOOLS as `tools <tool> <json args>` ({tool, args} from the flag),
//                         appends {status, stdout, stderr} to the log, says "tools:<stdout, trimmed>"
//                         and ends the turn; without ZORVO_TOOLS it says "tools:none"
// (each other FAKE_ACP_* flag is documented where it is read below)
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

// FAKE_ACP_CHILD_PID_FILE -> at start, starts a child that ignores TERM and lives on its own
// (as Qwen Code's launcher does with the real Qwen), and writes the child's pid to that file.
if (process.env.FAKE_ACP_CHILD_PID_FILE) {
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
    { stdio: "ignore" },
  );
  writeFileSync(process.env.FAKE_ACP_CHILD_PID_FILE, String(child.pid));
}

if (process.env.FAKE_ACP_ENV_LOG) {
  const present = {
    socket: Boolean(process.env.ZORVO_MCP_SOCKET),
    token: Boolean(process.env.ZORVO_MCP_TOKEN),
    tools: Boolean(process.env.ZORVO_TOOLS),
  };
  appendFileSync(process.env.FAKE_ACP_ENV_LOG, `${JSON.stringify(present)}\n`);
}

let nextSession = 1;
let nextMessage = 1;
let delayedPrompt = null;
// The mcpServers each session was opened with, by session id.
const sessionMcpServers = new Map();
// The folder each session was opened in, by session id.
const sessionFolders = new Map();
let pendingPermission = null;
// The v2 subagent permission request waiting on its reply.
let pendingSubagentV2 = null;
// The user-question prompt waiting on its reply.
let pendingQuestion = null;
let pendingSlow = null;
let pendingStray = null;
// The elicit-* prompt waiting on its elicitation/create replies.
let pendingElicit = null;
// The session/new waiting on its FAKE_ACP_ELICIT_ON_NEW form.
let elicitOnNew = null;
// Replies to the requests sent while a session/new waits, by request id.
let earlyRequests = null;

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const reply = (id, result) => send({ id, result });
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const say = (sessionId, text) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const isV2Protocol = () =>
  process.env.FAKE_ACP_PROTOCOL === "2" || process.env.FAKE_ACP_PROTOCOL === "v2-only";

// Acts as an MCP client against `server` (an ACP mcpServers entry) and runs the call the
// FAKE_ACP_MCP_CALL flag describes. Resolves with the text of the tools/call result.
function runMcpClient(server) {
  const call = JSON.parse(process.env.FAKE_ACP_MCP_CALL);
  const log = (value) => appendFileSync(process.env.FAKE_ACP_MCP_LOG, `${JSON.stringify(value)}\n`);
  const env = { ...process.env };
  for (const { name, value } of server.env ?? []) env[name] = value;
  const child = spawn(server.command, server.args ?? [], { env, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  let nextId = 1;
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 20000);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return (async () => {
    try {
      log(await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "fake-acp-agent", version: "0" },
      }));
      notify("notifications/initialized");
      log(await request("tools/list", {}));
      const result = await request("tools/call", { name: call.tool, arguments: call.args ?? {} });
      log(result);
      return result.result?.content?.[0]?.text ?? JSON.stringify(result.error ?? null);
    } finally {
      child.kill();
    }
  })();
}

function writeSessionFiles(sessionId) {
  const files = JSON.parse(process.env.FAKE_ACP_WRITE_FILES ?? "{}");
  for (const [path, contents] of Object.entries(files)) {
    const target = join(sessionFolders.get(sessionId), path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
}

// The modes every answer that opens a session reports.
const defaultModes = () => ({
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "yolo", name: "YOLO" },
  ],
});

// The models a FAKE_ACP_MODELS agent reports, like Gemini's.
const MODEL_IDS = ["auto", "flash", "pro"];
const defaultModels = () => ({
  currentModelId: "auto",
  availableModels: MODEL_IDS.map((modelId) => ({ modelId, name: modelId.toUpperCase() })),
});

const nameForm = (target) => ({
  ...target,
  mode: "form",
  message: "What should I call you?",
  requestedSchema: { type: "object", properties: { name: { type: "string", maxLength: 5 } }, required: ["name"] },
});

const elicitations = {
  "elicit-form": (sessionId) => [nameForm({ sessionId })],
  "elicit-url": (sessionId) => [
    { sessionId, mode: "url", message: "Connect your account", elicitationId: "gh-1", url: "https://agent.example.com/connect" },
  ],
  "elicit-voice": (sessionId) => [{ sessionId, mode: "voice", message: "Say something" }],
  "elicit-twice": (sessionId) => [nameForm({ sessionId }), nameForm({ sessionId })],
  "elicit-blocked-url": (sessionId) => [
    { sessionId, mode: "url", message: "Connect your account", elicitationId: "gh-2", url: "http://agent.example.com/connect" },
  ],
  "stray-elicit": () => [nameForm({ sessionId: "nope" })],
};

// Sends each request as elicitation/create with ids "elic-1", "elic-2", ...
// `doneOnAccept` is the elicitationId to complete as soon as an accept arrives.
function elicit(promptId, sessionId, requests, doneOnAccept = null, isV2 = false) {
  pendingElicit = { promptId, sessionId, doneOnAccept, isV2, waiting: new Set(requests.map((_, i) => `elic-${i + 1}`)) };
  requests.forEach((params, i) => send({ id: `elic-${i + 1}`, method: "elicitation/create", params }));
}

// NEAR AI's refusal as Qwen Code reports it, for FAKE_ACP_PRIVATE_ERROR's status; null without it.
function privateRefusal() {
  const details = {
    402: "402 api_key_limit_exceeded",
    401: "401 Invalid or expired API key",
  }[process.env.FAKE_ACP_PRIVATE_ERROR];
  return details ? { code: -32603, message: "Internal error", data: { details } } : null;
}

// FAKE_ACP_USAGE: each prompt reports 30,000 more tokens of a 200,000-token window, and 25 cents more cost.
let promptsTaken = 0;
function reportUsage(sessionId) {
  promptsTaken += 1;
  update(sessionId, {
    sessionUpdate: "usage_update",
    used: Math.min(200_000, promptsTaken * 30_000),
    size: 200_000,
    cost: { amount: promptsTaken * 0.25, currency: "USD" },
  });
}

function handlePrompt(id, params) {
  if (isV2Protocol()) {
    if (process.env.FAKE_ACP_PROMPT_LOG) appendFileSync(process.env.FAKE_ACP_PROMPT_LOG, `${JSON.stringify(params)}\n`);
    const text = params.prompt.map((block) => block.text ?? "").join("");
    const messageId = `msg-${nextMessage++}`;
    const agentId = `msg-${nextMessage++}`;
    if (text === "v2-delayed" || text === "v2-follow-up") {
      // Finish A before its reply, then acknowledge B and A in reverse order.
      if ("localMessageId" in params) throw new Error("client-only id leaked to agent");
      if (text === "v2-delayed") delayedPrompt = { id, result: { messageId } };
      else {
        reply(id, { messageId });
        send(delayedPrompt);
        delayedPrompt = null;
      }
      update(params.sessionId, { sessionUpdate: "user_message", messageId, content: params.prompt });
      update(params.sessionId, { sessionUpdate: "state_update", state: "running" });
      update(params.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
      return;
    }
    if (text === "v2-disconnect") process.exit(3);
    if (text === "v2-missing-message-id" || text === "v2-invalid-message-id") {
      reply(id, text === "v2-missing-message-id" ? {} : { messageId: "" });
      update(params.sessionId, { sessionUpdate: "notice", severity: "info", title: "missing id" });
      return;
    }
    if (text === "v2-invalid") {
      send({ id, error: { code: -32602, message: "Invalid prompt" } });
      return;
    }
    if (text === "v2-rejected") {
      send({ id, error: { code: -32800, message: "Prompt cancelled" } });
      update(params.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" });
      update(params.sessionId, { sessionUpdate: "notice", severity: "info", title: "rejection sent" });
      return;
    }
    if (text === "v2-snapshots") {
      const state = (state, fields = {}) => update(params.sessionId, { sessionUpdate: "state_update", state, background: [], ...fields });
      // A background refresh still in flight when the client sent this prompt.
      state("idle", { stopReason: "cancelled" });
      reply(id, { messageId });
      update(params.sessionId, { sessionUpdate: "user_message", messageId, content: params.prompt });
      state("running");
      state("running");
      state("idle", { stopReason: "end_turn" });
      state("idle", { stopReason: "end_turn" });
      // This interval started at the agent, independently of any client prompt.
      state("requires_action");
      state("unknown");
      state("running");
      state("idle");
      // Restoring a known state after a gap is not a new observed completion.
      state("running");
      state("unknown");
      state("idle", { stopReason: "cancelled" });
      update(params.sessionId, { sessionUpdate: "notice", severity: "info", title: "snapshots sent" });
      return;
    }
    // v2 accepts the message first; the turn ends on the idle state update.
    reply(id, { messageId });
    update(params.sessionId, { sessionUpdate: "user_message", messageId, content: params.prompt });
    update(params.sessionId, { sessionUpdate: "state_update", state: "running" });
    if (elicitations[text]) {
      // A session-scoped elicitation follows the foreground-state contract.
      update(params.sessionId, { sessionUpdate: "state_update", state: "requires_action" });
      elicit(id, params.sessionId, elicitations[text](params.sessionId), null, true);
      return;
    }
    if (text === "subagent") {
      const parent = params.sessionId;
      const child = "sess-child-1";
      update(parent, {
        sessionUpdate: "subagent_update",
        sessionId: child,
        title: "Investigator",
        description: "Checks the tests",
        capabilities: { cancel: {} },
        state: { state: "running" },
      });
      update(child, {
        sessionUpdate: "session_message",
        messageId: "sm-in-1",
        senderSessionId: parent,
        recipientSessionId: child,
        content: [{ type: "text", text: "Please check the tests" }],
      });
      update(parent, {
        sessionUpdate: "session_message",
        messageId: "sm-out-1",
        senderSessionId: parent,
        recipientSessionId: child,
        recipientMessageId: "sm-in-1",
        content: [{ type: "text", text: "Please check the tests" }],
      });
      update(child, {
        sessionUpdate: "agent_message_chunk",
        messageId: "child-msg-1",
        content: { type: "text", text: "child says hi" },
      });
      update(child, {
        sessionUpdate: "tool_call_update",
        toolCallId: "child-call-1",
        title: "Read notes",
        kind: "read",
        status: "completed",
      });
      pendingSubagentV2 = { parent, child };
      send({
        id: "child-perm",
        method: "session/request_permission",
        params: {
          sessionId: child,
          title: "Run child tool?",
          description: "Allow the child to read the notes?",
          subject: { type: "tool_call", toolCall: { toolCallId: "child-call-1", title: "Run child tool?", kind: "read", status: "pending" } },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
      return;
    }
    if (text === "subagent-hold" || text === "subagent-no-cancel") {
      const child = `sess-child-${text === "subagent-hold" ? "hold" : "nocancel"}`;
      update(params.sessionId, {
        sessionUpdate: "subagent_update",
        sessionId: child,
        title: "Holder",
        ...(text === "subagent-hold" ? { capabilities: { cancel: {} } } : {}),
        state: { state: "running" },
      });
      update(params.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
      return;
    }
    if (text === "background" || text === "background-no-cancel") {
      const noCancel = text === "background-no-cancel";
      update(params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "bg-tool-1",
        title: "Run dev server",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "pnpm dev" },
        ...(noCancel ? {} : { capabilities: { cancel: {} } }),
      });
      update(params.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "bg-paused",
        title: "Scheduled check",
        kind: "other",
        status: "paused",
      });
      update(params.sessionId, {
        sessionUpdate: "terminal_update",
        terminalId: "term-bg-1",
        command: "pnpm dev",
        output: { data: Buffer.from("ready\n", "utf8").toString("base64") },
        ...(noCancel ? {} : { capabilities: { cancel: {} } }),
      });
      update(params.sessionId, {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        background: [
          { type: "tool_call", toolCallId: "bg-tool-1" },
          { type: "tool_call", toolCallId: "bg-paused" },
          { type: "terminal", terminalId: "term-bg-1" },
          { type: "_custom" },
        ],
      });
      return;
    }
    if (text === "background-requests") {
      const child = "bg-child";
      const worker = "nested-worker";
      update(params.sessionId, { sessionUpdate: "subagent_update", sessionId: child });
      update(child, { sessionUpdate: "subagent_update", sessionId: worker });
      update(params.sessionId, {
        sessionUpdate: "state_update",
        state: "running",
        background: [{ type: "subagent", sessionId: child }],
      });
      for (const requestId of [7, "7"]) {
        send({
          id: requestId,
          method: "session/request_permission",
          params: {
            sessionId: worker,
            title: "Allow changes?",
            description: "Update the index.",
            subject: {
              type: "tool_call",
              toolCall: { toolCallId: "index", title: "Build index", status: "paused", capabilities: { cancel: {} } },
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
      }
      send({ method: "$/cancel_request", params: { requestId: 7 } });
      elicit(id, worker, [nameForm({ sessionId: worker }), nameForm({ sessionId: worker })], null, true);
      send({ method: "$/cancel_request", params: { requestId: "elic-1" } });
      return;
    }
    if (text === "cancel-permission") {
      pendingPermission = { promptId: id, sessionId: params.sessionId, isV2: true };
      send({
        id: "perm-cancel",
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          title: "Run the build?",
          subject: { type: "tool_call", toolCall: { toolCallId: "t-1", title: "Run the build?", status: "pending" } },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
      send({ method: "$/cancel_request", params: { requestId: "perm-cancel" } });
      return;
    }
    setTimeout(() => {
      update(params.sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: agentId,
        content: { type: "text", text: `echo: ${text}` },
      });
      update(params.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    }, 0);
    return;
  }
  const privateError = privateRefusal();
  if (privateError) {
    send({ id, error: privateError });
    return;
  }
  if (process.env.FAKE_ACP_USAGE) reportUsage(params.sessionId);
  const text = params.prompt.map((block) => block.text ?? "").join("");
  if (elicitations[text]) {
    elicit(id, params.sessionId, elicitations[text](params.sessionId));
    return;
  }
  if (text === "elicit-url-done-on-accept") {
    elicit(id, params.sessionId, elicitations["elicit-url"](params.sessionId), "gh-1");
    return;
  }
  if (text === "elicit-url-deaf") {
    // Close the pipe itself, not only Node's stream, before asking, so the client's answer fails.
    process.stdin.destroy();
    try {
      closeSync(0);
    } catch {
      // Already closed by the stream.
    }
    elicit(id, params.sessionId, elicitations["elicit-url"](params.sessionId));
    return;
  }
  if (text === "elicit-complete") {
    send({ method: "elicitation/complete", params: { elicitationId: "gh-1" } });
    send({ method: "elicitation/complete", params: { elicitationId: "nope" } });
    say(params.sessionId, "completed-sent");
    reply(id, { stopReason: "end_turn" });
    return;
  }
  if (text === "tools") {
    const program = process.env.ZORVO_TOOLS;
    if (!program || !process.env.FAKE_ACP_TOOLS_COMMAND || !process.env.FAKE_ACP_MCP_LOG) {
      say(params.sessionId, "tools:none");
      reply(id, { stopReason: "end_turn" });
      return;
    }
    const call = JSON.parse(process.env.FAKE_ACP_TOOLS_COMMAND);
    const child = spawn(program, ["tools", call.tool, JSON.stringify(call.args ?? {})], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => {
      appendFileSync(process.env.FAKE_ACP_MCP_LOG, `${JSON.stringify({ status, stdout, stderr })}\n`);
      say(params.sessionId, `tools:${stdout.trim()}`);
      reply(id, { stopReason: "end_turn" });
    });
    return;
  }
  if (text === "mcp") {
    const server = (sessionMcpServers.get(params.sessionId) ?? [])[0];
    if (!server || !process.env.FAKE_ACP_MCP_CALL || !process.env.FAKE_ACP_MCP_LOG) {
      say(params.sessionId, "mcp:none");
      reply(id, { stopReason: "end_turn" });
      return;
    }
    runMcpClient(server)
      .then((text) => say(params.sessionId, `mcp:${text}`))
      .catch((error) => say(params.sessionId, `mcp-error:${error.message}`))
      .finally(() => reply(id, { stopReason: "end_turn" }));
    return;
  }
  if (text === "permission") {
    pendingPermission = { promptId: id, sessionId: params.sessionId };
    send({
      id: "perm-1",
      method: "session/request_permission",
      params: {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "t-1", title: "Run rm -rf build", kind: "execute", status: "pending" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return;
  }
  if (text === "subagent" && process.env.FAKE_ACP_SUBAGENT === "opencode") {
    const sessionId = params.sessionId;
    const base = {
      rootSessionId: sessionId,
      childSessionId: "ses_child_1",
      parentSessionId: sessionId,
      depth: 1,
      title: "Builder check",
    };
    const childUpdate = (payload) => send({ method: "opencode/session/child_update", params: { ...base, ...payload } });
    childUpdate({ type: "status", status: "created" });
    childUpdate({ type: "status", status: "running" });
    reply(id, { stopReason: "end_turn" });
    setTimeout(() => {
      childUpdate({
        type: "update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "ses_child_1:call_1",
          title: "Builder check: read",
          kind: "read",
          status: "in_progress",
        },
      });
      childUpdate({ type: "status", status: "completed" });
    }, 15);
    return;
  }
  if (text === "subagent" && process.env.FAKE_ACP_SUBAGENT) {
    // A subagent's updates, marked the way Qwen Code or Claude Code marks them.
    const isQwen = process.env.FAKE_ACP_SUBAGENT === "qwen";
    const parentId = "sub-parent";
    const child = (toolName) =>
      isQwen
        ? { ...(toolName ? { toolName, provenance: "subagent" } : {}), parentToolCallId: parentId, subagentType: "general-purpose" }
        : { claudeCode: { ...(toolName ? { toolName } : {}), parentToolUseId: parentId } };
    const parentMeta = isQwen ? { toolName: "agent" } : { claudeCode: { toolName: "Agent" } };
    const read = isQwen ? "read_file" : "Read";
    const sessionId = params.sessionId;
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: parentId, title: "Agent: read the notes", kind: "other", status: "pending", _meta: parentMeta });
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "sub-c1", title: "ReadFile: notes.txt", kind: "read", status: "pending", _meta: child(read) });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "sub-c1", status: "completed", _meta: child(read) });
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "notes.txt starts with alpha line." }, _meta: child() });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: parentId, status: "completed", _meta: parentMeta });
    reply(id, { stopReason: "end_turn" });
    return;
  }
  if (text === "user-question") {
    pendingQuestion = { promptId: id, sessionId: params.sessionId };
    const questions = [
      {
        question: "Which colours do you like?",
        header: "Colours",
        options: [
          { label: "Blue", description: "Like the sea" },
          { label: "Green", description: "Like grass" },
        ],
        multiSelect: true,
      },
      {
        question: "Which editor do you use?",
        header: "Editor",
        options: [
          { label: "Vim", description: "Modal" },
          { label: "Zed", description: "Fast" },
        ],
        multiSelect: false,
      },
    ];
    send({
      id: "ask-1",
      method: "session/request_permission",
      params: {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "t-ask",
          status: "pending",
          title: "Ask user 2 questions",
          kind: "other",
          rawInput: { questions },
          _meta: { toolName: "ask_user_question", qwenInteractionKind: "user_question", qwenQuestions: questions },
        },
        options: [
          { optionId: "proceed_once", name: "Submit", kind: "allow_once" },
          { optionId: "cancel", name: "Cancel", kind: "reject_once" },
        ],
      },
    });
    return;
  }
  if (text === "slow") {
    pendingSlow = { promptId: id };
    return;
  }
  if (text === "stray-permission") {
    pendingStray = { promptId: id, sessionId: params.sessionId };
    send({ id: "stray", method: "session/request_permission", params: permissionFor("nobody") });
    return;
  }
  if (text === "crash") {
    const crash = () => {
      writeSessionFiles(params.sessionId);
      process.exit(3);
    };
    // FAKE_ACP_CRASH_AFTER: crashes that many milliseconds into the turn, once the client has looked.
    const delay = Number(process.env.FAKE_ACP_CRASH_AFTER ?? 0);
    if (delay > 0) setTimeout(crash, delay);
    else crash();
    return;
  }
  if (text === "needs-login") {
    send({ id, error: { code: -32000, message: "Authentication required" } });
    return;
  }
  // FAKE_ACP_PROMPT_ERROR_DETAILS: refuses every other prompt the way GLM Agent does without
  // a key: -32603 "Internal error", the reason only in data.details.
  if (process.env.FAKE_ACP_PROMPT_ERROR_DETAILS) {
    send({
      id,
      error: {
        code: -32603,
        message: "Internal error",
        data: { details: process.env.FAKE_ACP_PROMPT_ERROR_DETAILS },
      },
    });
    return;
  }
  say(params.sessionId, `echo: ${text}`);
  reply(id, { stopReason: "end_turn" });
}

const permissionFor = (sessionId) => ({
  sessionId,
  toolCall: { toolCallId: "t-0", title: "Warm up", kind: "execute", status: "pending" },
  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
});

// FAKE_ACP_ASK_AFTER_OPEN: asks permission for a session right after opening it.
const askAfterOpen = (sessionId) => {
  if (process.env.FAKE_ACP_ASK_AFTER_OPEN) {
    send({ id: `after-open-${sessionId}`, method: "session/request_permission", params: permissionFor(sessionId) });
  }
};

const handlers = {
  initialize: (id, params) => {
    // FAKE_ACP_SLOW_INIT: answers initialize only after the delay it names, so a
    // test can stop a session while it opens. A bare set keeps the ten seconds.
    const delay = Number(process.env.FAKE_ACP_SLOW_INIT);
    if (process.env.FAKE_ACP_SLOW_INIT && !params?.slowInitDone) {
      setTimeout(
        () => handlers.initialize(id, { ...params, slowInitDone: true }),
        delay > 1 ? delay : 10000,
      );
      return;
    }
    // FAKE_ACP_INIT_LOG: writes the client's capabilities to the file it names, as JSON.
    if (process.env.FAKE_ACP_INIT_LOG) writeFileSync(process.env.FAKE_ACP_INIT_LOG, JSON.stringify(params?.clientCapabilities ?? params?.capabilities ?? {}));
    // FAKE_ACP_INIT_SHAPE_LOG: writes the whole initialize request, so a test can check its version and shape.
    if (process.env.FAKE_ACP_INIT_SHAPE_LOG) writeFileSync(process.env.FAKE_ACP_INIT_SHAPE_LOG, JSON.stringify(params));
    const protocol = process.env.FAKE_ACP_PROTOCOL ?? "1";
    const requestedVersion = params?.protocolVersion ?? 1;
    if (
      protocol === "reject" ||
      (protocol === "reject-v2" && requestedVersion >= 2) ||
      (protocol === "v2-only" && requestedVersion < 2)
    ) {
      const supported = process.env.FAKE_ACP_REJECT_SUPPORTED
        ? JSON.parse(process.env.FAKE_ACP_REJECT_SUPPORTED)
        : protocol === "v2-only"
          ? [2]
          : [1];
      send({
        id,
        error: {
          code: -32022,
          message: "Unsupported protocol version",
          data: { requested: requestedVersion, supported },
        },
      });
      return;
    }
    if (isV2Protocol()) {
      const authStatus = process.env.FAKE_ACP_AUTH_STATUS;
      reply(id, {
        protocolVersion: 2,
        info: { name: "fake-acp-agent", version: "0.0.0" },
        capabilities: {
          session: process.env.FAKE_ACP_NO_SESSION ? undefined : {
            prompt: { image: {}, embeddedContext: {} },
            ...(process.env.FAKE_ACP_SESSION_OPTIONS ? { options: {} } : {}),
            ...(process.env.FAKE_ACP_NO_MCP_STDIO ? {} : { mcp: { stdio: {}, http: {} } }),
            ...(process.env.FAKE_ACP_NO_DELETE ? {} : { delete: {} }),
            ...(process.env.FAKE_ACP_NO_FORK ? {} : { fork: {} }),
            ...(process.env.FAKE_ACP_NO_TITLE ? {} : { title: {} }),
            additionalDirectories: {},
          },
          auth: process.env.FAKE_ACP_NO_STATUS || authStatus ? {} : { status: {} },
          ...(authStatus ? { _meta: { authStatus: {} } } : {}),
        },
        authMethods: process.env.FAKE_ACP_NO_AUTH_METHODS ? [] : [{ methodId: "browser", type: "agent", name: "Sign in with a browser" }],
      });
      if (authStatus && authStatus !== "silent") {
        send({ method: "auth/status_update", params: { authStatus: { kind: authStatus } } });
      }
      return;
    }
    // FAKE_ACP_AUTH_STATUS: pushes who is signed in, like Claude Code's adapter.
    const authStatus = process.env.FAKE_ACP_AUTH_STATUS;
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: !process.env.FAKE_ACP_NO_LOAD,
        sessionCapabilities: {
          // FAKE_ACP_NO_FORK: cannot fork a session.
          ...(process.env.FAKE_ACP_NO_FORK ? {} : { fork: {} }),
          ...(process.env.FAKE_ACP_NO_DELETE ? {} : { delete: {} }),
          ...(process.env.FAKE_ACP_NO_TITLE ? {} : { title: {} }),
          // FAKE_ACP_RESUME: reopens a session without replaying its history.
          ...(process.env.FAKE_ACP_RESUME ? { resume: {} } : {}),
          // FAKE_ACP_LIST: lists its sessions for a folder.
          ...(process.env.FAKE_ACP_LIST ? { list: {} } : {}),
        },
        ...(authStatus ? { _meta: { authStatus: {} } } : {}),
      },
      // FAKE_ACP_NO_AUTH_METHODS: offers no way to sign in.
      authMethods: process.env.FAKE_ACP_NO_AUTH_METHODS ? [] : [
        { id: "browser", name: "Sign in with a browser" },
        { id: "api-key", name: "API key", description: "Set FAKE_API_KEY" },
        // FAKE_ACP_ENV_VAR_METHOD=<NAME>: an env_var method naming that variable, as GLM Agent offers.
        ...(process.env.FAKE_ACP_ENV_VAR_METHOD
          ? [{
              type: "env_var",
              id: "env-key",
              name: "Fake API key",
              vars: [{ name: process.env.FAKE_ACP_ENV_VAR_METHOD, label: "Fake API key", secret: true, optional: false }],
            }]
          : []),
        // FAKE_ACP_SETUP_METHOD: Qwen Code's older terminal method, which marks an interactive setup.
        ...(process.env.FAKE_ACP_SETUP_METHOD
          ? [{ id: "setup", name: "Use OpenAI API key", _meta: { type: "terminal", args: ["--auth-type=openai"] } }]
          : []),
        // (FAKE_ACP_ENV_VAR_METHOD leaves the terminal method out: GLM Agent offers none.)
        ...(params?.clientCapabilities?.auth?.terminal === true && !process.env.FAKE_ACP_ENV_VAR_METHOD
          ? [
              {
                id: "terminal-login",
                name: "Sign in in a terminal",
                type: "terminal",
                args: ["--login"],
                // FAKE_ACP_BAD_TERMINAL_ENV: a variable Zorvo must refuse to pass on.
                env: process.env.FAKE_ACP_BAD_TERMINAL_ENV ? { PATH: "/tmp" } : { FAKE_LOGIN_GREETING: "hello" },
              },
            ]
          : []),
      ],
    });
    // "silent" advertises the extension but never says who is signed in, as an agent that cannot tell.
    if (authStatus && authStatus !== "silent") {
      send({ method: "_auth/status_update", params: { authStatus: { kind: authStatus } } });
    }
  },
  authenticate: (id, params) =>
    params.methodId === "browser"
      ? reply(id, {})
      : send({ id, error: { code: -32602, message: `Unknown auth method ${params.methodId}` } }),
  "auth/login": (id, params) =>
    params.methodId === "browser"
      ? reply(id, {})
      : send({ id, error: { code: -32602, message: `Unknown auth method ${params.methodId}` } }),
  "auth/status": (id, params) => {
    if (!isV2Protocol() || process.env.FAKE_ACP_NO_STATUS || Object.keys(params).length !== 0) {
      return send({ id, error: { code: -32601, message: "Unsupported auth/status" } });
    }
    if (process.env.FAKE_ACP_V2_STATUS_ERROR) {
      const state = process.env.FAKE_ACP_V2_STATUS_ERROR;
      send({ method: "auth/status_update", params: { state } });
      return send({ id, error: { code: -32603, message: "Status query failed" } });
    }
    reply(id, { state: process.env.FAKE_ACP_V2_STATUS ?? "authenticated" });
    const state = process.env.FAKE_ACP_V2_STATUS_UPDATE;
    if (state) setTimeout(() => send({ method: "auth/status_update", params: { state } }), 20);
  },
  "session/options": (id, params) => {
    if (!isV2Protocol() || !process.env.FAKE_ACP_SESSION_OPTIONS || !params.cwd || "mcpServers" in params) {
      return send({ id, error: { code: -32602, message: "Invalid session/options request" } });
    }
    if (process.env.FAKE_ACP_AUTH_REQUIRED) {
      return send({ id, error: { code: -32000, message: "Not available" } });
    }
    reply(id, {
      configOptions: [{ configId: "speed", name: "Fast", type: "boolean", currentValue: true }],
      availableCommands: [{ type: "command", name: "preview", description: "Preview" }],
    });
  },
  // Like real agents, replays the old conversation before answering.
  "session/load": (id, params) => {
    if (process.env.FAKE_ACP_EARLY_REQUESTS && !params.earlyDone) {
      askBeforeTheSessionExists("session/load", id, params);
      return;
    }
    sessionFolders.set(params.sessionId, params.cwd);
    sessionMcpServers.set(params.sessionId, params.mcpServers ?? []);
    update(params.sessionId, {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "earlier question" },
    });
    say(params.sessionId, "replayed history");
    // FAKE_ACP_SLOW_REPLAY: lets a test stop the import in the middle of the replay.
    if (process.env.FAKE_ACP_SLOW_REPLAY) {
      setTimeout(() => {
        say(params.sessionId, "late history");
        reply(id, { modes: defaultModes() });
      }, 3000);
      return;
    }
    reply(id, { modes: defaultModes() });
  },
  // FAKE_ACP_RESUME: reopens the session and answers without replaying anything.
  "session/resume": (id, params) => {
    const warmFailure = sessionMcpServers.size > 0 && process.env.FAKE_ACP_RESUME_FAIL_WARM;
    sessionMcpServers.set(params.sessionId, params.mcpServers ?? []);
    if (isV2Protocol()) {
      // An ordered mix of replay and current updates, including child streams.
      if (process.env.FAKE_ACP_RESUME_EVENTS) {
        for (const [outer, event] of JSON.parse(process.env.FAKE_ACP_RESUME_EVENTS)) {
          update(outer ?? params.sessionId, event);
        }
      } else if (params?.replayFrom?.type === "start") {
        update(params.sessionId, {
          sessionUpdate: "user_message",
          messageId: "replay-user-1",
          content: [{ type: "text", text: "earlier question" }],
        });
        update(params.sessionId, {
          sessionUpdate: "agent_message",
          messageId: "replay-agent-1",
          content: [{ type: "text", text: "replayed history" }],
        });
        update(params.sessionId, { sessionUpdate: "replay_complete" });
      }
      if (process.env.FAKE_ACP_RESUME_PERMISSION) {
        send({
          id: "resume-permission",
          method: "session/request_permission",
          params: {
            sessionId: params.sessionId,
            title: "Resume operation?",
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
      }
      if (process.env.FAKE_ACP_RESUME_ELICIT) {
        send({
          id: "resume-form",
          method: "elicitation/create",
          params: nameForm({ sessionId: params.sessionId }),
        });
      }
      // A fresh process would accept the retry, including reusing any request IDs.
      if (warmFailure === "exit") {
        process.stdout.write("", () => process.exit(1));
        return;
      }
      if (warmFailure) {
        send({ id, error: { code: -32603, message: "Warm resume failed" } });
        return;
      }
      if (process.env.FAKE_ACP_RESUME_FAIL) {
        send({ id, error: { code: -32000, message: "Authentication required" } });
        return;
      }
      update(params.sessionId, {
        sessionUpdate: "state_update",
        state: process.env.FAKE_ACP_RESUME_STATE ?? "idle",
        background: JSON.parse(process.env.FAKE_ACP_RESUME_BACKGROUND ?? "[]"),
      });
      reply(id, {});
      return;
    }
    reply(id, { modes: defaultModes() });
  },
  // FAKE_ACP_LIST_PAGES: serves the pages from the JSON file it names. A missing
  // cursor serves page 0 and "page-<n>" serves page n; the answer names the next
  // page while one remains. Any other cursor is refused as invalid. Without the
  // file there are no sessions.
  "session/list": (id, params) => {
    // Unlike session/new, listing is refused even when signed out.
    if (process.env.FAKE_ACP_AUTH_REQUIRED) {
      send({ id, error: { code: -32000, message: process.env.FAKE_ACP_AUTH_MESSAGE ?? "Authentication required" } });
      return;
    }
    const pages = process.env.FAKE_ACP_LIST_PAGES
      ? JSON.parse(readFileSync(process.env.FAKE_ACP_LIST_PAGES, "utf8"))
      : [];
    const cursor = params?.cursor;
    const emptyCursor = Boolean(process.env.FAKE_ACP_LIST_EMPTY_CURSOR);
    let page = 0;
    if (cursor === undefined) {
      if (pages.length === 0) {
        reply(id, { sessions: [] });
        return;
      }
    } else if (cursor === "" && emptyCursor) {
      page = 1;
      if (page >= pages.length) {
        send({ id, error: { code: -32602, message: "Unknown cursor " } });
        return;
      }
    } else {
      const match = /^page-(\d+)$/.exec(String(cursor));
      page = match ? Number(match[1]) : -1;
      if (page < 0 || page >= pages.length) {
        send({ id, error: { code: -32602, message: `Unknown cursor ${cursor}` } });
        return;
      }
    }
    if (process.env.FAKE_ACP_LIST_FAIL_AT === String(page)) {
      send({ id, error: { code: -32603, message: `Page ${page} could not be listed` } });
      return;
    }
    const nextCursor =
      page + 1 < pages.length ? (emptyCursor && page === 0 ? "" : `page-${page + 1}`) : undefined;
    reply(id, {
      sessions: pages[page],
      ...(nextCursor === undefined ? {} : { nextCursor }),
    });
  },
  "session/set_config_option": (id, params) => {
    if (!isV2Protocol()) {
      send({ id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const model = params?.configId === "model" ? params.value : "fast";
    const fast = params?.configId === "fast" ? params.value === true : false;
    reply(id, {
      configOptions: [
        {
          configId: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: model,
          options: [
            { value: "fast", name: "Fast" },
            { value: "smart", name: "Smart" },
          ],
        },
        {
          configId: "fast",
          name: "Fast mode",
          category: "speed",
          type: "boolean",
          currentValue: fast,
        },
      ],
    });
  },
  "session/new": (id, params) => {
    // FAKE_ACP_EARLY_REQUESTS: asks the client things before the session exists and answers
    // session/new (or session/load) only once both are answered, or with an error after
    // twenty seconds. Each reply goes to the file FAKE_ACP_EARLY_REQUESTS names, one JSON
    // line per reply.
    if (process.env.FAKE_ACP_EARLY_REQUESTS && !params?.earlyDone) {
      askBeforeTheSessionExists("session/new", id, params);
      return;
    }
    // FAKE_ACP_ELICIT_ON_NEW: asks for a form (by requestId) before the session exists and
    // answers session/new only once the client replies, or with an error after three
    // seconds. The reply goes to the file FAKE_ACP_ELICIT_ON_NEW names, as one JSON line.
    if (process.env.FAKE_ACP_ELICIT_ON_NEW && !params?.elicitDone) {
      elicitBeforeTheSessionExists(id, params);
      return;
    }
    if (process.env.FAKE_ACP_STDERR) process.stderr.write("warming up the model cache\n");
    if (process.env.FAKE_ACP_SERVER_ERROR) {
      send({ id, error: { code: -32000, message: "Internal error: disk full" } });
      return;
    }
    if (process.env.FAKE_ACP_AUTH_REQUIRED) {
      send({ id, error: { code: -32000, message: process.env.FAKE_ACP_AUTH_MESSAGE ?? "Authentication required" } });
      return;
    }
    const sessionId = `fake-${nextSession++}`;
    sessionFolders.set(sessionId, params?.cwd);
    sessionMcpServers.set(sessionId, params?.mcpServers ?? []);
    if (isV2Protocol()) {
      reply(id, {
        sessionId,
        configOptions: [
          {
            configId: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "fast",
            options: [
              { value: "fast", name: "Fast" },
              { value: "smart", name: "Smart" },
            ],
          },
          {
            configId: "fast",
            name: "Fast mode",
            category: "speed",
            type: "boolean",
            currentValue: false,
          },
        ],
        availableCommands: [{ type: "command", name: "review", description: "Review the changes" }],
      });
      return;
    }
    reply(id, {
      sessionId,
      modes: defaultModes(),
      ...(process.env.FAKE_ACP_MODELS ? { models: defaultModels() } : {}),
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "fast",
          options: [
            { value: "fast", name: "Fast" },
            { value: "smart", name: "Smart" },
          ],
        },
      ],
    });
    askAfterOpen(sessionId);
    // Like real agents, lists its slash commands just after the session opens.
    if (!process.env.FAKE_ACP_NO_COMMANDS) update(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "review", description: "Review the changes" },
        // FAKE_ACP_USAGE: also offers /compact, which the Context tab's button sends.
        ...(process.env.FAKE_ACP_USAGE ? [{ name: "compact", description: "Compact the context" }] : []),
      ],
    });
  },
  // FAKE_ACP_SLOW_DELETE: takes three seconds to delete a session.
  // FAKE_ACP_DELETE_UNKNOWN: answers -32002, as an agent that already forgot it.
  "session/delete": (id) => {
    if (process.env.FAKE_ACP_DELETE_UNKNOWN) {
      send({ id, error: { code: -32002, message: "Resource not found" } });
      return;
    }
    setTimeout(() => reply(id, {}), process.env.FAKE_ACP_SLOW_DELETE ? 3000 : 0);
  },
  "session/close": (id) => reply(id, {}),
  "session/set_title": (id, params) => {
    if (process.env.FAKE_ACP_TITLE_LOG) appendFileSync(process.env.FAKE_ACP_TITLE_LOG, `${JSON.stringify(params)}\n`);
    reply(id, {});
  },
  "session/fork": (id, params) => {
    const sessionId = `fake-${nextSession++}`;
    sessionMcpServers.set(sessionId, params?.mcpServers ?? []);
    reply(id, { sessionId });
    askAfterOpen(sessionId);
  },
  "tool_call/cancel": (id, params) => {
    reply(id, {});
    if (process.env.FAKE_ACP_CANCEL_SILENT) return;
    update(params.sessionId, { sessionUpdate: "tool_call_update", toolCallId: params.toolCallId, status: "cancelled", capabilities: null });
    update(params.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [{ type: "terminal", terminalId: "term-bg-1" }] });
  },
  "terminal/cancel": (id, params) => {
    reply(id, {});
    if (process.env.FAKE_ACP_CANCEL_SILENT) return;
    update(params.sessionId, { sessionUpdate: "terminal_update", terminalId: params.terminalId, exitStatus: { signal: "SIGTERM" }, capabilities: null });
    update(params.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [] });
  },
  "session/prompt": handlePrompt,
  // FAKE_ACP_CONTEXT_USAGE: answers Qwen Code's context breakdown with the answer recorded from it.
  "qwen/status/session/context_usage": (id, params) => {
    if (!process.env.FAKE_ACP_CONTEXT_USAGE) {
      send({ id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const recorded = JSON.parse(readFileSync(new URL("./qwen-context-usage.json", import.meta.url), "utf8")).answer;
    reply(id, { ...recorded, sessionId: params.sessionId });
  },
  // FAKE_ACP_TASKS: path of a JSON file, read at each call, that answers Qwen Code's background agent list.
  "qwen/status/session/tasks": (id) => {
    if (!process.env.FAKE_ACP_TASKS) {
      send({ id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    reply(id, JSON.parse(readFileSync(process.env.FAKE_ACP_TASKS, "utf8")));
  },
  "session/set_model": (id, params) => {
    if (!process.env.FAKE_ACP_MODELS || !MODEL_IDS.includes(params.modelId)) {
      send({ id, error: { code: -32602, message: `Unknown model ${params.modelId}` } });
      return;
    }
    say(params.sessionId, `model:${params.modelId}`);
    reply(id, {});
  },
  "session/set_mode": (id, params) => {
    update(params.sessionId, { sessionUpdate: "current_mode_update", currentModeId: params.modeId });
    reply(id, {});
  },
};

function askBeforeTheSessionExists(method, id, params) {
  const timer = setTimeout(() => {
    earlyRequests = null;
    send({ id, error: { code: -32603, message: "The client never answered early requests" } });
  }, 20000);
  earlyRequests = {
    waiting: new Set(["early-fs", "early-permission"]),
    done: () => {
      clearTimeout(timer);
      earlyRequests = null;
      handlers[method](id, { ...params, earlyDone: true });
    },
  };
  send({ id: "early-fs", method: "fs/read_text_file", params: { sessionId: "not-yet", path: "/etc/hosts" } });
  send({ id: "early-permission", method: "session/request_permission", params: permissionFor("not-yet") });
}

function elicitBeforeTheSessionExists(id, params) {
  const timer = setTimeout(() => {
    elicitOnNew = null;
    send({ id, error: { code: -32603, message: "The client never answered the form" } });
  }, 3000);
  elicitOnNew = (answer) => {
    clearTimeout(timer);
    elicitOnNew = null;
    appendFileSync(process.env.FAKE_ACP_ELICIT_ON_NEW, `${JSON.stringify(answer)}\n`);
    handlers["session/new"](id, { ...params, elicitDone: true });
  };
  send({ id: "elic-new", method: "elicitation/create", params: nameForm({ requestId: id }) });
}

// Started as the terminal login (--login): print a greeting and exit, FAKE_LOGIN_EXIT is the exit code.
if (process.argv.includes("--login")) {
  process.stdout.write(`signed in: ${process.env.FAKE_LOGIN_GREETING ?? ""}\n`);
  process.exit(Number(process.env.FAKE_LOGIN_EXIT ?? 0));
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  // FAKE_ACP_ARRIVAL_LOG: records every method called and every reply, in the order they arrive.
  if (process.env.FAKE_ACP_ARRIVAL_LOG) {
    const entry = message.method ?? `reply ${message.id} ${JSON.stringify(message.result ?? message.error)}`;
    appendFileSync(process.env.FAKE_ACP_ARRIVAL_LOG, `${entry}\n`);
  }
  // FAKE_ACP_METHOD_LOG and FAKE_ACP_CALL_LOG each name a file every method the
  // client called is appended to, one per line. FAKE_ACP_CALL_LOG is what a test
  // reads to tell session/resume from a session/load whose replay was dropped.
  if (message.method) {
    for (const key of ["FAKE_ACP_METHOD_LOG", "FAKE_ACP_CALL_LOG"]) {
      const path = process.env[key];
      if (path) appendFileSync(path, `${message.method}\n`);
    }
    const mcpLog = process.env.FAKE_ACP_SERVERS_LOG;
    if (mcpLog && ["session/new", "session/load", "session/resume", "session/fork"].includes(message.method)) {
      appendFileSync(mcpLog, `${message.method} ${JSON.stringify(message.params?.mcpServers ?? [])}\n`);
    }
  }
  // FAKE_ACP_PARAMS_LOG: what each session-opening call asked for.
  if (
    process.env.FAKE_ACP_PARAMS_LOG &&
    ["session/new", "session/load", "session/resume", "session/fork"].includes(message.method)
  ) {
    const entry = { method: message.method, mcpServers: message.params?.mcpServers };
    appendFileSync(process.env.FAKE_ACP_PARAMS_LOG, `${JSON.stringify(entry)}\n`);
  }
  if (
    process.env.FAKE_ACP_UNKNOWN_SESSION &&
    [
      "session/prompt",
      "session/set_config_option",
      "session/set_mode",
      "session/set_model",
      "session/set_title",
    ].includes(message.method)
  ) {
    send({ id: message.id, error: { code: -32002, message: "Resource not found" } });
    return;
  }
  if (message.method === "session/cancel" && pendingSlow) {
    reply(pendingSlow.promptId, { stopReason: "cancelled" });
    pendingSlow = null;
    return;
  }
  if (earlyRequests?.waiting.has(message.id) && message.method === undefined) {
    appendFileSync(process.env.FAKE_ACP_EARLY_REQUESTS, `${JSON.stringify(message)}\n`);
    earlyRequests.waiting.delete(message.id);
    if (earlyRequests.waiting.size === 0) earlyRequests.done();
    return;
  }
  if (message.id === "elic-new" && elicitOnNew && message.method === undefined) {
    elicitOnNew(message);
    return;
  }
  if (pendingElicit?.waiting.has(message.id) && message.method === undefined) {
    if (pendingElicit.doneOnAccept && message.result?.action === "accept") {
      send({ method: "elicitation/complete", params: { elicitationId: pendingElicit.doneOnAccept } });
    }
    if (process.env.FAKE_ACP_ELICIT_LOG) appendFileSync(process.env.FAKE_ACP_ELICIT_LOG, `${JSON.stringify(message)}\n`);
    if (pendingElicit.isV2) {
      update(pendingElicit.sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: `msg-${nextMessage++}`,
        content: { type: "text", text: `elicited:${JSON.stringify(message.result ?? message.error)}` },
      });
    } else {
      say(pendingElicit.sessionId, `elicited:${JSON.stringify(message.result ?? message.error)}`);
    }
    pendingElicit.waiting.delete(message.id);
    if (pendingElicit.waiting.size === 0) {
      if (pendingElicit.isV2) {
        update(pendingElicit.sessionId, { sessionUpdate: "state_update", state: "running" });
        update(pendingElicit.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
      } else {
        reply(pendingElicit.promptId, { stopReason: "end_turn" });
      }
      pendingElicit = null;
    }
    return;
  }
  if (message.id === "stray" && pendingStray) {
    const outcome = message.result?.outcome?.outcome ?? `error ${message.error?.code}`;
    say(pendingStray.sessionId, `stray:${outcome}`);
    reply(pendingStray.promptId, { stopReason: "end_turn" });
    pendingStray = null;
    return;
  }
  if (message.id === "ask-1" && pendingQuestion && message.method === undefined) {
    if (process.env.FAKE_ACP_QUESTION_LOG) {
      appendFileSync(process.env.FAKE_ACP_QUESTION_LOG, `${JSON.stringify(message.result ?? message.error)}\n`);
    }
    const outcome = message.result?.outcome;
    say(pendingQuestion.sessionId, `question:${outcome?.optionId ?? outcome?.outcome}:${JSON.stringify(message.result?.answers ?? null)}`);
    reply(pendingQuestion.promptId, { stopReason: "end_turn" });
    pendingQuestion = null;
    return;
  }
  if (message.id === "perm-cancel" && pendingPermission) {
    const outcome = message.result?.outcome?.outcome ?? `error ${message.error?.code}`;
    if (pendingPermission.isV2) {
      update(pendingPermission.sessionId, {
        sessionUpdate: "agent_message_chunk",
        messageId: `msg-${nextMessage++}`,
        content: { type: "text", text: `cancelled:${outcome}` },
      });
      update(pendingPermission.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    } else {
      say(pendingPermission.sessionId, `cancelled:${outcome}`);
      reply(pendingPermission.promptId, { stopReason: "end_turn" });
    }
    pendingPermission = null;
    return;
  }
  if (message.id === "child-perm" && pendingSubagentV2) {
    const outcome = message.result?.outcome?.outcome ?? `error ${message.error?.code}`;
    update(pendingSubagentV2.child, {
      sessionUpdate: "agent_message_chunk",
      messageId: "child-msg-2",
      content: { type: "text", text: `child:${outcome}` },
    });
    update(pendingSubagentV2.parent, {
      sessionUpdate: "subagent_update",
      sessionId: pendingSubagentV2.child,
      state: { state: "idle", stopReason: "end_turn" },
    });
    update(pendingSubagentV2.parent, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
    pendingSubagentV2 = null;
    return;
  }
  if (message.id === "perm-1" && pendingPermission) {
    const outcome = message.result.outcome;
    if (outcome.optionId === "allow") writeSessionFiles(pendingPermission.sessionId);
    say(pendingPermission.sessionId, `allowed:${outcome.optionId ?? outcome.outcome}`);
    reply(pendingPermission.promptId, { stopReason: "end_turn" });
    pendingPermission = null;
    return;
  }
  // A reply to a request with nothing waiting on it (an after-open permission).
  if (message.method === undefined) return;
  const refused = (process.env.FAKE_ACP_PRIVATE_REFUSE ?? "").split(",").includes(message.method);
  if (refused && privateRefusal()) {
    send({ id: message.id, error: privateRefusal() });
    return;
  }
  const handler = handlers[message.method];
  if (handler) handler(message.id, message.params);
  else if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: "Method not found" } });
});
