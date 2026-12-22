import { describe, it, expect } from "vitest";
import { patchMeta } from "../lib/acp-meta";
import { acceptPromptMessage, applyAcpV2Update, applyReplayV2Update, clearPendingPrompts } from "../lib/acp-v2-events";
import type { AcpReducerContext } from "../lib/acp-events";
import type { ChatMessage } from "../types";

function ctx(): AcpReducerContext {
  let n = 0;
  return { sessionId: "s-1", now: 1000, createId: (prefix) => `${prefix}-${++n}` };
}

const textBlock = (text: string) => ({ type: "text", text });
const agentChunk = (messageId: string, text: string) => ({
  sessionUpdate: "agent_message_chunk",
  messageId,
  content: textBlock(text),
});
const thoughtChunk = (messageId: string, text: string) => ({
  sessionUpdate: "agent_thought_chunk",
  messageId,
  content: textBlock(text),
});
const userChunk = (messageId: string, text: string) => ({
  sessionUpdate: "user_message_chunk",
  messageId,
  content: textBlock(text),
});
const toolUpdate = (toolCallId: string, fields: Record<string, unknown> = {}) => ({
  sessionUpdate: "tool_call_update",
  toolCallId,
  ...fields,
});
const textContent = (text: string) => ({ type: "content", content: textBlock(text) });

function fold(updates: unknown[], apply = applyAcpV2Update, context = ctx()): ChatMessage[] {
  return updates.reduce<ChatMessage[]>((messages, update) => apply(messages, update, context), []);
}

describe("ACP v2 prompt reconciliation", () => {
  const optimistic = (id: string): ChatMessage => ({
    id,
    role: "user",
    content: "shown prompt",
    timestamp: 1,
    acpPending: true,
    acpOptimistic: true,
  });

  it("hides an early echo and merges its metadata only after the correlated response", () => {
    const c = ctx();
    const echo = {
      sessionUpdate: "user_message",
      messageId: "m-user",
      content: [textBlock("hidden context")],
      _meta: { source: "agent", stale: true },
    };
    const before = [{ ...optimistic("u"), attachments: ["file.md"] }];
    const first = applyAcpV2Update(before, echo, c);
    const second = applyAcpV2Update(first, { ...echo, _meta: { stale: null } }, c);
    const unbound = applyAcpV2Update(second, userChunk("m-user", "hidden suffix"), c);
    expect(JSON.stringify(unbound)).toBe(JSON.stringify(before));
    expect(unbound[0].acpMessageId).toBeUndefined();
    const bound = acceptPromptMessage(unbound, "m-user", "u");
    expect(bound).toHaveLength(1);
    expect(bound[0]).toMatchObject({
      id: "u", acpMessageId: "m-user", content: "shown prompt", attachments: ["file.md"], acpMeta: { source: "agent" },
    });
    expect(bound[0].acpMeta).toEqual({ source: "agent" });
    expect(bound[0].acpPending).toBeUndefined();
    expect(unbound[0].acpPending).toBe(true);
  });

  it("binds the optimistic message from the prompt response first", () => {
    const bound = acceptPromptMessage([optimistic("u")], "m-user", "u");
    expect(bound[0]).toMatchObject({ id: "u", acpMessageId: "m-user" });
    expect(bound[0].acpPending).toBeUndefined();

    const updated = applyAcpV2Update(
      bound,
      { sessionUpdate: "user_message", messageId: "m-user", content: [textBlock("agent copy")] },
      ctx(),
    );
    expect(updated).toHaveLength(1);
    expect(updated[0].content).toBe("shown prompt");
  });

  it("acceptPromptMessage does not duplicate an already bound message", () => {
    const once = acceptPromptMessage([optimistic("u")], "m-user", "u");
    expect(acceptPromptMessage(once, "m-user", "u")).toBe(once);
  });

  it.each([["a", "b"], ["b", "a"]])("correlates identical prompts by local id when %s responds before %s", (first, second) => {
    const c = ctx();
    const users = [optimistic("a"), optimistic("b")];
    const echo = (id: string) => ({
      sessionUpdate: "user_message", messageId: "remote-" + id, _meta: { source: id }, content: [textBlock("hidden")],
    });
    const early = applyAcpV2Update(applyAcpV2Update(users, echo("b"), c), echo("a"), c);
    const one = acceptPromptMessage(early, "remote-" + first, first);
    expect(one.find((m) => m.id === second)?.acpPending).toBe(true);
    const both = acceptPromptMessage(one, "remote-" + second, second);
    expect(both.map((m) => [m.id, m.acpMessageId, m.acpMeta, m.content])).toEqual([
      ["a", "remote-a", { source: "a" }, "shown prompt"],
      ["b", "remote-b", { source: "b" }, "shown prompt"],
    ]);
  });

  it("never guesses from an uncorrelated, stale, or conflicting acknowledgment", () => {
    const pending = [optimistic("a"), optimistic("b")];
    expect(acceptPromptMessage(pending, "remote")).toBe(pending);
    expect(acceptPromptMessage(pending, "remote", "stale")).toBe(pending);
    const bound = acceptPromptMessage(pending, "remote", "a");
    expect(acceptPromptMessage(bound, "remote", "b")).toBe(bound);
    expect(acceptPromptMessage(bound, "other", "a")).toBe(bound);
  });

  it("limits unconfirmed metadata to outstanding prompts and honors an explicit clear", () => {
    const c = ctx();
    const first = applyAcpV2Update([optimistic("a")], {
      sessionUpdate: "user_message", messageId: "remote", _meta: { source: "early" },
    }, c);
    const extra = applyAcpV2Update(first, {
      sessionUpdate: "user_message", messageId: "unexpected", _meta: { source: "other" },
    }, c);
    expect(extra).toBe(first);
    const cleared = applyAcpV2Update(extra, {
      sessionUpdate: "user_message", messageId: "remote", _meta: null,
    }, c);
    expect(acceptPromptMessage(cleared, "remote", "a")[0].acpMeta).toBeUndefined();
    expect(acceptPromptMessage(first, "remote", "a")[0].acpMeta).toEqual({ source: "early" });
  });

  it("clears stale correlation state on rejection or disconnect without clearing another pending submission", () => {
    const c = ctx();
    const early = applyAcpV2Update([optimistic("a"), optimistic("b")], {
      sessionUpdate: "user_message", messageId: "remote", _meta: { source: "early" },
    }, c);
    const rejected = clearPendingPrompts(early, "a");
    expect(acceptPromptMessage(rejected, "remote", "a")).toBe(rejected);
    expect(acceptPromptMessage(rejected, "remote", "b")[1].acpMeta).toEqual({ source: "early" });
    const closed = clearPendingPrompts(rejected);
    expect(closed.every((m) => !m.acpPending)).toBe(true);
    expect(clearPendingPrompts(closed)).toBe(closed);
    const resubmitted = [...closed, optimistic("new")];
    expect(acceptPromptMessage(resubmitted, "remote", "new")[2].acpMeta).toBeUndefined();
  });

  it("does not steal replayed or already known user updates for a pending submission", () => {
    const c = ctx();
    const replayed = applyReplayV2Update([optimistic("a")], userChunk("old", "one"), c);
    const changed = applyAcpV2Update(replayed, userChunk("old", " two"), c);
    expect(changed[1]).toMatchObject({ content: "one two", hasKnownTime: false });
    expect(changed[0]).toEqual(optimistic("a"));
  });

  it("appends chunks to a non-optimistic live user message, but keeps an optimistic prompt shown", () => {
    const c = ctx();
    let live = applyAcpV2Update(
      [],
      { sessionUpdate: "user_message", messageId: "u-live", content: [textBlock("hel")] },
      c,
    );
    live = applyAcpV2Update(live, userChunk("u-live", "lo"), c);
    expect(live[0].content).toBe("hello");

    const kept = applyAcpV2Update(
      [optimistic("u")],
      userChunk("m-user", "hidden context"),
      c,
    );
    expect(kept).toEqual([optimistic("u")]);
    const bound = acceptPromptMessage(kept, "m-user", "u");
    expect(applyAcpV2Update(bound, userChunk("m-user", "hidden suffix"), c)).toBe(bound);
  });
});

describe("ACP v2 messages", () => {
  it("appends chunks per message id even when chunks interleave", () => {
    const c = ctx();
    let messages = applyAcpV2Update([], agentChunk("a", "one "), c);
    messages = applyAcpV2Update(messages, agentChunk("b", "two"), c);
    messages = applyAcpV2Update(messages, agentChunk("a", "three"), c);

    expect(messages.map((m) => [m.acpMessageId, m.content])).toEqual([
      ["a", "one three"],
      ["b", "two"],
    ]);
  });

  it("keys user and agent messages by type as well as id", () => {
    const c = ctx();
    let messages = applyAcpV2Update([], userChunk("same", "hi"), c);
    messages = applyAcpV2Update(messages, agentChunk("same", "hello"), c);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "user", acpMessageId: "same", content: "hi" });
    expect(messages[1]).toMatchObject({ role: "agent", acpMessageId: "same", content: "hello" });
  });

  it("shares a reply for an agent message and thought with the same id in either order", () => {
    const shared = fold([
      thoughtChunk("m-1", "Let me "),
      { sessionUpdate: "agent_thought_chunk", messageId: "m-1", content: textBlock("check.") },
      agentChunk("m-1", "Done."),
    ]);

    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({ acpMessageId: "m-1", acpThoughtId: "m-1", thinking: "Let me check.", content: "Done." });

    const textFirst = fold([
      agentChunk("m-2", "Done."),
      { sessionUpdate: "agent_thought", messageId: "m-2", content: [textBlock("Thinking")] },
    ]);
    expect(textFirst).toHaveLength(1);
    expect(textFirst[0]).toMatchObject({ acpMessageId: "m-2", acpThoughtId: "m-2", thinking: "Thinking", content: "Done." });
  });

  it("replaces or clears whole-message content and lets chunks append afterwards", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      { sessionUpdate: "agent_message", messageId: "m", content: [textBlock("A")] },
      c,
    );
    messages = applyAcpV2Update(messages, agentChunk("m", "B"), c);
    expect(messages[0].content).toBe("AB");

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "agent_message", messageId: "m", content: [textBlock("C")] },
      c,
    );
    expect(messages[0].content).toBe("C");

    messages = applyAcpV2Update(messages, agentChunk("m", "D"), c);
    expect(messages[0].content).toBe("CD");

    const cleared = applyAcpV2Update(
      messages,
      { sessionUpdate: "agent_message", messageId: "m", content: [] },
      c,
    );
    expect(cleared[0].content).toBe("");

    const nulled = applyAcpV2Update(
      cleared,
      { sessionUpdate: "agent_message", messageId: "m", content: null },
      c,
    );
    expect(nulled[0].content).toBe("");

    const omitted = applyAcpV2Update(
      nulled,
      { sessionUpdate: "agent_message", messageId: "m", _meta: { "x/y": true } },
      c,
    );
    expect(omitted[0].content).toBe("");
    expect(omitted[0].acpMeta).toEqual({ "x/y": true });
  });

  it("replaces, clears and appends thoughts by id", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      { sessionUpdate: "agent_thought", messageId: "t", content: [textBlock("first")] },
      c,
    );
    messages = applyAcpV2Update(messages, thoughtChunk("t", " second"), c);
    expect(messages[0].thinking).toBe("first second");

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "agent_thought", messageId: "t", content: null },
      c,
    );
    expect(messages[0].thinking).toBeUndefined();
  });

  it("patches message metadata by top-level key", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      { sessionUpdate: "agent_message", messageId: "m", content: [textBlock("hi")], _meta: { a: 1, b: { deep: 1 } } },
      c,
    );
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "agent_message", messageId: "m", _meta: { a: null, b: { deep: 2 }, c: "x" } },
      c,
    );
    expect(messages[0].acpMeta).toEqual({ b: { deep: 2 }, c: "x" });

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "agent_message", messageId: "m", _meta: null },
      c,
    );
    expect(messages[0].acpMeta).toBeUndefined();
  });

  it("marks replayed messages as having no known time and appends their chunks", () => {
    const c = ctx();
    let messages = applyReplayV2Update(
      [],
      { sessionUpdate: "user_message", messageId: "u", content: [] },
      c,
    );
    expect(messages[0]).toMatchObject({ role: "user", acpMessageId: "u", content: "", hasKnownTime: false });

    messages = applyReplayV2Update(messages, userChunk("u", "hello"), c);
    expect(messages[0].content).toBe("hello");

    messages = applyReplayV2Update(
      messages,
      { sessionUpdate: "agent_message", messageId: "a", content: [textBlock("reply")] },
      c,
    );
    expect(messages[1]).toMatchObject({ content: "reply", hasKnownTime: false });
  });

  it("ends the previous reply when a replayed user message starts a new turn", () => {
    const c = ctx();
    let messages = applyReplayV2Update([], agentChunk("a1", "first"), c);
    messages = applyReplayV2Update(
      messages,
      { sessionUpdate: "user_message", messageId: "u1", content: [textBlock("next")] },
      c,
    );

    expect(messages[0].isComplete).toBe(true);
    expect(messages[1]).toMatchObject({ role: "user", content: "next" });
  });
});

describe("ACP v2 tool calls", () => {
  it("creates on first tool_call_update and patches fields with omitted/null/value semantics", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      toolUpdate("t", {
        title: "Run tests",
        name: "Bash",
        kind: "execute",
        status: "pending",
        content: [textContent("starting")],
        locations: [{ path: "/w/a.ts", line: 3 }],
        rawInput: { command: "cargo test" },
        _meta: { "claudeCode": { toolName: "Bash" }, keep: 1 },
      }),
      c,
    );
    expect(messages[0].tools?.[0]).toMatchObject({
      id: "t",
      name: "Run tests",
      providerToolName: "Bash",
      status: "running",
      command: "cargo test",
    });
    expect(messages[0].tools?.[0].details).toHaveLength(1);

    messages = applyAcpV2Update(messages, toolUpdate("t", { status: "in_progress" }), c);
    expect(messages[0].tools?.[0]).toMatchObject({ name: "Run tests", status: "running", command: "cargo test" });

    messages = applyAcpV2Update(
      messages,
      toolUpdate("t", { title: null, content: null, locations: [], rawInput: null, kind: null }),
      c,
    );
    expect(messages[0].tools?.[0]).toMatchObject({ id: "t", name: "Tool", status: "running", providerToolName: "Bash" });
    expect(messages[0].tools?.[0].details).toBeUndefined();
    expect(messages[0].tools?.[0].locations).toBeUndefined();
    expect(messages[0].tools?.[0].command).toBeUndefined();
    expect(messages[0].tools?.[0].kind).toBeUndefined();
  });

  it("patches tool metadata by key and updates the provider name from it", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      toolUpdate("t", { title: "Agent", _meta: { claudeCode: { toolName: "Agent" }, keep: true } }),
      c,
    );
    expect(messages[0].tools?.[0].providerToolName).toBe("Agent");

    messages = applyAcpV2Update(
      messages,
      toolUpdate("t", { _meta: { claudeCode: { toolName: "Task" } } }),
      c,
    );
    expect(messages[0].tools?.[0]).toMatchObject({
      providerToolName: "Task",
      acpMeta: { claudeCode: { toolName: "Task" }, keep: true },
    });

    messages = applyAcpV2Update(messages, toolUpdate("t", { _meta: { claudeCode: null } }), c);
    expect(messages[0].tools?.[0].providerToolName).toBeUndefined();
    expect(messages[0].tools?.[0].acpMeta).toEqual({ keep: true });

    messages = applyAcpV2Update(messages, toolUpdate("t", { name: null }), c);
    expect(messages[0].tools?.[0].providerToolName).toBeUndefined();

    messages = applyAcpV2Update(messages, toolUpdate("t", { _meta: null }), c);
    expect(messages[0].tools?.[0].acpMeta).toBeUndefined();
  });

  it("maps cancelled and paused statuses", () => {
    const c = ctx();
    let messages = applyAcpV2Update([], toolUpdate("t", { title: "Work", status: "paused" }), c);
    expect(messages[0].tools?.[0].status).toBe("paused");

    messages = applyAcpV2Update(messages, toolUpdate("t", { status: "in_progress" }), c);
    expect(messages[0].tools?.[0].status).toBe("running");

    messages = applyAcpV2Update(messages, toolUpdate("t", { status: "cancelled" }), c);
    expect(messages[0].tools?.[0].status).toBe("failed");

    messages = applyAcpV2Update(messages, toolUpdate("t", { status: "failed" }), c);
    expect(messages[0].tools?.[0].status).toBe("failed");
  });

  it("tracks capabilities.cancel with replace/null/omitted semantics and clears it on a final status", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      toolUpdate("t", { title: "Dev server", status: "in_progress", capabilities: { cancel: {} } }),
      c,
    );
    expect(messages[0].tools?.[0].canCancel).toBe(true);

    // Omitted capabilities leaves the capability unchanged.
    messages = applyAcpV2Update(messages, toolUpdate("t", { title: "Dev server 2" }), c);
    expect(messages[0].tools?.[0].canCancel).toBe(true);

    // A concrete object replaces the whole capability.
    messages = applyAcpV2Update(messages, toolUpdate("t", { capabilities: {} }), c);
    expect(messages[0].tools?.[0].canCancel).toBeUndefined();

    messages = applyAcpV2Update(messages, toolUpdate("t", { capabilities: { cancel: {} } }), c);
    expect(messages[0].tools?.[0].canCancel).toBe(true);
    messages = applyAcpV2Update(messages, toolUpdate("t", { capabilities: null }), c);
    expect(messages[0].tools?.[0].canCancel).toBeUndefined();

    messages = applyAcpV2Update(messages, toolUpdate("t", { capabilities: { cancel: {} } }), c);
    messages = applyAcpV2Update(messages, toolUpdate("t", { status: "completed", capabilities: { cancel: {} } }), c);
    expect(messages[0].tools?.[0].canCancel).toBeUndefined();
  });

  it("clears cancel when capabilities is not an object, matching the backend", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      toolUpdate("t", { title: "Dev server", status: "in_progress", capabilities: { cancel: {} } }),
      c,
    );
    messages = applyAcpV2Update(messages, toolUpdate("t", { capabilities: true }), c);
    expect(messages[0].tools?.[0].canCancel).toBeUndefined();
  });

  it("creates an unseen tool from a content chunk and composes chunks with update replacement", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      { sessionUpdate: "tool_call_content_chunk", toolCallId: "t", content: textContent("one") },
      c,
    );
    expect(messages[0].tools?.[0]).toMatchObject({ id: "t", name: "Tool", status: "running" });
    expect(messages[0].tools?.[0].details).toEqual([{ kind: "text", text: "one" }]);

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "tool_call_content_chunk", toolCallId: "t", content: textContent("two") },
      c,
    );
    expect(messages[0].tools?.[0].details?.map((d) => (d.kind === "text" ? d.text : ""))).toEqual(["one", "two"]);

    messages = applyAcpV2Update(messages, toolUpdate("t", { content: [textContent("reset")] }), c);
    expect(messages[0].tools?.[0].details?.map((d) => (d.kind === "text" ? d.text : ""))).toEqual(["reset"]);

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "tool_call_content_chunk", toolCallId: "t", content: textContent("+") },
      c,
    );
    expect(messages[0].tools?.[0].details?.map((d) => (d.kind === "text" ? d.text : ""))).toEqual(["reset", "+"]);
  });
});

describe("ACP v2 plans", () => {
  const items = (planId: string, entries: unknown[]) => ({
    sessionUpdate: "plan_update",
    plan: { type: "items", planId, entries },
  });

  it("replaces the whole plan for the same planId in place", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      items("p1", [
        { content: "One", status: "pending", priority: "high" },
        { content: "Two", status: "in_progress", priority: "low" },
      ]),
      c,
    );
    const id = messages[0].id;
    messages = applyAcpV2Update(
      messages,
      items("p1", [{ content: "One", status: "completed", priority: "high" }]),
      c,
    );

    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe(id);
    expect(messages[0].plan).toEqual([{ content: "One", status: "completed", priority: "high" }]);
  });

  it("keeps track of two plans by planId", () => {
    const c = ctx();
    let messages = applyAcpV2Update([], items("p1", [{ content: "A", status: "pending" }]), c);
    messages = applyAcpV2Update(messages, items("p2", [{ content: "B", status: "pending" }]), c);

    expect(messages.map((m) => m.planId)).toEqual(["p1", "p2"]);
    expect(messages.map((m) => m.plan?.[0]?.content)).toEqual(["A", "B"]);
  });

  it("accepts cancelled entries and clears a known plan when its type is unknown", () => {
    const c = ctx();
    let messages = applyAcpV2Update([], items("p1", [{ content: "Step", status: "cancelled" }]), c);
    expect(messages[0].plan?.[0].status).toBe("cancelled");

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "plan_update", plan: { type: "markdown", planId: "p1", content: "# Plan" } },
      c,
    );
    expect(messages[0].plan).toBeUndefined();
    expect(messages[0].planId).toBe("p1");
  });

  it("ignores plan_removed for an unknown plan and clears its own plan", () => {
    const c = ctx();
    const withPlan = applyAcpV2Update([], items("p1", [{ content: "Step", status: "pending" }]), c);
    const unknown = applyAcpV2Update(withPlan, { sessionUpdate: "plan_removed", planId: "other" }, c);
    expect(unknown).toBe(withPlan);

    const removed = applyAcpV2Update(withPlan, { sessionUpdate: "plan_removed", planId: "p1" }, c);
    expect(removed[0].plan).toBeUndefined();
    expect(removed[0].planId).toBeUndefined();
  });
});

describe("ACP v2 safety", () => {
  it("ignores unknown variants, malformed updates and replay_complete without changing the list", () => {
    const c = ctx();
    const base = fold([agentChunk("m", "hi")]);
    for (const update of [
      null,
      "x",
      { sessionUpdate: "future_update", payload: 1 },
      { sessionUpdate: "replay_complete" },
      { sessionUpdate: "agent_message", content: [textBlock("missing id")] },
      { sessionUpdate: "tool_call_update", title: "missing id" },
      { sessionUpdate: "plan_update", plan: { type: "items", entries: [] } },
    ]) {
      expect(applyAcpV2Update(base, update, c)).toBe(base);
    }
  });
});

describe("patchMeta", () => {
  it("patches one key at a time, removes null keys and clears on null", () => {
    expect(patchMeta(undefined, { a: 1 })).toEqual({ a: 1 });
    expect(patchMeta({ a: 1, b: 2 }, { a: null, c: 3 })).toEqual({ b: 2, c: 3 });
    expect(patchMeta({ a: 1 }, null)).toBeUndefined();
    expect(patchMeta({ a: 1 }, undefined)).toEqual({ a: 1 });
    expect(patchMeta({ a: 1 }, { a: null })).toBeUndefined();
    expect(patchMeta({ a: { x: 1 } }, { a: { y: 2 } })).toEqual({ a: { y: 2 } });
  });
});

describe("ACP v2 notices and compaction", () => {
  it("folds notices into one quiet or warning note row without a capability", () => {
    const c = ctx();
    const base: ChatMessage[] = [{ id: "u", role: "user", content: "go", timestamp: 1 }];
    const warning = {
      sessionUpdate: "notice",
      severity: "warning",
      title: "MCP server unavailable",
      description: "Continuing without it.",
    };
    const once = applyAcpV2Update(base, warning, c);
    expect(once).toHaveLength(2);
    expect(once[1].note).toEqual({
      key: "notice:warning:MCP server unavailable:Continuing without it.",
      text: "MCP server unavailable: Continuing without it.",
      tone: "warning",
    });
    expect(applyAcpV2Update(once, warning, c)).toBe(once);

    const info = applyAcpV2Update([], { sessionUpdate: "notice", severity: "info", title: "Heads up" }, c);
    expect(info[0].note).toMatchObject({ text: "Heads up" });
    expect(info[0].note?.tone).toBeUndefined();

    const unknown = applyAcpV2Update([], { sessionUpdate: "notice", severity: "_custom", title: "From the future" }, c);
    expect(unknown[0].note?.tone).toBeUndefined();

    for (const malformed of [
      { sessionUpdate: "notice", severity: "info" },
      { sessionUpdate: "notice", severity: "info", title: "" },
      { sessionUpdate: "notice", severity: 1, title: "Bad severity" },
    ]) {
      expect(applyAcpV2Update([], malformed, c)).toEqual([]);
    }
  });

  it("folds compaction_update and summary chunks with patch semantics and no capability", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      { sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "in_progress" },
      c,
    );
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "compaction_summary_chunk", compactionId: "cmp-1", content: textBlock("## Obj") },
      c,
    );
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "compaction_summary_chunk", compactionId: "cmp-1", content: textBlock("ective") },
      c,
    );
    expect(messages[0].compaction).toEqual({
      messageId: "cmp-1",
      status: "in_progress",
      summary: "## Objective",
    });

    // A later update may carry only the patch field; omission leaves status unchanged.
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "compaction_update", compactionId: "cmp-1", summary: [textBlock("final")] },
      c,
    );
    expect(messages[0].compaction).toEqual({
      messageId: "cmp-1",
      status: "in_progress",
      summary: "final",
    });

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "completed" },
      c,
    );
    expect(messages[0].compaction?.status).toBe("completed");

    // null clears patch fields; null status resets to in_progress.
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "compaction_update", compactionId: "cmp-1", status: null, summary: null, error: null },
      c,
    );
    expect(messages[0].compaction).toEqual({ messageId: "cmp-1", status: "in_progress" });

    // A summary-only update for a new compaction opens an in_progress row with it.
    const fresh = applyAcpV2Update(
      [],
      { sessionUpdate: "compaction_update", compactionId: "cmp-2", summary: [textBlock("kept")] },
      c,
    );
    expect(fresh[0].compaction).toEqual({ messageId: "cmp-2", status: "in_progress", summary: "kept" });
  });
});

describe("ACP v2 session-directed messages", () => {
  const message = (fields: Record<string, unknown> = {}) => ({
    sessionUpdate: "session_message",
    messageId: "sm-1",
    senderSessionId: "parent",
    recipientSessionId: "child",
    senderMessageId: "sm-out",
    content: [textBlock("Please check ")],
    ...fields,
  });

  it("folds session_message and chunks keyed by type and id, patching participants and content", () => {
    const c = ctx();
    let messages = applyAcpV2Update([], message(), c);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "agent",
      content: "Please check ",
      isComplete: true,
      sessionMessage: {
        messageId: "sm-1",
        senderSessionId: "parent",
        recipientSessionId: "child",
        senderMessageId: "sm-out",
      },
    });
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "session_message_chunk", messageId: "sm-1", content: textBlock("the tests") },
      c,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe("Please check the tests");

    // Omitted participant fields stay; null clears; content replaces or clears.
    messages = applyAcpV2Update(
      messages,
      message({ senderSessionId: null, content: [textBlock("replaced")] }),
      c,
    );
    expect(messages[0].content).toBe("replaced");
    expect(messages[0].sessionMessage?.senderSessionId).toBeUndefined();
    expect(messages[0].sessionMessage?.recipientSessionId).toBe("child");

    messages = applyAcpV2Update(messages, message({ content: [] }), c);
    expect(messages[0].content).toBe("");
    messages = applyAcpV2Update(messages, message({ content: null }), c);
    expect(messages[0].content).toBe("");
  });

  it("does not treat session-directed messages as user messages or as a reply", () => {
    const c = ctx();
    const user: ChatMessage = { id: "u", role: "user", content: "go", timestamp: 1 };
    let messages = applyAcpV2Update([user], message(), c);
    expect(messages.map((m) => m.role)).toEqual(["user", "agent"]);
    expect(messages[1]).not.toHaveProperty("parts");
    messages = applyAcpV2Update(messages, { ...message({ messageId: "sm-2" }), senderSessionId: "child", recipientSessionId: "parent" }, c);
    expect(messages).toHaveLength(3);
    expect(messages[2].sessionMessage).toMatchObject({ senderSessionId: "child", recipientSessionId: "parent" });
  });

  it("bounds session-message ids, participants and content", () => {
    const c = ctx();
    const base = applyAcpV2Update([], message(), c);
    expect(applyAcpV2Update(base, message({ messageId: "x".repeat(201) }), c)).toBe(base);
    expect(applyAcpV2Update(base, message({ senderSessionId: "x".repeat(201) }), c)).toBe(base);
    const big = applyAcpV2Update([], message({ content: [textBlock("x".repeat(60_000))] }), c);
    expect(big[0].content.length).toBe(50_000);
    const chunk = applyAcpV2Update(
      big,
      { sessionUpdate: "session_message_chunk", messageId: "sm-1", content: textBlock("y".repeat(1000)) },
      c,
    );
    expect(chunk[0].content.length).toBeLessThanOrEqual(50_000);
  });

  it("ignores malformed session-directed messages", () => {
    const c = ctx();
    const base = applyAcpV2Update([], message(), c);
    for (const malformed of [
      { sessionUpdate: "session_message" },
      { sessionUpdate: "session_message", messageId: "" },
      { sessionUpdate: "session_message_chunk", messageId: "sm-1", content: { type: "image" } },
    ]) {
      expect(applyAcpV2Update(base, malformed, c)).toEqual(base);
    }
  });
});
