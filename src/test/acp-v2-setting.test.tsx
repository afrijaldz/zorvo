import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { AcpV2Setting } from "../components/settings/AcpV2Setting";
import { normalizePersistedState } from "../lib/persistence";

describe("the ACP v2 setting", () => {
  it("reads acpV2 as off unless it is true", () => {
    const settingsOf = (settings: Record<string, unknown>) =>
      normalizePersistedState({ version: 2, settings, recentFolders: [], sessions: [] }).settings;
    expect(settingsOf({}).acpV2).toBe(false);
    expect(settingsOf({ acpV2: "yes" }).acpV2).toBe(false);
    expect(settingsOf({ acpV2: true }).acpV2).toBe(true);
  });

  it("shows the preview switch with its state and when it applies", () => {
    render(<AcpV2Setting isOn onChange={vi.fn()} />);
    const toggle = screen.getByRole("switch", { name: "Use ACP v2 when the agent offers it" });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toHaveClass("focus-ring");
    expect(
      screen.getByText(
        "Preview. Agents that select v1, or do not offer v2, stay on v1. Applies to sessions you start or reopen from now on.",
      ),
    ).toBeInTheDocument();
  });

  it("asks to change to the other state", () => {
    const onChange = vi.fn();
    const { rerender } = render(<AcpV2Setting isOn={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenLastCalledWith(true);

    rerender(<AcpV2Setting isOn onChange={onChange} />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });
});
