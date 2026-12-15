import { describe, it, expect } from "vitest";
import { backgroundTasksOf, formatElapsed, runningToolTasks, terminalTaskFor } from "../lib/background-tasks";
import type { V2BackgroundItem, V2SessionRuntime } from "../lib/acp-v2-state";
import type { ChatMessage, Session, ToolExecution } from "../types";

function session(over: Partial<Session>): Session {
  return { id: "s1", name: "Alpha", profileId: "p", cwd: "/w", status: "running", createdAt: 500, ...over };
}

function message(tools: ToolExecution[], over: Partial<ChatMessage> = {}): ChatMessage {
  return { id: "m1", role: "agent", content: "", timestamp: 80_000, tools, ...over };
}

const base = {
  isBusy: () => false,
  busySince: () => undefined,
  needsApproval: () => false,
  transcripts: {},
  processes: [],
  processesReadAt: 100_000,
};

describe("formatElapsed", () => {
  it("formats seconds, minutes and hours", () => {
    expect(formatElapsed(45_000)).toBe("45s");
    expect(formatElapsed(133_000)).toBe("2m 13s");
    expect(formatElapsed(3_840_000)).toBe("1h 04m");
  });
});

describe("runningToolTasks", () => {
  it("lists a running shell tool by its title", () => {
    const tasks = runningToolTasks(
      {
        s1: [
          message([
            {
              id: "t1",
              name: "pnpm test:unit",
              status: "running",
              kind: "execute",
              startedAt: 70_000,
            },
          ]),
        ],
      },
      [session({})],
    );

    expect(tasks).toEqual([
      {
        id: "tool:s1:t1",
        kind: "shell",
        name: "pnpm test:unit",
        detail: "Alpha",
        status: "Running",
        startedAt: 70_000,
        sessionId: "s1",
      },
    ]);
  });

  it("lists a running subagent from the agent's own tool name", () => {
    const tasks = runningToolTasks(
      {
        s1: [
          message([
            {
              id: "t1",
              name: "Explore the auth module",
              status: "running",
              kind: "think",
              providerToolName: "Task",
              startedAt: 70_000,
            },
          ]),
        ],
      },
      [session({})],
    );

    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ kind: "subagent", name: "Explore the auth module" });
  });

  it("lists a subagent by a title that names it, for older adapters", () => {
    const tasks = runningToolTasks(
      { s1: [message([{ id: "t1", name: "Agent: audit the migrations", status: "running", kind: "other" }])] },
      [session({})],
    );

    expect(tasks[0]).toMatchObject({ kind: "subagent", name: "Agent: audit the migrations" });
  });

  it("does not list plain reasoning or a finished tool", () => {
    const tasks = runningToolTasks(
      {
        s1: [
          message([
            { id: "t1", name: "Thinking", status: "running", kind: "think" },
            { id: "t2", name: "pnpm test", status: "completed", kind: "execute" },
            { id: "t3", name: "Read src/App.tsx", status: "running", kind: "read" },
          ]),
        ],
      },
      [session({})],
    );

    expect(tasks).toEqual([]);
  });
it("lists a subagent whose reply an answered permission request closed, while the turn runs", () => {
    const answered = {
      id: "a1", sessionId: "s1", title: "Permission requested", prompt: "Run ls", status: "approved", timestamp: 81_000,
    } as ChatMessage["actionCard"];
    const tasks = runningToolTasks(
      {
        s1: [
          { id: "u1", role: "user", content: "Go", timestamp: 70_000 },
          message([{ id: "t1", name: "Explore", status: "running", kind: "think", providerToolName: "Task" }], { actionCard: answered }),
          message([], { id: "m2" }),
        ],
      },
      [session({})],
    );

    expect(tasks.map((task) => task.id)).toEqual(["tool:s1:t1"]);
  });

  it("does not list a running tool whose reply already finished", () => {
    const tasks = runningToolTasks(
      {
        s1: [
          message(
            [{ id: "t1", name: "pnpm test:unit", status: "running", kind: "execute", startedAt: 70_000 }],
            { isComplete: true },
          ),
        ],
      },
      [session({})],
    );

    expect(tasks).toEqual([]);
  });
});

describe("backgroundTasksOf", () => {
  it("lists a busy agent that needs approval", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({ transport: "acp" })],
      isBusy: () => true,
      busySince: () => 1000,
      needsApproval: () => true,
    });
    expect(tasks).toEqual([
      expect.objectContaining({ id: "agent:s1", kind: "agent", status: "Needs approval", startedAt: 1000, sessionId: "s1" }),
    ]);
  });

  it("falls back to createdAt when a busy agent has no busySince", () => {
    const tasks = backgroundTasksOf({ ...base, sessions: [session({ transport: "acp" })], isBusy: () => true });
    expect(tasks[0]).toMatchObject({ status: "Working", startedAt: 500 });
  });

  it("skips idle agents", () => {
    expect(backgroundTasksOf({ ...base, sessions: [session({ transport: "acp" })] })).toEqual([]);
  });

  it("lists processes as shell tasks with the session name and ports", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({ status: "idle" })],
      processes: [{ pid: 11, sessionId: "s1", command: "npm run dev", elapsedSecs: 30, ports: [5173] }],
    });
    expect(tasks).toEqual([
      {
        id: "process:11",
        kind: "shell",
        name: "npm run dev",
        detail: "Alpha · localhost:5173",
        status: "Running",
        startedAt: 70_000,
        sessionId: "s1",
        pid: 11,
        ports: [5173],
      },
    ]);
  });

  it("omits the session name when the session is unknown", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [],
      processes: [{ pid: 12, sessionId: "gone", command: "sleep 9", elapsedSecs: 1, ports: [] }],
    });
    expect(tasks[0].detail).toBeUndefined();
  });

  it("lists a running shell tool while no process is known yet", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [message([{ id: "t1", name: "pnpm test:unit", status: "running", kind: "execute", startedAt: 90_000 }])],
      },
    });

    expect(tasks).toEqual([expect.objectContaining({ kind: "shell", name: "pnpm test:unit" })]);
  });

  it("lists a shell tool and its process once, keeping the process row", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [message([{ id: "t1", name: "pnpm test:unit", status: "running", kind: "execute", startedAt: 90_000 }])],
      },
      processes: [{ pid: 11, sessionId: "s1", command: "pnpm test:unit", elapsedSecs: 5, ports: [] }],
    });

    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ id: "process:11", kind: "shell", pid: 11 });
  });

  it("matches a process started while its tool ran, even when the titles differ", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [message([{ id: "t1", name: "Run the unit tests", status: "running", kind: "execute", startedAt: 90_000 }])],
      },
      processes: [{ pid: 11, sessionId: "s1", command: "node /app/pnpm test:unit", elapsedSecs: 5, ports: [] }],
    });

    expect(tasks).toHaveLength(1);
    expect(tasks[0].id).toBe("process:11");
  });

  it("keeps a subagent row when a later process appears", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [
          message([
            {
              id: "t1",
              name: "Explore the auth module",
              status: "running",
              kind: "think",
              providerToolName: "Task",
              startedAt: 90_000,
            },
          ]),
        ],
      },
      processes: [{ pid: 11, sessionId: "s1", command: "node /app/mcp", elapsedSecs: 5, ports: [] }],
    });

    expect(tasks.map((t) => t.kind)).toEqual(["subagent", "shell"]);
  });

  it("does not hide a second running command behind an unrelated process", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [
          message([
            { id: "t1", name: "pnpm test:unit", status: "running", kind: "execute", startedAt: 90_000 },
            { id: "t2", name: "pnpm lint", status: "running", kind: "execute", startedAt: 91_000 },
          ]),
        ],
      },
      processes: [{ pid: 11, sessionId: "s1", command: "node /app/dev", elapsedSecs: 5, ports: [] }],
    });

    expect(tasks.map((t) => t.id)).toEqual(["tool:s1:t1", "tool:s1:t2", "process:11"]);
  });

  it("keeps a background command after its tool call completed", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [message([{ id: "t1", name: "next dev", status: "completed", kind: "execute", startedAt: 90_000 }])],
      },
      processes: [{ pid: 11, sessionId: "s1", command: "node next dev", elapsedSecs: 30, ports: [3000] }],
    });

    expect(tasks).toEqual([expect.objectContaining({ id: "process:11" })]);
  });

  it("does not match a process to a tool in another session", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({ id: "s1" }), session({ id: "s2", name: "Beta" })],
      transcripts: {
        s1: [message([{ id: "t1", name: "pnpm test:unit", status: "running", kind: "execute", startedAt: 90_000 }])],
        s2: [],
      },
      processes: [{ pid: 11, sessionId: "s2", command: "pnpm test:unit", elapsedSecs: 5, ports: [] }],
    });

    expect(tasks.map((t) => t.id)).toEqual(["tool:s1:t1", "process:11"]);
  });

  it("sorts oldest first", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({ transport: "acp" })],
      isBusy: () => true,
      busySince: () => 90_000,
      processes: [{ pid: 1, sessionId: "s1", command: "a", elapsedSecs: 50, ports: [] }],
    });
    expect(tasks.map((t) => t.id)).toEqual(["process:1", "agent:s1"]);
  });
});

describe("ACP v2 background work", () => {
  const runtime = (items: unknown[] | null | undefined): Record<string, V2SessionRuntime> => ({
    s1: {
      children: {},
      background:
        items === undefined || items === null
          ? { reported: false, items: [] }
          : { reported: true, items: items as V2BackgroundItem[] },
      state: { state: "idle" },
    },
  });
  const tool = (id: string, extra: Partial<ToolExecution> = {}): ToolExecution => ({
    id,
    name: `Tool ${id}`,
    status: "running",
    kind: "execute",
    startedAt: 79_000,
    ...extra,
  });
  const terminalMessage = (extra: Record<string, unknown> = {}): ChatMessage =>
    message([], {
      terminal: {
        terminalId: "term-1",
        command: "pnpm dev",
        output: Buffer.from("ready\n").toString("base64"),
        ...extra,
      },
    });

  it("lists terminal and shell tool items from a reported snapshot with cancel only when advertised", () => {
    const transcripts = {
      s1: [
        terminalMessage({ canCancel: true }),
        message([tool("bg-1", { name: "Run dev server", status: "paused", canCancel: true, startedAt: 78_000 })]),
      ],
    };
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts,
      v2: runtime([
        { type: "terminal", terminalId: "term-1" },
        { type: "tool_call", toolCallId: "bg-1" },
        { type: "tool_call", toolCallId: "bg-other" },
        { type: "subagent", sessionId: "child-1" },
        { type: "unknown", rawType: "_x" },
      ]),
    });
    expect(tasks).toEqual([
      expect.objectContaining({
        id: "tool:s1:bg-1",
        kind: "shell",
        name: "Run dev server",
        status: "Paused",
        cancel: { kind: "tool_call", id: "bg-1" },
      }),
      expect.objectContaining({
        id: "v2-terminal:s1:term-1",
        kind: "shell",
        name: "pnpm dev",
        status: "Running",
        cancel: { kind: "terminal", id: "term-1" },
      }),
    ]);

    const withoutCancel = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [
          terminalMessage(),
          message([tool("bg-1", { name: "Run dev server", status: "running" })]),
        ],
      },
      v2: runtime([
        { type: "terminal", terminalId: "term-1" },
        { type: "tool_call", toolCallId: "bg-1" },
      ]),
    });
    expect(withoutCancel).toHaveLength(2);
    expect(withoutCancel.every((task) => task.cancel === undefined)).toBe(true);

    expect(
      backgroundTasksOf({ ...base, sessions: [session({})], transcripts, v2: runtime(undefined) }),
    ).toEqual([]);
    expect(
      backgroundTasksOf({ ...base, sessions: [session({})], transcripts, v2: runtime([{ type: "_x" }]) }),
    ).toEqual([]);
  });

  it("keeps terminal and tool-call ids separate even when the agent reuses the id", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [
          terminalMessage({ terminalId: "same", command: "pnpm dev", canCancel: true }),
          message([tool("same", { name: "Run dev server", kind: "execute", canCancel: true })]),
        ],
      },
      v2: runtime([
        { type: "terminal", terminalId: "same" },
        { type: "tool_call", toolCallId: "same" },
      ]),
    });
    expect(tasks.map((task) => task.id).sort()).toEqual(["tool:s1:same", "v2-terminal:s1:same"]);
  });

  it("merges a v2 shell tool into its matching process row instead of duplicating it", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: {
        s1: [message([tool("t1", { name: "pnpm dev", command: "pnpm dev", status: "running", canCancel: true })])],
      },
      processes: [{ pid: 11, sessionId: "s1", command: "pnpm dev", elapsedSecs: 5, ports: [5173] }],
      v2: runtime([{ type: "tool_call", toolCallId: "t1" }]),
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: "process:11",
      kind: "shell",
      pid: 11,
      ports: [5173],
      cancel: { kind: "tool_call", id: "t1" },
    });
  });

  it("does not list a terminal that has exited", () => {
    const tasks = backgroundTasksOf({
      ...base,
      sessions: [session({})],
      transcripts: { s1: [terminalMessage({ exitStatus: { exitCode: 0 }, canCancel: true })] },
      v2: runtime([{ type: "terminal", terminalId: "term-1" }]),
    });
    expect(tasks).toEqual([]);
  });
});

describe("terminalTaskFor", () => {
  const task = (id: string, sessionId = "s1") => ({
    id, kind: "shell" as const, name: "pnpm dev", status: "Running" as const, startedAt: 1, sessionId,
  });

  it("finds a v2 terminal's state from its task id, keeping colons in the terminal id", () => {
    const state = {
      terminalId: "term:one",
      command: "pnpm dev",
      output: Buffer.from("ready\n").toString("base64"),
      truncated: true as const,
    };
    const messages = [message([], { terminal: state })];
    expect(terminalTaskFor(task("v2-terminal:s1:term:one"), messages)).toEqual({ terminalId: "term:one", state });
  });

  it("recognises a terminal task before its first terminal update", () => {
    expect(terminalTaskFor(task("v2-terminal:s1:term-1"), [])).toEqual({ terminalId: "term-1" });
  });

  it("returns undefined for a tool or process row", () => {
    expect(terminalTaskFor(task("tool:s1:term-1"), [])).toBeUndefined();
    expect(terminalTaskFor(task("process:77"), [])).toBeUndefined();
  });

  it("uses the newest terminal message when a transcript holds more than one", () => {
    const older = { terminalId: "term-1", output: Buffer.from("old").toString("base64") };
    const newer = { terminalId: "term-1", output: Buffer.from("new").toString("base64") };
    const messages = [
      message([], { terminal: older }),
      message([], { terminal: newer }),
    ];
    expect(terminalTaskFor(task("v2-terminal:s1:term-1"), messages)).toEqual({ terminalId: "term-1", state: newer });
  });
});
