import { describe, it, expect } from "vitest";
import { isSessionGoneError, isUnknownSessionError, SESSION_ENDED } from "../lib/acp-load-error";

describe("isSessionGoneError", () => {
  it("recognizes both the backend's stopped session and the agent's gone session", () => {
    expect(isSessionGoneError("Session 's-1' not found")).toBe(true);
    expect(isSessionGoneError("Session 's-1' not found: its agent is gone")).toBe(true);
    expect(isSessionGoneError(SESSION_ENDED)).toBe(true);
    expect(isSessionGoneError("session/prompt failed: Internal error")).toBe(false);
    expect(isSessionGoneError(new Error("The session has ended."))).toBe(false);
  });
});

describe("isUnknownSessionError", () => {
  it("is true when the agent answers the load that it does not know the session", () => {
    expect(isUnknownSessionError("session/load failed: Resource not found: acp-1")).toBe(true);
    expect(isUnknownSessionError("session/load failed: Session not found")).toBe(true);
  });

  it("is true when the agent answers the resume that it does not know the session", () => {
    expect(isUnknownSessionError("session/resume failed: Resource not found: acp-1")).toBe(true);
    expect(isUnknownSessionError("session/resume failed: Session not found")).toBe(true);
  });

  it("is false for any other load or resume error, and for errors that did not come from the agent's answer", () => {
    expect(isUnknownSessionError("session/load failed: Internal error: disk full")).toBe(false);
    expect(isUnknownSessionError("session/resume failed: Internal error")).toBe(false);
    expect(isUnknownSessionError("Timed out waiting for session/load")).toBe(false);
    expect(isUnknownSessionError("Failed to spawn 'npx': command not found")).toBe(false);
    expect(isUnknownSessionError(new Error("session/load failed: Resource not found"))).toBe(false);
  });
});
