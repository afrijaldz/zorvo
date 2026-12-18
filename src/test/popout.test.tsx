import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act, fireEvent, waitFor, within } from "@testing-library/react";
import type { FakeTauriStore } from "./setup";

type Listener = (event: { payload: unknown }) => void;
const listeners = new Map<string, Listener[]>();
const emitted: { event: string; payload: unknown }[] = [];
/** Events sent to one window by label, and events broadcast to every window. */
const sentTo: { target: string; event: string }[] = [];
const broadcast: string[] = [];

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: Listener) => {
    listeners.set(event, [...(listeners.get(event) ?? []), cb]);
    return Promise.resolve(() => {
      listeners.set(event, (listeners.get(event) ?? []).filter((l) => l !== cb));
    });
  },
  emit: (event: string, payload: unknown) => {
    emitted.push({ event, payload });
    broadcast.push(event);
    return Promise.resolve();
  },
  emitTo: (target: string, event: string, payload: unknown) => {
    emitted.push({ event, payload });
    sentTo.push({ target, event });
    return Promise.resolve();
  },
}));

import App from "../App";
import { PopoutApp } from "../components/PopoutApp";
import { verificationCenterUrl } from "../components/private/PrivateInspector";
import { readWindowMode } from "../lib/window-mode";
import { browserCard } from "../lib/agent-tool-card";
import { TOP_BAR_TRAFFIC_LIGHT_INSET_PX } from "../components/TopBar";

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };

function tauriInternals(): TauriInternals {
  return (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__;
}

async function deliver(event: string, payload: unknown) {
  await act(async () => {
    (listeners.get(event) ?? []).forEach((cb) => cb({ payload }));
    // Stream updates apply once a frame; let that frame land inside act.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const runningSession = {
  id: "s-1",
  name: "Fix login",
  profileId: "claude-acp",
  cwd: "/Users/test/developer/zorvo",
  status: "running",
  createdAt: 1,
  transport: "acp",
};

const AWS = ["AKIA", "IOSFODNN7EXAMPL", "E"].join("");

function fakeStore(): FakeTauriStore {
  return (window as unknown as { __FAKE_TAURI_STORE__: FakeTauriStore }).__FAKE_TAURI_STORE__;
}

/** Starts a session in the main window with its first message; resolves with its id. */
async function startSessionInMainWindow(spy: { mock: { calls: unknown[][] } }): Promise<string> {
  await act(async () => {
    render(<App />);
  });
  const prompt = screen.getByRole("textbox", { name: "Prompt" });
  await act(async () => {
    fireEvent.change(prompt, { target: { value: "get started" } });
    fireEvent.keyDown(prompt, { key: "Enter" });
  });
  const start = spy.mock.calls.find(([cmd]) => cmd === "acp_start_session");
  return (start?.[1] as { sessionId: string }).sessionId;
}

describe("Popout windows", () => {
  it("answers the browser grant from the requesting session's popout card", async () => {
    await act(async () => { render(<PopoutApp sessionId="s-1" />); });
    await deliver('session-snapshot', {
      sessionId: 's-1', session: runningSession, status: { isBusy: true, isWaiting: true },
      messages: [{ id: 'browser-message', role: 'agent', content: '', timestamp: 1,
        actionCard: browserCard({ cardId: 'browser-card', sessionId: 's-1', callerName: 'Claude Code', folder: runningSession.cwd, operations: ['tabs.open'], now: 1 }) }],
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Allow for this session' })); });
    expect(emitted).toContainEqual({ event: 'popout-action', payload: {
      sessionId: 's-1', action: { kind: 'choose-option', cardId: 'browser-card', optionId: 'zorvo-allow-session' },
    } });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    listeners.clear();
    emitted.length = 0;
    sentTo.length = 0;
    broadcast.length = 0;
  });

  it("reads the popout session from the window URL and rejects unsafe ids", () => {
    expect(readWindowMode("?session=s-1&popout=1")).toEqual({ kind: "popout", sessionId: "s-1" });
    expect(readWindowMode("")).toEqual({ kind: "main" });
    expect(readWindowMode("?session=../x&popout=1")).toEqual({ kind: "main" });
  });

  it("renders the snapshot the main window sends and forwards user actions to it", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    expect(emitted).toContainEqual({ event: "popout-ready", payload: { sessionId: "s-1" } });

    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: runningSession,
      messages: [{ id: "m-1", role: "agent", content: "Ready when you are", timestamp: 1 }],
    });
    expect(screen.getByText("Ready when you are")).toBeDefined();
    expect(screen.getByText("Fix login")).toBeDefined();

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    await act(async () => {
      fireEvent.change(prompt, { target: { value: "run the tests" } });
      fireEvent.keyDown(prompt, { key: "Enter" });
    });

    expect(emitted).toContainEqual({
      event: "popout-action",
      payload: { sessionId: "s-1", action: { kind: "send", text: "run the tests" } },
    });
  });

  it("shows an agent's top-up ask and forwards the choice to the main window", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: { ...runningSession, profileId: "qwen-code", privateMode: { modelId: "Qwen/Qwen3.8-27B" } },
      messages: [],
      status: {
        isBusy: false,
        isWaiting: false,
        privateTopupRequest: {
          sessionId: "s-1",
          requestId: "r-1",
          usd: 5,
          credits: 500,
          reason: "The review needs credits.",
        },
      },
      removedAgentName: null,
    });

    expect(await screen.findByRole("heading", { name: "Qwen Code asks to top up $5" })).toBeDefined();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Top up $5" }));
    });
    expect(emitted).toContainEqual({
      event: "popout-action",
      payload: { sessionId: "s-1", action: { kind: "approve-topup", requestId: "r-1" } },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    });
    expect(emitted).toContainEqual({
      event: "popout-action",
      payload: { sessionId: "s-1", action: { kind: "decline-topup", requestId: "r-1" } },
    });
  });

  it("shows a private reply's verification from the snapshot and forwards the Verification Center link", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: { ...runningSession, profileId: "qwen-code", privateMode: { modelId: "Qwen/Qwen3.8-27B" } },
      messages: [
        {
          id: "m-1",
          role: "agent",
          content: "Done.",
          timestamp: 1,
          verification: {
            state: "verified",
            kind: "provider_tee",
            signer: "0x1234567890abcdef1234567890abcdef12345678",
            signed: 1,
            total: 1,
          },
        },
      ],
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Verified in TEE/ }));
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Check it yourself in NEAR AI's Verification Center" }),
      );
    });

    expect(emitted).toContainEqual({
      event: "popout-action",
      payload: { sessionId: "s-1", action: { kind: "open-url", url: verificationCenterUrl("Qwen/Qwen3.8-27B") } },
    });
  });

  it("says a private session's credits ran out and blocks its own Send", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: { ...runningSession, profileId: "qwen-code", privateMode: { modelId: "Qwen/Qwen3.8-27B" } },
      messages: [],
      status: { isBusy: false, isWaiting: false, privateCreditsOut: "empty" },
    });

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    await act(async () => {
      fireEvent.change(prompt, { target: { value: "go on" } });
    });
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toHaveProperty("disabled", true);
    expect(screen.getByText("Your credits ran out. Top up to continue.")).toBeDefined();
    await act(async () => {
      fireEvent.keyDown(prompt, { key: "Enter" });
    });
    expect(emitted.some((e) => e.event === "popout-action")).toBe(false);
  });

  it("waits its Send while the delegation pair blocks it, and says why", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: runningSession,
      messages: [],
      status: {
        isBusy: false,
        isWaiting: false,
        sendBlockedReason: "Codex is working on the task you delegated.",
      },
    });

    const send = screen.getByRole("button", { name: "Send message" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    const reason = screen.getByText("Codex is working on the task you delegated.");
    expect(reason).toBeDefined();
    expect(send.getAttribute("aria-describedby")).toBe(reason.id);

    // Typing and Return must not forward a send the main window would drop.
    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    await act(async () => {
      fireEvent.change(prompt, { target: { value: "run the tests" } });
      fireEvent.keyDown(prompt, { key: "Enter" });
    });
    expect(emitted.some((event) => event.event === "popout-action")).toBe(false);
  });

  it("replies to its agent by name", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", { sessionId: "s-1", session: runningSession, messages: [] });
    expect(screen.getByRole("textbox", { name: "Prompt" }).getAttribute("placeholder")).toBe("Reply to Claude Code");
  });

  it("shows the session's plan from the snapshot it is sent", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: runningSession,
      messages: [
        {
          id: "m-1",
          role: "agent",
          content: "Working on it",
          timestamp: 1,
          plan: [
            { content: "Read the parser", status: "completed" },
            { content: "Run the tests", status: "in_progress" },
          ],
        },
      ],
    });

    expect(screen.getByRole("button", { name: "Plan, 1 of 2 done" })).toBeDefined();
  });

  it("shows the session's folder before its title", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", { sessionId: "s-1", session: runningSession, messages: [] });
    const bar = screen.getByRole("banner");
    expect(within(bar).getByText("zorvo")).toBeInTheDocument();
    expect(within(bar).getByText("Fix login")).toBeInTheDocument();
  });

  it("keeps its top bar clear of the window's buttons", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    // The popout is an Overlay window with no sidebar: the traffic lights always float over its bar.
    expect(screen.getByRole("banner").style.paddingLeft).toBe(`${TOP_BAR_TRAFFIC_LIGHT_INSET_PX}px`);
  });

  it("draws one sheet inset on the ground, with the top bar inside it", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    const main = screen.getByRole("main");
    expect(main).toHaveClass("bg-ground", "p-2");
    expect(main.hasAttribute("data-tauri-drag-region")).toBe(true);
    const sheet = main.querySelector('[data-sheet="main"]') as HTMLElement;
    expect(sheet).toHaveClass("rounded-panel", "border", "border-border", "bg-sheet", "overflow-hidden");
    expect(sheet.contains(screen.getByRole("banner"))).toBe(true);
  });

  it("shows the history note for a resumed import with no messages", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: { ...runningSession, historyElsewhere: true },
      messages: [],
    });

    expect(
      await screen.findByText("Earlier messages stay in Claude Code. They are not shown here."),
    ).toBeDefined();
    expect(screen.queryByText("No messages yet.")).toBeNull();
  });

  it("shows no history note for a session whose history is here", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: runningSession,
      messages: [{ id: "m-1", role: "agent", content: "Ready when you are", timestamp: 1 }],
    });

    expect(screen.queryByRole("note")).toBeNull();
  });

  it("main window answers a popout and performs the actions it forwards", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const sessionId = await startSessionInMainWindow(spy);
    await deliver("acp-event", { sessionId, kind: "turn-end", stopReason: "end_turn" });

    await deliver("popout-ready", { sessionId });
    const snapshot = emitted.find((e) => e.event === "session-snapshot")?.payload as { sessionId: string };
    expect(snapshot.sessionId).toBe(sessionId);

    await deliver("popout-action", { sessionId, action: { kind: "send", text: "hello" } });
    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith("acp_prompt", expect.objectContaining({ sessionId, text: "hello" }), undefined),
    );
  });

  it("holds a secret sent from a private popout until Send anyway", async () => {
    fakeStore().state.sessions = [
      {
        ...runningSession,
        profileId: "qwen-code",
        privateMode: { modelId: "Qwen/Qwen3.8-27B" },
      },
    ];
    const spy = vi.spyOn(tauriInternals(), "invoke");
    await act(async () => {
      render(<App />);
    });

    await deliver("popout-action", { sessionId: "s-1", action: { kind: "send", text: `key ${AWS}` } });
    const dialog = await screen.findByRole("dialog", { name: "This message may hold a secret" });
    expect(spy.mock.calls.some(([cmd]) => cmd === "acp_prompt")).toBe(false);

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Send anyway" }));
    });
    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        "acp_prompt",
        expect.objectContaining({ sessionId: "s-1", text: `key ${AWS}` }),
        undefined,
      ),
    );
  });

  it("forwards the option picked on an agent's permission request", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: { ...runningSession, profileId: "qwen-code" },
      messages: [
        {
          id: "m-1",
          role: "agent",
          content: "",
          timestamp: 1,
          actionCard: {
            id: "act-1",
            sessionId: "s-1",
            title: "Permission requested",
            prompt: "Run tests",
            status: "pending",
            timestamp: 1,
            requestId: 3,
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        },
      ],
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    });

    expect(emitted).toContainEqual({
      event: "popout-action",
      payload: { sessionId: "s-1", action: { kind: "choose-option", cardId: "act-1", optionId: "allow" } },
    });
  });

  it("forwards the answer to a card Zorvo made for an agent's tool call", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: { ...runningSession, profileId: "qwen-code" },
      messages: [
        {
          id: "m-1",
          role: "agent",
          content: "",
          timestamp: 1,
          actionCard: {
            id: "act-9",
            sessionId: "s-1",
            title: "Qwen Code wants to open a session in another folder",
            prompt: "New Codex session in /w/other:\nPort the parser.",
            status: "pending",
            timestamp: 1,
            requestId: 0,
            zorvoTool: {
              tool: "start_session",
              callerName: "Qwen Code",
              targetName: "Codex",
              targetId: "codex-acp",
              folder: "/w/other",
              isOtherFolder: true,
            },
            options: [
              { optionId: "zorvo-allow-once", name: "Allow once", kind: "allow_once" },
              { optionId: "zorvo-deny", name: "Deny", kind: "reject_once" },
            ],
          },
        },
      ],
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    });

    expect(emitted).toContainEqual({
      event: "popout-action",
      payload: { sessionId: "s-1", action: { kind: "choose-option", cardId: "act-9", optionId: "zorvo-allow-once" } },
    });
  });

  it("forwards the answers to Qwen Code's questions with the option picked", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: { ...runningSession, profileId: "qwen-code" },
      messages: [
        {
          id: "m-1",
          role: "agent",
          content: "",
          timestamp: 1,
          actionCard: {
            id: "act-1",
            sessionId: "s-1",
            title: "Permission requested",
            prompt: "Ask user 1 question",
            status: "pending",
            timestamp: 1,
            requestId: 3,
            options: [
              { optionId: "proceed_once", name: "Submit", kind: "allow_once" },
              { optionId: "cancel", name: "Cancel", kind: "reject_once" },
            ],
            questions: [
              { question: "Which editor do you use?", header: "Editor", options: [{ label: "Vim" }, { label: "Zed" }], multiSelect: false },
            ],
          },
        },
      ],
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Zed" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });

    expect(emitted).toContainEqual({
      event: "popout-action",
      payload: {
        sessionId: "s-1",
        action: { kind: "choose-option", cardId: "act-1", optionId: "proceed_once", answers: { "0": "Zed" } },
      },
    });
  });

  it("forwards an answer to an agent's form request", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: runningSession,
      messages: [
        {
          id: "m-1",
          role: "agent",
          content: "",
          timestamp: 1,
          elicitation: {
            key: "el-1",
            sessionId: "s-1",
            mode: "form",
            message: "What is your name?",
            status: "pending",
            timestamp: 1,
            fields: [{ name: "name", title: "Name", required: true, kind: { type: "text" } }],
          },
        },
      ],
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText(/Name/), { target: { value: "Ada" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });

    expect(emitted).toContainEqual({
      event: "popout-action",
      payload: {
        sessionId: "s-1",
        action: { kind: "answer-elicitation", key: "el-1", answer: { action: "accept", content: { name: "Ada" } } },
      },
    });
    // What the user typed goes to the main window only, never to the other popouts.
    expect(sentTo).toContainEqual({ target: "main", event: "popout-action" });
    expect(broadcast).not.toContain("popout-action");
  });

  it("main window answers an agent's request when its popout asks", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const sessionId = await startSessionInMainWindow(spy);
    await deliver("acp-event", {
      sessionId,
      kind: "elicitation",
      key: "el-1",
      request: { mode: "url", message: "Sign in", url: "https://acme.example/login", host: "acme.example" },
    });

    await deliver("popout-action", {
      sessionId,
      action: { kind: "answer-elicitation", key: "el-1", answer: { action: "accept" } },
    });
    await deliver("popout-action", { sessionId, action: { kind: "reopen-elicitation-url", key: "el-1" } });

    expect(spy).toHaveBeenCalledWith(
      "acp_respond_elicitation",
      { sessionId, key: "el-1", action: "accept", content: null },
      undefined,
    );
    expect(spy).toHaveBeenCalledWith("acp_reopen_elicitation_url", { sessionId, key: "el-1" }, undefined);
  });

  it("shows the agent working and stops it from the popout", async () => {
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", {
      sessionId: "s-1",
      session: runningSession,
      messages: [{ id: "u-1", role: "user", content: "refactor it", timestamp: 1 }],
      status: { isBusy: true, isWaiting: false, contextUsage: { used: 300_000, size: 1_000_000 } },
    });

    expect(screen.getByTestId("agent-working")).toBeDefined();
    expect(screen.getByRole("meter", { name: "Context used" }).getAttribute("aria-valuenow")).toBe("30");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop agent" }));
    });

    expect(emitted).toContainEqual({ event: "popout-action", payload: { sessionId: "s-1", action: { kind: "stop" } } });
  });

  it("main window stops a session's turn when its popout asks", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const sessionId = await startSessionInMainWindow(spy);

    await deliver("popout-action", { sessionId, action: { kind: "stop" } });

    expect(spy).toHaveBeenCalledWith("acp_cancel", { sessionId }, undefined);
  });

  it("leaves a pasted image to the browser, since a popout has no way to say a paste failed", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    await act(async () => {
      render(<PopoutApp sessionId="s-1" />);
    });
    await deliver("session-snapshot", { sessionId: "s-1", session: runningSession, messages: [] });
    const image = new File(["x"], "shot.png", { type: "image/png" });
    const clipboardData = {
      files: [image],
      items: [{ kind: "file", type: "image/png", getAsFile: () => image }],
      types: ["Files"],
      getData: () => "",
    };

    const notPrevented = fireEvent.paste(screen.getByRole("textbox", { name: "Prompt" }), { clipboardData });
    // Long enough for a save that was wrongly started to reach the backend.
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(notPrevented).toBe(true);
    expect(spy.mock.calls.some(([cmd]) => cmd === "save_pasted_image")).toBe(false);
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });
});

