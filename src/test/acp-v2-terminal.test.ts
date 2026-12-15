import { describe, expect, it } from "vitest";
import { applyAcpV2Update } from "../lib/acp-v2-events";
import type { AcpReducerContext } from "../lib/acp-events";
import { terminalOutputText, MAX_TERMINAL_BYTES } from "../lib/terminal-output";

const ctx = (): AcpReducerContext => ({ sessionId: "s-1", now: 1, createId: (p) => `${p}-${Math.random()}` });
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

describe("ACP v2 display terminals", () => {
  it("creates a terminal row and folds snapshots, chunks and patch fields", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        command: "cargo test",
        cwd: "/repo",
        size: { cols: 80, rows: 24 },
        output: { data: b64("hello ") },
        capabilities: { cancel: {} },
      },
      c,
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "agent",
      content: "",
      isComplete: true,
      terminal: {
        terminalId: "term-1",
        command: "cargo test",
        cwd: "/repo",
        size: { cols: 80, rows: 24 },
        output: b64("hello "),
        canCancel: true,
      },
    });

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "terminal_output_chunk", terminalId: "term-1", data: b64("world\n") },
      c,
    );
    expect(messages).toHaveLength(1);
    expect(terminalOutputText(messages[0].terminal?.output)).toBe("hello world\n");

    // A later snapshot replaces all bytes received before it.
    messages = applyAcpV2Update(
      messages,
      {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        output: { data: b64("reset") },
      },
      c,
    );
    expect(terminalOutputText(messages[0].terminal?.output)).toBe("reset");

    // Chunks append after the replacement.
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "terminal_output_chunk", terminalId: "term-1", data: b64("+more") },
      c,
    );
    expect(terminalOutputText(messages[0].terminal?.output)).toBe("reset+more");

    // Omitted fields stay; null clears; exit status clears cancel; a concrete value replaces.
    messages = applyAcpV2Update(
      messages,
      {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        cwd: null,
        exitStatus: { exitCode: 0 },
        capabilities: { cancel: {} },
      },
      c,
    );
    expect(messages[0].terminal).toMatchObject({
      command: "cargo test",
      output: b64("reset+more"),
      exitStatus: { exitCode: 0 },
    });
    expect(messages[0].terminal?.cwd).toBeUndefined();
    expect(messages[0].terminal?.canCancel).toBeUndefined();

    messages = applyAcpV2Update(
      messages,
      {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        exitStatus: null,
        command: null,
        output: null,
        capabilities: { cancel: {} },
      },
      c,
    );
    expect(messages[0].terminal?.command).toBeUndefined();
    expect(messages[0].terminal?.output).toBeUndefined();
    expect(messages[0].terminal?.exitStatus).toBeUndefined();
    expect(messages[0].terminal?.canCancel).toBe(true);

    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "terminal_update", terminalId: "term-1", capabilities: { cancel: null } },
      c,
    );
    expect(messages[0].terminal?.canCancel).toBeUndefined();

    messages = applyAcpV2Update(
      messages,
      {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        capabilities: { cancel: {} },
        exitStatus: { signal: "SIGTERM" },
      },
      c,
    );
    expect(messages[0].terminal?.exitStatus).toEqual({ signal: "SIGTERM" });
    expect(messages[0].terminal?.canCancel).toBeUndefined();
  });

  it("decodes independently encoded chunks so split UTF-8 bytes join correctly", () => {
    const c = ctx();
    const bytes = Buffer.from("é", "utf8");
    const first = bytes.subarray(0, 1).toString("base64");
    const second = bytes.subarray(1).toString("base64");
    let messages = applyAcpV2Update(
      [],
      { sessionUpdate: "terminal_output_chunk", terminalId: "t", data: first },
      c,
    );
    expect(messages[0].terminal).toMatchObject({ terminalId: "t", output: first });
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "terminal_output_chunk", terminalId: "t", data: second },
      c,
    );
    expect(terminalOutputText(messages[0].terminal?.output)).toBe("é");
  });

  it("clears cancel when capabilities is not an object, matching the backend", () => {
    const c = ctx();
    let messages = applyAcpV2Update(
      [],
      { sessionUpdate: "terminal_update", terminalId: "t", capabilities: { cancel: {} } },
      c,
    );
    expect(messages[0].terminal?.canCancel).toBe(true);
    messages = applyAcpV2Update(
      messages,
      { sessionUpdate: "terminal_update", terminalId: "t", capabilities: true },
      c,
    );
    expect(messages[0].terminal?.canCancel).toBeUndefined();
  });

  it("ignores malformed terminal updates and invalid base64", () => {
    const c = ctx();
    const base = applyAcpV2Update([], { sessionUpdate: "terminal_update", terminalId: "t", output: { data: b64("ok") } }, c);
    for (const malformed of [
      { sessionUpdate: "terminal_update" },
      { sessionUpdate: "terminal_update", terminalId: "" },
      { sessionUpdate: "terminal_update", terminalId: "t", output: { data: "not base64!" } },
      { sessionUpdate: "terminal_update", terminalId: "t", size: { cols: 0, rows: 5 } },
      { sessionUpdate: "terminal_output_chunk", terminalId: "t", data: "???" },
    ]) {
      expect(applyAcpV2Update(base, malformed, c)).toBe(base);
    }
  });

  it("bounds retained terminal bytes and keeps the newest output", () => {
    const c = ctx();
    const big = "a".repeat(MAX_TERMINAL_BYTES + 10);
    const messages = applyAcpV2Update(
      [],
      { sessionUpdate: "terminal_update", terminalId: "t", output: { data: b64(big) } },
      c,
    );
    const output = messages[0].terminal?.output ?? "";
    expect(Buffer.from(output, "base64").length).toBe(MAX_TERMINAL_BYTES);
    expect(terminalOutputText(output)).toBe("a".repeat(MAX_TERMINAL_BYTES));
    expect(messages[0].terminal?.truncated).toBe(true);
  });

  it("strips escape sequences and makes control or bidi characters visible", () => {
    const { output } = { output: b64("\x1b[31mred\x1b[0m\r\nnext\x1b]0;title\x07 \u202Eend") };
    const text = terminalOutputText(output);
    expect(text).toBe("red\nnext \\u202Eend");
  });
});

describe("ACP v2 terminal input bounds", () => {
  it("caps command, cwd and exit signal lengths", () => {
    const c = ctx();
    const messages = applyAcpV2Update(
      [],
      {
        sessionUpdate: "terminal_update",
        terminalId: "t",
        command: "c".repeat(3000),
        cwd: "d".repeat(3000),
        exitStatus: { signal: "S".repeat(200) },
      },
      c,
    );
    expect(messages[0].terminal?.command?.length).toBe(2000);
    expect(messages[0].terminal?.cwd?.length).toBe(2000);
    expect(messages[0].terminal?.exitStatus?.signal?.length).toBe(80);
  });
});
