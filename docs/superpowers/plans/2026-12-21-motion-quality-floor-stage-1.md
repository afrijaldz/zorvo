# Motion quality floor, stage 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every agent that makes a video in Zorvo follows a work order: read the project's look, ask once, choose the engine, storyboard, check a still of every scene. It also gets the design rules every design guide shares, and picks Zorvo's engine or Remotion itself. `motion.json` gains an optional `scenes` storyboard.

**Architecture:** This is stage 1 of the spec's three. It changes what agents are told: the motion guide, the shared design rules, both context notes and two tool descriptions. It also adds one optional, validated field to `motion.json`. Nothing new runs at render time. Stage 2 (findings, the gate, `accept`, the encoder, sound) and stage 3 (checks for a Remotion video) get their own plans once this ships, because the spike in Task 1 changes what stage 3's guide says.

**Tech Stack:** Markdown guides imported with Vite's `?raw` (TypeScript, Vitest); Rust with `serde_json` for `motion.json`; Tauri 2.

**Spec:** `docs/superpowers/specs/2026-12-19-motion-quality-floor-design.md`, sections 1.1 to 1.6, "Tests" and "Order". It builds on `docs/superpowers/specs/2026-11-25-motion-design.md`.

## Global Constraints

- **Output folder:** Zorvo writes only `out/` in a composition (`out_dir` refuses a link). It never changes a video shown with `kind: "video"`.
- **Network:** Zorvo itself makes no new network request and downloads nothing. Remotion is never bundled, and Zorvo never runs Remotion or any of the project's Node code.
- **No prompts:** no permission prompt anywhere in this flow. `render_motion` and `render_status` keep needing no card and no grant.
- **No em dashes:** every guide stays free of em dashes (`design-craft.test.ts`).
- **Version:** `motion.json` keeps `version` 1. `scenes` is optional, so every existing file stays valid.
- **The guide stays current:** it names only what Zorvo does at that commit. Findings and `accept` arrive with stage 2's plan, which rewrites steps 6 to 8 of the work order and "Check, then render".
- **Light local runs:** run only the test files each task names. CI runs the full suites.
- **Rust:** commands run from `src-tauri/` and need `dist/` (`pnpm build` once).
- **Git:** work on branch `feat/motion-work-order`, made from `main` in a worktree (`superpowers:using-git-worktrees`). Stage files by path, never with `git add -A`. Use Conventional Commits.
- **Order of work:**
  1. Move the spec and this plan into the worktree. Both are untracked in the main checkout (`/Users/mac/developer/agent-desktop`). Use `mv` to the same paths, so the main checkout keeps no copy that would block a later `git pull` of `main`.
  2. Do Tasks 2, 3 and 5, which do not need the spike.
  3. Do Task 1 when the user can run agents.
  4. Do Task 4, then Task 6 (only if Task 1 lists rows), then Tasks 7 and 8.

## Review Focus

1. **Old files still parse.** A `motion.json` written before this change has no `scenes`. It must parse as before, with `scenes` empty. Pinned in Task 2 (`fills_defaults`).
2. **Edge cases of scene starts are refused.** Each must get a sentence naming the field: a first start of 0.25, two equal starts, a start equal to the duration, a start written as a string. Pinned in Task 2 (`refuses_scenes_that_do_not_start_at_zero_or_do_not_rise`).
3. **The split loses nothing.** The page and canvas guides keep every rule, including the 44 px rule and "Checking". The motion guide gets none of the page-only rules. Pinned in Task 3 (`keeps every page rule in the page and canvas guides`).
4. **The guide promises nothing early.** It names no feature Zorvo lacks yet (findings, `accept`). It no longer says "no Remotion", now that it offers a Remotion lane. Pinned in Task 4 (`names no stage 2 feature yet`, `lets the agent choose Remotion for footage`).
5. **The command path can show a Remotion MP4.** A command-path agent (Pi) needs a call form for it, or the Remotion lane does not work for that agent. Pinned in Task 5 (`gives the command path every call form the guide uses`).

---

### Task 1: Spike: does Remotion render from each agent's shell?

Do this by hand with the user, since it needs real agents that are signed in.

**Files:**
- Modify: `docs/superpowers/specs/2026-12-19-motion-quality-floor-design.md`. Add a result block at the end of 1.1, and this plan's path under "Order".
- Create, outside the repository and never committed: `~/developer/zorvo-spikes/remotion-3s/`

**Interfaces:**
- Produces: the result table under 1.1.
- Produces, for Task 6: the `{ agentId, modeIds }` rows whose sessions could write files but could not reach npm or could not render. If there are no such rows, Task 6 is skipped.

- [ ] **Step 1: Make the scratch project in a plain shell**

Use a shell that is not an agent under test; Zorvo's Terminal tab works. The user adds `~/developer/zorvo-spikes/remotion-3s/` to Zorvo's folders. The project holds:

- `package.json` with exact versions of `remotion`, `@remotion/cli`, `react` and `react-dom`, using the newest Remotion 4.0.x (`npm view remotion version`).
- `src/index.ts`, which calls `registerRoot`.
- `src/Root.tsx` with one `<Composition id="Spike" durationInFrames={90} fps={30} width={1280} height={720} />`.
- `src/Spike.tsx`: one line of text whose `translateX` is `interpolate(useCurrentFrame(), [0, 89], [0, 400])`.

Run `npm install` and `npx remotion browser ensure`, then prove the project renders:

Run: `npx remotion render src/index.ts Spike out/spike.mp4`
Expected: exit 0, and `out/spike.mp4` exists. Then delete `out/`.

- [ ] **Step 2: Run the three checks from each agent's own shell**

Open one Zorvo session per row, in that folder. The agent runs exactly these commands and reports each exit code and the first error line:

```bash
mkdir -p out && echo ok > out/write-check.txt
npm ping
npx remotion render src/index.ts Spike out/spike.mp4
```

The rows, from spec 1.1:

- **Codex** in `workspace-write`, in `read-only`, and in its default mode if Zorvo shows that as a different id. The user opens these sessions, picks the mode chip and pastes the commands.
- **Qwen Code** with its own sandbox on. The user turns the sandbox on in Qwen Code's settings for this run, and off again afterwards.
- **Claude Code, OpenCode and Pi** with their defaults. These sessions may be opened with `start_session` (with `folder`, through its card) and read back with `read_session`.

Record each mode id as Zorvo shows it. Delete `out/` between rows.

- [ ] **Step 3: Record the result in the spec**

Append to the end of 1.1, filling in the date and version:

```markdown
**Result (<date>, Remotion <version>):**

| Agent (`profileId`) | Mode | Writes `out/` | `npm ping` | Chrome starts | Render | First error |
|---|---|---|---|---|---|---|
```

Add one row per run. Under the table, write one line that is one of:

- **The rows for Task 6:** the agent wrote `out/`, but `npm ping` or the render failed, and Zorvo can tell the session apart by agent id and mode id.
- **"None: every agent that can write files rendered; 1.4's last rule needs no code."**

A row that hangs on a setting Zorvo cannot see, such as Qwen Code's sandbox, is not a Task 6 row. The guide's own fallback line covers it (Task 4).

Under "Order", after item 1, add: `Plan: docs/superpowers/plans/2026-12-21-motion-quality-floor-stage-1.md`.

- [ ] **Step 4: Commit**

```bash
git add docs/superpowers/specs/2026-12-19-motion-quality-floor-design.md docs/superpowers/plans/2026-12-21-motion-quality-floor-stage-1.md
git commit -m "docs: add the motion quality floor design, its stage 1 plan and the Remotion spike"
```

---

### Task 2: `scenes` in `motion.json`

**Files:**
- Modify: `src-tauri/src/artifacts/motion.rs`:
  - the constants, after `MAX_TITLE_CHARS` (line 28)
  - `Motion` (lines 32-42)
  - `parse_motion` (lines 218-306)
  - the `tests` module (lines 389-553)
- Test: `src/test/motion-artifacts.test.ts:125-127`

**Interfaces:**
- Produces `pub struct Scene { pub start: f64, pub title: String }`, with the same derives as `Motion` (`Serialize, Clone, Debug, PartialEq`, `rename_all = "camelCase"`).
- Produces `Motion.scenes: Vec<Scene>`, which is empty when the field is left out. Stage 2 reads it.
- Produces `pub const MAX_SCENES: usize = 60;` and `pub const MAX_SCENE_TITLE_CHARS: usize = 80;`.

- [ ] **Step 1: Write the failing tests**

Add these to `motion.rs`'s `tests` module. Its helpers are `err(&str)` and `minimal(extra)`; `minimal` places `extra` after `formats`, so `extra` starts with a comma. Also add `assert!(motion.scenes.is_empty());` to `fills_defaults` (Review Focus 1).

```rust
#[test]
fn reads_scenes_in_order() {
    let json = minimal(r#","scenes":[{"start":0,"title":"Hook"},{"start":0.5,"title":"Proof"}]"#);
    let motion = parse_motion(json.as_bytes()).expect("parses");
    assert_eq!(
        motion.scenes,
        vec![
            Scene { start: 0.0, title: "Hook".into() },
            Scene { start: 0.5, title: "Proof".into() },
        ]
    );
}

#[test]
fn refuses_scenes_that_do_not_start_at_zero_or_do_not_rise() {
    assert_eq!(err(&minimal(r#","scenes":[{"start":0.25,"title":"A"}]"#)), "scenes[0].start: must be 0");
    assert_eq!(
        err(&minimal(r#","scenes":[{"start":0,"title":"A"},{"start":1,"title":"B"},{"start":1,"title":"C"}]"#)),
        "scenes[2].start: must be after the scene before it"
    );
    assert_eq!(
        err(&minimal(r#","scenes":[{"start":0,"title":"A"},{"start":2,"title":"B"}]"#)),
        "scenes[1].start: must be below the duration"
    );
    assert_eq!(err(&minimal(r#","scenes":[{"start":"0","title":"A"}]"#)), "scenes[0].start: must be a number");
    assert_eq!(err(&minimal(r#","scenes":[{"title":"A"}]"#)), "scenes[0].start: is required");
}

#[test]
fn refuses_an_empty_or_overlong_scene_list() {
    assert_eq!(err(&minimal(r#","scenes":{}"#)), "scenes: must be a list");
    assert_eq!(err(&minimal(r#","scenes":[]"#)), "scenes: must hold 1 to 60 scenes");
    let many: Vec<String> = (0..61)
        .map(|i| format!(r#"{{"start":{},"title":"S"}}"#, f64::from(i) * 0.01))
        .collect();
    assert_eq!(
        err(&minimal(&format!(r#","scenes":[{}]"#, many.join(",")))),
        "scenes: must hold 1 to 60 scenes"
    );
}

#[test]
fn cuts_a_long_scene_title_and_refuses_an_unreadable_one() {
    let long = "a".repeat(100);
    let json = minimal(&format!(r#","scenes":[{{"start":0,"title":"{long}"}}]"#));
    let motion = parse_motion(json.as_bytes()).expect("parses");
    assert_eq!(motion.scenes[0].title.chars().count(), MAX_SCENE_TITLE_CHARS);
    assert_eq!(
        err(&minimal(r#","scenes":[{"start":0,"title":"\u200b\u202e"}]"#)),
        "scenes[0].title: must hold visible text"
    );
    assert_eq!(err(&minimal(r#","scenes":[{"start":0}]"#)), "scenes[0].title: is required");
    assert_eq!(err(&minimal(r#","scenes":[{"start":0,"title":3}]"#)), "scenes[0].title: must be a string");
}

#[test]
fn refuses_an_unknown_scene_field() {
    assert!(err(&minimal(r#","scenes":[{"start":0,"title":"A","end":1}]"#)).contains("end"));
}
```

In `motion-artifacts.test.ts`, add this line next to line 125. It passes from the start: it pins that the webview's filter shows the new sentences as written, so `MOTION_REFUSALS` needs no new entry.

```ts
expect(MOTION_PARSE_ERROR.test("scenes[2].start: must be after the scene before it")).toBe(true);
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `cargo test --lib artifacts::motion::tests`
Expected: the build fails with "cannot find struct `Scene`" and "no field `scenes`".

- [ ] **Step 3: Implement `scenes` in `parse_motion`**

1. Add `"scenes"` to the root `only_known` list.
2. Add `fn scenes_of(value: Option<&serde_json::Value>, duration: f64) -> Result<Vec<Scene>, String>`. A missing field gives an empty list. Check the list's length (1 to `MAX_SCENES`) before reading any entry.
3. Add `fn scene_at(item: &serde_json::Value, index: usize, previous: Option<f64>, duration: f64) -> Result<Scene, String>`, shaped like `track_at`:
   - the path is `scenes[{index}].`;
   - read `start` with `number(...)`; it is required;
   - clean `title` with `clean_title_within(raw, MAX_SCENE_TITLE_CHARS)`, which cuts a long title at 80, just as the motion's own title is cut at 120.
4. Call `scenes_of` once `duration` has been read.

The refusals are worded like the motion's own `title` and `audio` refusals. They are checked in this order:

- `scenes: must be a list`
- `scenes: must hold 1 to 60 scenes`
- `scenes[i]: must be an object`
- the unknown field, from `only_known(fields, &["start", "title"], "scenes[i]")`
- `scenes[i].start: is required`
- `scenes[i].start: must be a number`
- `scenes[0].start: must be 0`
- `scenes[i].start: must be after the scene before it`
- `scenes[i].start: must be below the duration`
- `scenes[i].title: is required`
- `scenes[i].title: must be a string`
- `scenes[i].title: must hold visible text`

Doc comment on `Scene`: "One scene of the agent's storyboard: when it starts and what it shows."

- [ ] **Step 4: Run the tests to see them pass**

Run: `cargo test --lib artifacts::motion::tests && cargo fmt --check && cargo clippy --all-targets -- -D warnings`, then `pnpm vitest run src/test/motion-artifacts.test.ts`
Expected:
- every motion test passes, including the old ones;
- `cargo fmt --check` shows no diff;
- clippy reports no warning;
- Vitest passes.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/artifacts/motion.rs src/test/motion-artifacts.test.ts
git commit -m "feat: read an optional scenes storyboard in motion.json"
```

---

### Task 3: The shared design rules reach motion

**Files:**
- Modify: `src/lib/design-craft.md`, which keeps the shared part
- Create: `src/lib/design-craft-page.md`, which holds the page-only part
- Modify: `src/lib/artifacts.ts:7-10`, `src/lib/canvas.ts:2-7`, `src/lib/motion.ts:1-4`
- Test: `src/test/design-craft.test.ts`

**Interfaces:**
- Produces:
  - `ARTIFACT_GUIDE = guide + craft + craftPage`
  - `CANVAS_GUIDE = guide + craft + craftPage`
  - `MOTION_GUIDE = guide + craft`

  The imports are `craft` from `./design-craft.md?raw` and `craftPage` from `./design-craft-page.md?raw`.

- [ ] **Step 1: Write the failing tests**

Add these to `design-craft.test.ts`. They import the three guides the way the file's existing tests do.

```ts
const SHARED_PHRASES = [
  "look for a `design-system.json` in this folder",
  "ask once",
  "[price]",
  "Never invent a statistic",
  "Leave out what reads as generated",
  "4.5:1",
  "differ in lightness",
  "Read a file again",
];
const PAGE_ONLY_PHRASES = ["<button>", "aria-label", "44 px", "12 pt", "## Checking", "taking screenshots or installing tools"];

describe("the shared design rules", () => {
  it.each([
    ["page", ARTIFACT_GUIDE],
    ["canvas", CANVAS_GUIDE],
    ["motion", MOTION_GUIDE],
  ])("are part of the %s guide", (_kind, guide) => {
    for (const phrase of SHARED_PHRASES) expect(guide, phrase).toContain(phrase);
  });

  it("keeps every page rule in the page and canvas guides", () => {
    for (const guide of [ARTIFACT_GUIDE, CANVAS_GUIDE]) {
      for (const phrase of PAGE_ONLY_PHRASES) expect(guide, phrase).toContain(phrase);
    }
  });

  it("gives the motion guide none of the page-only rules", () => {
    for (const phrase of PAGE_ONLY_PHRASES) expect(MOTION_GUIDE, phrase).not.toContain(phrase);
  });
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `pnpm vitest run src/test/design-craft.test.ts`
Expected: FAIL in "are part of the motion guide".

- [ ] **Step 3: Split the craft file**

1. Move these from `design-craft.md` into the new `design-craft-page.md`, word for word:
   - the three "Accessible as drawn" bullets that start "Use real elements", "An icon-only button" and "Touch targets", placed under a new heading `## On a page`;
   - then the whole `## Checking` section.
2. `design-craft.md` keeps everything else, in its order. "Accessible as drawn" keeps its two colour bullets.
3. Start the new file with an empty line, as `design-craft.md` does, so the parts join with a blank line.
4. Update the three imports.
5. Update the doc comment on `MOTION_GUIDE`: "how to make a video, then the design rules every design guide shares".

- [ ] **Step 4: Check that no rule was lost or changed, then run the tests**

Run, from the worktree root:

```bash
diff <(git show main:src/lib/design-craft.md | grep -v '^$' | sort) <(cat src/lib/design-craft.md src/lib/design-craft-page.md | grep -v '^$' | sort)
```

Expected: one line of difference, `> ## On a page`.

Run: `pnpm vitest run src/test/design-craft.test.ts src/test/design-systems.test.ts src/test/canvas.test.ts src/test/artifact-guide.test.ts src/test/motion-artifacts.test.ts`
Expected: PASS. The canvas guide stays under its 9,000-character cap; it grows by 15 characters, the new heading.

- [ ] **Step 5: Commit**

```bash
git add src/lib/design-craft.md src/lib/design-craft-page.md src/lib/artifacts.ts src/lib/canvas.ts src/lib/motion.ts src/test/design-craft.test.ts
git commit -m "feat: give the motion guide the design rules every guide shares"
```

---

### Task 4: The motion guide becomes a work order

**Files:**
- Modify: `src/lib/motion-guide.md` (replace the whole file)
- Modify: `src-tauri/src/artifacts/motion.rs` (one test)
- Modify: `.github/workflows/rust.yml` (`pull_request.paths`)
- Create: `src/test/motion-guide.test.ts`

**Interfaces:**
- Consumes `Motion.scenes` (Task 2) and `MOTION_GUIDE = guide + craft` (Task 3).
- Produces the guide that stage 2's plan edits (steps 6 to 8, and "Check, then render").

- [ ] **Step 1: Write the failing tests**

`src/test/motion-guide.test.ts`:

```ts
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
```

In `motion.rs`'s `tests` module:

```rust
#[test]
fn the_guide_example_parses() {
    let guide = include_str!("../../../src/lib/motion-guide.md");
    let example = guide
        .split("```json\n")
        .nth(1)
        .and_then(|rest| rest.split("```").next())
        .expect("the guide has a json example");
    let motion = parse_motion(example.as_bytes()).expect("the guide's example is a valid motion.json");
    assert_eq!(motion.scenes.first().map(|scene| scene.start), Some(0.0));
}
```

In `.github/workflows/rust.yml`, add to `pull_request.paths`, below `docs/design-system/**`:

```yaml
      # The motion tests parse this guide's motion.json example.
      - "src/lib/motion-guide.md"
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `pnpm vitest run src/test/motion-guide.test.ts`, then `cargo test --lib artifacts::motion::tests::the_guide_example_parses`
Expected: both FAIL, because the old guide has no work order and its example has no `scenes`.

- [ ] **Step 3: Replace `src/lib/motion-guide.md` with exactly this text**

The "One clock: Zorvo's" and "Sound" sections are today's, unchanged.

````markdown
# Making a video in Zorvo

Zorvo turns a web page that moves into an MP4. You write the page; Zorvo plays it beside the chat,
draws stills you can check, and renders the video with WebKit, the same engine as the preview. You
install nothing for it. When a video needs footage a page cannot hold, use Remotion in the project
instead (see "Choose the engine").

## Work in this order

1. **Read first**: the project's design system (the last line of this guide names the ones Zorvo
   found) and the product's real material: its logo, screenshots, and words from the repository or
   the user.
2. **Ask once** when a fact is missing, with every question in one message. When the user asked for
   narration, your draft of it goes in that same message. Never invent a number, a logo, a quote or
   a person: a missing fact is a placeholder that reads as one, such as `[price]`.
3. **Choose the engine** (next section) and say which in one line of your reply.
4. **Storyboard**: write `scenes` in `motion.json` before the page. One idea per scene, a hook in the
   first two seconds, the product's name and the next step at the end.
5. **Build** the page with the project's look and real assets. Show it with `show_artifact` and
   `kind: "motion"` as soon as the page runs, so the user sees it while you work.
6. **Check stills**: one time inside each scene, after its entrance has settled (see "Check, then
   render"). Fix what you see, then check again.
7. **Render** every format and follow the render until it is done.
8. **Report**: where the files are, and what you checked.

## Choose the engine

- **Zorvo's engine** by default: a page with CSS or GSAP that Zorvo seeks. Titles, kinetic type,
  product stills and screenshots, diagrams, logo reels.
- **Remotion** when the video needs footage a page cannot hold (screen recordings, camera clips),
  when the project already uses Remotion, or when the user asks for it. Use it in the project the
  usual way, check stills with its still command, render from your shell, then show the MP4 with
  `show_artifact` and `kind: "video"`. Say in your reply that Remotion is free for individuals,
  non-profits and companies of up to three people and needs a company licence otherwise.
- If Remotion cannot run in your shell (Chrome does not start, or its packages cannot install),
  say so in one line and use Zorvo's engine.
- Never choose an engine because you know it better.

The rest of this guide is about Zorvo's engine.

## The folder

Make a folder inside this folder, never a temporary one:

```text
promo/
  motion.json     the composition
  index.html      the page that moves
  assets/         images, fonts, CSS, JS it loads
  audio/          sound files, only when the user asked for sound
  out/            written by Zorvo only: frames/, <format>.mp4
```

`motion.json`:

```json
{
  "version": 1,
  "title": "Compare in 15 seconds",
  "page": "index.html",
  "duration": 15,
  "fps": 60,
  "formats": [
    { "id": "wide", "width": 1920, "height": 1080 },
    { "id": "tall", "width": 1080, "height": 1920 }
  ],
  "scenes": [
    { "start": 0, "title": "The problem in one line" },
    { "start": 2.5, "title": "Two answers side by side" },
    { "start": 9, "title": "Pick the better one" },
    { "start": 12.5, "title": "Name and next step" }
  ],
  "poster": 4.5
}
```

- `duration` 0.5 to 180 seconds. `fps` 24, 25, 30, 50 or 60 (60 when left out).
- 1 to 4 `formats`. Ids use a-z, 0-9 and -. Width and height are 240 to 3840 and **even**.
  When the user asks for no size, use 16:9 at 1920 × 1080; add 9:16 (1080 × 1920) for social video.
- `scenes` is your storyboard: 1 to 60 entries. The first starts at 0, each later one after the one
  before it and before the end. A `title` says in a few words what the scene shows.
- `audio`, only when the user asked for sound: a list such as
  `[{ "file": "audio/bed.mp3", "start": 0, "volume": 0.8 }]`. Files are `.mp3`, `.wav`, `.m4a` or
  `.aac` in the folder, each placed at `start` seconds with a `volume` from 0 to 1. Zorvo mixes them.
- `poster` is the time of the picture on the chat card (a third of the way in when left out).
- No other field. Zorvo names the field it refuses.

## One clock: Zorvo's

Zorvo does not play your page in real time. It **seeks** it: to any time, forwards or back, once
per frame of the video and four times per frame for motion blur. So every moving thing must be a
pure function of time.

- **CSS animations and transitions, and the Web Animations API**: Zorvo pauses and seeks them for
  you. Give them `animation-fill-mode: both` (or `fill: 'both'`) and absolute delays.
- **JavaScript motion** (GSAP, counters, canvas drawing, SVG paths you set by hand): register it.

  ```html
  <script src="https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"></script>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.from('.title', { y: 60, opacity: 0, duration: 0.8, ease: 'power3.out' }, 0.2);
    zorvoMotion.onSeek((t) => tl.seek(t));
  </script>
  ```

- Never: `requestAnimationFrame` loops that move things by themselves, `setTimeout` or
  `setInterval` for motion, `Date.now()` or `performance.now()` for time, `Math.random()` that
  changes between frames (seed it once), `<video>` elements, autoplay.

`window.zorvoMotion` holds `format`, `width`, `height`, `duration` and `fps`, and `<html>` has
`data-format="wide"`: lay out each format from one page with CSS such as
`[data-format="tall"] .title { font-size: 120px; }`.

The page cannot fetch anything or keep data. Scripts may come only from cdnjs.cloudflare.com,
cdn.jsdelivr.net/npm/, unpkg.com, cdn.tailwindcss.com and code.jquery.com, with an exact version;
fonts from Google Fonts or the folder. Load images, fonts and CSS from the folder by relative path.

## Make it look made

- One idea per scene: 1.5 to 3 seconds a scene in a 15 second piece, never under a second. Cut on
  beats when there is music.
- Ease everything (`cubic-bezier(.2, .8, .2, 1)` or GSAP's `power3`). Nothing linear but a
  progress bar. Overlap motions by 0.1 to 0.2 s so scenes flow.
- Large type, few words, high contrast. Leave the first and last half second calm.
- A real screen beats a drawn imitation of one. Without footage, show the product with real
  screenshots you move and crop: pan, zoom, highlight.
- No small uppercase labels with wide letter spacing above headings, and no numbered section labels
  such as "01 / PLAY".
- No dot or line grids behind content, and no glow.

## Sound

Silent by default. Add audio only when the user asked for it; you may suggest it once in your
answer. The sound files are yours to make or bring (with the user's own tools and keys); Zorvo only
places and mixes them.

## Check, then render

1. `show_artifact` with `kind: "motion"` and the folder: the user sees the preview at once. Read
   its answer: a warning that nothing moves means your motion is not seekable.
2. `render_motion` with `frames`, one time inside each scene (at most 12 a call), for example
   `[1.5, 6, 11, 14]`: look at the contact sheet, and at the full-size PNGs in `out/frames/` when a
   detail matters. Fix what is cut off, too small, too faint, overlapping or off-brand, then check
   again.
3. `render_motion` without `frames` renders the MP4 of every format; follow it with `render_status`
   (`wait` up to 120 seconds) until it is done. About a minute per 15 seconds of 1080p60 video and
   format.
4. Tell the user where the files are (`out/<format>.mp4`) and what you checked. They can also
   export from Zorvo.
````

- [ ] **Step 4: Check the two kept sections, then run the tests**

Run, from the worktree root:

```bash
diff <(git show main:src/lib/motion-guide.md | sed -n '/^## One clock/,/^## Make it look made/p') <(sed -n '/^## One clock/,/^## Make it look made/p' src/lib/motion-guide.md)
diff <(git show main:src/lib/motion-guide.md | sed -n '/^## Sound/,/^## Check, then render/p') <(sed -n '/^## Sound/,/^## Check, then render/p' src/lib/motion-guide.md)
```

Expected: neither prints anything.

Run: `pnpm vitest run src/test/motion-guide.test.ts src/test/motion-artifacts.test.ts src/test/design-craft.test.ts src/test/design-systems.test.ts`, then `cargo test --lib artifacts::motion::tests`
Expected: PASS. The old test "has a guide that names the format, the clock and the tools" passes as well, since every word it checks is still in the guide.

- [ ] **Step 5: Commit**

```bash
git add src/lib/motion-guide.md src/test/motion-guide.test.ts src-tauri/src/artifacts/motion.rs .github/workflows/rust.yml
git commit -m "feat: turn the motion guide into a work order with an engine choice"
```

---

### Task 5: The context notes and tool descriptions send agents to the guide

**Files:**
- Modify: `src/lib/agent-tools-context.ts`: the motion sentence of `COMMAND_PATH_CONTEXT` (line 23) and the one inside `MCP_PATH_CONTEXT` (line 47)
- Modify: `src-tauri/src/agent_tools/tools.rs`: the `show_artifact` description (line 142), the `artifact_guide` description (line 156) and the `tests` module
- Test: `src/test/agent-tools-context.test.ts`

**Interfaces:**
- Produces the new texts below. Nothing else reads them.
  - **`MCP_PATH_CONTEXT`'s motion sentence** becomes, exactly: "When the user asks for a video or motion graphics, call artifact_guide with kind motion first and follow it: it says which engine fits and how to check and render. Add sound only when the user asks for it, and suggest it at most once."
  - **`COMMAND_PATH_CONTEXT`'s motion sentence** becomes, exactly (keep the trailing space the string concatenation needs): `When the user asks for a video or motion graphics, run artifact_guide {"kind":"motion"} first and follow it: it says which engine fits and how to check and render. Its calls are show_artifact {"path": "<folder>", "kind": "motion"}, render_motion {"motion": "<folder>", "frames": [1, 5, 9]}, render_motion {"motion": "<folder>"}, render_status {"job": "<id>", "wait": 120}, and show_artifact {"path": "<file.mp4>", "kind": "video", "title": "<text>"} for a video you rendered another way. Add sound only when the user asks for it, and suggest it at most once. `
  - **`artifact_guide`'s description:** "With kind motion, how to make a video Zorvo renders." becomes "With kind motion, how to make a video: which engine fits, Zorvo's or Remotion, and how to check and render it."
  - **`show_artifact`'s description:** "For a video or motion graphics, make a motion composition and show it with kind motion (call artifact_guide with kind motion first); to show a video file you made some other way, use kind video." becomes "For a video or motion graphics, call artifact_guide with kind motion first: it says which engine fits. Show a composition with kind motion, or a video file you rendered another way (with Remotion, say) with kind video."

- [ ] **Step 1: Write the failing tests**

Add this to `agent-tools-context.test.ts`, which already imports both notes:

```ts
describe("the motion sentence of both notes", () => {
  const SOUND = "Add sound only when the user asks for it, and suggest it at most once.";

  it("sends the agent to the motion guide first", () => {
    expect(MCP_PATH_CONTEXT).toContain(
      `When the user asks for a video or motion graphics, call artifact_guide with kind motion first and follow it: it says which engine fits and how to check and render. ${SOUND}`,
    );
    expect(COMMAND_PATH_CONTEXT).toContain('run artifact_guide {"kind":"motion"} first and follow it: it says which engine fits and how to check and render.');
    expect(COMMAND_PATH_CONTEXT).toContain(SOUND);
  });

  it("gives the command path every call form the guide uses", () => {
    for (const form of [
      'show_artifact {"path": "<folder>", "kind": "motion"}',
      'render_motion {"motion": "<folder>", "frames": [1, 5, 9]}',
      'render_motion {"motion": "<folder>"}',
      'render_status {"job": "<id>", "wait": 120}',
      'show_artifact {"path": "<file.mp4>", "kind": "video", "title": "<text>"}',
    ]) {
      expect(COMMAND_PATH_CONTEXT, form).toContain(form);
    }
  });

  it("no longer sends every video to Zorvo's engine", () => {
    for (const note of [MCP_PATH_CONTEXT, COMMAND_PATH_CONTEXT]) expect(note).not.toContain("make the composition");
  });
});
```

In `tools.rs`'s `tests` module, which already has `description_of`:

```rust
#[test]
fn motion_descriptions_leave_the_engine_to_the_guide() {
    let guide = description_of("artifact_guide");
    assert!(guide.contains("which engine fits"), "{guide}");
    let show = description_of("show_artifact");
    assert!(show.contains("call artifact_guide with kind motion first"), "{show}");
    assert!(show.contains("(with Remotion, say) with kind video"), "{show}");
    for description in [&guide, &show] {
        assert!(!description.contains("a video Zorvo renders"), "{description}");
    }
}
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `pnpm vitest run src/test/agent-tools-context.test.ts`, then `cargo test --lib agent_tools::tools::tests`
Expected: the three new TypeScript tests and `motion_descriptions_leave_the_engine_to_the_guide` FAIL. The old notes say "add sound" in lower case, after a semicolon.

- [ ] **Step 3: Replace the four texts** with the wording in Interfaces.

- [ ] **Step 4: Run the tests to see them pass**

Run: `pnpm vitest run src/test/agent-tools-context.test.ts src/test/design-craft.test.ts`, then `cargo test --lib agent_tools::tools::tests && cargo fmt --check`
Expected: PASS. `show_artifact_says_when_to_use_it_unasked` and `show_artifact_takes_a_kind` still pass, since their phrases are untouched.

- [ ] **Step 5: Commit**

```bash
git add src/lib/agent-tools-context.ts src/test/agent-tools-context.test.ts src-tauri/src/agent_tools/tools.rs
git commit -m "feat: let agents choose the video engine from the motion guide"
```

---

### Task 6: Sessions that cannot run Remotion get a note

Do this task only if Task 1 listed rows.

**Files:**
- Create: `src/lib/remotion-sessions.ts`
- Modify: `src/lib/design-system-tool.ts` (`guideAnswer`)
- Modify: `src/hooks/useAgentTools.ts`: `AgentToolsDeps` (lines 65-96) and the `artifact_guide` call (line 796)
- Modify: `src/App.tsx:908` (pass `modeOf`)
- Test: `src/test/remotion-sessions.test.ts`; the `guideAnswer` block of `src/test/design-systems.test.ts` (line 136)

**Interfaces:**
- Consumes Task 1's rows, and nothing else, as `REMOTION_BLOCKED`.
- Produces:

```ts
export interface RemotionBlock { agentId: string; modeIds: readonly string[] | 'every' }
export const REMOTION_BLOCKED: readonly RemotionBlock[];
export const REMOTION_BLOCKED_NOTE =
  "In this session Remotion cannot run: this agent's shell cannot reach npm or start Chrome. Make every video with Zorvo's engine, and if the user asked for Remotion, say why in one line.";
export function remotionBlocked(agentId: string, modeId: string | null, table: readonly RemotionBlock[] = REMOTION_BLOCKED): boolean;
export async function guideAnswer(
  kind: unknown,
  list: () => Promise<unknown>,
  session?: { agentId: string; modeId: string | null },
): Promise<string>;
// AgentToolsDeps gains:
modeOf: (sessionId: string) => string | null;
```

- [ ] **Step 1: Write the failing tests**

`remotion-sessions.test.ts` uses a table of its own:

```ts
const table = [
  { agentId: "codex-acp", modeIds: ["read-only"] },
  { agentId: "qwen-code", modeIds: "every" as const },
];
```

Assert:
- `remotionBlocked("codex-acp", "read-only", table)` is `true`;
- `remotionBlocked("codex-acp", "workspace-write", table)` and `remotionBlocked("codex-acp", null, table)` are `false`;
- `remotionBlocked("qwen-code", null, table)` is `true`;
- `remotionBlocked("pi-acp", "default", table)` is `false`.

In `design-systems.test.ts`, take the first row of `REMOTION_BLOCKED` as `{ agentId, modeId }`, with `modeId` set to `null` for `'every'`. Assert:
- `guideAnswer('motion', ok, blocked)` is `` `${MOTION_GUIDE}\n\n${REMOTION_BLOCKED_NOTE}\n\n${none}` ``. The note goes before the systems line, which stays last.
- `guideAnswer('motion', ok, { agentId: 'not-an-agent', modeId: null })` carries no note.
- `guideAnswer('canvas', ok, blocked)` carries no note.

- [ ] **Step 2: Run the tests to see them fail**

Run: `pnpm vitest run src/test/remotion-sessions.test.ts src/test/design-systems.test.ts`
Expected: FAIL, because the module does not exist.

- [ ] **Step 3: Implement**

1. Write the module with Task 1's rows.
2. In `guideAnswer`, add the note only when `kind === 'motion'` and `remotionBlocked(session.agentId, session.modeId)` is true.
3. In `useAgentTools`, pass `{ agentId: session.profileId, modeId: latest.current.modeOf(session.id) }`.
4. In `App.tsx`, pass `modeOf: (sessionId) => acp.info[sessionId]?.modes?.currentModeId ?? null`.

- [ ] **Step 4: Run the tests to see them pass**

Run: `pnpm vitest run src/test/remotion-sessions.test.ts src/test/design-systems.test.ts && pnpm lint`
Expected: PASS, with no lint warnings.

- [ ] **Step 5: Commit**

```bash
git add src/lib/remotion-sessions.ts src/lib/design-system-tool.ts src/hooks/useAgentTools.ts src/App.tsx src/test/remotion-sessions.test.ts src/test/design-systems.test.ts
git commit -m "feat: keep sessions whose shell cannot run Remotion on Zorvo's engine"
```

---

### Task 7: The record: decision 8's reason, CLAUDE.md and the changelog

**Files:**
- Modify: `docs/superpowers/specs/2026-11-25-motion-design.md:32`
- Modify: `CLAUDE.md`: three sentences, named below
- Modify: `CHANGELOG.md` (`## [Unreleased]`)

**Interfaces:** none.

**CLAUDE.md may conflict.** The Artifacts paragraph of CLAUDE.md is one line. Uncommitted `/init` edits in the main checkout change that same line. If those edits have reached `main` by now (`git log main --oneline -3 -- CLAUDE.md`), rebase onto `main` first and edit the new text. If they have not, expect one conflict on that line when the second branch merges, and keep both changes.

- [ ] **Step 1: Give decision 8 its reason**

Line 32 becomes:

"8. Remotion stays the agent's: Zorvo plays its MP4 (`kind: "video"`) and never runs it, since that would run Node code the agent installed in `node_modules` outside the agent's own permission mode and sandbox (`2026-12-19-motion-quality-floor-design.md`)."

- [ ] **Step 2: Update CLAUDE.md**

- **Artifacts paragraph.** Replace "…followed by `src/lib/design-craft.md`, the design rules the page and canvas guides share (the project's own design system first, one round of questions, honest placeholders, accessible markup, no checking by screenshot unless asked; `design-craft.test.ts` pins its key phrases and keeps every guide free of em dashes)" with:

  "…followed by `src/lib/design-craft.md`, the design rules every design guide shares, motion included (the project's own design system first, one round of questions, honest placeholders, contrast), and `src/lib/design-craft-page.md`, the rules only pages and canvases get (accessible markup, no checking by screenshot unless asked; `design-craft.test.ts` pins their key phrases, keeps the page-only ones out of the motion guide and keeps every guide free of em dashes)"

- **Canvas sentence, in the same line.** Replace "which adds `design-craft.md`;" with "which adds `design-craft.md` and `design-craft-page.md`;".

- **Motion and video paragraph.**
  - In the `motion.json` list, after "`poster`", add: "optional `scenes`, the agent's storyboard (1 to 60 `{start, title}`, the first at 0, each later and below the duration)".
  - Replace "`artifact_guide` with `kind: "motion"` returns `src/lib/motion-guide.md`." with: "`artifact_guide` with `kind: "motion"` returns `src/lib/motion-guide.md`, a work order (read the project's look, ask once, choose Zorvo's engine or Remotion, write `scenes`, check a still of every scene, render, report), followed by the shared design rules."
  - If Task 6 ran, add: "A session whose shell the spike found unable to run Remotion also gets `REMOTION_BLOCKED_NOTE` (`lib/remotion-sessions.ts`)."

- [ ] **Step 3: Add the changelog line**

Under `## [Unreleased]`, add a `### Changed` heading above `### Fixed` if it is missing, then:

"- **Agents make better videos.** An agent now reads the project's design system, asks once for what it cannot know, writes a storyboard and checks a still of every scene before it renders. It uses Remotion when a video needs footage, and Zorvo's own engine otherwise."

- [ ] **Step 4: Verify**

Run: `grep -o "design-craft-page.md" CLAUDE.md | wc -l && grep -n "never runs it, since" docs/superpowers/specs/2026-11-25-motion-design.md`
Expected: `2`, then the match on line 32.

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/specs/2026-11-25-motion-design.md CLAUDE.md CHANGELOG.md
git commit -m "docs: record the motion work order, scenes and decision 8's reason"
```

---

### Task 8: Agent check by hand, for stage 1

Do this by hand with the user, before the pull request merges. Run the branch's app with `pnpm tauri dev` from the worktree. The spec's full acceptance check, with all five agents and Zorvo's findings, comes after stage 2.

- [ ] **Step 1: Run OpenCode with deepseek-v4.1-flash** on the user's 2026-12-12 7DS prompt. Use a fresh copy of the 7DS folder that the user makes, so the old render stays as it was.

- [ ] **Step 2: Run Claude Code** on the same prompt, in another fresh copy.

- [ ] **Step 3: Record each run in the pull request's description:**
  - did it choose an engine and say so in one line?
  - did it write `scenes` before the page?
  - did it check a still of every scene?
  - did it use any of the generated look: a glow, a dot grid, numbered eyebrow labels, or a font that is not the project's?
  - the user's verdict next to the 2026-12-12 render.

- [ ] **Step 4: Fix any wording an agent did not follow**

If an agent skipped a step of the work order, change the guide's wording; Task 4's tests must still pass. Commit the change as `fix: <what the agent missed>`, staging by path, and run that agent again.

---

## Calls made in this plan, for the user to check

1. **The work order matches today's Zorvo.** Stage 1 ships alone, so steps 6 to 8 describe what Zorvo does now: look at the stills and fix what you see. The spec's wording, with findings and `accept`, arrives with stage 2's plan.
2. **The page and canvas guides change order, not words.** They keep every rule word for word. Two files joined end to end cannot interleave, so the page-only rules come after the shared ones, under one new heading, "On a page". This departs from the spec's "read exactly as before" on order only.
3. **Every agent may fall back to Zorvo's engine.** The guide tells every agent to use Zorvo's engine when Remotion cannot run in its shell, whatever the spike finds. Zorvo cannot see every sandbox: Qwen Code's is a setting, not a mode. Task 6's note covers only sessions Zorvo can tell apart by agent and mode.
4. **The example suggests no sound.** The guide's `motion.json` example has `scenes` and no `audio`. The `audio` bullet keeps a one-line example.
5. **Two tool descriptions change too.** The `artifact_guide` and `show_artifact` descriptions change along with the context notes, since they also sent every video to Zorvo's engine.
6. **The guide's example is tested in Rust.** A Rust test parses the guide's `motion.json` example, so `rust.yml` also runs when `src/lib/motion-guide.md` changes.
7. **Long scene titles are cut.** A scene title over 80 characters is cut, like the motion's own title at 120, instead of refused (`clean_title` rules).
8. **The spike also runs Codex's default mode.** Task 1 adds it to the spec's rows when its id differs from the two named ones, since most people run that mode.

## Built differently

What the branch holds where it departs from the tasks above. The code and `src/lib/motion-guide.md` are current; the snippets here are not kept in step.

- **Order.** Task 4 ran before Task 1, since its text does not depend on the spike. The spike and the agent check (Task 8) ran on 2026-12-22, by Claude Code with the user's permission instead of by hand with the user.
- **No Task 6.** By Task 1's wording, Codex in `workspace-write` and `agent` would be rows: they wrote `out/`, but npm and Chrome were blocked. Codex can ask to run one command outside its sandbox, though, and then it rendered (one card in `workspace-write`, none in `agent`), so `REMOTION_BLOCKED_NOTE` would be false. The guide says to ask for that permission before falling back. Pi's row ran through Pi's own `bash` tool, since its provider refused the model.
- **The example has six scenes, not four.** The plan's second scene ran 6.5 seconds, against the guide's own "1.5 to 3 seconds a scene". A test in `motion-guide.test.ts` holds the example to that rule.
- **Two raw characters.** The title test writes U+200B and U+202E as JSON escapes: rustc and clippy refuse them raw.
- **The guide after the review.** The look, sound and design rules hold for a Remotion video too. CSS transitions are on the Never list, since a seek takes them to their end. GSAP is seeked with `tl.seek(t, false)`, or a counter in `onUpdate` stands still. A video has its own smallest text size and contrast. `poster` left the guide, since no card draws one.
- **The preview loads the agent's new page.** Not planned: step 5 of the work order has the agent show the video while it works, and the preview kept the first page. `MotionRead.version` and `usePreviewReload` hand it the new one.
- **The guide after the agent check.** What the two agents missed (spec, "Tests", the result under the agent check) changed the guide: "Read first" names the project's fonts, texts keep apart at a cut, the project's own fonts come first, a mask leaves room for the tails of g and j, and both places that ask for the report ask for the engine. A finished `render_status` also carries `next` (`AFTER_RENDER` in `motion_tools.rs`), since an agent reads the guide long before it reports.
- **Refusals.** An unknown field reads "is not a known field", since `only_known` serves `canvas.json` and `motion.json`, and a field name with a hyphen now reaches the agent.
