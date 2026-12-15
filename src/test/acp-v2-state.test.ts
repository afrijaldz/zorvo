import { describe, expect, it } from "vitest";
import {
  applyV2RuntimeUpdate,
  emptyV2Runtime,
  hasV2BackgroundWork,
  v2ChildTasks,
  type V2SessionRuntime,
} from "../lib/acp-v2-state";

function fold(updates: { update: unknown; childSessionId?: string }[], start = emptyV2Runtime()): V2SessionRuntime {
  return updates.reduce((runtime, next, index) => applyV2RuntimeUpdate(runtime, next.update, { now: 1000 + index, childSessionId: next.childSessionId }), start);
}

describe("ACP v2 runtime subagents", () => {
  it("announces a child and patches its fields, capabilities and state without a capability", () => {
    const runtime = fold([
      {
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Investigator",
          description: "Checks tests",
          capabilities: { cancel: {} },
          state: { state: "running" },
        },
      },
    ]);
    expect(runtime.children["child-1"]).toMatchObject({
      sessionId: "child-1",
      title: "Investigator",
      description: "Checks tests",
      cancel: true,
      state: { state: "running" },
      startedAt: 1000,
      updatedAt: 1000,
    });

    const patched = fold(
      [
        { update: { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Renamed" } },
        { update: { sessionUpdate: "subagent_update", sessionId: "child-1", description: null, capabilities: null } },
      ],
      runtime,
    );
    expect(patched.children["child-1"]).toMatchObject({
      title: "Renamed",
      cancel: false,
      state: { state: "running" },
    });
    expect(patched.children["child-1"].description).toBeUndefined();

    const idle = fold(
      [
        {
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "child-1",
            capabilities: { cancel: {} },
            state: { state: "idle", stopReason: "end_turn" },
          },
        },
      ],
      patched,
    );
    expect(idle.children["child-1"]).toMatchObject({ cancel: true, state: { state: "idle", stopReason: "end_turn" } });
  });

  it("folds a child's own updates into that child and registers nested children", () => {
    const started = fold([
      { update: { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Investigator" } },
    ]);
    const runtime = fold(
      [
        {
          childSessionId: "child-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "Reading " },
          },
        },
        {
          childSessionId: "child-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "notes" },
          },
        },
        {
          childSessionId: "child-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "c1",
            title: "Read notes",
            kind: "read",
            status: "completed",
          },
        },
        {
          childSessionId: "child-1",
          update: { sessionUpdate: "state_update", state: "requires_action" },
        },
        {
          childSessionId: "child-1",
          update: {
            sessionUpdate: "session_message",
            messageId: "sm-1",
            senderSessionId: "parent",
            recipientSessionId: "child-1",
            content: [{ type: "text", text: "Check " }],
          },
        },
        {
          childSessionId: "child-1",
          update: {
            sessionUpdate: "session_message_chunk",
            messageId: "sm-1",
            content: { type: "text", text: "the tests" },
          },
        },
        {
          childSessionId: "child-1",
          update: { sessionUpdate: "subagent_update", sessionId: "grandchild-1", title: "Nested" },
        },
      ],
      started,
    );
    const child = runtime.children["child-1"];
    expect(child.lastText).toBe("Reading notes");
    expect(child.activities).toEqual([{ name: "Read notes", description: "read", at: 1002 }]);
    expect(child.state).toEqual({ state: "requires_action" });
    expect(child.lastMessage).toMatchObject({ messageId: "sm-1", senderSessionId: "parent", recipientSessionId: "child-1", text: "Check the tests" });
    expect(runtime.children["grandchild-1"]).toMatchObject({ sessionId: "grandchild-1", parentSessionId: "child-1", title: "Nested" });
  });

  it("ignores malformed subagent updates and keeps state isolated per app session", () => {
    const runtime = emptyV2Runtime();
    expect(applyV2RuntimeUpdate(runtime, { sessionUpdate: "subagent_update" }, { now: 1 })).toBe(runtime);
    expect(applyV2RuntimeUpdate(runtime, { sessionUpdate: "subagent_update", sessionId: "" }, { now: 1 })).toBe(runtime);
    expect(applyV2RuntimeUpdate(runtime, null, { now: 1 })).toBe(runtime);
  });

  it("offers child cancel only for working children that advertise cancel", () => {
    const runtime = fold([
      {
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-c",
          title: "Cancelable",
          capabilities: { cancel: {} },
          state: { state: "running" },
        },
      },
    ]);
    expect(v2ChildTasks(runtime)?.tasks[0].cancel).toEqual({ kind: "subagent", id: "child-c" });

    const idleWithBackground = fold(
      [
        {
          childSessionId: "child-c",
          update: {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
            background: [{ type: "terminal", terminalId: "term-1" }],
          },
        },
      ],
      runtime,
    );
    expect(v2ChildTasks(idleWithBackground)?.tasks[0]).toMatchObject({ status: "working" });
    expect(v2ChildTasks(idleWithBackground)?.tasks[0].cancel).toBeUndefined();

    const noCapability = fold([
      {
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-n",
          title: "No cancel",
          state: { state: "running" },
        },
      },
    ]);
    expect(v2ChildTasks(noCapability)?.tasks[0].cancel).toBeUndefined();
  });

  it("clears cancel for a non-object capabilities value, matching the backend", () => {
    const runtime = fold([
      { update: { sessionUpdate: "subagent_update", sessionId: "child-1", capabilities: { cancel: {} } } },
      { update: { sessionUpdate: "subagent_update", sessionId: "child-1", capabilities: true } },
    ]);
    expect(runtime.children["child-1"].cancel).toBe(false);
  });
});


describe("ACP v2 runtime background snapshots", () => {
  it("records a background snapshot from state_update with known and unknown items", () => {
    const runtime = fold([
      {
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
          background: [
            { type: "terminal", terminalId: "term-1" },
            { type: "tool_call", toolCallId: "tool-1" },
            { type: "subagent", sessionId: "child-1" },
            { type: "_future" },
          ],
        },
      },
    ]);
    expect(runtime.background.reported).toBe(true);
    expect(runtime.background.items).toEqual([
      { type: "terminal", terminalId: "term-1" },
      { type: "tool_call", toolCallId: "tool-1" },
      { type: "subagent", sessionId: "child-1" },
      { type: "unknown", rawType: "_future" },
    ]);
    expect(hasV2BackgroundWork(runtime)).toBe(true);

    const empty = fold([{ update: { sessionUpdate: "state_update", state: "idle", background: [] } }]);
    expect(empty.background).toEqual({ reported: true, items: [] });
    expect(hasV2BackgroundWork(empty)).toBe(false);

    const omitted = fold([{ update: { sessionUpdate: "state_update", state: "running" } }], runtime);
    expect(omitted.background).toEqual({ reported: false, items: [] });
    expect(hasV2BackgroundWork(omitted)).toBe(false);

    const cleared = fold([{ update: { sessionUpdate: "state_update", state: "idle", background: null } }], runtime);
    expect(cleared.background).toEqual({ reported: false, items: [] });
    expect(hasV2BackgroundWork(cleared)).toBe(false);

    const unknownOnly = fold([{ update: { sessionUpdate: "state_update", state: "idle", background: [{ type: "_x" }] } }]);
    expect(hasV2BackgroundWork(unknownOnly)).toBe(true);
  });

  it("keeps a child with a reported background snapshot and clears it when omitted", () => {
    const runtime = fold([
      {
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-bg",
          title: "Worker",
          state: { state: "running" },
        },
      },
      {
        childSessionId: "child-bg",
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
          background: [{ type: "terminal", terminalId: "term-1" }, { type: "_future" }],
        },
      },
    ]);
    expect(runtime.children["child-bg"].background).toEqual({
      reported: true,
      items: [
        { type: "terminal", terminalId: "term-1" },
        { type: "unknown", rawType: "_future" },
      ],
    });
    expect(v2ChildTasks(runtime)?.tasks).toEqual([
      expect.objectContaining({ id: "child-bg", label: "Worker", status: "working" }),
    ]);

    const cleared = fold(
      [
        {
          childSessionId: "child-bg",
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        },
      ],
      runtime,
    );
    expect(cleared.children["child-bg"].background).toEqual({ reported: false, items: [] });
    expect(v2ChildTasks(cleared)).toBeNull();
  });

  it("turns listed or working children into background agent tasks", () => {
    const runtime = fold([
      { update: { sessionUpdate: "subagent_update", sessionId: "child-run", title: "Runner", state: { state: "running" } } },
      {
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "child-done",
          title: "Finished",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
      {
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          background: [
            { type: "tool_call", toolCallId: "t1" },
            { type: "subagent", sessionId: "child-done" },
          ],
        },
      },
      { childSessionId: "child-run", update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "working" } } },
    ]);
    const tasks = v2ChildTasks(runtime);
    expect(tasks?.tasks.map((task) => [task.id, task.label, task.status])).toEqual([
      ["child-run", "Runner", "working"],
      ["child-done", "Finished", "done"],
    ]);
    expect(tasks?.tasks[0]).toMatchObject({ isBackground: true, lastActivityAt: expect.any(Number) });
    expect(v2ChildTasks(emptyV2Runtime())).toBeNull();
  });
});
