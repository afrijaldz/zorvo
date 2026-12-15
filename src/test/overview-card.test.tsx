import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { OverviewCard, type OverviewCardProps } from "../components/overview/OverviewCard";
import type { Overview, OverviewTask } from "../lib/session-overview";

const task = (key: string, state: OverviewTask["state"], overrides: Partial<OverviewTask> = {}): OverviewTask => ({
  key,
  kind: "subagent",
  title: `Task ${key}`,
  detail: "Subagent · Explore · 3 steps",
  state,
  status: state === "failed" ? "Failed" : state === "done" ? "Done" : "Working",
  tab: { kind: "subagent", toolId: key },
  ...overrides,
});

const empty: Overview = { tasks: [], finished: [], sources: [], pages: [], files: [], pullRequests: [], runningCount: 0 };

function show(overview: Partial<Overview> = {}, props: Partial<OverviewCardProps> = {}) {
  const handlers = {
    onToggleCollapsed: vi.fn(),
    onShowTab: vi.fn(),
    onOpenTask: vi.fn(),
    onOpenPage: vi.fn(),
    onOpenFile: vi.fn(),
    onOpenUrl: vi.fn(),
    onCancelTask: vi.fn(async () => true),
  };
  render(
    <OverviewCard
      overview={{ ...empty, ...overview }}
      sessionId="s-1"
      agentName="Claude Code"
      changes={{ added: 42, removed: 11 }}
      folderName="agent-desktop"
      branch="agent/redesign-row"
      filesRoot="/w/agent-desktop"
      isCollapsed={false}
      {...handlers}
      {...props}
    />,
  );
  return { card: screen.getByRole("region", { name: "Session overview" }), ...handlers };
}

const pullRequest = (number: number, title: string): Overview["pullRequests"][number] => ({
  branch: `agent/pr-${number}`,
  number,
  title,
  url: `https://github.com/o/r/pull/${number}`,
  state: "open",
  isDraft: false,
  checks: { passing: 5, failing: 0, pending: 0, skipped: 0 },
});

const section = (card: HTMLElement, name: string | RegExp) => within(card).getByRole("region", { name });

describe("OverviewCard", () => {
  it("always shows Environment and Output, and the rest only when they hold something", () => {
    const { card } = show();
    expect(section(card, "Environment")).toBeTruthy();
    expect(within(section(card, /^Output/)).getByText("Nothing yet. Pages and files Claude Code makes in this session show here.")).toBeTruthy();
    expect(within(card).queryByRole("region", { name: /^Running/ })).toBeNull();
    expect(within(card).queryByRole("region", { name: /^Sources/ })).toBeNull();
    expect(within(card).queryByRole("region", { name: /^Pull request/ })).toBeNull();
  });

  it("opens Changes and Files from the environment rows", () => {
    const { card, onShowTab } = show();
    const environment = section(card, "Environment");
    fireEvent.click(within(environment).getByRole("button", { name: /Changes/ }));
    fireEvent.click(within(environment).getByRole("button", { name: /Files/ }));
    expect(onShowTab.mock.calls).toEqual([["changes"], ["files"]]);
    expect(within(environment).getByText("+42")).toHaveClass("text-status-running");
    expect(within(environment).getByText("agent/redesign-row")).toBeTruthy();
  });

  it("shows a background agent as a plain row: no button, nothing to open, its status still read", () => {
    const live = task("bg-1", "running", { tab: undefined, title: "Explore auth", detail: "grep: createSession" });
    const failed = task("bg-2", "failed", { tab: undefined, title: "Write docs", detail: "Subagent" });
    const { card, onOpenTask } = show({ tasks: [live, failed], finished: [task("bg-3", "done", { tab: undefined })], runningCount: 1 });
    const running = section(card, /^Running/);

    expect(within(running).getByText("Explore auth")).toBeTruthy();
    expect(within(running).getByText("grep: createSession")).toBeTruthy();
    expect(within(running).getByText("Failed")).toBeTruthy();
    expect(within(running).queryByRole("button", { name: /Explore auth/ })).toBeNull();
    expect(within(running).queryByRole("button", { name: /Write docs/ })).toBeNull();
    expect(within(running).getByText("Subagent, working.")).toHaveClass("sr-only");
    fireEvent.click(within(running).getByText("Explore auth"));
    expect(onOpenTask).not.toHaveBeenCalled();

    fireEvent.click(within(running).getByRole("button", { name: "1 finished" }));
    expect(within(running).getByText("Task bg-3")).toBeTruthy();
    expect(within(running).queryByRole("button", { name: /Task bg-3/ })).toBeNull();
  });

  it("stops a cancellable background agent from its row and disables Stop while stopping", async () => {
    let finish: (value: boolean) => void = () => {};
    const onCancelTask = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const cancelable = task("bg-c", "running", {
      tab: undefined,
      title: "Audit ACP",
      detail: "read: newest.rs",
      cancel: { kind: "subagent", id: "bg-c" },
    });
    const { card } = show({ tasks: [cancelable], runningCount: 1 }, { onCancelTask });
    const running = section(card, /^Running/);
    const stop = within(running).getByRole("button", { name: "Stop Audit ACP" });
    expect(stop).toHaveTextContent("Stop");

    fireEvent.click(stop);

    expect(onCancelTask).toHaveBeenCalledWith("s-1", cancelable);
    expect(stop).toHaveTextContent("Stopping…");
    expect(stop).toBeDisabled();
    await act(async () => {
      finish(true);
    });
    expect(stop).toBeDisabled();
  });

  it("re-enables Stop after a failed stop and keeps the activity row usable", async () => {
    const onCancelTask = vi.fn(async () => false);
    const cancelable = task("bg-c", "running", {
      tab: undefined,
      title: "Audit ACP",
      detail: "read: newest.rs",
      activities: [{ name: "read", description: "newest.rs" }],
      cancel: { kind: "subagent", id: "bg-c" },
    });
    const { card } = show({ tasks: [cancelable], runningCount: 1 }, { onCancelTask });
    const running = section(card, /^Running/);
    const stop = within(running).getByRole("button", { name: "Stop Audit ACP" });
    const toggle = within(running).getByRole("button", { name: /^Audit ACP/ });

    fireEvent.click(stop);

    expect(onCancelTask).toHaveBeenCalledWith("s-1", cancelable);
    await waitFor(() => expect(stop).not.toBeDisabled());
    expect(stop).toHaveTextContent("Stop");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(running).getByRole("list", { name: "Recent activity of Audit ACP" })).toHaveTextContent("newest.rs");
  });

  it("stops a running background tool from its row", () => {
    const workflow = task("wf", "running", {
      kind: "tool",
      tab: undefined,
      title: "Workflow: Review",
      detail: "Tool",
      status: "Running",
      cancel: { kind: "tool_call", id: "wf" },
    });
    const onCancelTask = vi.fn(async () => true);
    const { card } = show({ tasks: [workflow], runningCount: 1 }, { onCancelTask });
    const running = section(card, /^Running/);

    expect(within(running).getByText("Tool, running.")).toBeInTheDocument();
    fireEvent.click(within(running).getByRole("button", { name: "Stop Workflow: Review" }));

    expect(onCancelTask).toHaveBeenCalledWith("s-1", workflow);
  });

  it("does not offer Stop on a background agent that is waiting for the user", () => {
    const waiting = task("bg-w", "needs-you", {
      tab: undefined,
      title: "Approve deploy",
      detail: "Subagent",
      status: "Needs you",
      cancel: { kind: "subagent", id: "bg-w" },
    });
    const { card } = show({ tasks: [waiting], runningCount: 1 });
    const running = section(card, /^Running/);
    expect(within(running).queryByRole("button", { name: "Stop Approve deploy" })).toBeNull();
  });

  it("opens a background agent's recent activity in place, with no tab to open", () => {
    const live = task("bg-1", "running", {
      tab: undefined,
      title: "Audit ACP",
      detail: "read: newest.rs",
      activities: [
        { name: "grep", description: "old.rs" },
        { name: "read", description: "newest.rs" },
      ],
    });
    const { card, onOpenTask } = show({ tasks: [live], runningCount: 1 });
    const running = section(card, /^Running/);
    const toggle = within(running).getByRole("button", { name: /Audit ACP/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(within(running).queryByText(/old\.rs/)).toBeNull();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(running).getByText(/old\.rs/)).toBeTruthy();
    expect(onOpenTask).not.toHaveBeenCalled();
  });

  it("marks a quiet background agent in the warning tone, with how long, and still lists it as running", () => {
    const quiet = task("bg-q", "running", {
      tab: undefined,
      title: "Explore auth",
      detail: "No activity for 55 min. Last: run_shell_command",
      status: "Quiet",
    });
    const { card } = show({ tasks: [quiet], runningCount: 1 });
    const running = section(card, /^Running/);

    expect(within(running).getByText("Quiet")).toHaveClass("text-status-attention");
    expect(within(running).getByText("No activity for 55 min. Last: run_shell_command")).toBeTruthy();
    // The row cuts both lines to fit: hovering it gives them whole.
    expect(within(running).getByTitle("Explore auth: No activity for 55 min. Last: run_shell_command")).toBeTruthy();
    // The visible word is read anyway; the status is not spoken a second time.
    expect(within(running).queryByText("Subagent, quiet.")).toBeNull();
    expect(within(running).queryByRole("button")).toBeNull();
  });

  it("opens a task's tab, folds the finished ones, and keeps a failed one in sight", () => {
    const { card, onOpenTask } = show({
      tasks: [task("live", "running"), task("broke", "failed")],
      finished: [task("done", "done")],
      runningCount: 1,
    });
    const running = section(card, /^Running/);
    expect(within(running).getByText("Failed")).toHaveClass("text-danger");
    expect(within(running).queryByText("Task done")).toBeNull();

    fireEvent.click(within(running).getByRole("button", { name: "1 finished" }));
    expect(within(running).getByText("Task done")).toBeTruthy();

    fireEvent.click(within(running).getByRole("button", { name: /^Open Task live/ }));
    expect(onOpenTask).toHaveBeenCalledWith({ kind: "subagent", toolId: "live" });
  });

  it("calls the section Finished when nothing is at work", () => {
    const { card } = show({ finished: [task("a", "done"), task("b", "done")] });
    expect(section(card, /^Finished/)).toBeTruthy();
    expect(within(card).queryByRole("region", { name: /^Running/ })).toBeNull();
  });

  it("shows five rows of a section and the rest on Show N more", () => {
    const sources = Array.from({ length: 7 }, (_, index) => ({ path: `/w/agent-desktop/f${index}.ts`, isImage: false }));
    const { card } = show({ sources });
    const listed = section(card, /^Sources/);
    expect(within(listed).getAllByRole("button", { name: /^f\d\.ts/ })).toHaveLength(5);
    fireEvent.click(within(listed).getByRole("button", { name: "Show 2 more" }));
    expect(within(listed).getAllByRole("button", { name: /^f\d\.ts/ })).toHaveLength(7);
  });

  it("opens an image source at full size", async () => {
    const { card } = show({ sources: [{ path: "/tmp/paste-1.png", isImage: true }] });

    fireEvent.click(within(section(card, /^Sources/)).getByRole("button", { name: /paste-1\.png/ }));

    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.querySelector("img")?.getAttribute("src")).toContain("paste-1.png"));
  });

  it("opens a file source from outside the folder in the attachment viewer", async () => {
    const { card, onOpenFile } = show({ sources: [{ path: "/Users/me/Downloads/report.pdf", isImage: false }] });

    fireEvent.click(within(section(card, /^Sources/)).getByRole("button", { name: /report\.pdf/ }));

    expect(await screen.findByRole("dialog")).toHaveAccessibleName("report.pdf");
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("opens a file source inside the folder in the Files panel", () => {
    const { card, onOpenFile } = show({ sources: [{ path: "/w/agent-desktop/src/notes.md", isImage: false }] });

    fireEvent.click(within(section(card, /^Sources/)).getByRole("button", { name: /notes\.md/ }));

    expect(onOpenFile).toHaveBeenCalledWith("src/notes.md");
  });

  it("opens a page, a file and the pull request where each belongs", () => {
    const page = { id: "a-1", title: "Session row options", path: "/w/x.html", versions: [{ n: 3, at: Date.now() }] };
    const { card, onOpenPage, onOpenFile, onOpenUrl } = show({
      pages: [page] as unknown as Overview["pages"],
      files: [{ path: "/w/agent-desktop/src/lib/pr-chip.ts", at: Date.now() }],
      pullRequests: [pullRequest(250, "Redesign the session row")],
    });

    fireEvent.click(within(section(card, /^Output/)).getByRole("button", { name: /Session row options/ }));
    fireEvent.click(within(section(card, /^Output/)).getByRole("button", { name: /pr-chip\.ts/ }));
    fireEvent.click(within(section(card, "Pull request")).getByRole("button", { name: /^Open pull request 250 in your browser/ }));

    expect(onOpenPage).toHaveBeenCalledWith("a-1");
    expect(onOpenFile).toHaveBeenCalledWith("src/lib/pr-chip.ts");
    expect(onOpenUrl).toHaveBeenCalledWith("https://github.com/o/r/pull/250");
  });

  it("lists every pull request of the session under Pull requests", () => {
    const { card, onOpenUrl } = show({
      pullRequests: [pullRequest(273, "Add the pull pipeline"), pullRequest(272, "Parse the XML")],
    });
    const listed = section(card, /^Pull requests/);
    expect(within(listed).getByText("2")).toBeTruthy();
    fireEvent.click(within(listed).getByRole("button", { name: /^Open pull request 272 in your browser/ }));
    expect(within(listed).getByRole("button", { name: /^Open pull request 273 in your browser/ })).toBeTruthy();
    expect(onOpenUrl).toHaveBeenCalledWith("https://github.com/o/r/pull/272");
  });

  it("renders inline semantic checks status on open pull request rows", () => {
    const { card } = show({
      pullRequests: [
        { ...pullRequest(368, "Fix notifications"), checks: { passing: 8, failing: 1, pending: 0, skipped: 0 } },
        { ...pullRequest(367, "Add folder menu"), checks: { passing: 6, failing: 0, pending: 2, skipped: 0 } },
        { ...pullRequest(366, "Narrow chat column"), checks: { passing: 9, failing: 0, pending: 0, skipped: 0 } },
      ],
    });
    const listed = section(card, /^Pull requests/);
    const failed = within(listed).getByText("1/9 failed");
    const running = within(listed).getByText("2/8 running");
    const passed = within(listed).getByText("9/9 passed");
    expect(failed.className).toContain("text-danger");
    expect(running.className).toContain("text-status-attention");
    expect(passed.className).toContain("text-status-running");
    expect(running.querySelector("span")).toHaveClass("bg-status-attention", "motion-safe:animate-pulse");
    expect(failed.querySelector("span")).toHaveClass("bg-danger");
    expect(failed.querySelector("span")).not.toHaveClass("motion-safe:animate-pulse");
  });

  it("says a status kept through a failed read is not refreshed", () => {
    const { card } = show({
      pullRequests: [
        { ...pullRequest(369, "Read from before"), stale: true, checks: { passing: 9, failing: 0, pending: 0, skipped: 0 } },
      ],
    });
    const listed = section(card, /^Pull request/);

    expect(within(listed).getByText("· not refreshed")).toBeTruthy();
    expect(within(listed).getByRole("button", { name: /not refreshed/ })).toBeTruthy();
  });

  it("renders nothing when collapsed instead of a floating pill", () => {
    render(
      <OverviewCard
        overview={{ ...empty, runningCount: 3 }}
        sessionId="s-1"
        agentName="Claude Code"
        changes={{ added: 42, removed: 11 }}
        isCollapsed
        onToggleCollapsed={vi.fn()}
        onShowTab={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenPage={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenUrl={vi.fn()}
      />,
    );
    expect(screen.queryByRole("region", { name: "Session overview" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Expand session overview/ })).toBeNull();
  });

  it("renders nothing on a narrow sheet when not floating", () => {
    render(
      <OverviewCard
        overview={{ ...empty, runningCount: 2 }}
        sessionId="s-1"
        agentName="Claude Code"
        changes={{ added: 5, removed: 1 }}
        isCollapsed={false}
        isNarrow
        isFloating={false}
        onToggleCollapsed={vi.fn()}
        onShowTab={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenPage={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenUrl={vi.fn()}
      />,
    );
    expect(screen.queryByRole("region", { name: "Session overview" })).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("collapses from the button beside the Environment heading", () => {
    const { card, onToggleCollapsed } = show();
    fireEvent.click(within(card).getByRole("button", { name: "Collapse session overview" }));
    expect(onToggleCollapsed).toHaveBeenCalledTimes(1);
  });

  it("returns focus to the toggle button when the card folds", () => {
    function Folding() {
      const [isCollapsed, setIsCollapsed] = useState(false);
      const toggleRef = { current: null as HTMLButtonElement | null };
      return (
        <>
          <button
            ref={(node) => {
              toggleRef.current = node;
            }}
            type="button"
            onClick={() => setIsCollapsed((value) => !value)}
          >
            Toggle overview
          </button>
          <OverviewCard
            overview={empty}
            sessionId="s-1"
            agentName="Claude Code"
            changes={{ added: 1, removed: 0 }}
            isCollapsed={isCollapsed}
            onToggleCollapsed={() => setIsCollapsed((value) => !value)}
            returnFocusTo={toggleRef}
            onShowTab={vi.fn()}
            onOpenTask={vi.fn()}
            onOpenPage={vi.fn()}
            onOpenFile={vi.fn()}
            onOpenUrl={vi.fn()}
          />
        </>
      );
    }
    render(<Folding />);

    fireEvent.click(screen.getByRole("button", { name: "Collapse session overview" }));
    expect(screen.queryByRole("region", { name: "Session overview" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Toggle overview" }));
  });

  it("says nothing of the changes while they are read", () => {
    const { card } = show({}, { changes: undefined });
    const row = within(section(card, "Environment")).getByRole("button", { name: /Changes/ });
    expect(row.textContent).toBe("Changes");
  });
});
