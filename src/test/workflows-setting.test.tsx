import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { WorkflowsSetting } from "../components/settings/WorkflowsSetting";
import { normalizePersistedState } from "../lib/persistence";

describe("the workflows setting", () => {
  it("reads workflows as off unless it is true", () => {
    const settingsOf = (settings: Record<string, unknown>) =>
      normalizePersistedState({ version: 2, settings, recentFolders: [], sessions: [] }).settings;
    expect(settingsOf({}).workflows).toBe(false);
    expect(settingsOf({ workflows: "yes" }).workflows).toBe(false);
    expect(settingsOf({ workflows: true }).workflows).toBe(true);
  });

  it("shows the switch with its label, its state and when a change applies", () => {
    render(<WorkflowsSetting isOn onChange={vi.fn()} />);
    const toggle = screen.getByRole("switch", { name: "Let agents run dynamic workflows" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toHaveClass("focus-ring");
    expect(
      screen.getByText(
        "Turns Claude Code's Ultracode and Qwen Code's Workflow on or off in sessions Zorvo starts, even when the agent itself has them on. Applies to sessions you start or reopen from now on, and does not change the agents' own settings files.",
      ),
    ).toBeInTheDocument();
  });

  it("asks to change to the other state", () => {
    const onChange = vi.fn();
    const { rerender } = render(<WorkflowsSetting isOn onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenLastCalledWith(false);

    rerender(<WorkflowsSetting isOn={false} onChange={onChange} />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenLastCalledWith(true);
  });

  it("pins the thumb to the track's left edge, so only its transform places it", () => {
    // A button centres its content, and an absolute box with no `left` starts where the
    // line would put it: in the middle of the track, which pushed the thumb out of it.
    render(<WorkflowsSetting isOn onChange={() => undefined} />);
    const thumb = screen.getByRole("switch").querySelector("span > span");
    expect(thumb?.className.split(" ")).toContain("left-0");
  });
});
