import { describe, it, expect } from "vitest";
import { patchMeta } from "../lib/acp-meta";
import { acceptPromptMessage, applyAcpV2Update, applyReplayV2Update } from "../lib/acp-v2-events";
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

  it("binds the optimistic message from a user_message update and keeps its shown content", () => {
    const result = applyAcpV2Update(
      [optimistic("u")],
      { sessionUpdate: "user_message", messageId: "m-user", content: [textBlock("agent copy")] },
      ctx(),
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: "u", acpMessageId: "m-user", content: "shown prompt" });
    expect(result[0].acpPending).toBeUndefined();
  });

  it("binds the optimistic message from the prompt response first", () => {
    const bound = acceptPromptMessage([optimistic("u")], "m-user");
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
    const once = acceptPromptMessage([optimistic("u")], "m-user");
    expect(acceptPromptMessage(once, "m-user")).toBe(once);
  });

  it("binds the newest pending message when an older prompt was never acknowledged", () => {
    const stale = { ...optimistic("u1"), acpMessageId: undefined };
    const fresh = { ...optimistic("u2"), content: "newer prompt" };
    const messages = applyAcpV2Update(
      [stale, fresh],
      { sessionUpdate: "user_message", messageId: "m-new", content: [textBlock("echo")] },
      ctx(),
    );
    expect(messages[0].acpMessageId).toBeUndefined();
    expect(messages[1]).toMatchObject({ acpMessageId: "m-new", content: "newer prompt" });

    const accepted = acceptPromptMessage([stale, fresh], "m-ack");
    expect(accepted[0].acpMessageId).toBeUndefined();
    expect(accepted[1].acpMessageId).toBe("m-ack");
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
    expect(kept[0]).toMatchObject({ content: "shown prompt", acpMessageId: "m-user" });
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
    expect(messages[0].tools?.[0].status).toBe("running");

    messages = applyAcpV2Update(messages, toolUpdate("t", { status: "cancelled" }), c);
    expect(messages[0].tools?.[0].status).toBe("failed");

    messages = applyAcpV2Update(messages, toolUpdate("t", { status: "failed" }), c);
    expect(messages[0].tools?.[0].status).toBe("failed");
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
