import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

type Listener = (event: { payload: unknown }) => void;
const listeners = new Map<string, Listener>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: Listener) => {
    listeners.set(event, cb);
    return Promise.resolve(() => listeners.delete(event));
  },
}));

import { useAcpEngine } from "../hooks/session-engine/useAcpEngine";
import { NO_CHOICES } from "../lib/acp-draft";
import { fakeProfiles } from "./fixtures/agents";
import type { ChatMessage, Session } from "../types";

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
const internals = () => (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__;

const V2_STARTED = {
  acpSessionId: "acp-v2",
  agentCapabilities: { session: {} },
  modes: null,
  models: null,
  configOptions: [],
  protocol: "v2",
};

const SESSION: Session = {
  id: "s-1",
  name: "V2 session",
  profileId: "claude-acp",
  cwd: "/Users/test/developer/zorvo",
  status: "running",
  createdAt: 1,
  transport: "acp",
};

function renderEngine(session: Session = SESSION) {
  let transcript: ChatMessage[] = [];
  const reportError = vi.fn();
  const onTurnFailed = vi.fn();
  const onTurnSettled = vi.fn();
  const patchSession = vi.fn();
  const { result } = renderHook(() =>
    useAcpEngine({
      sessions: [session],
      transcripts: { [session.id]: transcript },
      agents: fakeProfiles,
      updateMessages: (_id, change) => {
        transcript = change(transcript);
      },
      patchSession,
      reportError,
      rememberOptions: () => {},
      onAuthRequired: () => {},
      onTurnFailed,
      onTurnSettled,
    }),
  );
  const emit = (payload: Record<string, unknown>) =>
    act(async () => {
      listeners.get("acp-event")?.({ payload });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const emitUpdate = (update: unknown, protocol?: "v1" | "v2") =>
    emit({ sessionId: session.id, kind: "update", update, ...(protocol ? { protocol } : {}) });
  return {
    result,
    reportError,
    onTurnFailed,
    onTurnSettled,
    patchSession,
    messages: () => transcript,
    emit,
    emitUpdate,
    start: (text: string) =>
      act(async () => {
        await result.current.start(session, { text });
      }),
    send: (text: string) =>
      act(async () => {
        await result.current.send(session.id, text);
      }),
    promptAccepted: (messageId: string, localMessageId: string) =>
      emit({ sessionId: session.id, kind: "prompt-accepted", messageId, localMessageId }),
  };
}

function stubStart(started: Record<string, unknown> = V2_STARTED) {
  const original = internals().invoke;
  return vi.spyOn(internals(), "invoke").mockImplementation((cmd, args) =>
    cmd === "acp_start_session" || cmd === "acp_import_session" || cmd === "acp_reopen_session"
      ? Promise.resolve(started)
      : original(cmd, args),
  );
}

describe("ACP v2 engine flows", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    listeners.clear();
  });

  it("reconciles the optimistic user message with the prompt acceptance and agent echo", async () => {
    stubStart();
    const engine = renderEngine();
    await engine.start("hidden prompt");
    await engine.promptAccepted("msg-u1", engine.messages()[0].id);
    await engine.emitUpdate(
      { sessionUpdate: "user_message", messageId: "msg-u1", content: [{ type: "text", text: "hidden prompt" }] },
      "v2",
    );
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end", stopReason: "end_turn" });
    await engine.send("shown prompt");

    const optimistic = engine.messages().filter((m) => m.role === "user");
    expect(optimistic).toHaveLength(2);
    expect(optimistic[1]).toMatchObject({ content: "shown prompt", acpPending: true });

    await engine.promptAccepted("msg-u2", optimistic[1].id);
    await engine.emitUpdate(
      { sessionUpdate: "user_message", messageId: "msg-u2", content: [{ type: "text", text: "hidden context" }] },
      "v2",
    );

    const users = engine.messages().filter((m) => m.role === "user");
    expect(users).toHaveLength(2);
    expect(users[1]).toMatchObject({ content: "shown prompt", acpMessageId: "msg-u2" });
    expect(users[1].acpPending).toBeUndefined();
  });

  it("correlates late acknowledgments even after idle and a second send", async () => {
    const spy = stubStart();
    const engine = renderEngine();
    await engine.start("first");
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end", stopReason: "end_turn" });
    await engine.send("second");
    const [first, second] = engine.messages().filter((m) => m.role === "user");
    expect(spy.mock.calls.filter(([cmd]) => cmd === "acp_prompt").map(([, args]) => args?.localMessageId))
      .toEqual([first.id, second.id]);
    await engine.promptAccepted("remote-A", first.id);
    expect(engine.messages()[1].acpPending).toBe(true);
    await engine.promptAccepted("remote-B", second.id);
    expect(engine.messages().map((message) => message.acpMessageId)).toEqual(["remote-A", "remote-B"]);
  });

  it("does not let a late acknowledgment claim a retry of the same visible message", async () => {
    const spy = stubStart();
    const engine = renderEngine();
    await engine.start("try this");
    const first = engine.messages()[0].id;
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end", error: "Agent failure" });
    await act(async () => { await engine.result.current.retryFailedTurn(SESSION.id); });
    const retry = spy.mock.calls.filter(([cmd]) => cmd === "acp_prompt").at(-1)?.[1]?.localMessageId;
    await engine.promptAccepted("old", first);
    expect(engine.messages()).toHaveLength(1);
    expect(engine.messages()[0]).toMatchObject({ content: "try this", acpPending: true });
    expect(retry).not.toBe(first);
    await engine.promptAccepted("new", String(retry));
    expect(engine.messages()[0].acpMessageId).toBe("new");
  });

  it("keeps a repeated idle from settling a submission and clears the rejected prompt alone", async () => {
    stubStart();
    const engine = renderEngine();
    await engine.start("first");
    const localMessageId = engine.messages()[0].id;
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "idle", background: [] }, "v2");
    expect(engine.result.current.isBusy(SESSION.id)).toBe(true);
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error: "Rejected" });
    expect(engine.result.current.isBusy(SESSION.id)).toBe(false);
    expect(engine.result.current.hasFailedPrompt(SESSION.id)).toBe(true);
    expect(engine.messages()[0].acpPending).toBeUndefined();
    expect(engine.result.current.info[SESSION.id].turnsEnded).toBeUndefined();
  });

  const unconfirmed = "The agent did not confirm this message. Check the conversation before trying again.";
  it.each([
    ["", unconfirmed],
    ["  \n ", unconfirmed],
    ["Rejected", "Rejected"],
  ])("keeps a standalone rejection retryable even when its reason is blank (case %#)", async (error, expected) => {
    stubStart();
    const engine = renderEngine();
    await engine.start("first");
    const localMessageId = engine.messages()[0].id;
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error });
    expect(engine.onTurnSettled.mock.calls).toEqual([[SESSION.id, { how: "failed", reason: expected }]]);
    expect(engine.onTurnFailed).toHaveBeenLastCalledWith(SESSION.id, expected);
    expect(engine.result.current.hasFailedPrompt(SESSION.id)).toBe(true);
    expect(engine.result.current.isBusy(SESSION.id)).toBe(false);
    expect(engine.messages()[0].acpPending).toBeUndefined();
  });

  it("keeps a standalone cancellation silent and out of retry", async () => {
    stubStart();
    const engine = renderEngine();
    await engine.start("first");
    const localMessageId = engine.messages()[0].id;
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error: "", cancelled: true });
    expect(engine.onTurnSettled.mock.calls).toEqual([[SESSION.id, { how: "cancelled" }]]);
    expect(engine.onTurnFailed).not.toHaveBeenCalledWith(SESSION.id, expect.any(String));
    expect(engine.reportError).not.toHaveBeenCalled();
    expect(engine.result.current.hasFailedPrompt(SESSION.id)).toBe(false);
    expect(engine.result.current.isBusy(SESSION.id)).toBe(false);
  });

  const rejectionCases = [
    ["Agent error with private details", unconfirmed],
    ["", unconfirmed],
    ["The agent returned an invalid message ID. Check the conversation before retrying.", unconfirmed],
    ["The session has ended.", "The session has ended."],
    ['ACP_AUTH_REQUIRED:[{"id":"login","env":{"DETAIL":"private"}}]', "Sign in to send the rejected message again."],
    ['PRIVATE_CREDITS:{"reason":"empty"}', "Your credits ran out. Top up to continue."],
  ] as const;

  it.each(rejectionCases)("keeps agent details out of a rejection notice during foreground work (case %#)", async (error, notice) => {
    stubStart();
    const engine = renderEngine();
    await engine.start("first");
    const localMessageId = engine.messages()[0].id;
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "running" }, "v2");
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error });
    expect(engine.reportError.mock.calls).toEqual([[notice]]);
    expect(engine.messages()).toHaveLength(1);
    expect(engine.messages()[0].acpPending).toBeUndefined();
    expect(engine.result.current.isBusy(SESSION.id)).toBe(true);
  });

  it("clears a cancelled submission without a rejection notice during foreground work", async () => {
    stubStart();
    const engine = renderEngine();
    await engine.start("first");
    const localMessageId = engine.messages()[0].id;
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "running" }, "v2");
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error: "Cancelled", cancelled: true });
    expect(engine.reportError).not.toHaveBeenCalled();
    expect(engine.messages()).toHaveLength(1);
    expect(engine.messages()[0].acpPending).toBeUndefined();
    expect(engine.result.current.isBusy(SESSION.id)).toBe(true);
  });

  it.each(rejectionCases)("shows a late rejection only beside the rejected message (case %#)", async (error, notice) => {
    stubStart();
    const engine = renderEngine();
    await engine.start("first");
    const localMessageId = engine.messages()[0].id;
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "running" }, "v2");
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end", stopReason: "end_turn" });
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "idle" }, "v2");
    await engine.send("second");
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "running" }, "v2");
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error });
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error });
    expect(engine.messages()).toMatchObject([
      { id: localMessageId, content: "first" },
      { role: "agent", isComplete: true, timestamp: engine.messages()[0].timestamp, note: { text: notice, tone: "warning" } },
      { content: "second", acpPending: true },
    ]);
    expect(engine.messages()[0].acpPending).toBeUndefined();
    expect(JSON.stringify(engine.messages())).not.toContain("private");
    expect(engine.result.current.isBusy(SESSION.id)).toBe(true);
    expect(engine.result.current.info[SESSION.id].turnsEnded).toBe(1);
    expect(engine.reportError).not.toHaveBeenCalled();
  });

  it("does not leave a late rejection under an in-place retry of a failed turn", async () => {
    stubStart();
    const engine = renderEngine();
    await engine.start("retry me");
    const localMessageId = engine.messages()[0].id;
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end", error: "Agent failure" });
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error: "Rejected" });
    expect(engine.messages()[0].acpPending).toBeUndefined();
    await act(async () => { await engine.result.current.retryFailedTurn(SESSION.id); });
    expect(engine.messages()).toMatchObject([{ content: "retry me", acpPending: true }]);
    expect(engine.reportError).not.toHaveBeenCalled();
  });

  it("ignores a stale rejection after the original message was accepted", async () => {
    stubStart();
    const engine = renderEngine();
    await engine.start("first");
    const localMessageId = engine.messages()[0].id;
    await engine.promptAccepted("remote-first", localMessageId);
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end", stopReason: "end_turn" });
    await engine.send("second");
    await engine.emit({ sessionId: SESSION.id, kind: "prompt-rejected", localMessageId, error: "Stale error" });
    expect(engine.reportError).not.toHaveBeenCalled();
    expect(engine.messages().some((m) => m.note)).toBe(false);
    expect(engine.messages()[0].acpMessageId).toBe("remote-first");
    expect(engine.result.current.isBusy(SESSION.id)).toBe(true);
  });

  it("applies pre-response resume state and never infers a foreground turn from background output", async () => {
    const original = internals().invoke;
    vi.spyOn(internals(), "invoke").mockImplementation(async (cmd, args) => {
      if (cmd !== "acp_reopen_session") return original(cmd, args);
      for (const update of [
        { sessionUpdate: "session_info_update", _meta: { restored: true } },
        { sessionUpdate: "state_update", state: "requires_action", background: [{ type: "terminal", terminalId: "t" }] },
      ]) listeners.get("acp-event")?.({ payload: { sessionId: SESSION.id, kind: "update", protocol: "v2", update } });
      return { ...V2_STARTED, reopenedWith: "resume" };
    });
    const engine = renderEngine();
    await act(async () => { await engine.result.current.resume(SESSION, "acp-v2"); });
    expect(engine.result.current.isBusy(SESSION.id)).toBe(true);
    expect(engine.result.current.isTurnUnderWay(SESSION.id)).toBe(true);
    expect(engine.result.current.info[SESSION.id].meta).toEqual({ restored: true });
    expect(engine.result.current.hasBackgroundWork(SESSION.id)).toBe(true);
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end" });
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "idle" });
    await engine.emitUpdate({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "progress" } });
    expect(engine.result.current.isBusy(SESSION.id)).toBe(false);
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "running" });
    expect(engine.result.current.isBusy(SESSION.id)).toBe(true);
    await engine.emitUpdate({ sessionUpdate: "state_update", state: "unknown" });
    expect(engine.result.current.isBusy(SESSION.id)).toBe(false);
    expect(engine.result.current.isTurnUnderWay(SESSION.id)).toBe(false);
    expect(engine.result.current.info[SESSION.id].turnsEnded).toBe(1);
  });

  it("retires a permission received before a failed resume even if the next agent reuses its ID", async () => {
    const original = internals().invoke;
    let attempts = 0;
    vi.spyOn(internals(), "invoke").mockImplementation(async (cmd, args) => {
      if (cmd !== "acp_reopen_session") return original(cmd, args);
      attempts++;
      listeners.get("acp-event")?.({ payload: {
        sessionId: SESSION.id, kind: "permission", protocol: "v2", requestId: 1, options: [],
        title: attempts === 1 ? "Old request" : "New request", toolCall: { title: "Editor" },
      } });
      if (attempts === 1) throw new Error("Resume failed");
      return { ...V2_STARTED, reopenedWith: "resume" };
    });
    const engine = renderEngine();
    const resume = () => act(async () => { await engine.result.current.resume(SESSION, "acp-v2"); });
    await resume();
    expect(engine.messages()[0].actionCard?.status).toBe("rejected");
    await resume();
    const pending = engine.messages().map((m) => m.actionCard).filter((c) => c?.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]?.prompt).toContain("New request");
  });

  it("preserves child approvals and elicitations through Stop and foreground completion", async () => {
    const spy = stubStart();
    const engine = renderEngine();
    await engine.start("run");
    const base = { sessionId: SESSION.id, childSessionId: "worker", protocol: "v2" };
    await engine.emit({ ...base, kind: "permission", requestId: 17, title: "Apply changes?",
      description: "Update both files", toolCall: { title: "Editor" }, options: [] });
    await engine.emit({ ...base, kind: "elicitation", key: "q", request: { mode: "form", message: "Which file?", fields: [] } });
    await act(async () => { engine.result.current.interrupt(SESSION.id, engine.messages()); });
    expect(spy.mock.calls.some(([cmd]) => cmd === "acp_cancel")).toBe(true);
    expect(spy.mock.calls.some(([cmd]) => cmd === "acp_respond_permission")).toBe(false);
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end", stopReason: "cancelled" });
    const card = () => engine.messages().find((message) => message.actionCard)?.actionCard;
    const question = () => engine.messages().find((message) => message.elicitation)?.elicitation;
    expect(card()).toMatchObject({ childSessionId: "worker", status: "pending" });
    expect(card()?.prompt).toContain("Update both files");
    expect(question()).toMatchObject({ childSessionId: "worker", status: "pending" });
    await engine.emit({ sessionId: SESSION.id, kind: "permission-cancelled", requestId: 17 });
    await engine.emit({ sessionId: SESSION.id, kind: "elicitation-cancelled", key: "q" });
    expect(card()?.status).toBe("rejected");
    expect(question()?.status).toBe("dismissed");
  });

  it("keeps an approval retired when cancellation wins a race with the user's answer", async () => {
    const original = internals().invoke;
    vi.spyOn(internals(), "invoke").mockImplementation(async (cmd, args) => {
      if (cmd === "acp_start_session") return V2_STARTED;
      if (cmd === "acp_respond_permission") throw new Error("This request can no longer be answered.");
      return original(cmd, args);
    });
    const engine = renderEngine();
    await engine.start("run");
    await engine.emit({ sessionId: SESSION.id, kind: "permission", protocol: "v2", requestId: "a",
      toolCall: { title: "Read" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }] });
    const card = engine.messages().find((m) => m.actionCard)!.actionCard!;
    await act(async () => {
      engine.result.current.chooseOption(SESSION.id, engine.messages(), card.id, "yes");
    });
    expect(engine.messages().find((m) => m.actionCard)?.actionCard?.status).toBe("rejected");
    expect(engine.reportError).not.toHaveBeenCalled();
  });

  it("maps a v2 session_info_update title onto the session", async () => {
    stubStart();
    const engine = renderEngine();
    await engine.start("hidden prompt");

    await engine.emitUpdate({ sessionUpdate: "session_info_update", title: "Agent title" }, "v2");
    await engine.emitUpdate({ sessionUpdate: "session_info_update", title: null }, "v2");

    expect(engine.patchSession).toHaveBeenCalledWith(SESSION.id, { name: "Agent title", titleSource: undefined });
  });

  it("ends replay mode on replay_complete so earlier updates are replayed and later ones are live", async () => {
    const original = internals().invoke;
    let importedId = "";
    vi.spyOn(internals(), "invoke").mockImplementation(async (cmd, args) => {
      if (cmd !== "acp_import_session") return original(cmd, args);
      importedId = String(args?.sessionId);
      const replay = (update: unknown) =>
        listeners.get("acp-event")?.({
          payload: { sessionId: importedId, kind: "update", update, protocol: "v2" },
        });
      replay({ sessionUpdate: "user_message", messageId: "u1", content: [{ type: "text", text: "older" }] });
      replay({ sessionUpdate: "agent_message", messageId: "a1", content: [{ type: "text", text: "replayed" }] });
      replay({ sessionUpdate: "replay_complete" });
      replay({ sessionUpdate: "state_update", state: "running", background: [] });
      replay({ sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: " now" } });
      return { acpSessionId: "listed-1", agentCapabilities: {}, modes: null, models: null, configOptions: [], protocol: "v2", reopenedWith: "load" };
    });

    const session: Session = { ...SESSION, id: "s-import", name: "Imported", acpSessionId: "listed-1" };
    const engine = renderEngine(session);
    await act(async () => {
      await engine.result.current.importSession(session, NO_CHOICES, vi.fn());
    });

    expect(engine.messages().map((m) => [m.role, m.content, m.hasKnownTime])).toEqual([
      ["user", "older", false],
      ["agent", "replayed now", false],
    ]);
    expect(engine.messages().at(-1)?.isComplete).not.toBe(true);
    expect(engine.result.current.isBusy(session.id)).toBe(true);
    await engine.emit({ sessionId: session.id, kind: "turn-end", stopReason: "end_turn" });
    expect(engine.messages().at(-1)?.isComplete).toBe(true);
    expect(engine.reportError).not.toHaveBeenCalled();
  });

  it("keeps live work after the marker and ignores historical child grants until their parent's marker", async () => {
    const original = internals().invoke;
    vi.spyOn(internals(), "invoke").mockImplementation(async (cmd, args) => {
      if (cmd !== "acp_import_session") return original(cmd, args);
      const send = (update: unknown, childSessionId?: string) => listeners.get("acp-event")?.({
        payload: { sessionId: SESSION.id, kind: "update", protocol: "v2", update, childSessionId },
      });
      const announce = (sessionId: string) => ({ sessionUpdate: "subagent_update", sessionId,
        state: { state: "running" }, capabilities: { cancel: {} } });
      const marker = { sessionUpdate: "replay_complete" };
      send(announce("old"));
      send(marker, "old");
      send(announce("worker"));
      send(marker);
      send(announce("old-nested"), "worker");
      send(marker, "old-nested");
      send(marker, "worker");
      send(announce("live-nested"), "worker");
      send(announce("worker"));
      send({ sessionUpdate: "tool_call_update", toolCallId: "build", kind: "execute", title: "Build", status: "in_progress" });
      send({ sessionUpdate: "state_update", state: "idle", background: [
        { type: "tool_call", toolCallId: "build" }, { type: "subagent", sessionId: "worker" },
      ] });
      return { ...V2_STARTED, reopenedWith: "load" };
    });
    const session = { ...SESSION, acpSessionId: "listed" };
    const engine = renderEngine(session);
    await act(async () => { await engine.result.current.importSession(session, NO_CHOICES, vi.fn()); });
    const { children } = engine.result.current.v2Runtime[session.id];
    expect(children.old.cancel).toBe(false);
    expect(children.old.state).toBeUndefined();
    expect(children["old-nested"].cancel).toBe(false);
    expect(children["live-nested"].cancel).toBe(true);
    expect(children.worker.cancel).toBe(true);
    expect(engine.messages().flatMap((m) => m.tools ?? [])).toMatchObject([{ id: "build", status: "running" }]);
    expect(engine.result.current.isBusy(session.id)).toBe(false);
  });

  it("accepts a successful resume as the end of replay when the agent omits replay_complete", async () => {
    const original = internals().invoke;
    vi.spyOn(internals(), "invoke").mockImplementation(async (cmd, args) => {
      if (cmd !== "acp_import_session") return original(cmd, args);
      const importedId = String(args?.sessionId);
      listeners.get("acp-event")?.({
        payload: {
          sessionId: importedId,
          kind: "update",
          protocol: "v2",
          update: { sessionUpdate: "agent_message", messageId: "a1", content: [{ type: "text", text: "partial" }] },
        },
      });
      return { acpSessionId: "listed-1", agentCapabilities: {}, modes: null, models: null, configOptions: [], protocol: "v2", reopenedWith: "load" };
    });

    const session: Session = { ...SESSION, id: "s-import", name: "Imported", acpSessionId: "listed-1" };
    const engine = renderEngine(session);
    await act(async () => {
      await engine.result.current.importSession(session, NO_CHOICES, vi.fn());
    });

    expect(engine.reportError).not.toHaveBeenCalled();
    expect(engine.messages()[0]).toMatchObject({ content: "partial", hasKnownTime: false, isComplete: true });
    await engine.emitUpdate({ sessionUpdate: "agent_message", messageId: "a2", content: [{ type: "text", text: "live" }] }, "v2");
    expect(engine.messages().at(-1)?.hasKnownTime).not.toBe(false);
  });
});

describe("ACP v2 engine extras", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    listeners.clear();
  });

  it("attributes child updates to the child runtime and discards them on resume", async () => {
    stubStart();
    const engine = renderEngine();
    await engine.start("hidden prompt");

    await engine.emitUpdate(
      {
        sessionUpdate: "subagent_update",
        sessionId: "child-acp-1",
        title: "Investigator",
        capabilities: { cancel: {} },
        state: { state: "running" },
      },
      "v2",
    );
    await engine.emit({
      sessionId: SESSION.id,
      kind: "update",
      protocol: "v2",
      childSessionId: "child-acp-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: "cm-1",
        content: { type: "text", text: "child says hi" },
      },
    });
    expect(engine.result.current.v2Runtime[SESSION.id].children["child-acp-1"]).toMatchObject({
      title: "Investigator",
      cancel: true,
      state: { state: "running" },
      lastText: "child says hi",
    });
    // The parent transcript never receives a child's own messages.
    expect(engine.messages().some((m) => m.content.includes("child says hi"))).toBe(false);

    await engine.emitUpdate(
      {
        sessionUpdate: "session_message",
        messageId: "sm-1",
        senderSessionId: "parent",
        recipientSessionId: "child-acp-1",
        content: [{ type: "text", text: "Please check" }],
      },
      "v2",
    );
    expect(engine.messages().some((m) => m.sessionMessage?.messageId === "sm-1" && m.content === "Please check")).toBe(true);

    await act(async () => {
      await engine.result.current.resume({ ...SESSION, acpSessionId: "acp-v2" }, "acp-v2");
    });
    expect(engine.result.current.v2Runtime[SESSION.id]).toBeUndefined();
  });

  it("reads state_update.background, maps paused tools and cancels advertised work", async () => {
    const spy = stubStart();
    const engine = renderEngine();
    await engine.start("hidden prompt");

    await engine.emitUpdate(
      {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        background: [
          { type: "tool_call", toolCallId: "bg-1" },
          { type: "terminal", terminalId: "term-1" },
          { type: "_future" },
        ],
      },
      "v2",
    );
    expect(engine.result.current.v2Runtime[SESSION.id].background.items).toHaveLength(3);
    expect(engine.result.current.hasBackgroundWork(SESSION.id)).toBe(true);

    await engine.emitUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "bg-1",
        title: "Scheduled check",
        kind: "other",
        status: "paused",
        capabilities: { cancel: {} },
      },
      "v2",
    );
    const tool = engine.messages().flatMap((m) => m.tools ?? []).find((t) => t.id === "bg-1");
    expect(tool).toMatchObject({ status: "paused", canCancel: true });

    // Tool IDs are scoped to a session, including for nested work.
    await act(async () => {
      await engine.result.current.cancelWork(SESSION.id, "tool_call", "bg-1", "worker");
    });
    expect(engine.messages().flatMap((m) => m.tools ?? []).find((t) => t.id === "bg-1")?.canCancel).toBe(true);

    await act(async () => {
      await engine.result.current.cancelWork(SESSION.id, "tool_call", "bg-1");
    });
    expect(spy).toHaveBeenCalledWith(
      "acp_cancel_work",
      { sessionId: SESSION.id, kind: "tool_call", itemId: "bg-1", childSessionId: null },
      undefined,
    );
    expect(
      engine.messages().flatMap((m) => m.tools ?? []).find((t) => t.id === "bg-1")?.canCancel,
    ).toBeUndefined();

    await engine.emitUpdate(
      { sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "cancelled", capabilities: null },
      "v2",
    );
    expect(engine.messages().flatMap((m) => m.tools ?? []).find((t) => t.id === "bg-1")?.canCancel).toBeUndefined();
  });

  it("keeps a work item's cancel capability when the backend refuses to cancel it", async () => {
    const original = internals().invoke;
    vi.spyOn(internals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "acp_start_session"
        ? Promise.resolve(V2_STARTED)
        : cmd === "acp_cancel_work"
          ? Promise.reject("That work can no longer be cancelled.")
          : original(cmd, args),
    );
    const engine = renderEngine();
    await engine.start("hidden prompt");

    await engine.emitUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "bg-1",
        title: "Dev server",
        status: "in_progress",
        capabilities: { cancel: {} },
      },
      "v2",
    );
    await engine.emitUpdate(
      {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        command: "pnpm dev",
        capabilities: { cancel: {} },
      },
      "v2",
    );

    await expect(
      engine.result.current.cancelWork(SESSION.id, "tool_call", "bg-1"),
    ).rejects.toBe("That work can no longer be cancelled.");
    await expect(
      engine.result.current.cancelWork(SESSION.id, "terminal", "term-1"),
    ).rejects.toBe("That work can no longer be cancelled.");

    expect(
      engine.messages().flatMap((m) => m.tools ?? []).find((t) => t.id === "bg-1")?.canCancel,
    ).toBe(true);
    expect(
      engine.messages().find((m) => m.terminal?.terminalId === "term-1")?.terminal?.canCancel,
    ).toBe(true);
  });
});
