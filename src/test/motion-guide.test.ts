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

  it("asks for the permission a sandbox needs before it gives up on Remotion", () => {
    const guide = MOTION_GUIDE.replace(/\s+/g, " ");
    const asks = guide.indexOf("If your shell's sandbox blocks npm or Chrome, run the same command again with the permission your tools offer");
    expect(asks).toBeGreaterThan(0);
    expect(asks).toBeLessThan(guide.indexOf("If Remotion still cannot run in your shell"));
  });

  it("keeps the look, sound and design rules for a Remotion video too", () => {
    expect(MOTION_GUIDE).not.toContain("The rest of this guide is about Zorvo's engine");
    for (const phrase of [
      "The rules on look, sound and design hold for both engines",
      "Plan the same scenes in your reply instead of `motion.json`",
      "Another tool only when the user asks for it",
      "stills from it instead of clips",
    ]) {
      expect(MOTION_GUIDE.replace(/\s+/g, " "), phrase).toContain(phrase);
    }
  });

  it("teaches only motion that Zorvo can seek", () => {
    const never = MOTION_GUIDE.slice(MOTION_GUIDE.indexOf("- Never: "), MOTION_GUIDE.indexOf("`window.zorvoMotion` holds"));
    expect(never).toContain("CSS transitions");
    expect(never).toContain("fixed seed");
    expect(MOTION_GUIDE).not.toContain("CSS animations and transitions");
    expect(MOTION_GUIDE).toContain("tl.seek(t, false)");
    expect(MOTION_GUIDE).toContain('`type="module"`');
  });

  it("sets a text size and contrast for a video frame", () => {
    for (const phrase of ["3.5% of the frame's shorter side", "4.5:1 for all of it", "is for pages"]) {
      expect(MOTION_GUIDE.replace(/\s+/g, " "), phrase).toContain(phrase);
    }
  });

  it("promises no poster picture, which Zorvo does not draw", () => {
    expect(example).not.toHaveProperty("poster");
    expect(MOTION_GUIDE).not.toContain("chat card");
  });

  it("says what reads as generated in a video", () => {
    for (const phrase of ["numbered section labels", "No dot or line grids", "no glow", "screenshots you move and crop"]) {
      expect(MOTION_GUIDE, phrase).toContain(phrase);
    }
  });

  it("asks for what the first agent check showed was missed", () => {
    const guide = MOTION_GUIDE.replace(/\s+/g, " ");
    const report = guide.slice(guide.indexOf("**Report**"), guide.indexOf("## Choose the engine"));
    expect(report).toContain("which engine you used");
    const read = guide.slice(guide.indexOf("**Read first**"), guide.indexOf("**Ask once**"));
    expect(read).toContain("fonts and colours");
    expect(guide).toContain("Set the text in the fonts the project already uses");
    expect(guide).toContain("At a cut, the old scene's text is gone before the new one's arrives");
    expect(guide).not.toContain("so scenes flow");
    // The guide asked for the report twice, and the later one left the engine out.
    const render = guide.slice(guide.indexOf("## Check, then render"));
    expect(render).toContain("Report as step 8 says: the files (`out/<format>.mp4`), the engine and why");
    // The third miss, in the second run: a mask cut the g and j of "langsung jadi."
    expect(guide).toContain("cuts the tails of g, j, p and y");
    // An em on the mask counts only when the mask itself has the text's size.
    expect(guide).toContain("Put the font size and `margin-bottom: -0.25em` on the mask");
    expect(guide).toContain("`padding-bottom: 0.25em` on the line that moves");
  });

  it("names no stage 2 feature yet", () => {
    expect(MOTION_GUIDE).not.toMatch(/\bfindings?\b|\baccept\b/);
  });

  it("stays short enough to read once", () => {
    expect(MOTION_GUIDE.length).toBeLessThan(11500);
  });
});
