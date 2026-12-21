import { describe, it, expect } from "vitest";
import {
  applyAcpUpdate,
  applyPermissionRequest,
  applyReplayUpdate,
  cancelPermissionRequest,
  closeImportedTurn,
  closeTurn,
  runningTurnReplyIndexes,
  settlePermissionCards,
  isAwaitingPermission,
  noteModeChange,
  pendingCardsInTurn,
  resolvePermissionCard,
  type AcpReducerContext,
} from "../lib/acp-events";
import { applyAcpV2Update } from "../lib/acp-v2-events";
import type { ChatMessage, ToolExecution } from "../types";

function ctx(): AcpReducerContext {
  let n = 0;
  return { sessionId: "s-1", now: 1000, createId: (prefix) => `${prefix}-${++n}` };
}

const text = (t: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });

describe("applyAcpUpdate", () => {
  it("ignores empty chunks, so a stray one after the turn does not start a blank reply", () => {
    const done = closeTurn(applyAcpUpdate([], text("ok"), ctx()));

    expect(applyAcpUpdate(done, text(""), ctx())).toBe(done);
    expect(
      applyAcpUpdate(done, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } }, ctx())
    ).toBe(done);
  });

  it("streams agent text chunks into one reply", () => {
    const c = ctx();
    const afterFirst = applyAcpUpdate([], text("Hello "), c);
    const result = applyAcpUpdate(afterFirst, text("world"), c);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ role: "agent", content: "Hello world" });
  });

  it("starts a new reply after the user speaks and after a turn ended", () => {
    const c = ctx();
    const user: ChatMessage = { id: "u", role: "user", content: "hi", timestamp: 1 };
    const replied = applyAcpUpdate([user], text("first"), c);
    const closed = closeTurn(replied);

    const result = applyAcpUpdate(closed, text("second"), c);

    expect(result.map((m) => m.content)).toEqual(["hi", "first", "second"]);
    expect(closed[1].isComplete).toBe(true);
  });

  it("collects streamed thoughts separately from the reply", () => {
    const c = ctx();
    const thought = applyAcpUpdate(
      [],
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Let me check" } },
      c,
    );
    const result = applyAcpUpdate(thought, text("Done"), c);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ thinking: "Let me check", content: "Done" });
  });

  it("adds tool calls and updates their status by id", () => {
    const c = ctx();
    const started = applyAcpUpdate(
      [],
      { sessionUpdate: "tool_call", toolCallId: "t-1", title: "Read src/App.tsx", kind: "read", status: "pending" },
      c,
    );
    const finished = applyAcpUpdate(
      started,
      { sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "completed" },
      c,
    );

    expect(started[0].tools).toMatchObject([
      { id: "t-1", name: "Read src/App.tsx", status: "running", kind: "read", startedAt: 1000 },
    ]);
    expect(finished[0].tools?.[0].status).toBe("completed");
  });

  it("marks a failed tool call as failed and keeps a retitled one", () => {
    const c = ctx();
    const started = applyAcpUpdate(
      [],
      { sessionUpdate: "tool_call", toolCallId: "t-1", title: "Run", kind: "execute", status: "in_progress" },
      c,
    );
    const result = applyAcpUpdate(
      started,
      { sessionUpdate: "tool_call_update", toolCallId: "t-1", status: "failed", title: "Run npm test" },
      c,
    );

    expect(result[0].tools?.[0]).toMatchObject({ status: "failed", name: "Run npm test" });
  });

  it("shows the latest plan on the current reply", () => {
    const c = ctx();
    const result = applyAcpUpdate(
      [],
      {
        sessionUpdate: "plan",
        entries: [
          { content: "Read the parser", status: "completed", priority: "high" },
          { content: "Split it", status: "in_progress", priority: "medium" },
        ],
      },
      c,
    );

    expect(result[0].plan?.map((e) => e.status)).toEqual(["completed", "in_progress"]);
  });

  it("ignores updates it does not render and malformed chunks", () => {
    const c = ctx();
    const messages: ChatMessage[] = [{ id: "u", role: "user", content: "hi", timestamp: 1 }];

    expect(applyAcpUpdate(messages, { sessionUpdate: "available_commands_update" }, c)).toBe(messages);
    expect(applyAcpUpdate(messages, { sessionUpdate: "agent_message_chunk", content: { type: "image" } }, c)).toBe(
      messages,
    );
    expect(applyAcpUpdate(messages, null, c)).toBe(messages);
  });
});

describe("reply parts", () => {
  const toolCall = (id: string, kind = "read", title = `Tool ${id}`) => ({
    sessionUpdate: "tool_call",
    toolCallId: id,
    title,
    kind,
    status: "pending",
  });

  it("keeps text and tools in the order they happened", () => {
    const c = ctx();
    let messages = applyAcpUpdate([], text("Let me look."), c);
    messages = applyAcpUpdate(messages, toolCall("t-1"), c);
    messages = applyAcpUpdate(messages, text("Found it."), c);
    messages = applyAcpUpdate(messages, toolCall("t-2"), c);

    expect(messages[0].parts).toEqual([
      { kind: "text", text: "Let me look." },
      { kind: "tools", toolIds: ["t-1"] },
      { kind: "text", text: "Found it." },
      { kind: "tools", toolIds: ["t-2"] },
    ]);
  });

  it("keeps two text chunks in a row as one text part", () => {
    const c = ctx();
    const messages = applyAcpUpdate(applyAcpUpdate([], text("Hello "), c), text("world"), c);

    expect(messages[0].parts).toEqual([{ kind: "text", text: "Hello world" }]);
  });

  it("keeps consecutive tool calls in one tools part", () => {
    const c = ctx();
    const once = applyAcpUpdate([], toolCall("t-1"), c);
    const messages = applyAcpUpdate(once, toolCall("t-2"), c);

    expect(messages[0].parts).toEqual([{ kind: "tools", toolIds: ["t-1", "t-2"] }]);
  });

  it("joins separate text parts with a blank line in content", () => {
    const c = ctx();
    let messages = applyAcpUpdate([], text("files"), c);
    messages = applyAcpUpdate(messages, toolCall("t-1"), c);
    messages = applyAcpUpdate(messages, text("Let me"), c);

    expect(messages[0].content).toBe("files\n\nLet me");
  });

  it("keeps a saved reply's tools when new text arrives", () => {
    const c = ctx();
    const old = {
      id: "m-1",
      role: "agent" as const,
      content: "Before",
      timestamp: 1,
      isComplete: false,
      tools: [{ id: "t-0", name: "Read", status: "completed" as const, kind: "read" }],
    };

    const messages = applyAcpUpdate([old], text("After"), c);

    expect(messages[0].parts).toEqual([
      { kind: "tools", toolIds: ["t-0"] },
      { kind: "text", text: "BeforeAfter" },
    ]);
    expect(messages[0].content).toBe("BeforeAfter");
  });

  it("keeps the order in a replay", () => {
    const c = ctx();
    let messages = applyReplayUpdate([], userChunk("go", "m-1"), c);
    messages = applyReplayUpdate(messages, text("Reading."), c);
    messages = applyReplayUpdate(messages, toolCall("t-1"), c);
    messages = applyReplayUpdate(messages, text("Done."), c);

    expect(messages[1].parts).toEqual([
      { kind: "text", text: "Reading." },
      { kind: "tools", toolIds: ["t-1"] },
      { kind: "text", text: "Done." },
    ]);
    expect(messages[1].content).toBe("Reading.\n\nDone.");
  });
});

describe("tool call details", () => {
  const edit = {
    sessionUpdate: "tool_call",
    toolCallId: "t-7",
    title: "Edit src/app.ts",
    kind: "edit",
    status: "pending",
    locations: [{ path: "/repo/src/app.ts", line: 12 }],
    content: [{ type: "diff", path: "/repo/src/app.ts", oldText: "const a = 1;", newText: "const a = 2;" }],
  };

  it("keeps a tool's diffs, text output and file locations", () => {
    const result = applyAcpUpdate(
      [],
      {
        ...edit,
        content: [
          ...edit.content,
          { type: "content", content: { type: "text", text: "1 file changed" } },
          { type: "terminal", terminalId: "term-1" },
        ],
      },
      ctx()
    );

    expect(result[0].tools?.[0]).toMatchObject({
      details: [
        {
          kind: "diff",
          path: "/repo/src/app.ts",
          isNewFile: false,
          rows: [
            { kind: "removed", text: "const a = 1;" },
            { kind: "added", text: "const a = 2;" },
          ],
        },
        { kind: "text", text: "1 file changed" },
      ],
      locations: ["/repo/src/app.ts:12"],
    });
  });

  it("replaces the details when an update brings new content, and keeps them otherwise", () => {
    const c = ctx();
    const started = applyAcpUpdate([], edit, c);
    const withOutput = applyAcpUpdate(
      started,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "t-7",
        content: [{ type: "content", content: { type: "text", text: "done" } }],
      },
      c
    );
    const finished = applyAcpUpdate(withOutput, { sessionUpdate: "tool_call_update", toolCallId: "t-7", status: "completed" }, c);

    expect(finished[0].tools?.[0].details).toEqual([{ kind: "text", text: "done" }]);
    expect(finished[0].tools?.[0].status).toBe("completed");
  });

  it("keeps only the end of very long output, and summarizes a file change too big to show", () => {
    const longOutput = "x".repeat(60_000) + "THE END";
    const hugeFile = "line\n".repeat(60_000);
    const result = applyAcpUpdate(
      [],
      {
        ...edit,
        content: [
          { type: "content", content: { type: "text", text: longOutput } },
          { type: "diff", path: "/repo/big.txt", oldText: null, newText: hugeFile },
        ],
      },
      ctx()
    );

    const [text, diff] = result[0].tools?.[0].details ?? [];
    expect(text.kind === "text" && text.text.startsWith("… earlier output not shown")).toBe(true);
    expect(text.kind === "text" && text.text.endsWith("THE END")).toBe(true);
    expect(text.kind === "text" && text.text.length).toBeLessThan(51_000);
    expect(diff).toEqual({ kind: "changed", path: "/repo/big.txt", isNewFile: true });
  });

  it("treats a missing oldText as a new file", () => {
    const result = applyAcpUpdate(
      [],
      { ...edit, content: [{ type: "diff", path: "/repo/new.ts", oldText: null, newText: "export {};" }] },
      ctx()
    );

    expect(result[0].tools?.[0].details).toEqual([
      { kind: "diff", path: "/repo/new.ts", isNewFile: true, rows: [{ kind: "added", text: "export {};" }] },
    ]);
  });

  it("keeps a diff as the rows it shows, not the whole file before and after", () => {
    const file = Array.from({ length: 500 }, (_, index) => `line ${index}`);
    const edited = file.map((line, index) => (index === 250 ? "changed" : line));
    const result = applyAcpUpdate(
      [],
      { ...edit, content: [{ type: "diff", path: "/repo/long.ts", oldText: file.join("\n"), newText: edited.join("\n") }] },
      ctx()
    );

    const [diff] = result[0].tools?.[0].details ?? [];
    expect(diff).not.toHaveProperty("oldText");
    expect(diff).not.toHaveProperty("newText");
    expect(diff.kind === "diff" && diff.rows.filter((row) => row.kind === "skipped")).toHaveLength(2);
    expect(JSON.stringify(diff).length).toBeLessThan(500);
  });
});

describe("ACP v2 updates", () => {
  it("folds a whole agent message into its reply", () => {
    const result = applyAcpV2Update(
      [],
      { sessionUpdate: "agent_message", messageId: "m1", content: [{ type: "text", text: "hello" }] },
      ctx(),
    );

    expect(result[0]).toMatchObject({ content: "hello", acpMessageId: "m1" });
  });

  it("creates a tool call from its first tool_call_update", () => {
    const result = applyAcpV2Update(
      [],
      { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Read file", status: "completed" },
      ctx(),
    );

    expect(result[0].tools?.[0]).toMatchObject({ id: "t1", name: "Read file", status: "completed" });
  });

  it("reads a v2 plan_update items plan", () => {
    const result = applyAcpV2Update(
      [],
      {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "p1",
          entries: [{ content: "Check the tests", status: "pending", priority: "high" }],
        },
      },
      ctx(),
    );

    expect(result[0].plan?.[0]).toMatchObject({ content: "Check the tests", status: "pending" });
  });

  it("takes a whole agent thought update", () => {
    const result = applyAcpV2Update(
      [],
      { sessionUpdate: "agent_thought", messageId: "m2", content: [{ type: "text", text: "thinking" }] },
      ctx(),
    );

    expect(result[0].thinking).toBe("thinking");
  });

  it("appends a tool_call_content_chunk to its tool", () => {
    const withTool = applyAcpV2Update(
      [],
      { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Read file", status: "running" },
      ctx(),
    );
    const result = applyAcpV2Update(
      withTool,
      {
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: "t1",
        content: { type: "content", content: { type: "text", text: "output" } },
      },
      ctx(),
    );

    expect(result[0].tools?.[0].details?.length).toBe(1);
  });

  it("clears the open plan only when its plan id is removed", () => {
    const withPlan = applyAcpV2Update(
      [],
      {
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: "p1", entries: [{ content: "Step", status: "pending", priority: "high" }] },
      },
      ctx(),
    );
    const other = applyAcpV2Update(withPlan, { sessionUpdate: "plan_removed", planId: "other" }, ctx());
    expect(other[0].plan).toBeDefined();

    const result = applyAcpV2Update(withPlan, { sessionUpdate: "plan_removed", planId: "p1" }, ctx());
    expect(result[0].plan).toBeUndefined();
  });
});

describe("permission requests", () => {
  const request = {
    requestId: "perm-1",
    toolCall: { toolCallId: "t-9", title: "Run rm -rf build", kind: "execute", rawInput: { command: "rm -rf build" } },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  };

  it("turns a permission request into an action card with the agent's own choices", () => {
    const result = applyPermissionRequest([], request, ctx());

    expect(result[0].actionCard).toMatchObject({
      sessionId: "s-1",
      prompt: "Run rm -rf build",
      toolName: "execute",
      commandSnippet: "rm -rf build",
      status: "pending",
      requestId: "perm-1",
    });
    expect(result[0].actionCard?.options?.map((o) => o.optionId)).toEqual(["allow", "reject"]);
  });

  it("carries a v2 description and the command's folder onto the card", () => {
    const v2 = {
      requestId: "perm-2",
      title: "Run the tests?",
      description: "Runs the suite in the project folder.",
      toolCall: {
        toolCallId: "t-10",
        title: "Run the tests?",
        kind: "execute",
        rawInput: { command: "cargo test", cwd: "/w" },
      },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    };

    const result = applyPermissionRequest([], v2, ctx());

    expect(result[0].actionCard?.prompt).toContain("Runs the suite");
    expect(result[0].actionCard?.prompt).toContain("/w");
    expect(result[0].actionCard?.commandSnippet).toBe("cargo test");
  });

  it("records the chosen option and whether it allowed or rejected", () => {
    const withCard = applyPermissionRequest([], request, ctx());
    const cardId = withCard[0].actionCard!.id;

    const allowed = resolvePermissionCard(withCard, cardId, "allow");
    const rejected = resolvePermissionCard(withCard, cardId, "reject");

    expect(allowed[0].actionCard).toMatchObject({ status: "approved", chosenOptionId: "allow" });
    expect(rejected[0].actionCard).toMatchObject({ status: "rejected", chosenOptionId: "reject" });
  });

  it("starts a new reply for text that follows an answered card", () => {
    const c = ctx();
    const withCard = applyPermissionRequest([], request, c);
    const answered = resolvePermissionCard(withCard, withCard[0].actionCard!.id, "allow");

    const result = applyAcpUpdate(answered, text("Removed it."), c);

    expect(result).toHaveLength(2);
    expect(result[1].content).toBe("Removed it.");
  });

  it("closing a turn rejects a card that was never answered", () => {
    const withCard = applyPermissionRequest([], request, ctx());

    expect(closeTurn(withCard)[0].actionCard?.status).toBe("rejected");
  });

  it("never confuses numeric and string JSON-RPC ids when cancelling an approval", () => {
    const c = ctx();
    const one = applyPermissionRequest([], { ...request, requestId: 7 }, c);
    const both = applyPermissionRequest(one, { ...request, requestId: "7" }, c);
    const remaining = cancelPermissionRequest(both, 7);
    expect(remaining.map((m) => m.actionCard?.status)).toEqual(["rejected", "pending"]);
    expect(cancelPermissionRequest(remaining, 7)).toBe(remaining);
    expect(cancelPermissionRequest(remaining, "7")[1].actionCard?.status).toBe("rejected");
  });

  it("keeps a v2 permission actionable across foreground idle and later prompts until cancelled", () => {
    const c = ctx();
    const v2 = { ...request, protocol: "v2" as const };
    const withCard = applyPermissionRequest([], v2, c);
    const idle = closeTurn(withCard, 1001, "end_turn", true);
    expect(idle[0].actionCard?.status).toBe("pending");
    const next: ChatMessage[] = [...idle, { id: "next", role: "user", content: "continue", timestamp: 1002 }];
    expect(isAwaitingPermission(next)).toBe(true);
    expect(applyPermissionRequest(next, v2, c)).toBe(next);
    expect(isAwaitingPermission(cancelPermissionRequest(next, v2.requestId))).toBe(false);
    expect(isAwaitingPermission(settlePermissionCards(next))).toBe(false);
  });

  it("settling the permission cards leaves a request that was never answered unanswered, wherever it sits", () => {
    const user: ChatMessage = { id: "u", role: "user", content: "hi", timestamp: 1 };
    const withCard = applyPermissionRequest([user], request, ctx());
    const older = applyPermissionRequest(
      [...withCard, { id: "u2", role: "user", content: "next", timestamp: 2 }],
      { ...request, requestId: "other-request" },
      ctx(),
    );

    const settled = settlePermissionCards(older);

    expect(settled.flatMap((m) => (m.actionCard ? [m.actionCard.status] : []))).toEqual(["rejected", "rejected"]);
    expect(settled.flatMap((m) => (m.actionCard ? [m.actionCard.chosenOptionId] : []))).toEqual([undefined, undefined]);
  });

  it("settles only the named card when Stop answered it", () => {
    const ids = ctx();
    const first = applyPermissionRequest([], request, ids);
    const both = applyPermissionRequest(first, { ...request, requestId: "second" }, ids);
    const [one, two] = both.map((m) => m.actionCard!);

    const settled = settlePermissionCards(both, one.id);

    expect(settled.map((m) => m.actionCard?.status)).toEqual(["rejected", "pending"]);
    expect(settled[1].actionCard).toBe(two);
    expect(settlePermissionCards(settled, one.id)).toBe(settled);
  });

  it("settling the permission cards keeps answered cards and returns the same list when none waits", () => {
    const withCard = applyPermissionRequest([], request, ctx());
    const answered = resolvePermissionCard(withCard, withCard[0].actionCard!.id, "allow");

    expect(settlePermissionCards(answered)).toBe(answered);
    expect(settlePermissionCards(answered)[0].actionCard).toMatchObject({ status: "approved", chosenOptionId: "allow" });
  });

  it("keeps an earlier unanswered request when the agent asks again", () => {
    const c = ctx();
    const first = applyPermissionRequest([], request, c);
    const both = applyPermissionRequest(first, { ...request, requestId: "perm-2" }, c);

    expect(both.map((m) => m.actionCard?.requestId)).toEqual(["perm-1", "perm-2"]);
    expect(pendingCardsInTurn(both).map((card) => card.requestId)).toEqual(["perm-1", "perm-2"]);
  });

  it("shows one card when the same request arrives twice", () => {
    const c = ctx();
    const once = applyPermissionRequest([], request, c);
    const twice = applyPermissionRequest(once, request, c);

    expect(twice).toHaveLength(1);
    expect(twice[0].actionCard?.requestId).toBe("perm-1");
    expect(pendingCardsInTurn(twice)).toHaveLength(1);
  });

  it("shows a new card when a reopened agent reuses an answered request's id", () => {
    // JSON-RPC ids restart with each agent process, so an id seen in an
    // earlier, answered turn says nothing about a request now.
    const c = ctx();
    const answered = applyPermissionRequest([], request, c).map((m) =>
      m.actionCard ? { ...m, actionCard: { ...m.actionCard, status: "approved" as const } } : m,
    );
    const user: ChatMessage = { id: "u-2", role: "user", content: "go on", timestamp: 2 };

    const messages = applyPermissionRequest([...answered, user], request, c);

    expect(pendingCardsInTurn(messages).map((card) => card.requestId)).toEqual(["perm-1"]);
  });

  it("notes on a waiting card that the mode changed after it was asked", () => {
    const c = ctx();
    const withCard = applyPermissionRequest([], request, c);
    const answered = resolvePermissionCard(withCard, withCard[0].actionCard!.id, "allow");

    const askedBefore = new Set([withCard[0].actionCard!.id]);

    expect(noteModeChange(withCard, askedBefore)[0].actionCard?.modeChanged).toBe(true);
    expect(noteModeChange(answered, askedBefore)[0].actionCard?.modeChanged).toBeUndefined();
  });

  it("leaves a card asked after the mode change unmarked", () => {
    // The agent may ask while set_mode is in flight: that request is in the new mode.
    const c = ctx();
    const first = applyPermissionRequest([], request, c);
    const askedBefore = new Set([first[0].actionCard!.id]);
    const both = applyPermissionRequest(first, { ...request, requestId: "perm-2" }, c);

    const noted = noteModeChange(both, askedBefore);

    expect(noted.map((m) => m.actionCard?.modeChanged)).toEqual([true, undefined]);
  });

  it("closing a turn closes every unanswered request, not only the last one", () => {
    const c = ctx();
    const both = applyPermissionRequest(applyPermissionRequest([], request, c), { ...request, requestId: "perm-2" }, c);

    const closed = closeTurn(both);

    expect(closed.map((m) => m.actionCard?.status)).toEqual(["rejected", "rejected"]);
    expect(pendingCardsInTurn(closed)).toEqual([]);
  });

  it("finds only the current turn's unanswered cards", () => {
    const c = ctx();
    const earlier = applyPermissionRequest([], request, c);
    const user: ChatMessage = { id: "u-2", role: "user", content: "next", timestamp: 2 };
    const messages = applyPermissionRequest([...earlier, user], { ...request, requestId: "perm-2" }, c);

    expect(pendingCardsInTurn(messages).map((card) => card.requestId)).toEqual(["perm-2"]);
    expect(isAwaitingPermission(messages)).toBe(true);
    expect(isAwaitingPermission([...earlier, user])).toBe(false);
  });
});

describe("closeTurn", () => {
  const tool = (id: string, status: ToolExecution["status"]): ToolExecution => ({ id, name: id, status });
  const reply = (id: string, tools: ToolExecution[]): ChatMessage => ({
    id,
    role: "agent",
    content: "",
    timestamp: 1,
    tools,
  });

  it("leaves a running tool running, rejects an unanswered card and completes the last reply", () => {
    const messages: ChatMessage[] = [
      reply("a-1", [tool("t-done", "completed"), tool("t-running", "running")]),
      {
        ...reply("a-2", [tool("t-failed", "failed"), tool("t-running-2", "running")]),
        actionCard: {
          id: "act-1",
          sessionId: "s-1",
          title: "Permission requested",
          prompt: "Run the tests",
          status: "pending",
          timestamp: 1,
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          requestId: "perm-1",
        },
      },
    ];

    const closed = closeTurn(messages);

    expect(closed.flatMap((m) => m.tools?.map((t) => [t.id, t.status]) ?? [])).toEqual([
      ["t-done", "completed"],
      ["t-running", "running"],
      ["t-failed", "failed"],
      ["t-running-2", "running"],
    ]);
    expect(closed[0].isComplete).toBeUndefined();
    expect(closed[1].actionCard?.status).toBe("rejected");
    expect(closed[1].isComplete).toBe(true);
    expect(messages[0].tools?.map((t) => t.status)).toEqual(["completed", "running"]);
  });
});

describe("closeImportedTurn", () => {
  const tool = (id: string, status: ToolExecution["status"]): ToolExecution => ({ id, name: id, status });
  const reply = (id: string, tools: ToolExecution[]): ChatMessage => ({
    id,
    role: "agent",
    content: "",
    timestamp: 1,
    tools,
  });

  it("settles the last turn of a replay whose tool call and request never finished", () => {
    const c = ctx();
    let messages = applyReplayUpdate([], userChunk("run the tests", "m-1"), c);
    messages = applyReplayUpdate(
      messages,
      { sessionUpdate: "tool_call", toolCallId: "t-1", title: "pnpm test", status: "in_progress" },
      c,
    );
    messages = applyPermissionRequest(
      messages,
      {
        requestId: "perm-1",
        toolCall: { toolCallId: "t-1", title: "Run the tests", kind: "execute" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
      c,
    );

    const closed = closeImportedTurn(messages);
    const last = closed[closed.length - 1];

    expect(last.isComplete).toBe(true);
    expect(last.actionCard?.status).toBe("rejected");
    expect(last.tools?.map((t) => t.status)).toEqual(["failed"]);
    expect(pendingCardsInTurn(closed)).toEqual([]);
    expect(messages[messages.length - 1].tools?.map((t) => t.status)).toEqual(["running"]);
  });

  it("settles running tools as failed and leaves settled ones alone", () => {
    const messages = [
      reply("a-1", [tool("t-done", "completed"), tool("t-running", "running")]),
      reply("a-2", [tool("t-failed", "failed"), tool("t-running-2", "running")]),
    ];

    const closed = closeImportedTurn(messages);

    expect(closed.flatMap((m) => m.tools?.map((t) => [t.id, t.status]) ?? [])).toEqual([
      ["t-done", "completed"],
      ["t-running", "failed"],
      ["t-failed", "failed"],
      ["t-running-2", "failed"],
    ]);
    expect(messages[0].tools?.map((t) => t.status)).toEqual(["completed", "running"]);
  });
});

const userChunk = (t: string, messageId?: string) => ({
  sessionUpdate: "user_message_chunk",
  content: { type: "text", text: t },
  ...(messageId === undefined ? {} : { messageId }),
});

describe("applyReplayUpdate", () => {
  it("splits a replayed conversation into user and agent turns", () => {
    const c = ctx();
    let messages = applyReplayUpdate([], userChunk("first"), c);
    messages = applyReplayUpdate(messages, text("one"), c);
    messages = applyReplayUpdate(messages, userChunk("second"), c);
    messages = applyReplayUpdate(messages, text("two"), c);

    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "first"],
      ["agent", "one"],
      ["user", "second"],
      ["agent", "two"],
    ]);
    expect(messages.map((m) => m.isComplete)).toEqual([undefined, true, undefined, undefined]);
  });

  it("joins user chunks that share a messageId", () => {
    const c = ctx();
    const first = applyReplayUpdate([], userChunk("Hello", "m-1"), c);
    const result = applyReplayUpdate(first, userChunk(" world", "m-1"), c);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ role: "user", content: "Hello world", replayId: "m-1" });
  });

  it("keeps user chunks with different messageIds apart", () => {
    const c = ctx();
    const first = applyReplayUpdate([], userChunk("one", "m-1"), c);
    const result = applyReplayUpdate(first, userChunk("two", "m-2"), c);

    expect(result.map((m) => m.content)).toEqual(["one", "two"]);
    expect(result.map((m) => m.replayId)).toEqual(["m-1", "m-2"]);
  });

  it("changes nothing for an empty user chunk, not even a closing reply", () => {
    const c = ctx();
    const messages = applyAcpUpdate([], text("still going"), c);

    expect(applyReplayUpdate(messages, userChunk(""), c)).toBe(messages);
  });

  it("shows a non-text block as its file's name", () => {
    const result = applyReplayUpdate(
      [],
      { sessionUpdate: "user_message_chunk", content: { type: "resource_link", uri: "file:///repo/docs/design.md" } },
      ctx(),
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ role: "user", content: "design.md" });
  });

  it("hands agent text and tool calls to the normal reducer", () => {
    const base: ChatMessage[] = [{ id: "u-1", role: "user", content: "go", timestamp: 1 }];
    const toolCall = { sessionUpdate: "tool_call", toolCallId: "t-1", title: "Read", status: "in_progress" };
    // The replay's missing time is its only difference: the rest is the normal reducer's work.
    const withoutTime = (messages: ChatMessage[]) =>
      messages.map(({ hasKnownTime: _hasKnownTime, ...message }) => message);

    expect(withoutTime(applyReplayUpdate(base, text("Done"), ctx()))).toEqual(applyAcpUpdate(base, text("Done"), ctx()));
    expect(withoutTime(applyReplayUpdate(base, toolCall, ctx()))).toEqual(applyAcpUpdate(base, toolCall, ctx()));
  });

  it("marks replayed messages as having no known time", () => {
    const c = ctx();
    const user = applyReplayUpdate([], userChunk("first"), c);
    const messages = applyReplayUpdate(user, text("one"), c);

    expect(messages.map((m) => m.hasKnownTime)).toEqual([false, false]);
  });

  it("leaves a live message's time known", () => {
    const message = applyAcpUpdate([], text("live"), ctx())[0];

    expect(message.hasKnownTime).toBeUndefined();
  });
});

describe("when a turn ends", () => {
  const MIN = 60_000;

  it("stamps the closing reply with the turn-end time", () => {
    const reply = applyAcpUpdate([], text("Done."), { ...ctx(), now: 2 * MIN });

    const [closed] = closeTurn(reply, 40 * MIN);

    expect(closed.isComplete).toBe(true);
    expect(closed.completedAt).toBe(40 * MIN);
    expect(closed.timestamp).toBe(2 * MIN);
  });

  it("keeps the first end time when a turn is closed twice", () => {
    const once = closeTurn(applyAcpUpdate([], text("Done."), ctx()), 5_000);
    expect(closeTurn(once, 9_000)[0].completedAt).toBe(5_000);
  });

  it("gives a replayed reply no end time", () => {
    const replayed = applyReplayUpdate([], text("Earlier."), { ...ctx(), hasKnownTime: false });
    expect(closeImportedTurn(replayed)[0].completedAt).toBeUndefined();
    expect(closeTurn(replayed, 9_000)[0].completedAt).toBeUndefined();
  });
});

describe("OpenCode's compaction", () => {
  const compaction = (status: string, messageId: unknown = "msg-c") => ({
    sessionUpdate: "session_info_update",
    _meta: { "opencode/compaction": { status, messageId, reason: "manual" } },
  });

  it("adds one divider row when a compaction completes", () => {
    const result = applyAcpUpdate([], compaction("completed"), ctx());

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      role: "agent",
      content: "",
      isComplete: true,
      compaction: { messageId: "msg-c" },
    });
  });

  it("ignores a compaction that is only starting, or that names no message", () => {
    const base: ChatMessage[] = [{ id: "u", role: "user", content: "/compact", timestamp: 1 }];

    expect(applyAcpUpdate(base, compaction("started"), ctx())).toBe(base);
    expect(applyAcpUpdate(base, compaction("completed", null), ctx())).toBe(base);
    expect(
      applyAcpUpdate(base, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed" } } }, ctx()),
    ).toBe(base);
  });

  it("keeps one row per compaction when a replay repeats it", () => {
    const c = ctx();
    const once = applyAcpUpdate([], compaction("completed"), c);
    const again = applyAcpUpdate(once, compaction("completed"), c);

    expect(again).toHaveLength(1);
  });

  it("does not make the divider the turn's reply", () => {
    const c = ctx();
    const user: ChatMessage = { id: "u", role: "user", content: "/compact", timestamp: 1 };
    const marked = applyAcpUpdate(applyAcpUpdate([user], compaction("started"), c), compaction("completed"), c);

    const closed = closeTurn(marked, 5, "end_turn");

    expect(closed[closed.length - 1].endedNormally).toBeUndefined();
    expect(closed[closed.length - 1].completedAt).toBeUndefined();
  });

  it("keeps the turn's open replies past a divider", () => {
    const user: ChatMessage = { id: "u", role: "user", content: "go", timestamp: 1 };
    const reply: ChatMessage = { id: "a", role: "agent", content: "working", timestamp: 2 };
    const divider: ChatMessage = {
      id: "c",
      role: "agent",
      content: "",
      timestamp: 3,
      isComplete: true,
      compaction: { messageId: "m" },
    };

    expect(runningTurnReplyIndexes([user, reply, divider])).toEqual([1]);
  });
});

describe("a compaction update", () => {
  const update = (status: string, extra: Record<string, unknown> = {}) => ({
    sessionUpdate: "compaction_update",
    compactionId: "msg-c",
    status,
    ...extra,
  });
  const chunk = (text: string) => ({
    sessionUpdate: "compaction_summary_chunk",
    compactionId: "msg-c",
    content: { type: "text", text },
  });

  it("opens a row while it runs and fills in the streamed summary", () => {
    const c = ctx();
    let messages = applyAcpUpdate([], update("in_progress"), c);
    messages = applyAcpUpdate(messages, chunk("## Obj"), c);
    messages = applyAcpUpdate(messages, chunk("ective"), c);
    messages = applyAcpUpdate(messages, update("completed"), c);

    expect(messages).toHaveLength(1);
    expect(messages[0].compaction).toEqual({ messageId: "msg-c", status: "completed", summary: "## Objective" });
  });

  it("uses the final summary the agent sends, over the streamed one", () => {
    const c = ctx();
    let messages = applyAcpUpdate([], chunk("streamed"), c);
    messages = applyAcpUpdate(messages, update("completed", { summary: [{ type: "text", text: "final" }] }), c);

    expect(messages[0].compaction?.summary).toBe("final");
  });

  it("keeps the agent's error when a compaction fails", () => {
    const [message] = applyAcpUpdate([], update("failed", { error: "Compaction failed" }), ctx());

    expect(message.compaction).toMatchObject({ status: "failed", error: "Compaction failed" });
  });
});

describe("the notes an agent sends in _meta", () => {
  it("shows an OpenCode goal and takes back the empty-command mark", () => {
    const user: ChatMessage = { id: "u", role: "user", content: "/goal set ship it", timestamp: 1, emptyCommandReply: true };
    const messages = applyAcpUpdate(
      [user],
      {
        sessionUpdate: "session_info_update",
        _meta: { "opencode/goal": { id: "g", objective: "ship it", status: "active", rounds: 0, maxRounds: 50, updatedAt: 5 } },
      },
      ctx(),
    );

    expect(messages).toHaveLength(2);
    expect(messages[0].emptyCommandReply).toBeUndefined();
    expect(messages[1].note?.text).toBe("Goal: ship it (round 0/50)");
  });

  it("shows an OpenCode goal that was cleared", () => {
    const [message] = applyAcpUpdate(
      [],
      { sessionUpdate: "session_info_update", _meta: { "opencode/goal": null } },
      ctx(),
    );

    expect(message.note?.text).toBe("Goal cleared");
  });

  it("shows a Qwen goal that arrives as an empty chunk", () => {
    const [message] = applyAcpUpdate(
      [],
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: {
          goalState: {
            v: 1,
            goal: { goalId: "g", revision: 2, objective: "ship it", status: "active", turnCount: 1 },
            activity: "running",
          },
          goalStatus: { kind: "set" },
        },
      },
      ctx(),
    );

    expect(message.note?.text).toBe("Goal: ship it");
  });

  it("shows a hook that ended the turn", () => {
    const [message] = applyAcpUpdate(
      [],
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "" },
        _meta: { source: "stop_hook_notice", stopReason: "no progress" },
      },
      ctx(),
    );

    expect(message.note?.text).toBe("Turn stopped by a hook: no progress");
  });

  it("shows one row for a repeated note", () => {
    const c = ctx();
    const goal = {
      sessionUpdate: "session_info_update",
      _meta: { "opencode/goal": { id: "g", objective: "ship it", status: "active", rounds: 0, maxRounds: 50, updatedAt: 5 } },
    };
    const once = applyAcpUpdate([], goal, c);
    const again = applyAcpUpdate(once, goal, c);

    expect(again).toHaveLength(1);
  });
});

describe("a permission request's tool call", () => {
  const request = (toolCall: Record<string, unknown>) => ({ requestId: 1, toolCall, options: [] });

  it("records the tool call the request is for on the card", () => {
    const [message] = applyPermissionRequest([], request({ toolCallId: "c2", title: "Run" }), ctx());

    expect(message.actionCard?.toolCallId).toBe("c2");
  });

  it("leaves it out when the agent names none, or not as a string", () => {
    expect(applyPermissionRequest([], request({ title: "Run" }), ctx())[0].actionCard).not.toHaveProperty("toolCallId");
    expect(applyPermissionRequest([], request({ toolCallId: 9 }), ctx())[0].actionCard).not.toHaveProperty("toolCallId");
  });

  it("settles only the pending card the agent cancels", () => {
    const c = ctx();
    let messages = applyPermissionRequest([], { requestId: "p-1", toolCall: { title: "One" }, options: [] }, c);
    messages = applyPermissionRequest(messages, { requestId: "p-2", toolCall: { title: "Two" }, options: [] }, c);

    const result = cancelPermissionRequest(messages, "p-1");
    expect(result[0].actionCard).toMatchObject({ status: "rejected" });
    expect(result[0].actionCard?.chosenOptionId).toBeUndefined();
    expect(result[1].actionCard?.status).toBe("pending");
    expect(cancelPermissionRequest(result, "p-1")).toBe(result);
  });
});
