import { describe, expect, it } from "vitest";
import { MOTION_GUIDE } from "../lib/motion";

const example = JSON.parse(MOTION_GUIDE.match(/```json\n([\s\S]*?)```/)?.[1] ?? "null");

describe("the motion guide", () => {
  it("leads with the work order", () => {
    const steps = ["**Read first**", "**Ask once**", "**Choose the engine**", "**Storyboard**", "**Build**", "**Check stills**", "**Render**", "**Report**"];
    const at = steps.map((step) => MOTION_GUIDE.indexOf(step));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(at[at.length - 1]).toBeLessThan(MOTION_GUIDE.indexOf("## Choose the engine"));
  });

  it("lets the agent choose Remotion for footage", () => {
    for (const phrase of [
      "**Zorvo's engine** by default",
      "footage a page cannot hold",
      'kind: "video"',
      "companies of up to three people",
      "cannot run in your shell",
      "Never choose an engine because you know it better",
    ]) {
      expect(MOTION_GUIDE, phrase).toContain(phrase);
    }
    expect(MOTION_GUIDE).not.toContain("no Remotion");
  });

  it("shows scenes and keeps sound out of the example", () => {
    expect(example.scenes[0].start).toBe(0);
    expect(example).not.toHaveProperty("audio");
    for (const phrase of ["1 to 60 entries", "The first starts at 0", "Silent by default"]) {
      expect(MOTION_GUIDE, phrase).toContain(phrase);
    }
  });

  it("follows its own scene rules in the example", () => {
    const starts: number[] = example.scenes.map((scene: { start: number }) => scene.start);
    const ends = [...starts.slice(1), example.duration];
    for (const [index, start] of starts.entries()) {
      expect(ends[index] - start, `scene ${index}`).toBeGreaterThanOrEqual(1.5);
      expect(ends[index] - start, `scene ${index}`).toBeLessThanOrEqual(3);
    }
    const stills: number[] = JSON.parse(MOTION_GUIDE.match(/for example\s+`(\[[\d., ]+\])`: look/)?.[1] ?? "[]");
    expect(stills).toHaveLength(starts.length);
    for (const [index, time] of stills.entries()) {
      expect(time, `still ${index}`).toBeGreaterThan(starts[index]);
      expect(time, `still ${index}`).toBeLessThan(ends[index]);
    }
  });

  it("says what reads as generated in a video", () => {
    for (const phrase of ["numbered section labels", "No dot or line grids", "no glow", "screenshots you move and crop"]) {
      expect(MOTION_GUIDE, phrase).toContain(phrase);
    }
  });

  it("names no stage 2 feature yet", () => {
    expect(MOTION_GUIDE).not.toMatch(/\bfindings?\b|\baccept\b/);
  });

  it("stays short enough to read once", () => {
    expect(MOTION_GUIDE.length).toBeLessThan(11500);
  });
});
