// The only record of a successful login is in this process. Log method names,
// never parameters, so tests can distinguish local rejection from a wire call.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = process.env.AUTH_CASE;
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const ok = (id, result = {}) => send({ id, result });
const fail = (id, code, message) => send({ id, error: { code, message } });
const login = { methodId: "browser", type: "agent", name: "Sign in" };
let signedIn = false;
let waiting;

for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params, result } = JSON.parse(line);
  if (method) appendFileSync(process.env.AUTH_LOG, method + "\n");
  if (method === "initialize") {
    const methods = {
      empty: [], missing: undefined, stale: [{ ...login, methodId: "other" }],
      terminal: [{ ...login, type: "terminal", args: ["login"] }],
      future: [{ ...login, type: "_custom" }],
    };
    ok(id, {
      protocolVersion: 2,
      capabilities: scenario === "no-session" ? {} : ["options", "expiry", "expired-query"].includes(scenario)
        ? { session: { options: {} }, auth: { status: {} } }
        : { session: scenario === "metadata" ? { title: {}, delete: {} } : {} },
      authMethods: Object.hasOwn(methods, scenario) ? methods[scenario] : [login],
    });
  } else if (method === "auth/login") {
    if (scenario === "sensitive-error") {
      fail(id, -32000, "https://example.com/?code=secret");
      continue;
    }
    if (scenario === "url" || scenario === "cancel") {
      waiting = id;
      const request = { mode: "url", message: "Connect your account", elicitationId: "url",
        url: "https://example.com/authorize?code=never-display", requestId: id };
      send({ method: "elicitation/create", id: "wrong", params: { ...request, requestId: String(id) } });
      send({ method: "elicitation/create", id: "password", params: { mode: "form", message: "Password",
        requestId: id, requestedSchema: { type: "object", properties: {} } } });
      send({ method: "elicitation/create", id: "link", params: request });
    } else {
      signedIn = true;
      ok(id);
    }
  } else if (!method && id === "link") {
    if (result?.action !== "accept") fail(waiting, -32000, "Cancelled");
    else {
      signedIn = true;
      send({ method: "elicitation/complete", params: { elicitationId: "url" } });
      ok(waiting);
    }
  } else if (method === "auth/status") {
    if (scenario === "expired-query") signedIn = false;
    ok(id, { state: signedIn ? "authenticated" : "unauthenticated" });
  } else if (method === "session/set_title" || method === "session/delete") {
    if (!signedIn) fail(id, -32000, "Sign in");
    else ok(id);
  } else if (method === "session/list") {
    if (!signedIn) fail(id, -32000, "Sign in");
    else {
      if (scenario === "expiry") {
        signedIn = false;
        send({ method: "auth/status_update", params: { state: "unauthenticated" } });
      }
      ok(id, { sessions: [] });
    }
  } else if (method === "session/options") {
    if (!signedIn) fail(id, -32000, "Sign in");
    else ok(id, { configOptions: [{ configId: "signed-model", type: "boolean", currentValue: true }] });
  } else if (method === "auth/logout") {
    if (scenario === "logout-fails") fail(id, -32603, "Refused");
    else {
      signedIn = false;
      ok(id);
    }
  } else if (method === "session/new" || method === "session/resume") {
    if (method === "session/resume" && scenario === "gone") fail(id, -32002, "Session missing");
    else if (!signedIn && scenario !== "no-session") fail(id, -32000, "Sign in");
    else ok(id, { sessionId: params.sessionId ?? (scenario === "identity" ? String(process.pid) : "signed-in") });
  } else if (method === "session/close") ok(id);
  else if (method && id !== undefined) fail(id, -32601, "Unsupported");
}
