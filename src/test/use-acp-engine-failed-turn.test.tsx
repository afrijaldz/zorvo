import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";

type Listener = (event: { payload: unknown }) => void;
const listeners = new Map<string, Listener>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: Listener) => {
    listeners.set(event, cb);
    return Promise.resolve(() => listeners.delete(event));
  },
}));

import { useAcpEngine } from "../hooks/session-engine/useAcpEngine";
import { fakeProfiles } from "./fixtures/agents";
import type { ChatMessage, Session } from "../types";
import { COMMAND_PATH_CONTEXT, MCP_PATH_CONTEXT } from "../lib/agent-tools-context";

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };

function tauriInternals(): TauriInternals {
  return (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__;
}

const SESSION: Session = {
  id: "s-1",
  name: "Network trouble",
  profileId: "qwen",
  cwd: "/Users/test/developer/zorvo",
  status: "running",
  createdAt: 1,
  transport: "acp",
};

const NETWORK_ERROR = "exception TypeError: fetch failed sending request";

const promptsSent = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([cmd]) => cmd === "acp_prompt").map(([, args]) => (args as { text: string }).text);

const emit = (payload: Record<string, unknown>) =>
  act(async () => {
    listeners.get("acp-event")?.({ payload: { sessionId: "s-1", ...payload } });
  });

/** The engine with its session, transcript and callbacks held in plain variables the test can read. */
function renderEngine(
  options: { withTurnFailed?: boolean; promptBlockedReason?: (sessionId: string) => string | null } = {},
) {
  const withTurnFailed = options.withTurnFailed ?? true;
  let sessions: Session[] = [SESSION];
  let messages: ChatMessage[] = [];
  const onTurnFailed = vi.fn();
  const onTurnSettled = vi.fn();
  const onAttention = vi.fn();
  const reportError = vi.fn();
  const hook = renderHook(() =>
    useAcpEngine({
      sessions,
      agents: fakeProfiles,
      updateMessages: (_id, change) => {
        messages = change(messages);
      },
      patchSession: (_id, patch) => {
        sessions = sessions.map((s) => ({ ...s, ...patch }));
      },
      reportError,
      rememberOptions: () => {},
      onAuthRequired: () => {},
      onTurnSettled,
      onAttention,
      ...(withTurnFailed ? { onTurnFailed } : {}),
      ...(options.promptBlockedReason ? { promptBlockedReason: options.promptBlockedReason } : {}),
    }),
  );
  return {
    ...hook,
    onTurnFailed,
    onTurnSettled,
    onAttention,
    reportError,
    userMessages: () => messages.filter((m) => m.role === "user"),
    /** Renders again so the engine sees the sessions the test (or the engine) changed. */
    refresh: () => hook.rerender(),
  };
}

async function startWithFailedTurn(engine: ReturnType<typeof renderEngine>, spy: { mock: { calls: unknown[][] } }) {
  await act(async () => {
    await engine.result.current.start(SESSION, { text: "fix the parser" });
  });
  await waitFor(() => expect(promptsSent(spy)).toHaveLength(1));
  await emit({ kind: "turn-end", error: NETWORK_ERROR });
}

describe("useAcpEngine when a turn fails", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reports the error to onTurnFailed and keeps the prompt to send again", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const engine = renderEngine();

    await startWithFailedTurn(engine, spy);

    expect(engine.onTurnFailed).toHaveBeenCalledWith("s-1", NETWORK_ERROR);
    expect(engine.reportError).not.toHaveBeenCalled();
    expect(engine.result.current.hasFailedPrompt("s-1")).toBe(true);
  });

  it("falls back to a plain notice when nothing listens for failed turns", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const engine = renderEngine({ withTurnFailed: false });

    await startWithFailedTurn(engine, spy);

    expect(engine.reportError).toHaveBeenCalledWith(`The agent's turn failed: ${NETWORK_ERROR}`);
  });

  it("sends exactly the last prompt again, once, without adding a message to the chat", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const engine = renderEngine();
    await startWithFailedTurn(engine, spy);
    expect(engine.userMessages()).toHaveLength(1);

    let first = false;
    let second = true;
    await act(async () => {
      first = await engine.result.current.retryFailedTurn("s-1");
      second = await engine.result.current.retryFailedTurn("s-1");
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(promptsSent(spy)).toEqual(["fix the parser", "fix the parser"]);
    expect(engine.userMessages()).toHaveLength(1);
    // The failure is cleared as the new turn starts.
    expect(engine.onTurnFailed).toHaveBeenLastCalledWith("s-1", null);
    expect(engine.result.current.hasFailedPrompt("s-1")).toBe(false);
  });

  it("sends the command-path context again when the turn that carried it failed", async () => {
    // The prompt was written but the turn failed before the model saw it: the retry is the
    // agent's only chance to learn of Zorvo's commands.
    (window as unknown as { __FAKE_TOOLS_PATH__?: string }).__FAKE_TOOLS_PATH__ = "command";
    try {
      const spy = vi.spyOn(tauriInternals(), "invoke");
      const engine = renderEngine();
      await startWithFailedTurn(engine, spy);

      await act(async () => {
        await engine.result.current.retryFailedTurn("s-1");
      });

      const withContext = `${COMMAND_PATH_CONTEXT}\n\nfix the parser`;
      expect(promptsSent(spy)).toEqual([withContext, withContext]);
    } finally {
      delete (window as unknown as { __FAKE_TOOLS_PATH__?: string }).__FAKE_TOOLS_PATH__;
    }
  });

  it("sends the context once when the turn that carried it succeeded", async () => {
    (window as unknown as { __FAKE_TOOLS_PATH__?: string }).__FAKE_TOOLS_PATH__ = "command";
    try {
      const spy = vi.spyOn(tauriInternals(), "invoke");
      const engine = renderEngine();
      await act(async () => {
        await engine.result.current.start(SESSION, { text: "fix the parser" });
      });
      await act(async () => {
        await engine.result.current.send("s-1", "and the tests");
      });
      expect(promptsSent(spy)).toEqual([`${COMMAND_PATH_CONTEXT}\n\nfix the parser`, "and the tests"]);
    } finally {
      delete (window as unknown as { __FAKE_TOOLS_PATH__?: string }).__FAKE_TOOLS_PATH__;
    }
  });

  it("tells an agent with Zorvo's MCP server when to show a page, once, with its first message", async () => {
    // An agent that loads MCP tools on demand reads neither a tool's description nor the
    // server's instructions before it answers; this is what reaches it.
    (window as unknown as { __FAKE_TOOLS_PATH__?: string }).__FAKE_TOOLS_PATH__ = "mcp";
    (window as unknown as { __FAKE_AGENT_TOOLS__?: boolean }).__FAKE_AGENT_TOOLS__ = true;
    try {
      const spy = vi.spyOn(tauriInternals(), "invoke");
      const engine = renderEngine();
      await act(async () => {
        await engine.result.current.start(SESSION, { text: "draw the data flow" });
      });
      await act(async () => {
        await engine.result.current.send("s-1", "and the store");
      });
      expect(promptsSent(spy)).toEqual([`${MCP_PATH_CONTEXT}\n\ndraw the data flow`, "and the store"]);
    } finally {
      delete (window as unknown as { __FAKE_AGENT_TOOLS__?: boolean }).__FAKE_AGENT_TOOLS__;
      delete (window as unknown as { __FAKE_TOOLS_PATH__?: string }).__FAKE_TOOLS_PATH__;
    }
  });

  it("sends the MCP context again after a compaction", async () => {
    (window as unknown as { __FAKE_TOOLS_PATH__?: string }).__FAKE_TOOLS_PATH__ = "mcp";
    (window as unknown as { __FAKE_AGENT_TOOLS__?: boolean }).__FAKE_AGENT_TOOLS__ = true;
    try {
      const spy = vi.spyOn(tauriInternals(), "invoke");
      const engine = renderEngine();
      await act(async () => {
        await engine.result.current.start(SESSION, { text: "draw the data flow" });
      });
      await emit({
        kind: "update",
        update: { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", messageId: "msg-c" } } },
      });
      await act(async () => {
        await engine.result.current.send("s-1", "now make it clearer");
      });
      await emit({
        kind: "update",
        update: { sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "completed" },
      });
      await act(async () => {
        await engine.result.current.send("s-1", "and smaller");
      });
      expect(promptsSent(spy)).toEqual([
        `${MCP_PATH_CONTEXT}\n\ndraw the data flow`,
        `${MCP_PATH_CONTEXT}\n\nnow make it clearer`,
        `${MCP_PATH_CONTEXT}\n\nand smaller`,
      ]);
    } finally {
      delete (window as unknown as { __FAKE_AGENT_TOOLS__?: boolean }).__FAKE_AGENT_TOOLS__;
      delete (window as unknown as { __FAKE_TOOLS_PATH__?: string }).__FAKE_TOOLS_PATH__;
    }
  });

  it("does not try again while a turn runs", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const engine = renderEngine();
    await startWithFailedTurn(engine, spy);
    // A turn is running again, and its start drops the failure: nothing is left to send.
    await act(async () => {
      await engine.result.current.send("s-1", "something else");
    });
    expect(engine.result.current.isBusy("s-1")).toBe(true);

    let retried = true;
    await act(async () => {
      retried = await engine.result.current.retryFailedTurn("s-1");
    });

    expect(retried).toBe(false);
    expect(promptsSent(spy)).toEqual(["fix the parser", "something else"]);
  });

  it("refuses to try again while a delegated report is handing over", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const reason = "Claude Code is working on Codex's report.";
    const engine = renderEngine({ promptBlockedReason: () => reason });
    await startWithFailedTurn(engine, spy);
    expect(promptsSent(spy)).toHaveLength(1);

    let retried = true;
    await act(async () => {
      retried = await engine.result.current.retryFailedTurn("s-1");
    });

    expect(retried).toBe(false);
    // Nothing was prompted past the pair's other side.
    expect(promptsSent(spy)).toEqual(["fix the parser"]);
    expect(engine.reportError).toHaveBeenCalledWith(reason);
    // The message is still in the chat, so the banner can stay.
    expect(engine.result.current.hasFailedPrompt("s-1")).toBe(true);
  });

  it("forgets the prompt once the user sends something else", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const engine = renderEngine();
    await startWithFailedTurn(engine, spy);

    await act(async () => {
      await engine.result.current.send("s-1", "never mind, do this");
    });

    expect(engine.result.current.hasFailedPrompt("s-1")).toBe(false);
    expect(engine.onTurnFailed).toHaveBeenLastCalledWith("s-1", null);
  });

  it("keeps nothing to send again after a turn that ended without an error", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const engine = renderEngine();
    await act(async () => {
      await engine.result.current.start(SESSION, { text: "fix the parser" });
    });
    await waitFor(() => expect(promptsSent(spy)).toHaveLength(1));

    await emit({ kind: "turn-end", stopReason: "end_turn" });

    expect(engine.result.current.hasFailedPrompt("s-1")).toBe(false);
    expect(engine.onTurnFailed).not.toHaveBeenCalledWith("s-1", expect.any(String));
  });

  it("hands the message back when the agent does not take it", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const engine = renderEngine();
    await startWithFailedTurn(engine, spy);
    const real = tauriInternals().invoke.bind(tauriInternals());
    spy.mockImplementation((cmd, args) =>
      cmd === "acp_prompt" ? Promise.reject(new Error("agent is gone")) : real(cmd, args),
    );
    const giveBack = vi.fn();

    let retried = true;
    await act(async () => {
      retried = await engine.result.current.retryFailedTurn("s-1", giveBack);
    });

    expect(retried).toBe(false);
    expect(giveBack).toHaveBeenCalledWith(expect.objectContaining({ text: "fix the parser" }));
    // Out of the chat, and back with the user: it is not shown twice.
    expect(engine.userMessages()).toHaveLength(0);
  });

  it("reopens an agent that has exited and shows the message once", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const engine = renderEngine();
    await startWithFailedTurn(engine, spy);
    await emit({ kind: "exit", code: 1 });
    engine.refresh();

    await act(async () => {
      await engine.result.current.retryFailedTurn("s-1");
    });

    await waitFor(() => expect(promptsSent(spy)).toHaveLength(2));
    expect(promptsSent(spy)[1]).toContain("fix the parser");
    expect(engine.userMessages()).toHaveLength(1);
    expect(engine.userMessages()[0]?.content).toBe("fix the parser");
  });
});

describe("useAcpEngine reports how every turn ended", () => {
  afterEach(() => vi.restoreAllMocks());

  async function startTurn(engine: ReturnType<typeof renderEngine>) {
    await act(async () => {
      await engine.result.current.start(SESSION, { text: "fix the parser" });
    });
    await waitFor(() => expect(engine.result.current.isBusy("s-1")).toBe(true));
  }

  it("settles a finished turn as finished, once", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emit({ kind: "turn-end", stopReason: "end_turn" });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "finished" });
  });

  it("settles a cancelled turn as cancelled, once", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emit({ kind: "turn-end", stopReason: "cancelled" });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "cancelled" });
  });

  it("settles a failed turn as failed with the agent's own cleaned words, once", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emit({ kind: "turn-end", error: "fetch failed\n  sending   request\u202E" });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "failed", reason: "fetch failed sending request\\u202E" });
  });

  it("cuts a long non-ASCII reason to 300 code points", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emit({ kind: "turn-end", error: "é".repeat(299) + "😀".repeat(50) });
    const reason = engine.onTurnSettled.mock.calls[0]![1].reason as string;
    expect(Array.from(reason)).toHaveLength(300);
    expect(reason.endsWith("😀")).toBe(true);
  });

  it("passes no reason when the error text is only white space", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emit({ kind: "turn-end", error: " \n " });
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "failed" });
  });

  it("settles a finished turn before it notifies, and a failed one before its handler runs", async () => {
    const order: string[] = [];
    const engine = renderEngine();
    engine.onTurnSettled.mockImplementation(() => order.push("settled"));
    engine.onAttention.mockImplementation(() => order.push("attention"));
    engine.onTurnFailed.mockImplementation(() => order.push("failed-handler"));
    await startTurn(engine);
    order.length = 0;
    await emit({ kind: "turn-end", stopReason: "end_turn" });
    expect(order).toEqual(["settled", "attention"]);

    await startTurn(engine);
    order.length = 0;
    await emit({ kind: "turn-end", error: NETWORK_ERROR });
    expect(order.slice(0, 2)).toEqual(["settled", "failed-handler"]);
  });

  it("settles the real order of an agent that dies mid-turn as exited, once", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    // The backend fails the waiting prompt first; the exit follows once the turn is closed.
    await emit({ kind: "turn-end", error: "The agent exited before answering" });
    await emit({ kind: "exit", code: 1 });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "exited" });
  });

  const emitTogether = (...payloads: Record<string, unknown>[]) =>
    act(async () => {
      for (const payload of payloads) listeners.get("acp-event")?.({ payload: { sessionId: "s-1", ...payload } });
    });

  it("settles a plain death once when turn-end and exit arrive before React renders", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emitTogether({ kind: "turn-end", error: "The agent exited before answering" }, { kind: "exit", code: 1 });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "exited" });
  });

  it("settles End agent once, as cancelled, when both events arrive before React renders", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await act(async () => {
      await engine.result.current.endAgent("s-1");
    });
    await emitTogether({ kind: "turn-end", error: "The agent exited before answering" }, { kind: "exit", code: null });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "cancelled" });
  });

  it("settles an exit that comes first once, even when the turn end follows in the same tick", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emitTogether({ kind: "exit", code: 1 }, { kind: "turn-end", error: "The agent exited before answering" });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "exited" });
  });

  it("does not take the agent's own words for its exit", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emit({ kind: "turn-end", error: "It said: The agent exited before answering" });
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", {
      how: "failed",
      reason: "It said: The agent exited before answering",
    });
  });

  it("settles a sign-in refusal as failed without putting Zorvo's own words under the agent's error", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    const authRequired = `ACP_AUTH_REQUIRED:${JSON.stringify([{ id: "qwen-oauth", name: "Qwen OAuth", type: "terminal" }])}`;
    await emit({ kind: "turn-end", error: authRequired });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "failed" });
  });

  it("settles End agent on a working session as cancelled, once", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await act(async () => {
      await engine.result.current.endAgent("s-1");
    });
    await emit({ kind: "turn-end", error: "The agent exited before answering" });
    await emit({ kind: "exit", code: null });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "cancelled" });
  });

  it("settles an exit during a turn as exited, once", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emit({ kind: "exit", code: 1 });
    expect(engine.onTurnSettled).toHaveBeenCalledTimes(1);
    expect(engine.onTurnSettled).toHaveBeenCalledWith("s-1", { how: "exited" });
  });

  it("settles nothing for an exit while idle", async () => {
    const engine = renderEngine();
    await startTurn(engine);
    await emit({ kind: "turn-end", stopReason: "end_turn" });
    engine.onTurnSettled.mockClear();
    await emit({ kind: "exit", code: 0 });
    expect(engine.onTurnSettled).not.toHaveBeenCalled();
  });
});
