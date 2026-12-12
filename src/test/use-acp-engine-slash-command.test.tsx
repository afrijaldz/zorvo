import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

type Listener = (event: { payload: unknown }) => void;
const listeners = new Map<string, Listener>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: Listener) => {
    listeners.set(event, cb);
    return Promise.resolve(() => listeners.delete(event));
  },
}));

import { useAcpEngine, type FirstMessage } from "../hooks/session-engine/useAcpEngine";
import { fakeProfiles } from "./fixtures/agents";
import type { ChatMessage, Session } from "../types";
import { MCP_PATH_CONTEXT, workerContext } from "../lib/agent-tools-context";
import { isSlashCommand } from "../lib/slash-commands";

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
type FakeWindow = { __TAURI_INTERNALS__: TauriInternals; __FAKE_TOOLS_PATH__?: string; __FAKE_AGENT_TOOLS__?: boolean };
const fakeWindow = () => window as unknown as FakeWindow;

const SESSION: Session = {
  id: "s-1",
  name: "Switch account",
  profileId: "qwen",
  cwd: "/Users/test/developer/zorvo",
  status: "running",
  createdAt: 1,
  transport: "acp",
};

function renderEngine(session: Session = SESSION) {
  const spy = vi.spyOn(fakeWindow().__TAURI_INTERNALS__, "invoke");
  let transcript: ChatMessage[] = [];
  const { result } = renderHook(() =>
    useAcpEngine({
      sessions: [session],
      agents: fakeProfiles,
      updateMessages: (_id, change) => {
        transcript = change(transcript);
      },
      patchSession: () => {},
      reportError: vi.fn(),
      rememberOptions: () => {},
      onAuthRequired: () => {},
      onTurnFailed: () => {},
    }),
  );
  return {
    start: (first: FirstMessage) =>
      act(async () => {
        await result.current.start(session, first);
      }),
    send: (text: string) =>
      act(async () => {
        await result.current.send(session.id, text);
      }),
    retry: () =>
      act(async () => {
        await result.current.retryFailedTurn(session.id);
      }),
    emitUpdate: (update: unknown) =>
      act(async () => {
        listeners.get("acp-event")?.({
          payload: { sessionId: session.id, kind: "update", update },
        });
      }),
    endTurn: (error?: string, stopReason = "end_turn") =>
      act(async () => {
        listeners.get("acp-event")?.({
          payload: { sessionId: session.id, kind: "turn-end", ...(error ? { error } : { stopReason }) },
        });
      }),
    messages: () => transcript,
    prompts: () =>
      spy.mock.calls.filter(([cmd]) => cmd === "acp_prompt").map(([, args]) => (args as { text: string }).text),
  };
}

describe("isSlashCommand", () => {
  it.each(["/logout", "/compact keep the plan", "/review\nthe parser", "/plugin:skill", "/git-commit"])(
    "reads %j as a command",
    (text) => expect(isSlashCommand(text)).toBe(true),
  );

  it.each(["", "/", "/ spaced", "// a comment", "/Users/me/app is broken", "run /logout", "fix the parser"])(
    "reads %j as plain text",
    (text) => expect(isSlashCommand(text)).toBe(false),
  );
});

describe("useAcpEngine with a slash command", () => {
  beforeEach(() => {
    fakeWindow().__FAKE_TOOLS_PATH__ = "mcp";
    fakeWindow().__FAKE_AGENT_TOOLS__ = true;
  });
  afterEach(() => {
    delete fakeWindow().__FAKE_TOOLS_PATH__;
    delete fakeWindow().__FAKE_AGENT_TOOLS__;
    vi.restoreAllMocks();
  });

  it("sends a first command as typed and the tools note with the next plain message", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/logout" });
    await engine.endTurn();
    await engine.send("fix the parser");
    await engine.endTurn();
    await engine.send("and the tests");

    expect(engine.prompts()).toEqual(["/logout", `${MCP_PATH_CONTEXT}\n\nfix the parser`, "and the tests"]);
  });

  it("keeps a handoff through several commands", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/model", context: "Read the handoff." });
    await engine.endTurn();
    await engine.send("/compact");
    await engine.endTurn();
    await engine.send("go on");

    expect(engine.prompts()).toEqual(["/model", "/compact", `${MCP_PATH_CONTEXT}\n\nRead the handoff.\n\ngo on`]);
  });

  it("tries a failed command again as typed and still keeps the hidden context", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/compact", context: "Read the handoff." });
    await engine.endTurn("fetch failed");
    await engine.retry();
    await engine.endTurn();
    await engine.send("go on");

    expect(engine.prompts()).toEqual(["/compact", "/compact", `${MCP_PATH_CONTEXT}\n\nRead the handoff.\n\ngo on`]);
  });

  it("still puts the note before a first message that starts with a path", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/Users/me/app is broken" });

    expect(engine.prompts()).toEqual([`${MCP_PATH_CONTEXT}\n\n/Users/me/app is broken`]);
  });

  it("marks a slash command when the agent ends the turn with no reply", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/init" });
    // A title update alone still leaves the chat without a reply.
    await engine.emitUpdate({ sessionUpdate: "session_info_update", title: "Creating AGENTS.md instructions" });
    await engine.endTurn();

    expect(engine.messages()).toHaveLength(1);
    expect(engine.messages()[0].emptyCommandReply).toBe(true);
  });

  it("does not mark a slash command when the agent sends a reply", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/compact" });
    await engine.emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted." } });
    await engine.endTurn();

    expect(engine.messages()[0].emptyCommandReply).toBeUndefined();
  });

  it("shows a completed compaction instead of the empty-command note", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/compact" });
    await engine.emitUpdate({ sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started", messageId: "msg-c" } } });
    await engine.emitUpdate({ sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", messageId: "msg-c" } } });
    await engine.endTurn();

    expect(engine.messages()).toHaveLength(2);
    expect(engine.messages()[0].emptyCommandReply).toBeUndefined();
    expect(engine.messages()[1].compaction).toEqual({ messageId: "msg-c", status: "completed" });
  });

  it("takes back the empty-command note when a goal arrives after the turn ended", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/goal set ship it" });
    await engine.endTurn();
    expect(engine.messages()[0].emptyCommandReply).toBe(true);

    await engine.emitUpdate({
      sessionUpdate: "session_info_update",
      _meta: { "opencode/goal": { id: "g", objective: "ship it", status: "active", rounds: 0, maxRounds: 50, updatedAt: 7 } },
    });
    // A turn end flushes the batched update, as the next event would in the app.
    await engine.endTurn();

    expect(engine.messages()[0].emptyCommandReply).toBeUndefined();
    expect(engine.messages()[1].note?.text).toBe("Goal: ship it (round 0/50)");
  });

  it("still shows the compaction a titled update carries", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/compact" });
    await engine.emitUpdate({
      sessionUpdate: "session_info_update",
      title: "Compacting the plan",
      _meta: { "opencode/compaction": { status: "completed", messageId: "msg-c" } },
    });
    await engine.endTurn();

    expect(engine.messages()).toHaveLength(2);
    expect(engine.messages()[0].emptyCommandReply).toBeUndefined();
    expect(engine.messages()[1].compaction).toEqual({ messageId: "msg-c", status: "completed" });
  });

  it("does not mark a cancelled, failed, or plain-text empty turn", async () => {
    const engine = renderEngine();
    await engine.start({ text: "/init" });
    await engine.endTurn(undefined, "cancelled");
    await engine.send("/init");
    await engine.endTurn("request failed");
    await engine.send("fix the parser");
    await engine.endTurn();

    expect(engine.messages().every((m) => m.emptyCommandReply === undefined)).toBe(true);
  });

  describe("in a worker", () => {
    const worker: Session = {
      ...SESSION,
      delegatedFrom: { sessionId: "s-0", task: "/review the parser", startedAt: 1, handle: "worker-1" },
    };
    const note = workerContext("mcp", "Another agent");

    it("keeps the handoff and note with a task, which the worker may get no message after", async () => {
      const engine = renderEngine(worker);
      await engine.start({ text: "/review the parser", context: "Read the handoff." });

      expect(engine.prompts()).toEqual([`${note}\n\nRead the handoff.\n\n/review the parser`]);
    });

    it("keeps the note with a further task", async () => {
      const engine = renderEngine(worker);
      await engine.start({ text: "/test", marks: { delegationTask: { agentName: "Codex", agentId: "codex" } } });

      expect(engine.prompts()).toEqual([`${note}\n\n/test`]);
    });

    it("sends the user's own command as typed", async () => {
      const engine = renderEngine(worker);
      await engine.start({ text: "/logout" });

      expect(engine.prompts()).toEqual(["/logout"]);
    });
  });
});
