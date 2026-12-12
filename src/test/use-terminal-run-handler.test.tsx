import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useTerminalRunHandler } from "../hooks/useTerminalRunHandler";
import { requestTerminalFocus, requestTerminalRun, TERMINAL_FOCUS } from "../lib/terminal-run";
import { createPtyOutputStore } from "../lib/pty-output-store";
import type { WorkspaceTerminals, WorkspaceTerminalTab } from "../hooks/useWorkspaceTerminals";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
const internals = () => (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__;
const originalInvoke = internals().invoke;

afterEach(() => {
  internals().invoke = originalInvoke;
  vi.restoreAllMocks();
});

const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

function makeTerminals(
  tabs: WorkspaceTerminalTab[],
  overrides: Partial<WorkspaceTerminals> = {},
): WorkspaceTerminals {
  const active = new Map<string, string>();
  return {
    output: createPtyOutputStore(),
    tabsFor: (folder) => tabs.filter((t) => t.folderPath === folder),
    activeTabFor: (folder) => {
      const list = tabs.filter((t) => t.folderPath === folder);
      const id = active.get(folder);
      return (id ? list.find((t) => t.id === id) : undefined) ?? list[list.length - 1];
    },
    selectTab: vi.fn((folder, id) => {
      active.set(folder, id);
    }),
    hasBracketedPaste: vi.fn(() => true),
    waitForOutput: vi.fn(async () => {}),
    waitForBracketedPaste: vi.fn(async () => true),
    liveCount: tabs.filter((t) => t.status === "live").length,
    open: vi.fn(async () => "shell-2"),
    close: vi.fn(),
    closeFolder: vi.fn(),
    send: vi.fn(),
    resize: vi.fn(),
    ...overrides,
  };
}

describe("useTerminalRunHandler", () => {
  it("reuses the active live tab when workspace_terminal_is_busy returns false", async () => {
    internals().invoke = vi.fn(async (cmd) => (cmd === "workspace_terminal_is_busy" ? false : null));
    const tabs: WorkspaceTerminalTab[] = [
      { id: "shell-1", folderPath: "/w/app", number: 1, shell: "zsh", status: "live" },
    ];
    const terminals = makeTerminals(tabs);
    const openTerminalTab = vi.fn();
    const startFirstShell = vi.fn(async () => "shell-new");
    const onNotice = vi.fn();
    const onLaunched = vi.fn();

    renderHook(() =>
      useTerminalRunHandler({ folderPath: "/w/app", terminals, openTerminalTab, startFirstShell, onNotice }),
    );

    requestTerminalRun("cast wallet address --account deployer", { execute: true, onLaunched });
    await settle();

    expect(openTerminalTab).toHaveBeenCalledTimes(1);
    expect(terminals.open).not.toHaveBeenCalled();
    expect(startFirstShell).not.toHaveBeenCalled();
    expect(terminals.selectTab).toHaveBeenCalledWith("/w/app", "shell-1");
    expect(onLaunched).toHaveBeenCalledWith("shell-1");
    expect(terminals.send).toHaveBeenCalledWith("shell-1", "cast wallet address --account deployer\r");
  });

  it("runs two Runs in one tick one after the other, so the second sees the shell busy", async () => {
    let sends = 0;
    internals().invoke = vi.fn(async (cmd) => (cmd === "workspace_terminal_is_busy" ? sends > 0 : null));
    const tabs: WorkspaceTerminalTab[] = [
      { id: "shell-1", folderPath: "/w/app", number: 1, shell: "zsh", status: "live" },
    ];
    const terminals = makeTerminals(tabs);
    terminals.send = vi.fn(() => {
      sends += 1;
    });

    renderHook(() =>
      useTerminalRunHandler({
        folderPath: "/w/app",
        terminals,
        openTerminalTab: vi.fn(),
        startFirstShell: vi.fn(async () => "shell-new"),
        onNotice: vi.fn(),
      }),
    );

    requestTerminalRun("sleep 5", { execute: true });
    requestTerminalRun("echo two", { execute: true });
    await settle();

    // The first Run takes the idle shell; the second waits for it, then opens a fresh one.
    expect(terminals.open).toHaveBeenCalledTimes(1);
    expect(terminals.send).toHaveBeenNthCalledWith(1, "shell-1", "sleep 5\r");
    expect(terminals.send).toHaveBeenNthCalledWith(2, "shell-2", "echo two\r");
  });

  it("puts the caret in the terminal it ran the command in", async () => {
    internals().invoke = vi.fn(async (cmd) => (cmd === "workspace_terminal_is_busy" ? false : null));
    const terminals = makeTerminals([
      { id: "shell-1", folderPath: "/w/app", number: 1, shell: "zsh", status: "live" },
    ]);
    const focused: string[] = [];
    const onFocus = (event: Event) => focused.push((event as CustomEvent<{ terminalId: string }>).detail.terminalId);
    window.addEventListener(TERMINAL_FOCUS, onFocus);

    renderHook(() =>
      useTerminalRunHandler({
        folderPath: "/w/app",
        terminals,
        openTerminalTab: vi.fn(),
        startFirstShell: vi.fn(async () => "shell-1"),
        onNotice: vi.fn(),
      }),
    );
    requestTerminalRun("pnpm test", { execute: true });
    await settle();
    window.removeEventListener(TERMINAL_FOCUS, onFocus);

    expect(focused).toEqual(["shell-1"]);
  });

  it("says a folder must be open before it can run anything", async () => {
    const terminals = makeTerminals([]);
    const onNotice = vi.fn();

    renderHook(() =>
      useTerminalRunHandler({
        folderPath: undefined,
        terminals,
        openTerminalTab: vi.fn(),
        startFirstShell: vi.fn(async () => "shell-1"),
        onNotice,
      }),
    );
    requestTerminalRun("ls", { execute: true });
    await settle();

    expect(onNotice).toHaveBeenCalledWith("Open a project folder first to run this in a terminal.");
    expect(terminals.open).not.toHaveBeenCalled();
  });

  it("opens a fresh tab when the active tab has a foreground process running", async () => {
    internals().invoke = vi.fn(async (cmd) => (cmd === "workspace_terminal_is_busy" ? true : null));
    const tabs: WorkspaceTerminalTab[] = [
      { id: "shell-1", folderPath: "/w/app", number: 1, shell: "zsh", status: "live" },
    ];
    const terminals = makeTerminals(tabs, { open: vi.fn(async () => "shell-2") });
    const openTerminalTab = vi.fn();
    const onLaunched = vi.fn();

    renderHook(() =>
      useTerminalRunHandler({
        folderPath: "/w/app",
        terminals,
        openTerminalTab,
        startFirstShell: vi.fn(async () => "shell-1"),
        onNotice: vi.fn(),
      }),
    );

    requestTerminalRun("git status", { execute: true, onLaunched });
    await settle();

    expect(terminals.open).toHaveBeenCalledWith("/w/app");
    expect(terminals.waitForOutput).toHaveBeenCalledWith("shell-2", 600);
    expect(terminals.send).toHaveBeenCalledWith("shell-2", "git status\r");
    expect(onLaunched).toHaveBeenCalledWith("shell-2");
  });

  it("falls back to clipboard copy and a notice when multi-line shell lacks bracketed paste", async () => {
    internals().invoke = vi.fn(async (cmd) => (cmd === "workspace_terminal_is_busy" ? false : null));
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const tabs: WorkspaceTerminalTab[] = [
      { id: "shell-1", folderPath: "/w/app", number: 1, shell: "bash", status: "live" },
    ];
    const terminals = makeTerminals(tabs, {
      hasBracketedPaste: vi.fn(() => false),
      waitForBracketedPaste: vi.fn(async () => false),
    });
    const onNotice = vi.fn();

    renderHook(() =>
      useTerminalRunHandler({
        folderPath: "/w/app",
        terminals,
        openTerminalTab: vi.fn(),
        startFirstShell: vi.fn(async () => "shell-1"),
        onNotice,
      }),
    );

    requestTerminalRun("echo one\necho two", { execute: false });
    await settle();

    expect(terminals.send).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledWith("echo one\necho two");
    expect(onNotice).toHaveBeenCalledWith("Copied command — paste it in the terminal to run.");
  });

  it("opens the terminal tab and selects the launched tab on TERMINAL_FOCUS", async () => {
    const tabs: WorkspaceTerminalTab[] = [
      { id: "shell-1", folderPath: "/w/app", number: 1, shell: "zsh", status: "live" },
      { id: "shell-2", folderPath: "/w/app", number: 2, shell: "zsh", status: "live" },
    ];
    const terminals = makeTerminals(tabs);
    const openTerminalTab = vi.fn();

    renderHook(() =>
      useTerminalRunHandler({
        folderPath: "/w/app",
        terminals,
        openTerminalTab,
        startFirstShell: vi.fn(async () => null),
        onNotice: vi.fn(),
      }),
    );

    requestTerminalFocus("shell-1");
    await settle();

    expect(openTerminalTab).toHaveBeenCalledTimes(1);
    expect(terminals.selectTab).toHaveBeenCalledWith("/w/app", "shell-1");
    expect(terminals.send).not.toHaveBeenCalled();
  });
});
