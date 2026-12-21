import { describe, it, expect, vi, afterEach } from "vitest";
import { render, renderHook, screen, act, fireEvent, within, waitFor } from "@testing-library/react";
import { agentsMenu } from "./sidebar-helpers";
import type { FakeTauriStore } from "./setup";

type Listener = (event: { payload: unknown }) => void;
const listeners = new Map<string, Listener>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: Listener) => {
    listeners.set(event, cb);
    return Promise.resolve(() => listeners.delete(event));
  },
  emit: () => Promise.resolve(),
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    loadAddon() {}
    open() {}
    focus() {}
    write(_data: string, callback?: () => void) {
      callback?.();
    }
    onData() {
      return { dispose() {} };
    }
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

import App from "../App";
import { useAcpLogin } from "../hooks/useAcpLogin";
import { useAgentSignIn } from "../hooks/useAgentSignIn";

type TauriInternals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
type InvokeCall = [string, Record<string, unknown> | undefined, ...unknown[]];
type Override = (args: Record<string, unknown> | undefined) => Promise<unknown>;

function tauriInternals(): TauriInternals {
  return (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__;
}

function fakeStore(): FakeTauriStore {
  return (window as unknown as { __FAKE_TAURI_STORE__: FakeTauriStore }).__FAKE_TAURI_STORE__;
}

function callsTo(spy: { mock: { calls: unknown[][] } }, cmd: string) {
  return (spy.mock.calls as unknown as InvokeCall[]).filter(([name]) => name === cmd);
}

async function terminalEvent(payload: Record<string, unknown>) {
  await act(async () => {
    listeners.get("sign-in-terminal")?.({ payload });
  });
}

/** The fake backend itself, for mocks that change one command and pass the rest through. */
let realInvoke: TauriInternals["invoke"] = () => Promise.resolve();

async function renderWithQwen() {
  fakeStore().state.settings.defaultAgentId = "qwen";
  realInvoke = tauriInternals().invoke;
  const spy = vi.spyOn(tauriInternals(), "invoke");
  await act(async () => {
    render(<App />);
  });
  return spy;
}

function prompt(): HTMLTextAreaElement {
  return screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;
}

async function send(text: string) {
  await act(async () => {
    fireEvent.change(prompt(), { target: { value: text } });
    fireEvent.keyDown(prompt(), { key: "Enter" });
  });
}

const TERMINAL_METHODS = [{ id: "claude-ai-login", name: "Claude Subscription", type: "terminal" }];

/** The re-check after a sign-in, which only asks whether someone is signed in. */
const isRecheck = (args: Record<string, unknown> | undefined) => args?.needsOptions === false;

/**
 * Sends "hello" to a new session whose agent refuses to start until the user
 * signs in (`refusals` times), and waits for the sign-in panel.
 */
async function sendRefused({
  methods = TERMINAL_METHODS,
  refusals = 1,
  overrides = {},
}: { methods?: unknown[]; refusals?: number; overrides?: Record<string, Override> } = {}) {
  const spy = await renderWithQwen();
  let starts = 0;
  spy.mockImplementation((cmd, args) => {
    if (cmd === "acp_start_session" && starts++ < refusals) {
      return Promise.reject(`ACP_AUTH_REQUIRED:${JSON.stringify(methods)}`);
    }
    const override = overrides[cmd];
    return override ? override(args) : realInvoke(cmd, args);
  });
  await send("hello");
  const panel = within(await screen.findByRole("region", { name: "Sign in to Qwen Code" }));
  expect(prompt().value).toBe("hello");
  return { spy, panel };
}

/** Clicks the terminal sign-in and returns its dialog and the id of the login's terminal. */
async function startTerminalSignIn(spy: { mock: { calls: unknown[][] } }, panel: ReturnType<typeof within>) {
  await act(async () => {
    fireEvent.click(panel.getByRole("button", { name: "Sign in with Claude Subscription" }));
  });
  const dialog = within(await screen.findByRole("dialog", { name: "Sign in to Qwen Code" }));
  const terminalId = String(callsTo(spy, "acp_start_terminal_sign_in")[0][1]?.terminalId);
  return { dialog, terminalId };
}

/** Signs in through the terminal login, which ends with `exitCode`. */
async function signInInTerminal(spy: { mock: { calls: unknown[][] } }, panel: ReturnType<typeof within>, exitCode = 0) {
  const { dialog, terminalId } = await startTerminalSignIn(spy, panel);
  await terminalEvent({ terminalId, kind: "exit", exitCode });
  return dialog;
}

/** A promise the test settles itself, for an answer that comes while the user acts. */
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function promptedTexts(spy: { mock: { calls: unknown[][] } }) {
  return callsTo(spy, "acp_prompt").map(([, args]) => args?.text);
}

describe("signing in to an ACP agent from the app", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    listeners.clear();
  });

  it("signs in through the agent's terminal login and sends the refused message", async () => {
    const { spy, panel } = await sendRefused();

    await signInInTerminal(spy, panel);

    await waitFor(() => expect(callsTo(spy, "acp_start_session")).toHaveLength(2));
    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    expect(prompt().value).toBe("");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("region", { name: "Sign in to Qwen Code" })).toBeNull();
    // The panel's button that opened the dialog is gone: the composer takes focus.
    expect(document.activeElement).toBe(prompt());
  });

  it("says in the panel's status line that the refused message is sent again", async () => {
    const { panel } = await sendRefused();

    expect(panel.getByRole("status").textContent).toBe("Your message will be sent again after you sign in.");
  });

  it("shows the session running again once the refused message is sent", async () => {
    const { spy, panel } = await sendRefused();

    await signInInTerminal(spy, panel);

    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    await waitFor(() => expect(fakeStore().state.sessions).toMatchObject([{ status: "running", endedAt: null }]));
  });

  it("puts the message back in the composer when sending it again fails", async () => {
    const { spy, panel } = await sendRefused({
      overrides: { acp_start_session: () => Promise.reject("spawn failed") },
    });

    await signInInTerminal(spy, panel);

    await waitFor(() => expect(callsTo(spy, "acp_start_session")).toHaveLength(2));
    await waitFor(() => expect(prompt().value).toBe("hello"));
    expect(callsTo(spy, "acp_prompt")).toHaveLength(0);
  });

  it("keeps the dialog open with the reason when the login fails", async () => {
    const { spy, panel } = await sendRefused();

    const dialog = await signInInTerminal(spy, panel, 1);

    expect(dialog.getByText("The sign-in ended with code 1")).toBeDefined();
    expect(dialog.getByRole("button", { name: "Try again" })).toBeDefined();
    expect(callsTo(spy, "acp_start_session")).toHaveLength(1);
    expect(callsTo(spy, "acp_prompt")).toHaveLength(0);
  });

  it("says the agent still is signed out when it says so after the login", async () => {
    const { spy, panel } = await sendRefused({
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.reject("ACP_AUTH_REQUIRED:[]") : realInvoke("acp_probe_agent", args)),
      },
    });

    const dialog = await signInInTerminal(spy, panel);

    expect(await dialog.findByText("Qwen Code still says you are signed out")).toBeDefined();
    expect(callsTo(spy, "acp_start_session")).toHaveLength(1);
    expect(callsTo(spy, "acp_prompt")).toHaveLength(0);
  });

  it("Check again sends the refused message once a key was set up outside the app", async () => {
    const keyMethods = [{ id: "api-key", name: "API Key", _meta: { "api-key": { provider: "x" } } }];
    const { spy, panel } = await sendRefused({
      methods: keyMethods,
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.resolve({ signInChecked: true }) : realInvoke("acp_probe_agent", args)),
      },
    });
    expect(panel.queryByRole("button", { name: /^Sign in with / })).toBeNull();

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Check again" }));
    });

    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    expect(callsTo(spy, "acp_authenticate")).toHaveLength(0);
    expect(screen.queryByRole("region", { name: "Sign in to Qwen Code" })).toBeNull();
  });

  /** The commands the spy saw, in order: the environment re-read and the re-check; get_agent_profiles must not appear. */
  const sequenceOf = (spy: { mock: { calls: unknown[][] } }) =>
    (spy.mock.calls as unknown as InvokeCall[]).flatMap(([name, args]) => {
      if (name === "refresh_login_env") return ["refresh"];
      if (name === "get_agent_profiles" && args?.refresh === true) return ["registry-refresh"];
      if (name === "acp_probe_agent" && isRecheck(args)) return ["probe"];
      return [];
    });

  it("Check again re-reads the login shell's environment, and only that, before it asks the agent", async () => {
    const keyMethods = [{ id: "api-key", name: "API Key", _meta: { "api-key": { provider: "x" } } }];
    const { spy, panel } = await sendRefused({
      methods: keyMethods,
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.resolve({ signInChecked: true }) : realInvoke("acp_probe_agent", args)),
      },
    });
    expect(sequenceOf(spy)).toEqual([]);

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Check again" }));
    });

    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    expect(sequenceOf(spy)).toEqual(["refresh", "probe"]);
  });

  it("Check again shows it is checking while the environment is read", async () => {
    const refresh = deferred();
    const keyMethods = [{ id: "api-key", name: "API Key", _meta: { "api-key": { provider: "x" } } }];
    const { spy, panel } = await sendRefused({
      methods: keyMethods,
      overrides: {
        refresh_login_env: () => refresh.promise,
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.resolve({ signInChecked: true }) : realInvoke("acp_probe_agent", args)),
      },
    });

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Check again" }));
    });

    expect(screen.getByText("Checking whether you are signed in…")).toBeDefined();
    expect((panel.getByRole("button", { name: "Check again" }) as HTMLButtonElement).disabled).toBe(true);
    expect(sequenceOf(spy)).toEqual(["refresh"]);

    await act(async () => {
      refresh.resolve([]);
    });
    await waitFor(() => expect(sequenceOf(spy)).toEqual(["refresh", "probe"]));
  });

  it("Check again still asks the agent when reading the environment fails", async () => {
    const keyMethods = [{ id: "api-key", name: "API Key", _meta: { "api-key": { provider: "x" } } }];
    const { spy, panel } = await sendRefused({
      methods: keyMethods,
      overrides: {
        refresh_login_env: () => Promise.reject("login shell timed out"),
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.resolve({ signInChecked: true }) : realInvoke("acp_probe_agent", args)),
      },
    });

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Check again" }));
    });

    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    expect(sequenceOf(spy)).toEqual(["refresh", "probe"]);
  });

  it("a Check again dismissed while the environment is read asks nobody and sends nothing", async () => {
    const refresh = deferred();
    const keyMethods = [{ id: "api-key", name: "API Key", _meta: { "api-key": { provider: "x" } } }];
    const { spy, panel } = await sendRefused({
      methods: keyMethods,
      overrides: {
        refresh_login_env: () => refresh.promise,
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.resolve({ signInChecked: true }) : realInvoke("acp_probe_agent", args)),
      },
    });
    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Check again" }));
    });
    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Dismiss sign-in" }));
    });

    await act(async () => {
      refresh.resolve([]);
    });

    expect(sequenceOf(spy)).toEqual(["refresh"]);
    expect(callsTo(spy, "acp_prompt")).toHaveLength(0);
    expect(prompt().value).toBe("hello");
  });

  it("Check again says the agent still is signed out when it says so", async () => {
    const keyMethods = [{ id: "api-key", name: "API Key", _meta: { "api-key": { provider: "x" } } }];
    const { spy, panel } = await sendRefused({
      methods: keyMethods,
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.reject("ACP_AUTH_REQUIRED:[]") : realInvoke("acp_probe_agent", args)),
      },
    });

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Check again" }));
    });

    expect(await screen.findByText("Sign-in failed: Qwen Code still says you are signed out")).toBeDefined();
    expect(callsTo(spy, "acp_start_session")).toHaveLength(1);
    expect(prompt().value).toBe("hello");
  });

  it("marks the agent as needing a sign-in in the sidebar, then Ready once it is signed in", async () => {
    const { spy, panel } = await sendRefused({
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.resolve({ signInChecked: true }) : realInvoke("acp_probe_agent", args)),
      },
    });
    const agents = () => within(agentsMenu());

    expect(agents().getByRole("button", { name: "Sign in to Qwen Code" })).toBeDefined();

    await signInInTerminal(spy, panel);

    await waitFor(() => expect(agents().queryByRole("button", { name: "Sign in to Qwen Code" })).toBeNull());
    expect(agents().getAllByText("Ready").length).toBeGreaterThan(0);
    await waitFor(() =>
      expect((fakeStore().state.settings as { signedInAgents?: string[] }).signedInAgents).toContain("qwen-code"),
    );
  });

  it("Check again does not call the agent signed in when it could not be asked", async () => {
    const keyMethods = [{ id: "api-key", name: "API Key", _meta: { "api-key": { provider: "x" } } }];
    const { spy, panel } = await sendRefused({
      methods: keyMethods,
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.reject("npx not found") : realInvoke("acp_probe_agent", args)),
      },
    });

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Check again" }));
    });

    expect(await screen.findByText("Sign-in failed: Could not ask Qwen Code whether you are signed in")).toBeDefined();
    expect(callsTo(spy, "acp_prompt")).toHaveLength(0);
    expect((fakeStore().state.settings as { signedInAgents?: string[] }).signedInAgents ?? []).not.toContain("qwen-code");
  });

  it("the menu's Sign in shows the agent's ways in inside its row, and the screen behind it stays", async () => {
    const { spy, panel } = await sendRefused({
      overrides: {
        acp_probe_sign_in: () => Promise.reject(`ACP_AUTH_REQUIRED:${JSON.stringify(TERMINAL_METHODS)}`),
      },
    });
    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Dismiss sign-in" }));
    });
    const sessionsBefore = callsTo(spy, "acp_start_session").length;

    const signIn = within(agentsMenu()).getByRole("button", { name: "Sign in to Qwen Code" });
    await act(async () => {
      fireEvent.click(signIn);
    });

    const row = await within(agentsMenu()).findByRole("group", { name: "Qwen Code sign-in" });
    expect(within(row).getAllByRole("button").length).toBeGreaterThan(0);
    // No new session and no draft panel: the sign-in happens in the menu.
    expect(screen.queryByRole("region", { name: "Sign in to Qwen Code" })).toBeNull();
    expect(callsTo(spy, "acp_start_session")).toHaveLength(sessionsBefore);
  });

  it("a sign-in started from the menu while a refused message waits keeps it, and sends it once signed in", async () => {
    const { spy } = await sendRefused({
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.resolve({ signInChecked: true }) : realInvoke("acp_probe_agent", args)),
      },
    });

    // Opened outside act, as a user's click: the sidebar's menu is then up before Sign in is pressed.
    fireEvent.click(screen.getByRole("button", { name: "Agents, sign-in needed" }));
    await act(async () => {
      fireEvent.click(within(agentsMenu()).getByRole("button", { name: "Sign in to Qwen Code" }));
    });
    const row = await within(agentsMenu()).findByRole("group", { name: "Qwen Code sign-in" });
    await act(async () => {
      fireEvent.click(within(row).getByRole("button", { name: "Sign in with Claude Subscription" }));
    });
    const dialog = within(await screen.findByRole("dialog", { name: "Sign in to Qwen Code" }));
    // The panel still holds the refused message: the menu's sign-in did not drop it.
    expect(screen.getByRole("region", { name: "Sign in to Qwen Code" })).toBeDefined();

    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "I've signed in" }));
    });

    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
  });

  it("I've signed in while the login runs stops it and checks again, and a signed-out answer leaves the message", async () => {
    const { spy, panel } = await sendRefused({
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.reject("ACP_AUTH_REQUIRED:[]") : realInvoke("acp_probe_agent", args)),
      },
    });
    const { dialog, terminalId } = await startTerminalSignIn(spy, panel);

    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "I've signed in" }));
    });

    expect(callsTo(spy, "terminate_session").map(([, args]) => args)).toContainEqual({ sessionId: terminalId });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(sequenceOf(spy)).toEqual(["refresh", "probe"]));
    expect(promptedTexts(spy)).toEqual([]);
    expect(prompt().value).toBe("hello");
  });

  it("I've signed in while the login runs sends the message once the check finds the user signed in", async () => {
    const { spy, panel } = await sendRefused({
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? Promise.resolve({ signInChecked: true }) : realInvoke("acp_probe_agent", args)),
      },
    });
    const { dialog } = await startTerminalSignIn(spy, panel);

    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "I've signed in" }));
    });

    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    expect(sequenceOf(spy)).toEqual(["refresh", "probe"]);
  });

  it("Cancel while the login runs stops it and checks nothing", async () => {
    const { spy, panel } = await sendRefused();
    const { dialog, terminalId } = await startTerminalSignIn(spy, panel);
    const probesBefore = callsTo(spy, "acp_probe_agent").length;

    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    });

    expect(callsTo(spy, "terminate_session").map(([, args]) => args)).toContainEqual({ sessionId: terminalId });
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {});
    expect(callsTo(spy, "acp_probe_agent")).toHaveLength(probesBefore);
    expect(prompt().value).toBe("hello");
  });

  it("Close before the login runs, or after it failed, checks nothing", async () => {
    const start = deferred();
    const { spy, panel } = await sendRefused({ overrides: { acp_start_terminal_sign_in: () => start.promise } });
    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Sign in with Claude Subscription" }));
    });
    const starting = within(await screen.findByRole("dialog", { name: "Sign in to Qwen Code" }));
    expect(starting.getByText("Starting Qwen Code…")).toBeDefined();

    await act(async () => {
      fireEvent.click(starting.getByRole("button", { name: "Close" }));
    });
    expect(sequenceOf(spy)).toEqual([]);

    start.resolve(undefined);
    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Sign in with Claude Subscription" }));
    });
    const failed = within(await screen.findByRole("dialog", { name: "Sign in to Qwen Code" }));
    // The second login's terminal, not the one closed while it started.
    const secondId = String(callsTo(spy, "acp_start_terminal_sign_in").at(-1)?.[1]?.terminalId);
    await terminalEvent({ terminalId: secondId, kind: "exit", exitCode: 1 });
    expect(await failed.findByText("The sign-in ended with code 1")).toBeDefined();
    await act(async () => {
      fireEvent.click(failed.getByRole("button", { name: "Close" }));
    });
    expect(sequenceOf(spy)).toEqual([]);
  });

  describe("an agent whose only way in is its own setup", () => {
    const QWEN_SETUP = [{ id: "openai", name: "Use OpenAI API key", _meta: { type: "terminal", args: ["--auth-type=openai"] } }];

    async function openSetup(onProbe: () => Promise<unknown>) {
      const spy = await renderWithQwen();
      let starts = 0;
      spy.mockImplementation((cmd, args) => {
        if (cmd === "acp_start_session" && starts++ < 1) return Promise.reject(`ACP_AUTH_REQUIRED:${JSON.stringify(QWEN_SETUP)}`);
        if (cmd === "acp_start_agent_setup") return Promise.resolve();
        if (cmd === "acp_probe_agent" && isRecheck(args as Record<string, unknown>)) return onProbe();
        return realInvoke(cmd, args);
      });
      await send("hello");
      const card = within(await screen.findByRole("region", { name: "Set up Qwen Code" }));
      await act(async () => {
        fireEvent.click(card.getByRole("button", { name: "Open setup in terminal" }));
      });
      const dialog = within(await screen.findByRole("dialog", { name: "Set up Qwen Code" }));
      const [[, args]] = callsTo(spy, "acp_start_agent_setup");
      return { spy, dialog, terminalId: String(args?.terminalId), args };
    }

    it("opens the agent's own setup, naming no method, and I'm done checks and sends the message", async () => {
      const { spy, dialog, args } = await openSetup(() => Promise.resolve({ signInChecked: true }));

      expect(Object.keys(args ?? {}).sort()).toEqual(["cwd", "profileId", "terminalId"]);
      expect(callsTo(spy, "acp_start_terminal_sign_in")).toHaveLength(0);
      await act(async () => {
        fireEvent.click(dialog.getByRole("button", { name: "I'm done" }));
      });

      await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
      expect(sequenceOf(spy)).toEqual(["refresh", "probe"]);
    });

    it("checks when the user quits the setup, whatever its exit code, and shows it is checking", async () => {
      const probe = deferred();
      const { spy, dialog, terminalId } = await openSetup(() => probe.promise);

      await terminalEvent({ terminalId, kind: "exit", exitCode: 130 });

      expect(await dialog.findByText("Checking your sign-in…")).toBeDefined();
      expect(dialog.queryByText(/ended with code/)).toBeNull();
      await act(async () => {
        probe.resolve({ signInChecked: true });
      });
      await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    });
  });

  it("does not send a message the user changed", async () => {
    const { spy, panel } = await sendRefused();
    await act(async () => {
      fireEvent.change(prompt(), { target: { value: "hello there" } });
    });

    await signInInTerminal(spy, panel);

    expect(await screen.findByText("Signed in to Qwen Code. Send your message again.")).toBeDefined();
    expect(callsTo(spy, "acp_start_session")).toHaveLength(1);
    expect(prompt().value).toBe("hello there");
  });

  it("does not send into another session", async () => {
    const { spy } = await sendRefused();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New session" }));
    });

    // In the draft the panel sits right above the card it holds back, whose bottom row has the folder chip.
    const region = screen.getByRole("region", { name: "Sign in to Qwen Code" });
    const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(region.closest("[data-above-card]")).not.toBeNull();
    expect(follows(region, prompt())).toBe(true);
    expect(follows(region, screen.getByRole("button", { name: /^Folder:/ }))).toBe(true);

    await signInInTerminal(spy, within(region));

    expect(await screen.findByText("Signed in to Qwen Code. Send your message again.")).toBeDefined();
    expect(callsTo(spy, "acp_start_session")).toHaveLength(1);
  });

  it("an agent sign-in sends the refused message too", async () => {
    const { spy, panel } = await sendRefused({
      methods: [{ id: "chat-gpt", name: "ChatGPT" }],
      overrides: { acp_authenticate: () => Promise.resolve(undefined) },
    });

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Sign in with ChatGPT" }));
    });

    await waitFor(() => expect(callsTo(spy, "acp_start_session")).toHaveLength(2));
    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    expect(screen.queryByRole("region", { name: "Sign in to Qwen Code" })).toBeNull();
  });

  it("a second refusal opens the panel again without retrying", async () => {
    const { spy, panel } = await sendRefused({ refusals: Infinity });

    await signInInTerminal(spy, panel);

    await waitFor(() => expect(callsTo(spy, "acp_start_session")).toHaveLength(2));
    const again = within(await screen.findByRole("region", { name: "Sign in to Qwen Code" }));
    expect(again.getByRole("button", { name: "Sign in with Claude Subscription" })).toBeDefined();
    await waitFor(() => expect(prompt().value).toBe("hello"));
    expect(callsTo(spy, "acp_start_session")).toHaveLength(2);
    expect(callsTo(spy, "acp_prompt")).toHaveLength(0);
  });

  it("Close during the check hides the dialog, lets that check finish, and sends the message once", async () => {
    const recheck = deferred();
    const { spy, panel } = await sendRefused({
      overrides: {
        acp_probe_agent: (args) => (isRecheck(args) ? recheck.promise : realInvoke("acp_probe_agent", args)),
      },
    });
    const dialog = await signInInTerminal(spy, panel);
    expect(await dialog.findByText("Checking your sign-in…")).toBeDefined();
    const probes = () => callsTo(spy, "acp_probe_agent").filter(([, args]) => isRecheck(args)).length;

    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(probes()).toBe(1);
    await act(async () => {
      recheck.resolve({ signInChecked: true });
    });

    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    expect(probes()).toBe(1);
  });

  it("Close during the check of a setup the user quit still sends the message", async () => {
    const recheck = deferred();
    const QWEN_SETUP = [{ id: "openai", name: "Use OpenAI API key", _meta: { type: "terminal", args: ["--auth-type=openai"] } }];
    const spy = await renderWithQwen();
    let starts = 0;
    spy.mockImplementation((cmd, args) => {
      if (cmd === "acp_start_session" && starts++ < 1) return Promise.reject(`ACP_AUTH_REQUIRED:${JSON.stringify(QWEN_SETUP)}`);
      if (cmd === "acp_start_agent_setup") return Promise.resolve();
      if (cmd === "acp_probe_agent" && isRecheck(args as Record<string, unknown>)) return recheck.promise;
      return realInvoke(cmd, args);
    });
    await send("hello");
    const card = within(await screen.findByRole("region", { name: "Set up Qwen Code" }));
    await act(async () => {
      fireEvent.click(card.getByRole("button", { name: "Open setup in terminal" }));
    });
    const dialog = within(await screen.findByRole("dialog", { name: "Set up Qwen Code" }));
    await terminalEvent({ terminalId: String(callsTo(spy, "acp_start_agent_setup")[0][1]?.terminalId), kind: "exit", exitCode: 130 });
    expect(await dialog.findByText("Checking your sign-in…")).toBeDefined();

    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    });
    await act(async () => {
      recheck.resolve({ signInChecked: true });
    });

    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
  });

  it("v2 waits for explicit browser approval and retries after login on the authenticated connection", async () => {
    const authenticate = deferred();
    const url = "https://login.example.org/authorize?code=temporary";
    const request = { mode: "url", url, host: "login.example.org", message: "Continue in the browser" };
    const { spy, panel } = await sendRefused({
      methods: [{ id: "login", name: "Browser", type: "agent" }],
      overrides: {
        acp_authenticate: (args) => {
          listeners.get("acp-auth-event")?.({ payload: { sessionId: args?.authId, kind: "elicitation", key: "k", request } });
          return authenticate.promise;
        },
        acp_probe_agent: () => Promise.reject("ACP_AUTH_REQUIRED:[]"),
      },
    });
    await act(async () => { fireEvent.click(panel.getByRole("button", { name: "Sign in with Browser" })); });
    const authId = callsTo(spy, "acp_authenticate")[0][1]?.authId;
    expect(authId).toMatch(/^auth:/);
    const dialog = within(screen.getByRole("dialog", { name: "Sign in to Qwen Code" }));
    expect(dialog.getByText(request.host)).toBeDefined();
    expect(dialog.getByText(url)).toBeDefined();
    expect(callsTo(spy, "acp_respond_elicitation")).toHaveLength(0);
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Open in browser" })); });
    expect(callsTo(spy, "acp_respond_elicitation").map(([, args]) => args)).toEqual([
      { sessionId: authId, key: "k", action: "accept", content: null },
    ]);
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Open again" })); });
    expect(callsTo(spy, "acp_reopen_elicitation_url")[0][1]).toEqual({ sessionId: authId, key: "k" });
    await act(async () => {
      listeners.get("acp-auth-event")?.({ payload: { sessionId: authId, kind: "elicitation-complete", key: "k" } });
    });
    expect(promptedTexts(spy)).toHaveLength(0);
    const probes = callsTo(spy, "acp_probe_agent").length;
    await act(async () => { authenticate.resolve({ protocol: "v2" }); });
    await waitFor(() => expect(promptedTexts(spy)).toEqual(["hello"]));
    expect(callsTo(spy, "acp_probe_agent")).toHaveLength(probes);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(JSON.stringify(fakeStore())).not.toContain("temporary");
    expect(JSON.stringify(callsTo(spy, "save_transcript"))).not.toContain("temporary");
  });

  it("v2 answers each login page once and respects cancellation before the next render", async () => {
    const authenticate = deferred();
    const real = tauriInternals().invoke;
    const spy = vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "acp_authenticate" ? authenticate.promise : real(cmd, args),
    );
    const { result } = renderHook(useAcpLogin);
    await act(async () => { void result.current.run("agent", "/workspace", "login", "Agent"); });
    const sessionId = callsTo(spy, "acp_authenticate")[0][1]?.authId;
    const request = { mode: "url", host: "example.org", url: "https://example.org/", message: "Continue" };
    const emit = (key: string, kind = "elicitation") =>
      listeners.get("acp-auth-event")?.({ payload: { sessionId, kind, key, request } });
    act(() => {
      emit("first");
      emit("second");
      emit("third");
    });

    const { actOnPage } = result.current;
    await act(async () => {
      const first = actOnPage("first", { action: "accept" });
      void actOnPage("first", { action: "decline" });
      emit("second", "elicitation-cancelled");
      void actOnPage("second", { action: "accept" });
      await actOnPage("third", { action: "decline" });
      await first;
    });
    expect(callsTo(spy, "acp_respond_elicitation").map(([, args]) => args)).toEqual([
      { sessionId, key: "first", action: "accept", content: null },
      { sessionId, key: "third", action: "decline", content: null },
    ]);
    expect(result.current.pages).toMatchObject([{ key: "first", status: "opened" }]);
    await act(async () => { authenticate.resolve({ protocol: "v2" }); });
  });

  it("cancelling before the login listener resolves removes it without starting authentication", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const { result } = renderHook(useAcpLogin);
    await act(async () => {
      const login = result.current.run("agent", "/workspace", "login", "Agent");
      result.current.cancel();
      expect(await login).toMatchObject({ ok: false, cancelled: true });
    });
    expect(listeners.has("acp-auth-event")).toBe(false);
    expect(callsTo(spy, "acp_authenticate")).toHaveLength(0);
    expect(callsTo(spy, "acp_cancel_authentication")).toHaveLength(0);
  });

  it("v2 keeps the browser action available on failure and hides agent error details", async () => {
    const authenticate = deferred();
    const respond = vi.fn().mockRejectedValueOnce("Unable to open ?code=private").mockResolvedValueOnce(null);
    const { spy, panel } = await sendRefused({
      methods: [{ id: "login", name: "Browser", type: "agent" }],
      overrides: { acp_authenticate: () => authenticate.promise, acp_respond_elicitation: respond },
    });
    await act(async () => { fireEvent.click(panel.getByRole("button", { name: "Sign in with Browser" })); });
    const sessionId = callsTo(spy, "acp_authenticate")[0][1]?.authId;
    const request = { mode: "url", host: "example.org", url: "https://example.org/", message: "Continue" };
    await act(async () => {
      listeners.get("acp-auth-event")?.({ payload: { sessionId, kind: "elicitation", key: "k", request } });
    });
    const dialog = within(screen.getByRole("dialog", { name: "Sign in to Qwen Code" }));
    const cancel = dialog.getByRole("button", { name: "Cancel sign-in" });
    cancel.focus();
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Open in browser" })); });
    expect(dialog.getByRole("alert").textContent).toContain("Try again");
    expect(dialog.queryByText(/code=private/)).toBeNull();
    expect(document.activeElement === cancel).toBe(true);
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Open in browser" })); });
    expect(respond).toHaveBeenCalledTimes(2);
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByRole("button", { name: "Open again" })).toBeDefined();
    await act(async () => { fireEvent.click(cancel); authenticate.resolve({ protocol: "v2" }); });
    expect(promptedTexts(spy)).toHaveLength(0);
  });

  it("v2 isolates login URLs by attempt, refuses forms and cancels a dismissed login", async () => {
    const authenticate = deferred();
    const { spy, panel } = await sendRefused({
      methods: [{ id: "login", name: "Browser", type: "agent" }],
      overrides: { acp_authenticate: () => authenticate.promise },
    });
    await act(async () => { fireEvent.click(panel.getByRole("button", { name: "Sign in with Browser" })); });
    const authId = callsTo(spy, "acp_authenticate")[0][1]?.authId;
    const emit = (payload: Record<string, unknown>) =>
      act(async () => { listeners.get("acp-auth-event")?.({ payload: { sessionId: authId, kind: "elicitation", ...payload } }); });
    const request = { mode: "url", host: "example.org", url: "https://example.org/", message: "Continue" };
    await emit({ sessionId: "auth:old", key: "old", request });
    await emit({ key: "form", request: { mode: "form", fields: [], message: "Enter your password" } });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Enter your password")).toBeNull();
    expect(callsTo(spy, "acp_respond_elicitation").map(([, args]) => args)).toEqual([
      { sessionId: authId, key: "form", action: "cancel", content: null },
    ]);
    await emit({ key: "first", request });
    await emit({ key: "second", request: { ...request, message: "Another page" } });
    await emit({ kind: "elicitation-cancelled", key: "first" });
    const dialog = within(screen.getByRole("dialog", { name: "Sign in to Qwen Code" }));
    expect(dialog.queryByText("Continue")).toBeNull();
    expect(dialog.getByText("Another page")).toBeDefined();
    await act(async () => { fireEvent.keyDown(document, { key: "Escape" }); });
    expect(callsTo(spy, "acp_cancel_authentication").map(([, args]) => args)).toEqual([{ authId }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => { authenticate.resolve({ protocol: "v2" }); });
    expect(promptedTexts(spy)).toHaveLength(0);
    expect(prompt().value).toBe("hello");
  });

  it("v2 refreshes stale login choices without displaying the raw error", async () => {
    const { panel } = await sendRefused({
      methods: [{ id: "old", name: "Browser", type: "agent" }],
      overrides: { acp_authenticate: () => Promise.reject('ACP_AUTH_REQUIRED:[{"id":"new","name":"Account","type":"agent"}]') },
    });
    await act(async () => { fireEvent.click(panel.getByRole("button", { name: "Sign in with Browser" })); });
    expect(panel.queryByRole("button", { name: "Sign in with Browser" })).toBeNull();
    expect(panel.getByRole("button", { name: "Sign in with Account" })).toBeDefined();
    expect(panel.queryByText(/ACP_AUTH_REQUIRED/)).toBeNull();
  });

  it.each([
    ["v2", { protocol: "v2" }, 0],
    ["v1", null, 1],
  ] as const)("%s scopes the retry of a held prompt after a Settings login in another workspace", async (version, response, retries) => {
    const real = tauriInternals().invoke;
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "acp_authenticate" ? Promise.resolve(response) : real(cmd, args),
    );
    const retryAfterSignIn = vi.fn().mockResolvedValue(true);
    const clear = vi.fn();
    const giveBack = vi.fn();
    const { result } = renderHook(() => useAgentSignIn({
      agents: [],
      composerRef: { current: { clear, giveBack, holdsRestored: () => true } as never },
      activeSessionIdRef: { current: "session-a" },
      retryAfterSignIn,
      onRestore: vi.fn(),
      isHeldFor: () => false,
    }));
    const methods = [{ id: "browser", name: "Browser", kind: "agent" as const }];
    act(() => {
      result.current.auth.requestSignIn("agent", "/a", methods, { sessionId: "session-a", text: "private draft" });
    });
    await act(async () => {
      result.current.startSignIn({ profileId: "agent", cwd: "/b", methods }, "browser");
    });
    expect(retryAfterSignIn).toHaveBeenCalledTimes(retries);
    expect(clear).toHaveBeenCalledTimes(retries);
    if (version === "v2") {
      expect(result.current.auth.authRequest?.status).toBe("signed-in");
      act(() => {
        result.current.handBackKept({ id: "session-a", profileId: "agent", cwd: "/a" }, methods, { text: "held elsewhere" });
      });
      expect(result.current.auth.authRequest).toMatchObject({ status: "idle", cwd: "/a" });
      expect(giveBack).toHaveBeenCalledWith("held elsewhere", undefined);
      expect(retryAfterSignIn).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    }
  });

  it("a sign-in dismissed while it runs sends nothing", async () => {
    const authenticate = deferred();
    const { spy, panel } = await sendRefused({
      methods: [{ id: "chat-gpt", name: "ChatGPT" }],
      overrides: { acp_authenticate: () => authenticate.promise },
    });
    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Sign in with ChatGPT" }));
    });

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Dismiss sign-in" }));
    });
    await act(async () => {
      authenticate.resolve(undefined);
    });

    expect(callsTo(spy, "acp_start_session")).toHaveLength(1);
    expect(prompt().value).toBe("hello");
  });

  it("offers only Close when the agent no longer offers the sign-in", async () => {
    const { panel } = await sendRefused({
      overrides: {
        acp_start_terminal_sign_in: () =>
          Promise.reject(`ACP_AUTH_REQUIRED:${JSON.stringify([{ id: "other", name: "Other", type: "terminal" }])}`),
      },
    });

    await act(async () => {
      fireEvent.click(panel.getByRole("button", { name: "Sign in with Claude Subscription" }));
    });

    const dialog = within(await screen.findByRole("dialog", { name: "Sign in to Qwen Code" }));
    expect(await dialog.findByText("Qwen Code no longer offers this sign-in")).toBeDefined();
    expect(dialog.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(dialog.getByRole("button", { name: "Close" })).toBeDefined();
  });

  it("closes the login's dialog when a new request for the same agent replaces it", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const { result } = renderHook(() =>
      useAgentSignIn({
        agents: [],
        composerRef: { current: null },
        activeSessionIdRef: { current: "session-a" },
        retryAfterSignIn: () => Promise.resolve(true),
        onRestore: () => {},
        isHeldFor: () => false,
      }),
    );
    const methods = [{ id: "login", name: "Log in", kind: "terminal" as const }];
    act(() => result.current.auth.requestSignIn("agent-a", "/work", methods));
    await act(async () => result.current.auth.signIn("login"));
    expect(result.current.terminal.dialog).not.toBeNull();
    const terminalId = result.current.terminal.dialog?.terminalId;

    act(() => result.current.auth.requestSignIn("agent-a", "/work", methods));

    expect(result.current.terminal.dialog).toBeNull();
    expect(callsTo(spy, "terminate_session").map(([, args]) => args)).toContainEqual({ sessionId: terminalId });
  });

  it("does not close another agent's login that is running when a request for this agent comes in", async () => {
    const spy = vi.spyOn(tauriInternals(), "invoke");
    const onSignInNeeded = vi.fn();
    const { result } = renderHook(() =>
      useAgentSignIn({
        agents: [],
        composerRef: { current: null },
        activeSessionIdRef: { current: "session-a" },
        retryAfterSignIn: () => Promise.resolve(true),
        onRestore: () => {},
        isHeldFor: () => false,
        onSignInNeeded,
      }),
    );
    const methods = [{ id: "login", name: "Log in", kind: "terminal" as const }];
    act(() => result.current.auth.requestSignIn("agent-a", "/work", methods));
    await act(async () => result.current.auth.signIn("login"));
    const terminalId = result.current.terminal.dialog?.terminalId;

    let opened = true;
    act(() => {
      opened = result.current.auth.requestSignIn("agent-b", "/work", methods);
    });

    expect(opened).toBe(false);
    expect(result.current.terminal.dialog?.terminalId).toBe(terminalId);
    expect(result.current.auth.authRequest?.profileId).toBe("agent-a");
    expect(callsTo(spy, "terminate_session").map(([, args]) => args)).not.toContainEqual({ sessionId: terminalId });
    // The refusal is not forgotten: agent-b still counts as needing a sign-in.
    expect(onSignInNeeded).toHaveBeenCalledWith("agent-b");
  });

  it("a sign-in that ends after its panel gave way to another agent's leaves that one alone", async () => {
    const authenticate = deferred();
    const real = tauriInternals().invoke;
    vi.spyOn(tauriInternals(), "invoke").mockImplementation((cmd, args) =>
      cmd === "acp_authenticate" ? authenticate.promise : real(cmd, args),
    );
    const retryAfterSignIn = vi.fn();
    const { result } = renderHook(() =>
      useAgentSignIn({
        agents: [],
        composerRef: { current: null },
        activeSessionIdRef: { current: "session-a" },
        retryAfterSignIn,
        onRestore: () => {},
        isHeldFor: () => false,
      }),
    );
    const methods = [{ id: "chat-gpt", name: "ChatGPT", kind: "agent" as const }];
    act(() => result.current.auth.requestSignIn("agent-a", "/work", methods));
    act(() => result.current.auth.signIn("chat-gpt"));

    act(() => result.current.auth.dismiss());
    act(() => result.current.auth.requestSignIn("agent-b", "/work", methods));
    await act(async () => {
      authenticate.resolve(undefined);
    });

    expect(result.current.auth.authRequest).toEqual({ profileId: "agent-b", cwd: "/work", methods, status: "idle" });
    expect(retryAfterSignIn).not.toHaveBeenCalled();
  });
});
