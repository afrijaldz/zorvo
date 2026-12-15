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
  const patchSession = vi.fn();
  const { result } = renderHook(() =>
    useAcpEngine({
      sessions: [session],
      agents: fakeProfiles,
      updateMessages: (_id, change) => {
        transcript = change(transcript);
      },
      patchSession,
      reportError,
      rememberOptions: () => {},
      onAuthRequired: () => {},
      onTurnFailed: () => {},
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
    promptAccepted: (messageId: string) => emit({ sessionId: session.id, kind: "prompt-accepted", messageId }),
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
    await engine.promptAccepted("msg-u1");
    await engine.emitUpdate(
      { sessionUpdate: "user_message", messageId: "msg-u1", content: [{ type: "text", text: "hidden prompt" }] },
      "v2",
    );
    await engine.emit({ sessionId: SESSION.id, kind: "turn-end", stopReason: "end_turn" });
    await engine.send("shown prompt");

    const optimistic = engine.messages().filter((m) => m.role === "user");
    expect(optimistic).toHaveLength(2);
    expect(optimistic[1]).toMatchObject({ content: "shown prompt", acpPending: true });

    await engine.promptAccepted("msg-u2");
    await engine.emitUpdate(
      { sessionUpdate: "user_message", messageId: "msg-u2", content: [{ type: "text", text: "hidden context" }] },
      "v2",
    );

    const users = engine.messages().filter((m) => m.role === "user");
    expect(users).toHaveLength(2);
    expect(users[1]).toMatchObject({ content: "shown prompt", acpMessageId: "msg-u2" });
    expect(users[1].acpPending).toBeUndefined();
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
    expect(engine.reportError).not.toHaveBeenCalled();
  });

  it("reports a replay that finishes without replay_complete", async () => {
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

    expect(engine.reportError).toHaveBeenCalledWith("The agent's history replay was cut off before it finished.");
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
