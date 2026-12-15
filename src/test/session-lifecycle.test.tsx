import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act, fireEvent, waitFor, within } from "@testing-library/react";
import { clickRowDelete, openRowMenu } from "./sidebar-helpers";
import { fakeTauriInvoke, type FakeTauriStore } from "./setup";

type Listener = (event: { payload: unknown }) => void;
const listeners = new Map<string, Listener>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: Listener) => {
    listeners.set(event, cb);
    return Promise.resolve(() => listeners.delete(event));
  },
}));

import App from "../App";

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };

function tauriInternals(): TauriInternals {
  return (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__;
}

function fakeStore(): FakeTauriStore {
  return (window as unknown as { __FAKE_TAURI_STORE__: FakeTauriStore }).__FAKE_TAURI_STORE__;
}

function seedSession(id: string, name: string, createdAt: number) {
  return {
    id,
    name,
    profileId: "claude-code",
    cwd: "/Users/test/developer/zorvo",
    status: "terminated",
    createdAt,
    transport: "acp",
  };
}

async function renderApp() {
  await act(async () => {
    render(<App />);
  });
}

/** The message `startNewSession` starts a session with, which also names it. */
const FIRST_MESSAGE = "get started";

/** Starts a session the way the user does: New, then a first message. */
async function startNewSession(): Promise<string> {
  const spy = vi.spyOn(tauriInternals(), "invoke");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
  });
  const composer = screen.getByRole("textbox", { name: "Prompt" });
  await act(async () => {
    fireEvent.change(composer, { target: { value: FIRST_MESSAGE } });
    fireEvent.keyDown(composer, { key: "Enter" });
  });
  const startCall = spy.mock.calls.find(([cmd]) => cmd === "acp_start_session");
  return (startCall?.[1] as { sessionId: string }).sessionId;
}

async function acpEvent(payload: Record<string, unknown>) {
  await act(async () => {
    listeners.get("acp-event")?.({ payload });
  });
}

/** Ends the agent's current turn. */
const endTurn = (sessionId: string) => acpEvent({ sessionId, kind: "turn-end", stopReason: "end_turn" });

function sidebar() {
  return within(screen.getByRole("complementary"));
}

function sessionRow(name: string): HTMLElement {
  return sidebar().getByText(name).closest("li") as HTMLElement;
}

describe("Session lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    listeners.clear();
  });

  it("restores saved sessions and loads a session's transcript when it is selected", async () => {
    fakeStore().state.sessions = [
      seedSession("s-old", "Refactor parser", 1000),
      seedSession("s-new", "Fix login", 2000),
    ];
    fakeStore().transcripts["s-old"] = [
      { id: "m-1", role: "user", content: "hello from disk", timestamp: 1 },
    ];

    await renderApp();

    expect(sidebar().getByText("Fix login")).toBeDefined();
    await act(async () => {
      fireEvent.click(sidebar().getByText("Refactor parser"));
    });
    expect(await screen.findByText("hello from disk")).toBeDefined();
  });

  it("ends agents a previous UI left running when it loads (e.g. after a webview reload)", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");

    await renderApp();

    expect(spy.mock.calls.some(([cmd]) => cmd === "end_orphaned_sessions")).toBe(true);
  });

  it("persists a newly started session", async () => {
    await renderApp();
    await startNewSession();

    await waitFor(() => {
      const saved = fakeStore().state.sessions as { cwd: string }[];
      expect(saved).toHaveLength(1);
      expect(saved[0].cwd).toBe("/Users/test/developer/ai-perpetual-trading");
    });
  });

  it("offers Stop only while the agent works, and stops its turn", async () => {
    await renderApp();
    const sessionId = await startNewSession();
    const row = () => sessionRow(FIRST_MESSAGE);
    expect(within(row()).getByText(/(^|· )Working$/)).toBeDefined();

    const spy = vi.spyOn(tauriInternals(), "invoke");
    await act(async () => {
      fireEvent.click(within(row()).getByRole("button", { name: "Stop session" }));
    });
    expect(spy).toHaveBeenCalledWith("acp_cancel", { sessionId }, undefined);

    await endTurn(sessionId);
    expect(within(row()).queryByRole("button", { name: "Stop session" })).toBeNull();
    expect(within(row()).queryByText(/(^|· )Working$/)).toBeNull();
  });

  it("marks a session ended when its agent process exits", async () => {
    await renderApp();
    const sessionId = await startNewSession();

    await acpEvent({ sessionId, kind: "exit", code: 0 });

    await waitFor(() => {
      const [saved] = fakeStore().state.sessions as { status: string }[];
      expect(saved.status).toBe("terminated");
    });
    await openRowMenu(sessionRow(FIRST_MESSAGE));
    expect(within(sessionRow(FIRST_MESSAGE)).getByRole("menuitem", { name: "Delete" })).toBeDefined();
  });

  it("stops a live session's agent before deleting it", async () => {
    await renderApp();
    const sessionId = await startNewSession();
    await endTurn(sessionId);
    const spy = vi.spyOn(tauriInternals(), "invoke");

    await clickRowDelete(() => sessionRow(FIRST_MESSAGE));
    await act(async () => {
      fireEvent.click(within(sessionRow(FIRST_MESSAGE)).getByRole("button", { name: "Confirm delete" }));
    });

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("acp_stop_session", { sessionId }, undefined),
    );
    expect(spy).toHaveBeenCalledWith(
      "acp_delete_session",
      expect.objectContaining({ sessionId, acpSessionId: `acp-${sessionId}` }),
      undefined,
    );
    expect(sidebar().queryByText(FIRST_MESSAGE)).toBeNull();
  });

  it("asks the agent to delete an ended session it holds", async () => {
    fakeStore().state.sessions = [
      { ...seedSession("s-old", "Refactor parser", 1000), acpSessionId: "acp-old" },
    ];
    await renderApp();
    const spy = vi.spyOn(tauriInternals(), "invoke");

    await clickRowDelete(() => sessionRow("Refactor parser"));
    await act(async () => {
      fireEvent.click(within(sessionRow("Refactor parser")).getByRole("button", { name: "Confirm delete" }));
    });

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        "acp_delete_session",
        { sessionId: "s-old", profileId: "claude-acp", cwd: "/Users/test/developer/zorvo", acpSessionId: "acp-old" },
        undefined,
      ),
    );
  });

  it("asks to confirm before deleting a session and its history", async () => {
    fakeStore().state.sessions = [seedSession("s-old", "Refactor parser", 1000)];
    await renderApp();
    const spy = vi.spyOn(tauriInternals(), "invoke");

    await clickRowDelete(() => sessionRow("Refactor parser"));

    expect(sidebar().getByText("Refactor parser")).toBeDefined();
    expect(spy.mock.calls.some(([cmd]) => cmd === "delete_transcript")).toBe(false);
    expect(within(sessionRow("Refactor parser")).getByRole("button", { name: "Confirm delete" })).toBeDefined();
  });

  it("deletes an ended session and its transcript", async () => {
    fakeStore().state.sessions = [seedSession("s-old", "Refactor parser", 1000)];
    fakeStore().transcripts["s-old"] = [];
    await renderApp();
    const spy = vi.spyOn(tauriInternals(), "invoke");

    await clickRowDelete(() => sessionRow("Refactor parser"));
    await act(async () => {
      fireEvent.click(within(sessionRow("Refactor parser")).getByRole("button", { name: "Confirm delete" }));
    });

    expect(sidebar().queryByText("Refactor parser")).toBeNull();
    expect(spy).toHaveBeenCalledWith("delete_transcript", { sessionId: "s-old" }, undefined);
    // Its pages go with it: an artifact belongs to its session.
    expect(spy).toHaveBeenCalledWith("artifact_delete_session", { sessionId: "s-old" }, undefined);
  });

  it("shows an alert and does not append the message when sending fails", async () => {
    await renderApp();
    await endTurn(await startNewSession());
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "acp_prompt" ? Promise.reject("Session 's-x' not found") : fakeTauriInvoke(cmd, args)
    );

    const composer = screen.getByRole("textbox", { name: /prompt/i });
    await act(async () => {
      fireEvent.change(composer, { target: { value: "please run the tests" } });
      fireEvent.keyDown(composer, { key: "Enter" });
    });

    expect(screen.getByRole("alert").textContent).toContain("Failed to send the message");
    // Not shown in the chat as if the agent had it, but back in the box to send again.
    expect(screen.queryAllByText("please run the tests").filter((el) => el.tagName !== "TEXTAREA")).toHaveLength(0);
    expect((composer as HTMLTextAreaElement).value).toBe("please run the tests");
  });

  it("removes a deleted session's worktree, unless another session still runs in it", async () => {
    const worktree = { repoPath: "/Users/test/developer/zorvo", path: "/data/worktrees/zorvo/fix", branch: "agent/fix" };
    fakeStore().state.sessions = [
      { ...seedSession("s-src", "Fix login", 1000), cwd: worktree.path, worktree },
      { ...seedSession("s-fork", "Fix login (fork)", 2000), cwd: worktree.path, worktree, forkedFrom: "s-src" },
    ];
    await renderApp();
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const remove = async (name: string) => {
      await clickRowDelete(() => sessionRow(name));
      await act(async () => {
        fireEvent.click(within(sessionRow(name)).getByRole("button", { name: "Confirm delete" }));
      });
    };
    const removals = () => spy.mock.calls.filter(([cmd]) => cmd === "remove_session_worktree");

    await remove("Fix login (fork)");
    expect(removals()).toHaveLength(0);

    await remove("Fix login");
    expect(removals().map(([, args]) => args)).toEqual([{ repoPath: worktree.repoPath, path: worktree.path }]);
  });

  it("says so when a deleted session's worktree is kept for its uncommitted changes", async () => {
    const worktree = { repoPath: "/Users/test/developer/zorvo", path: "/data/worktrees/zorvo/fix", branch: "agent/fix" };
    fakeStore().state.sessions = [{ ...seedSession("s-src", "Fix login", 1000), cwd: worktree.path, worktree }];
    await renderApp();
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "remove_session_worktree"
        ? Promise.reject("/data/worktrees/zorvo/fix has uncommitted changes, so it was kept")
        : fakeTauriInvoke(cmd, args)
    );

    await clickRowDelete(() => sessionRow("Fix login"));
    await act(async () => {
      fireEvent.click(within(sessionRow("Fix login")).getByRole("button", { name: "Confirm delete" }));
    });

    expect((await screen.findByRole("alert")).textContent).toContain("uncommitted changes");
  });

  async function chooseFromMenu(sessionName: string, action: string) {
    await act(async () => {
      fireEvent.click(within(sessionRow(sessionName)).getByRole("button", { name: `More actions for ${sessionName}` }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: action }));
    });
  }

  it("archives a running session: stops its agent, keeps its conversation, and lists it under Archived", async () => {
    await renderApp();
    const sessionId = await startNewSession();
    await endTurn(sessionId);
    const spy = vi.spyOn(tauriInternals(), "invoke");

    await chooseFromMenu(FIRST_MESSAGE, "Archive");

    expect(spy).toHaveBeenCalledWith("acp_stop_session", { sessionId }, undefined);
    expect(spy.mock.calls.some(([cmd]) => cmd === "delete_transcript")).toBe(false);
    expect(spy.mock.calls.some(([cmd]) => cmd === "artifact_delete_session")).toBe(false);
    await waitFor(() => {
      const [saved] = fakeStore().state.sessions as { archivedAt?: number; status: string }[];
      expect(saved.archivedAt).toEqual(expect.any(Number));
      expect(saved.status).toBe("terminated");
    });
    await act(async () => {
      fireEvent.click(sidebar().getByRole("button", { name: "Archived (1)" }));
    });
    expect(within(sidebar().getByRole("list", { name: "Archived sessions" })).getByText(FIRST_MESSAGE)).toBeDefined();
  });

  it("pins a session to the top of the sidebar", async () => {
    fakeStore().state.sessions = [seedSession("s-old", "Refactor parser", 1000), seedSession("s-new", "Fix login", 2000)];
    await renderApp();

    await chooseFromMenu("Refactor parser", "Pin");

    expect(within(sidebar().getByRole("list", { name: "Pinned sessions" })).getByText("Refactor parser")).toBeDefined();
    await waitFor(() =>
      expect((fakeStore().state.sessions as { id: string; pinned?: boolean }[]).find((s) => s.id === "s-old")?.pinned).toBe(true)
    );
  });

  it("keeps a numbered name the user chose when the first message is sent", async () => {
    fakeStore().state.sessions = [
      { ...seedSession("s-mine", "Session #42", 1000), status: "running", namedByUser: true },
      { ...seedSession("s-auto", "Session #7", 2000), status: "running" },
    ];
    await renderApp();
    const sendFrom = async (name: string, text: string) => {
      await act(async () => {
        fireEvent.click(sidebar().getByText(name));
      });
      const composer = screen.getByRole("textbox", { name: "Prompt" });
      await act(async () => {
        fireEvent.change(composer, { target: { value: text } });
        fireEvent.keyDown(composer, { key: "Enter" });
      });
    };

    await sendFrom("Session #42", "first question");
    await sendFrom("Session #7", "second question");

    expect(sidebar().getByText("Session #42")).toBeDefined();
    // A numbered name the app gave still takes its title from the first message.
    expect(await sidebar().findByText("second question")).toBeDefined();
  });

  it("keeps a session listed when its agent cannot be stopped for archiving", async () => {
    await renderApp();
    await endTurn(await startNewSession());
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "acp_stop_session" ? Promise.reject("no such session") : fakeTauriInvoke(cmd, args)
    );

    await chooseFromMenu(FIRST_MESSAGE, "Archive");

    expect(sidebar().queryByRole("button", { name: /^Archived/ })).toBeNull();
    expect(within(sidebar().getByRole("list", { name: /^Sessions in/ })).getByText(FIRST_MESSAGE)).toBeDefined();
    expect(screen.getAllByRole("alert").map((a) => a.textContent).join(" ")).toContain("could not be stopped");
    await waitFor(() => {
      const [saved] = fakeStore().state.sessions as { archivedAt?: number | null }[];
      expect(saved).toBeDefined();
      expect(saved.archivedAt ?? null).toBeNull();
    });
  });

  it("brings an unarchived session back where it was, pinned if it was pinned", async () => {
    fakeStore().state.sessions = [
      { ...seedSession("s-pin", "Release notes", 1000), pinned: true },
      seedSession("s-plain", "Fix login", 2000),
    ];
    await renderApp();

    await chooseFromMenu("Release notes", "Archive");
    await chooseFromMenu("Fix login", "Archive");
    await act(async () => {
      fireEvent.click(sidebar().getByRole("button", { name: "Archived (2)" }));
    });
    await chooseFromMenu("Release notes", "Unarchive");
    await chooseFromMenu("Fix login", "Unarchive");

    expect(within(sidebar().getByRole("list", { name: "Pinned sessions" })).getByText("Release notes")).toBeDefined();
    expect(within(sidebar().getByRole("list", { name: /^Sessions in/ })).getByText("Fix login")).toBeDefined();
    expect(sidebar().queryByRole("button", { name: /^Archived/ })).toBeNull();
  });

  it("after an archive that waited for its agent, shows a session that is still listed", async () => {
    fakeStore().state.sessions = [
      { ...seedSession("s-a", "Alpha", 3000), status: "running" },
      seedSession("s-b", "Beta", 2000),
      seedSession("s-c", "Gamma", 1000),
    ];
    await renderApp();
    let finishStopping: () => void = () => {};
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "acp_stop_session"
        ? new Promise((resolve) => {
            finishStopping = () => resolve(undefined);
          })
        : fakeTauriInvoke(cmd, args)
    );
    expect(screen.getByRole("banner").textContent).toContain("Alpha");

    await chooseFromMenu("Alpha", "Archive");
    await chooseFromMenu("Beta", "Archive");
    await act(async () => {
      finishStopping();
    });

    // Beta was archived while Alpha's agent stopped, so Gamma is the one left to show.
    expect(screen.getByRole("banner").textContent).toContain("Gamma");
  });
});
