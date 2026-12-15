import { describe, expect, it } from "vitest";
import { normalizePersistedState } from "../lib/persistence";

describe("ACP v2 by default", () => {
  it("ignores the removed acpV2 switch in saved state", () => {
    const settings = normalizePersistedState({
      version: 2,
      settings: { acpV2: true, workflows: true },
      recentFolders: [],
      sessions: [],
    }).settings;
    expect("acpV2" in settings).toBe(false);
    expect(settings.workflows).toBe(true);
  });
});
