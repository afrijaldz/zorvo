import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { TerminalBlock } from "../components/chat/TerminalBlock";
import type { TerminalState } from "../types";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

function state(extra: Partial<TerminalState> = {}): TerminalState {
  return { terminalId: "term-1", command: "cargo test", output: b64("12 passed\n"), ...extra };
}

describe("TerminalBlock", () => {
  it("shows the command and sanitized output on the terminal ground, with no input", () => {
    const { container } = render(<TerminalBlock state={state({ output: b64("\x1b[32m12 passed\x1b[0m\n") })} />);
    expect(screen.getByText("cargo test")).toBeDefined();
    const output = screen.getByLabelText("Terminal output");
    expect(output.textContent).toBe("12 passed\n");
    expect(output.className).toContain("bg-terminal-bg");
    expect(container.querySelector("input, textarea, button")).toBeNull();
  });

  it("shows the exit status, or that it is still running", () => {
    const { rerender } = render(<TerminalBlock state={state()} />);
    expect(screen.getByText("Running")).toBeDefined();
    rerender(<TerminalBlock state={state({ exitStatus: { exitCode: 0 } })} />);
    expect(screen.getByText("Exit 0")).toBeDefined();
    rerender(<TerminalBlock state={state({ exitStatus: { signal: "SIGTERM" } })} />);
    expect(screen.getByText("SIGTERM")).toBeDefined();
  });

  it("says when there is no output yet and when earlier output was left out", () => {
    const { rerender } = render(<TerminalBlock state={state({ output: undefined })} />);
    expect(screen.getByText("No output yet.")).toBeDefined();
    rerender(<TerminalBlock state={state({ truncated: true })} />);
    expect(screen.getByText("Earlier output was left out.")).toBeDefined();
  });
});
