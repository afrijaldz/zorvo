import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  FOCUS_REFRESH_MS,
  LIVE_REFRESH_MS,
  PENDING_REFRESH_MS,
  TURN_REFRESH_MS,
  useWorkspacePullRequests,
} from "../hooks/useWorkspacePullRequests";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
const internals = () => (window as unknown as { __TAURI_INTERNALS__: { invoke: Invoke } }).__TAURI_INTERNALS__;

const answer = (
  number: number,
  {
    state = "open",
    checks = { passing: 0, failing: 0, pending: 0, skipped: 0 },
  }: { state?: string; checks?: { passing: number; failing: number; pending: number; skipped: number } } = {},
) => ({
  branch: "main",
  pullRequests: [{ branch: "feat/row", number, title: "Row", url: "u", state, isDraft: false, checks }],
});

/** Spies on invoke and answers `workspace_pull_requests` with `reply(path)`; returns the folders asked for. */
function fakeBackend(reply: (path: string) => Promise<unknown>) {
  const asked: string[] = [];
  const original = internals().invoke;
  vi.spyOn(internals(), "invoke").mockImplementation((cmd, args) => {
    if (cmd !== "workspace_pull_requests") return original(cmd, args);
    const path = String(args?.path);
    asked.push(path);
    return reply(path);
  });
  return asked;
}

const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useWorkspacePullRequests", () => {
  it("reads each folder once, one gh call for every session in it", async () => {
    const asked = fakeBackend(async () => answer(250));
    const { result } = renderHook(() => useWorkspacePullRequests(["/w/a", "/w/b", "/w/a"], true, []));
    await settle();

    expect(asked.sort()).toEqual(["/w/a", "/w/b"]);
    expect(result.current.get("/w/a")?.pullRequests[0].number).toBe(250);
    expect(result.current.get("/w/a")?.branch).toBe("main");
  });

  it("reads nothing while gh is missing or signed out", async () => {
    const asked = fakeBackend(async () => answer(250));
    const { result } = renderHook(() => useWorkspacePullRequests(["/w/a"], false, []));
    await settle();

    expect(asked).toEqual([]);
    expect(result.current.size).toBe(0);
  });

  it("reads a folder again on focus only once its last read is two minutes old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const asked = fakeBackend(async () => answer(250));
    renderHook(() => useWorkspacePullRequests(["/w/a"], true, []));
    await settle();

    vi.setSystemTime(1_000_000 + FOCUS_REFRESH_MS - 1);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await settle();
    expect(asked).toEqual(["/w/a"]);

    vi.setSystemTime(1_000_000 + FOCUS_REFRESH_MS);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await settle();
    expect(asked).toEqual(["/w/a", "/w/a"]);
  });

  it("reads the folder of a session whose turn ended, at most once a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const asked = fakeBackend(async () => answer(250));
    const { rerender } = renderHook(({ busy }) => useWorkspacePullRequests(["/w/a", "/w/b"], true, busy), {
      initialProps: { busy: ["/w/a"] as string[] },
    });
    await settle();
    expect(asked.sort()).toEqual(["/w/a", "/w/b"]);

    vi.setSystemTime(1_000_000 + TURN_REFRESH_MS);
    rerender({ busy: [] });
    await settle();
    // Only the folder whose session finished, not every folder.
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(2);
    expect(asked.filter((path) => path === "/w/b")).toHaveLength(1);

    rerender({ busy: ["/w/a"] });
    rerender({ busy: [] });
    await settle();
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(2);
  });

  it("reads the folder of the session on screen every minute while the window is in front", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(1_000_000);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const asked = fakeBackend(async () => answer(250));
    renderHook(() => useWorkspacePullRequests(["/w/a", "/w/b"], true, [], { liveFolder: "/w/a" }));
    await settle();
    expect(asked.sort()).toEqual(["/w/a", "/w/b"]);

    vi.setSystemTime(1_000_000 + LIVE_REFRESH_MS);
    act(() => {
      vi.advanceTimersByTime(LIVE_REFRESH_MS);
    });
    await settle();
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(2);
    expect(asked.filter((path) => path === "/w/b")).toHaveLength(1);
  });

  it("reads every folder again when gh is signed in after being signed out", async () => {
    const asked = fakeBackend(async () => answer(250));
    const { rerender } = renderHook(({ isEnabled }) => useWorkspacePullRequests(["/w/a"], isEnabled, []), {
      initialProps: { isEnabled: true },
    });
    await settle();
    rerender({ isEnabled: false });
    rerender({ isEnabled: true });
    await settle();

    expect(asked).toEqual(["/w/a", "/w/a"]);
  });

  it("keeps the last answer through a failure, however many in a row", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let time = 1_000_000;
    vi.setSystemTime(time);
    let isFailing = false;
    fakeBackend(async () => {
      if (isFailing) throw new Error("gh auth login");
      return answer(250);
    });
    const { result } = renderHook(() => useWorkspacePullRequests(["/w/a"], true, []));
    await settle();
    isFailing = true;

    for (let failure = 1; failure <= 5; failure++) {
      time += FOCUS_REFRESH_MS;
      vi.setSystemTime(time);
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await settle();
      // A failed refresh keeps what the last read said, marked as not refreshed rather than blank.
      expect(result.current.get("/w/a")?.pullRequests[0]?.number, `after failure ${failure}`).toBe(250);
      expect(result.current.get("/w/a")?.pullRequests[0]?.stale, `after failure ${failure}`).toBe(true);
    }

    isFailing = false;
    time += FOCUS_REFRESH_MS;
    vi.setSystemTime(time);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await settle();
    expect(result.current.get("/w/a")?.pullRequests[0]?.stale).toBeUndefined();
  });

  it("reads the live folder immediately when liveRefreshKey changes for the same session, but not on session switch", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const asked = fakeBackend(async () => answer(364));
    const { rerender } = renderHook(
      ({ sessionId, key }) =>
        useWorkspacePullRequests(["/w/a", "/w/b"], true, [], {
          liveFolder: "/w/a",
          liveSessionId: sessionId,
          liveRefreshKey: key,
        }),
      { initialProps: { sessionId: "s1", key: "https://github.com/o/r/pull/363|" } },
    );
    await settle();
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(1);

    // 1 second later the same session creates PR #364: refresh immediately without waiting for TURN_REFRESH_MS.
    vi.setSystemTime(1_001_000);
    rerender({ sessionId: "s1", key: "https://github.com/o/r/pull/363,https://github.com/o/r/pull/364|" });
    await settle();
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(2);
    expect(asked.filter((path) => path === "/w/b")).toHaveLength(1);

    // Switching to another session in the same folder with different agentWork does not trigger an extra poll.
    vi.setSystemTime(1_002_000);
    rerender({ sessionId: "s2", key: "https://github.com/o/r/pull/360|" });
    await settle();
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(2);
  });

  it("uses responsive refresh intervals for turn end, focus and live polling", () => {
    expect(TURN_REFRESH_MS).toBeLessThanOrEqual(10_000);
    expect(PENDING_REFRESH_MS).toBeLessThanOrEqual(15_000);
    expect(FOCUS_REFRESH_MS).toBeLessThanOrEqual(15_000);
    expect(LIVE_REFRESH_MS).toBeLessThanOrEqual(30_000);
  });

  it("keeps polling the live folder at PENDING_REFRESH_MS while checks are running, even when unfocused, then relaxes once checks pass", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(1_000_000);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    let pending = 1;
    const asked = fakeBackend(async () => answer(376, { checks: { passing: pending ? 7 : 8, failing: 0, pending, skipped: 0 } }));
    const { result } = renderHook(() => useWorkspacePullRequests(["/w/a", "/w/b"], true, [], { liveFolder: "/w/a" }));
    await settle();
    expect(result.current.get("/w/a")?.pullRequests[0].checks.pending).toBe(1);
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(1);

    // Checks finish on GitHub while Zorvo is visible but unfocused.
    pending = 0;
    act(() => {
      vi.advanceTimersByTime(PENDING_REFRESH_MS);
    });
    await settle();
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(2);
    expect(result.current.get("/w/a")?.pullRequests[0].checks.pending).toBe(0);
    expect(result.current.get("/w/a")?.pullRequests[0].checks.passing).toBe(8);

    // Once checks have settled, unfocused ticks no longer poll.
    act(() => {
      vi.advanceTimersByTime(LIVE_REFRESH_MS * 2);
    });
    await settle();
    expect(asked.filter((path) => path === "/w/a")).toHaveLength(2);
  });

  it("does not drop a live poll tick when the timer fires slightly early", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(1_000_000);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const asked = fakeBackend(async () => answer(376));
    renderHook(() => useWorkspacePullRequests(["/w/a"], true, [], { liveFolder: "/w/a" }));
    await settle();
    expect(asked).toHaveLength(1);

    // Simulate 10ms timer coalescing jitter: interval fires at 29_990ms instead of 30_000ms.
    act(() => {
      vi.advanceTimersByTime(LIVE_REFRESH_MS);
    });
    await settle();
    expect(asked).toHaveLength(2);

    // Shift clock back by 10ms relative to the next interval edge.
    vi.setSystemTime(Date.now() - 10);
    act(() => {
      vi.advanceTimersByTime(LIVE_REFRESH_MS);
    });
    await settle();
    expect(asked).toHaveLength(3);
  });

  it("ignores pending checks on merged PRs when deciding whether to fast-poll", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(1_000_000);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const asked = fakeBackend(async () => answer(372, { state: "merged", checks: { passing: 7, failing: 0, pending: 1, skipped: 0 } }));
    renderHook(() => useWorkspacePullRequests(["/w/a"], true, [], { liveFolder: "/w/a" }));
    await settle();
    expect(asked).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(PENDING_REFRESH_MS * 2);
    });
    await settle();
    expect(asked).toHaveLength(1);
  });

  it("refreshes on visibilitychange to visible and prioritizes the live folder first", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const asked = fakeBackend(async () => answer(376));
    renderHook(() => useWorkspacePullRequests(["/w/a", "/w/z"], true, [], { liveFolder: "/w/z" }));
    await settle();
    asked.length = 0;

    vi.setSystemTime(1_000_000 + FOCUS_REFRESH_MS);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await settle();
    expect(asked).toEqual(["/w/z", "/w/a"]);
  });

  it("deduplicates concurrent reads for a folder already in flight", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    let release!: () => void;
    const asked = fakeBackend(
      () =>
        new Promise((resolve) => {
          release = () => resolve(answer(376));
        }),
    );
    renderHook(() => useWorkspacePullRequests(["/w/a"], true, [], { liveFolder: "/w/a" }));
    await settle();
    expect(asked).toEqual(["/w/a"]);

    // Focus fires after cooldown while the first gh call is still running.
    vi.setSystemTime(1_000_000 + FOCUS_REFRESH_MS);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await settle();
    expect(asked).toEqual(["/w/a"]);

    release();
    await settle();
    expect(asked).toEqual(["/w/a"]);
  });
});
