import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act, fireEvent, within } from "@testing-library/react";
import { closeInspector, openInspectorTab } from "./inspector-helpers";
import { fakeTauriInvoke, type FakeTauriStore } from "./setup";
import App from "../App";
import { TOP_BAR_TRAFFIC_LIGHT_INSET_PX } from "../components/TopBar";

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };

function tauriInternals(): TauriInternals {
  return (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__;
}

function fakeStore(): FakeTauriStore {
  return (window as unknown as { __FAKE_TAURI_STORE__: FakeTauriStore }).__FAKE_TAURI_STORE__;
}

function seedSessions() {
  fakeStore().state.sessions = [
    { id: "s-a", name: "Alpha work", profileId: "claude-code", cwd: "/Users/test/developer/zorvo", status: "terminated", createdAt: 1, transport: "acp" },
    { id: "s-b", name: "Beta work", profileId: "claude-code", cwd: "/Users/test/developer/zorvo", status: "terminated", createdAt: 2, transport: "acp" },
  ];
}

async function renderApp() {
  await act(async () => {
    render(<App />);
  });
}

async function click(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

function header() {
  return within(screen.getAllByRole("banner")[0]);
}

describe("Window chrome wiring", () => {
  afterEach(() => vi.restoreAllMocks());

  it("renames a run's picked session from the top bar, which is a session of its own again", async () => {
    // A run with one listed session left is no run: its winner keeps the id.
    fakeStore().state.sessions = [
      { id: "s-w", name: "Fix the parser", profileId: "claude-code", cwd: "/Users/test/developer/zorvo", status: "terminated", createdAt: 3, transport: "acp", compareRunId: "run-1" },
    ];
    await renderApp();

    await click(header().getByRole("button", { name: "More options" }));
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeDefined();
    expect(screen.getByRole("menuitem", { name: "Archive" })).toBeDefined();
  });

  it("runs the sidebar the full height with the traffic lights in its own header, and the top bar over the chat", async () => {
    seedSessions();
    await renderApp();

    const sidebar = screen.getByRole("complementary");
    const sidebarHeader = sidebar.firstElementChild as HTMLElement;
    expect(sidebarHeader).toHaveClass("h-12");
    expect(sidebarHeader.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(sidebarHeader.style.paddingLeft).toBe(`${TOP_BAR_TRAFFIC_LIGHT_INSET_PX}px`);
    expect(within(sidebarHeader).getByRole("button", { name: "Hide sidebar" })).toBeDefined();
    // The banner comes after the sidebar, in the chat's column, and has no inset of its own.
    const banner = screen.getByRole("banner");
    expect(sidebar.compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(banner.style.paddingLeft).toBe("");

    // Flush edge-to-edge split: sidebar on ground separated by a hairline border, main sheet flush on the stage.
    expect(sidebar).toHaveClass("w-66", "border-r", "border-border", "bg-ground");
    expect(sidebar).not.toHaveClass("bg-surface-1");
    const stage = document.querySelector("[data-stage]") as HTMLElement;
    expect(stage.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(stage).toHaveClass("bg-sheet");
    expect(stage).not.toHaveClass("gap-2", "py-2", "pr-2", "pl-2");
    const sheet = stage.querySelector('[data-sheet="main"]') as HTMLElement;
    expect(sheet).toHaveClass("bg-sheet", "overflow-hidden");
    expect(sheet).not.toHaveClass("rounded-panel");
    expect(sheet.contains(banner)).toBe(true);

    // Hidden, the top bar takes the inset; shown again, the sidebar's header has it back.
    await click(within(sidebarHeader).getByRole("button", { name: "Hide sidebar" }));
    expect(screen.getByRole("banner").style.paddingLeft).toBe(`${TOP_BAR_TRAFFIC_LIGHT_INSET_PX}px`);
    await click(header().getByRole("button", { name: "Show sidebar" }));
    expect((screen.getByRole("complementary").firstElementChild as HTMLElement).style.paddingLeft).toBe(
      `${TOP_BAR_TRAFFIC_LIGHT_INSET_PX}px`,
    );
    expect(screen.getByRole("banner").style.paddingLeft).toBe("");
  });

  it("puts the inspector beside the chat's sheet, not inside it", async () => {
    seedSessions();
    await renderApp();
    await click(await header().findByRole("button", { name: "Inspector" }));

    const inspector = screen.getByRole("region", { name: "Inspector" });
    expect(inspector.parentElement).toBe(document.querySelector("[data-stage]"));
    expect(document.querySelector('[data-sheet="main"]')!.contains(inspector)).toBe(false);
  });

  it("goes back and forward through the sessions the user viewed", async () => {
    seedSessions();
    await renderApp();
    const sessions = within(screen.getByRole("complementary"));

    await click(sessions.getByText("Alpha work"));
    expect(header().getByText("Alpha work")).toBeDefined();

    // Back and Forward show while the sidebar is hidden.
    await click(screen.getByRole("button", { name: "Hide sidebar" }));
    await click(header().getByRole("button", { name: "Back" }));
    expect(header().getByText("Beta work")).toBeDefined();

    await click(header().getByRole("button", { name: "Forward" }));
    expect(header().getByText("Alpha work")).toBeDefined();
  });

  it("shows the folder and branch of the session itself, not of the last chosen workspace", async () => {
    seedSessions();
    await renderApp();

    expect(header().getByText("Beta work")).toBeDefined();
    expect(header().getByText("zorvo")).toBeDefined();
    // The branch is in the session's overview card now, not the top bar.
    const environment = within(screen.getByRole("region", { name: "Session overview" })).getByRole("region", { name: "Environment" });
    expect(await within(environment).findByText("main")).toBeDefined();
    expect(header().queryByLabelText("Branch main")).toBeNull();
    // Open in Finder opens the same folder.
    const spy = vi.spyOn(tauriInternals(), "invoke");
    await click(header().getByRole("button", { name: "More options" }));
    await click(screen.getByRole("menuitem", { name: "Open in Finder" }));
    expect(spy).toHaveBeenCalledWith("reveal_in_finder", { path: "/Users/test/developer/zorvo" }, undefined);
  });

  it("names a worktree session's repository, not the worktree's folder", async () => {
    fakeStore().state.sessions = [
      {
        id: "s-wt",
        name: "Worktree work",
        profileId: "claude-code",
        cwd: "/Users/test/.zorvo/worktrees/fix-parser",
        status: "terminated",
        createdAt: 1,
        transport: "acp",
        worktree: { path: "/Users/test/.zorvo/worktrees/fix-parser", branch: "agent/fix-parser", repoPath: "/Users/test/developer/zorvo" },
      },
    ];
    await renderApp();

    expect(header().getByText("Worktree work")).toBeDefined();
    expect(header().getByText("zorvo")).toBeDefined();
    expect(header().queryByText("fix-parser")).toBeNull();
  });

  it("shows a compare run's task, the folder of its first session and its agent count", async () => {
    const run = { status: "terminated", transport: "acp", name: "Fix the login", compareRunId: "run-1" };
    fakeStore().state.sessions = [
      { ...run, id: "r-1", profileId: "claude-code", cwd: "/Users/test/developer/zorvo", createdAt: 1 },
      { ...run, id: "r-2", profileId: "qwen-code", cwd: "/Users/test/developer/zorvo", createdAt: 2 },
    ];
    await renderApp();
    await click(within(screen.getByRole("complementary")).getByRole("button", { name: /Fix the login.*2 agents/ }));

    expect(header().getByText("Fix the login")).toBeDefined();
    expect(header().getByText("zorvo")).toBeDefined();
    expect(header().getByText("Compare · 2 agents")).toBeDefined();
  });

  it("opens the files of the folder the top bar names, which is the open session's", async () => {
    seedSessions();
    const spy = vi.spyOn(tauriInternals(), "invoke");
    await renderApp();
    // Folding another folder's sessions does not move the session's folder.
    await click(within(screen.getByRole("complementary")).getByRole("button", { name: "titan-investment" }));

    await openInspectorTab("Files");

    expect(spy).toHaveBeenCalledWith(
      "list_directory",
      expect.objectContaining({ root: "/Users/test/developer/zorvo" }),
      undefined,
    );
  });

  it("keeps Files for a session whose folder has left the recents", async () => {
    fakeStore().state.sessions = [
      { id: "s-old", name: "Old work", profileId: "claude-code", cwd: "/Users/test/developer/old-project", status: "terminated", createdAt: 1, transport: "acp" },
    ];
    const spy = vi.spyOn(tauriInternals(), "invoke");
    await renderApp();

    await openInspectorTab("Files");

    expect(spy).toHaveBeenCalledWith(
      "list_directory",
      expect.objectContaining({ root: "/Users/test/developer/old-project" }),
      undefined,
    );
    expect(screen.getByRole("complementary", { name: "Files panel" }).textContent).toContain("old-project");
  });

  it("shows the diff totals as a chip that opens the diff view in the Changes tab's place", async () => {
    seedSessions();
    const stat = (path: string, added: number, removed: number) => ({ path, oldPath: null, kind: "modified", added, removed, isBinary: false });
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) => {
      if (cmd === "session_changes") return Promise.resolve([{ path: "src/app.ts", oldPath: null, kind: "modified" }]);
      if (cmd === "session_diff_stats") return Promise.resolve([stat("src/app.ts", 2800, 30), stat("b.ts", 47, 5)]);
      if (cmd === "session_diff_targets") return Promise.resolve({ base: null });
      return fakeTauriInvoke(cmd, args);
    });
    await renderApp();

    await openInspectorTab("Changes");
    expect(screen.getByRole("complementary", { name: "Changes panel" })).toBeDefined();
    await click(header().getByRole("button", { name: /2,847 lines added, 35 removed/ }));

    expect(screen.getByRole("complementary", { name: "Diff view" })).toBeDefined();
    expect(screen.queryByRole("complementary", { name: "Changes panel" })).toBeNull();

    await click(within(screen.getByRole("complementary", { name: "Diff view" })).getByRole("button", { name: /close/i }));
    expect(screen.queryByRole("complementary", { name: "Diff view" })).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Changes panel" })).toBeNull();
  });

  it("opens the diff view from the chip even when it is already open", async () => {
    seedSessions();
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) => {
      if (cmd === "session_diff_stats") return Promise.resolve([{ path: "a.ts", oldPath: null, kind: "modified", added: 4, removed: 1, isBinary: false }]);
      if (cmd === "session_diff_targets") return Promise.resolve({ base: null });
      return fakeTauriInvoke(cmd, args);
    });
    await renderApp();

    const chip = await header().findByRole("button", { name: /4 lines added, 1 removed/ });
    await click(chip);
    const reads = () => (tauriInternals().invoke as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([cmd]) => cmd === "session_changes").length;
    const readsBefore = reads();
    await click(header().getByRole("button", { name: /4 lines added, 1 removed/ }));

    expect(screen.getByRole("complementary", { name: "Diff view" })).toBeDefined();
    // Asking for the diff again reads it afresh.
    expect(reads()).toBeGreaterThan(readsBefore);
  });

  it("opens the diff view in the chat's place each time, and Shrink brings the chat back", async () => {
    seedSessions();
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) => {
      if (cmd === "session_diff_stats") return Promise.resolve([{ path: "a.ts", oldPath: null, kind: "modified", added: 4, removed: 1, isBinary: false }]);
      if (cmd === "session_diff_targets") return Promise.resolve({ base: null });
      return fakeTauriInvoke(cmd, args);
    });
    await renderApp();
    const chat = () => document.querySelector("article") as HTMLElement;

    await click(await header().findByRole("button", { name: /4 lines added, 1 removed/ }));
    const diffView = () => within(screen.getByRole("complementary", { name: "Diff view" }));
    // The full review opens in the chat's place; Shrink brings the chat back beside it.
    expect(chat().classList.contains("hidden")).toBe(true);
    await click(diffView().getByRole("button", { name: "Shrink diff view" }));
    expect(chat().classList.contains("hidden")).toBe(false);

    await click(diffView().getByRole("button", { name: "Close diff view" }));
    expect(chat().classList.contains("hidden")).toBe(false);
    await click(header().getByRole("button", { name: /4 lines added, 1 removed/ }));
    expect(diffView().getByRole("button", { name: "Shrink diff view" })).toBeDefined();
    expect(chat().classList.contains("hidden")).toBe(true);
  });

  it("shows the session's changes in a tab that takes turns with Files", async () => {
    seedSessions();
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "session_changes"
        ? Promise.resolve([
            { path: "src/app.ts", oldPath: null, kind: "modified" },
            { path: "notes.md", oldPath: null, kind: "untracked" },
          ])
        : fakeTauriInvoke(cmd, args)
    );
    await renderApp();

    await click(await header().findByRole("button", { name: "Inspector" }));
    await openInspectorTab("Files");
    const reads = () => (tauriInternals().invoke as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(([cmd]) => cmd === "session_changes").length;
    const readsBefore = reads();
    await openInspectorTab("Changes");
    // Showing the tab reads the list afresh, not the one from before.
    expect(reads()).toBeGreaterThan(readsBefore);
    const panel = within(screen.getByRole("complementary", { name: "Changes panel" }));
    expect(panel.getByText("src/app.ts")).toBeDefined();

    await openInspectorTab("Files");
    expect(screen.queryByRole("complementary", { name: "Changes panel" })).toBeNull();
    expect(screen.getByRole("complementary", { name: "Files panel" })).toBeDefined();
  });

  it("lists the user's pull requests in the changes panel, read only while it is open, and opens one", async () => {
    seedSessions();
    const spy = vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) => {
      if (cmd === "session_changes") return Promise.resolve([]);
      if (cmd === "repo_pull_requests") {
        return Promise.resolve([
          { number: 14, title: "Show PR status", url: "https://github.com/o/zorvo/pull/14", state: "merged", isDraft: false },
        ]);
      }
      if (cmd === "open_external_url") return Promise.resolve(undefined);
      return fakeTauriInvoke(cmd, args);
    });
    await renderApp();
    expect(spy.mock.calls.some(([cmd]) => cmd === "repo_pull_requests")).toBe(false);

    await openInspectorTab("Changes");
    const panel = within(screen.getByRole("complementary", { name: "Changes panel" }));
    const list = within(await panel.findByRole("list", { name: "Pull requests" }));
    expect(spy).toHaveBeenCalledWith("repo_pull_requests", { path: "/Users/test/developer/zorvo" }, undefined);
    expect(list.getByText("zorvo #14")).toBeDefined();
    await click(list.getByRole("button", { name: /Show PR status/ }));

    expect(spy).toHaveBeenCalledWith(
      "open_external_url",
      { url: "https://github.com/o/zorvo/pull/14" },
      undefined,
    );
  });

  it("offers no Changes tab for a folder that is not a git repository", async () => {
    seedSessions();
    const spy = vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "workspace_details" ? Promise.resolve({ location: "~/developer", branch: null }) : fakeTauriInvoke(cmd, args)
    );
    await renderApp();

    await click(await header().findByRole("button", { name: "Inspector" }));
    expect(screen.getByRole("tablist", { name: "Inspector" })).toBeDefined();
    expect(screen.queryByRole("tab", { name: /^Changes/ })).toBeNull();
    expect(spy.mock.calls.some(([cmd]) => cmd === "session_changes")).toBe(false);
  });

  it("shows the pull request for the session's branch in the overview card and opens it", async () => {
    seedSessions();
    const spy = vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "session_pull_request"
        ? Promise.resolve({
            branch: "main",
            number: 7,
            title: "Changes panel",
            url: "https://github.com/o/r/pull/7",
            state: "open",
            isDraft: false,
            checks: { passing: 3, failing: 0, pending: 0, skipped: 0 },
          })
        : fakeTauriInvoke(cmd, args)
    );
    await renderApp();

    const card = within(screen.getByRole("region", { name: "Session overview" }));
    const chip = await card.findByRole("button", { name: /^Open pull request 7 in your browser/ });
    expect(spy).toHaveBeenCalledWith(
      "session_pull_request",
      { path: "/Users/test/developer/zorvo" },
      undefined,
    );
    await click(chip);

    expect(spy).toHaveBeenCalledWith("open_external_url", { url: "https://github.com/o/r/pull/7" }, undefined);
  });

  it("goes back from a new session to the session viewed last", async () => {
    seedSessions();
    await renderApp();
    const sessions = within(screen.getByRole("complementary"));
    await click(sessions.getByText("Alpha work"));

    await click(screen.getByRole("button", { name: "New session" }));
    expect(screen.getByRole("heading", { name: /^New session/ })).toBeDefined();
    await click(screen.getByRole("button", { name: "Hide sidebar" }));
    await click(header().getByRole("button", { name: "Back" }));

    expect(header().getByText("Alpha work")).toBeDefined();
  });

  it("opens the workspace's files, reveals it in Finder, and pops the session out from the menu", async () => {
    seedSessions();
    const spy = vi.spyOn(tauriInternals(), "invoke");
    await renderApp();

    await openInspectorTab("Files");
    const panel = within(screen.getByRole("complementary", { name: "Files panel" }));
    expect(spy).toHaveBeenCalledWith(
      "list_directory",
      expect.objectContaining({ root: "/Users/test/developer/zorvo" }),
      undefined,
    );
    await click(panel.getByRole("button", { name: "Reveal in Finder" }));
    expect(spy).toHaveBeenCalledWith("reveal_in_finder", { path: "/Users/test/developer/zorvo" }, undefined);

    await closeInspector();
    expect(screen.queryByRole("complementary", { name: "Files panel" })).toBeNull();

    await click(header().getByRole("button", { name: "More options" }));
    await click(screen.getByRole("menuitem", { name: "Open in new window" }));
    expect(spy).toHaveBeenCalledWith("open_session_window", { sessionId: "s-b" }, undefined);
  });

  it("attaches a file from the files panel to the message", async () => {
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "list_directory"
        ? Promise.resolve([{ name: "README.md", relativePath: "README.md", isDir: false }])
        : fakeTauriInvoke(cmd, args)
    );
    await renderApp();

    await openInspectorTab("Files");
    await click(await screen.findByRole("button", { name: "Add README.md to prompt" }));

    const attachments = within(screen.getByRole("list", { name: "Attachments" }));
    expect(attachments.getByRole("listitem").getAttribute("title")).toBe("/Users/test/developer/ai-perpetual-trading/README.md");
  });

  it("a worktree session's attachment points into its worktree", async () => {
    const invokeSpy = vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) => {
      if (cmd === "list_directory") return Promise.resolve([{ name: "README.md", relativePath: "README.md", isDir: false }]);
      if (cmd === "create_session_worktree") {
        return Promise.resolve({ path: "/data/worktrees/app/fix", cwd: "/data/worktrees/app/fix", branch: "agent/fix", startCommit: "0".repeat(40) });
      }
      if (cmd === "worktree_attachment_paths") return Promise.resolve(["/data/worktrees/app/fix/README.md"]);
      return fakeTauriInvoke(cmd, args);
    });
    await renderApp();
    await openInspectorTab("Files");
    await click(await screen.findByRole("button", { name: "Add README.md to prompt" }));
    await click(screen.getByRole("button", { name: /^Branch:/ }));
    await click(await screen.findByRole("switch", { name: "New worktree" }));

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    await act(async () => {
      fireEvent.change(prompt, { target: { value: "fix it" } });
      fireEvent.keyDown(prompt, { key: "Enter" });
    });

    expect(invokeSpy.mock.calls.find(([cmd]) => cmd === "worktree_attachment_paths")?.[1]).toEqual({
      repoPath: "/Users/test/developer/ai-perpetual-trading",
      cwd: "/data/worktrees/app/fix",
      paths: ["/Users/test/developer/ai-perpetual-trading/README.md"],
    });
    const prompted = invokeSpy.mock.calls.find(([cmd]) => cmd === "acp_prompt")?.[1];
    expect(prompted).toMatchObject({ attachments: ["/data/worktrees/app/fix/README.md"] });
  });

  it("keeps the attachments and says so when they cannot be pointed into the worktree", async () => {
    const invokeSpy = vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) => {
      if (cmd === "list_directory") return Promise.resolve([{ name: "README.md", relativePath: "README.md", isDir: false }]);
      if (cmd === "create_session_worktree") {
        return Promise.resolve({ path: "/data/worktrees/app/fix", cwd: "/data/worktrees/app/fix", branch: "agent/fix", startCommit: "0".repeat(40) });
      }
      if (cmd === "worktree_attachment_paths") return Promise.reject("not a workspace");
      return fakeTauriInvoke(cmd, args);
    });
    await renderApp();
    await openInspectorTab("Files");
    await click(await screen.findByRole("button", { name: "Add README.md to prompt" }));
    await click(screen.getByRole("button", { name: /^Branch:/ }));
    await click(await screen.findByRole("switch", { name: "New worktree" }));

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    await act(async () => {
      fireEvent.change(prompt, { target: { value: "fix it" } });
      fireEvent.keyDown(prompt, { key: "Enter" });
    });

    expect(screen.getByRole("alert").textContent).toContain("not a workspace");
    const prompted = invokeSpy.mock.calls.find(([cmd]) => cmd === "acp_prompt")?.[1];
    expect(prompted).toMatchObject({ attachments: ["/Users/test/developer/ai-perpetual-trading/README.md"] });
  });

  it("shows the user's git identity, no version line, and opens settings from the profile", async () => {
    await renderApp();
    const sidebar = within(screen.getByRole("complementary"));

    expect(sidebar.getByText("Test User")).toBeDefined();
    // The version lives in Settings; the footer is the person and their controls.
    expect(sidebar.queryByText(/Zorvo v/)).toBeNull();
    await click(sidebar.getByRole("button", { name: /^Settings/ }));
    expect(screen.getByRole("navigation", { name: "Settings" })).toBeDefined();
  });
});
