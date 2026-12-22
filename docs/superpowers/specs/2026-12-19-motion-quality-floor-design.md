# Motion quality floor: Zorvo, not the model, sets how good a video is

Date: 2026-12-19. Status: stage 1 (sections 1.2 to 1.6) built on `feat/motion-work-order`, the
spike of 1.1 and stage 1's agent check done on 2026-12-22; stages 2 and 3 are not done yet. Approach B, chosen with the user on 2026-12-19.
Builds on `2026-11-25-motion-design.md` (built), whose decisions stay unless this page says otherwise.

## Why

The user holds two videos made in Claude Code desktop as the benchmark and finds a video made
directly in Zorvo clearly worse. The case in hand is the 7DS demo reel
(`~/developer/custom-music/777/promo/`, 2026-12-12), made by OpenCode with deepseek-v4.1-flash
inside Zorvo. The agent followed Zorvo's process to the letter, in one turn of about ten minutes:
`artifact_guide`, the composition, `show_artifact`, two contact sheets, seven full-size frames, a
pixel analysis of one frame of its own, fixes, the render (about three minutes for 15 s at 1080p60,
one format, no audio) and `wrap_up`. The result still looked generated: a purple glow, a dot grid,
numbered eyebrow labels ("01 / PLAY"), Inter, and copy the model chose. The process, not the agent,
set the ceiling.

The user's framing, 2026-12-19 (their words, then the meaning):

1. "harusnya bergantung pada zorvo": quality must depend on Zorvo, whatever agent or model runs.
2. "itu di claude code dekstop bisa menyesuaikan GSAP/Remotion gitu": in Claude Code desktop the
   agent picks GSAP or Remotion to fit the job; agents in Zorvo must too.
3. "opencode cuman ACP, kan aku pakainya opencode di zorvo": OpenCode ran inside Zorvo over ACP, so
   its video is Zorvo's output.

Later in the same session: "tidak perlu izin seharusnya" (no permission prompt should be needed),
and the question "kenapa perlu approval?" removed the script approval card from the plans. On the
benchmarks' sound: "suara yang dihasilkan oleh claude code sebelumnya itu prompt ku sendiri untuk
menggunakan elevenlabs, secara defaultnya tidak memberikan output berupa sound kecuali di perintah"
(the sound in those videos came from the user's own prompt to use ElevenLabs; by default there is
no sound unless the user asks for it).

### What the benchmarks did

- **Showreel** (`~/developer/zorvo-media/showreel/`, GSAP): one page with the project's own fonts
  (Geist Mono, Instrument Sans) and the real agent logos, rendered with Playwright Chromium and x264.
  Music beds from ElevenLabs at exactly 120 BPM; `scripts/analyze.py` (numpy only) estimated tempo
  and beat phase; scene wipes at 2.0, 5.0, 8.0, 10.0 and 13.0 s land on beats; the mix opens
  muffled and is normalised to -14 LUFS. Several rounds with the user (the real logo went in on a
  later round).
- **Nervo** (`~/developer/reactive-hackaton/video/`, Remotion 4.0.547): recordings of the real app
  with Playwright (laid out at 1600 × 900, drawn at 3200 × 1800), each take re-encoded at 30 fps, a
  voiceover from `script.json` with word timings, captions synced to the voice, a browser window and
  camera moves in Remotion, -16 LUFS, `--crf=16`.

The sound in both was the user's request, not Claude Code's default: the user's own prompt told it
to use ElevenLabs (`scripts/gen-audio.py` in the showreel, `rec/tts.py` in Nervo), and without such
a prompt Claude Code makes a silent video too. So sound is not part of the gap with the 7DS reel;
what the benchmarks show is how the sound was made and mixed once it was asked for.

### What Zorvo does today, and what limits it

| Lever | Today |
|---|---|
| Quality bar | The guide's check step looks only for defects ("cut off, overlapping, unreadable or off-brand"). No storyboard step, no bar for what good looks like. `design-craft.md` is appended to the page and canvas guides, not to motion. |
| Engine choice | Both context notes send every video to Zorvo's engine; the guide opens with "no Remotion" and uses Remotion only when the user names it. This contradicts point 2. |
| Engine ceiling | `<video>` is banned in a composition, so footage (Nervo's kind of video) cannot be made in Zorvo's engine. |
| Sound | Silent by default (kept: Claude Code adds none unasked either). When the user asks for sound, Zorvo reads no tempo or beats and does not normalise loudness. |
| Feedback | The contact sheet shrinks with the number of stills: 6 stills of 1920 × 1080 give one 1918 × 176 image with 313 px cells (the exact sheets OpenCode received). The only automatic check is "nothing moves". |
| File polish | H.264 without colour tags; banding in dark gradients (bitrate alone does not explain it). |

Zorvo's engine itself is on par for a GSAP page: it does what the showreel's `render.mjs` did
(seek, snapshot, encode) and adds motion blur.

## Goals

1. Any agent that follows the guide delivers a video with no defect a viewer would notice: text cut
   off, too small or too faint, a fallback font, a broken image, a page that threw. Zorvo finds them
   and does not start the agent's render until they are fixed or named on purpose.
2. Agents choose the engine themselves: Zorvo's engine by default, Remotion when the video needs what
   only Remotion does here (footage), as Claude Code desktop's agents do.
3. The look comes from the project (its design system, its real assets), not from a model's
   defaults; Zorvo flags the generated look it can measure.
4. A video stays silent unless the user asks for sound. When they do, cuts land on the music's
   beats (Zorvo reports the beats and checks the scenes the agent declared) and the mix has a fixed
   loudness.
5. The MP4 looks like Zorvo's preview in QuickTime and Safari, Chrome and VLC, and dark gradients do
   not band.
6. The model sees stills large enough to judge.

## Non-goals

- Bundling or downloading Remotion, Chrome or ffmpeg (licence, Chrome Headless Shell download,
  telemetry; decision 2 of the motion spec).
- Zorvo running Remotion or any of the project's Node code.
- `<video>` inside a composition, recording from the Browser panel, a kit of ready scenes
  (approach C).
- Zorvo making music, voice or pictures, or holding keys for them: the agent uses the user's own
  tools and keys, only when the user asked for sound.
- A model inside Zorvo that judges taste. Zorvo measures; it does not ask an LLM.
- Comments on motion, a timeline editor, HEVC, ProRes or GIF.

## Anti-goals

- Quality that still rests on how sharp one model's eye is.
- A permission prompt anywhere in this flow (the user's call), including a script approval card.
- A floor so noisy that agents learn to wave everything through: errors are few, objective and rare
  on a well-made page; matters of taste are warnings.
- Blocking the user: the user's own Export is never refused.
- Telling the user to name tools or engines; agents pick Zorvo's tools by themselves.
- Zorvo writing into the agent's files: it writes only a composition's `out/`.

## Constraints

- Zorvo writes only `out/` in a composition (`out_dir` refuses a link) and never changes a video
  shown with `kind: "video"`.
- `motion_runtime.js` and `motion_shell.html` stay pinned by SHA-256; a change updates the pin.
- An answer that carries images comes from the backend (`MotionServer`), never through the webview.
- `render_motion` and `render_status` keep needing no card and no grant.
- No new network host and no download. Checks and audio analysis run locally (WebKit, AVFoundation,
  Rust).
- Every guide stays free of em dashes (`design-craft.test.ts`).
- UI: the look and copy come from new artboards on the v2 canvas ("Zorvo redesign v2", next section,
  built from existing artboards) before any UI code; the spec decides behaviour.
- Local runs stay light (targeted test files); CI runs the full suites.

## Approaches

| | What | Trade-off |
|---|---|---|
| A | Rewrite the guide as a work order, give motion the shared design rules, let the agent choose Remotion. | Small, quick. Quality still depends on the model's eye, so point 1 is not met. |
| **B (chosen)** | A, plus a floor Zorvo measures (at stills and before the agent's render), sound on the beat with fixed loudness when the user asks for sound, encoder polish, and a Remotion lane: the agent renders in its own shell, Zorvo shows and checks the MP4. In three stages. | Meets all three points. More work in the runtime, the renderer and the audio path. |
| C | B, plus `<video>` with per-frame seeking, recording from the Browser panel, a scene kit. (A script approval card was part of C until the review dropped it.) | Large; recording and the kit overlap what the Remotion lane gives. Not now. |

Dropped during the review, with the reason:

- **Bundling Remotion**: its licence (free only for individuals, non-profits and companies of up to
  three people), the Chrome Headless Shell download and `renderMediaOnWeb`'s telemetry.
- **Zorvo running the project's Remotion CLI**: Zorvo would run Node code the agent installed in
  `node_modules`, outside the agent's own permission mode and sandbox. An agent whose shell is
  sandboxed could escape its sandbox through Zorvo. That would need a permission card, which the
  user ruled out.
- **A script approval card**: rendering writes only to `out/` in the session's folder, so there is
  no boundary to guard (Zorvo's cards guard boundaries: another agent, another folder, another app,
  the web). It would also move responsibility for quality onto the user, against point 1. What it
  was for (the story is the costliest thing to change after a render or a voiceover) is covered by
  one round of questions in the guide.

## Decisions taken with the user (2026-12-19)

1. Quality is Zorvo's job, whatever the agent or model.
2. Agents pick the engine themselves, Zorvo's or Remotion, as in Claude Code desktop.
3. A video an ACP agent makes inside Zorvo is Zorvo's output.
4. Approach B, in three stages: the guide first, then checks and sound, then the Remotion lane.
5. No permission prompt anywhere in this flow. Zorvo never runs Remotion: decision 8 of the motion
   spec stays, and its reason (above) is written into that spec.
6. No script approval card. The agent asks once, only for facts it cannot know, and includes a
   narration draft in that round when the user asked for narration.
7. Remotion is never bundled.

## Stage 1: a work order, the project's look, the engine choice

### 1.1 Spike first: does Remotion render inside a sandboxed agent?

A note from 2026-11-17 says open-design found Puppeteer hangs under macOS `sandbox-exec`. Remotion
renders through Chrome Headless Shell, so an agent whose shell is sandboxed may not be able to
render it. Before the guide offers Remotion to every agent, render a 3 s composition with
`npx remotion render` in a scratch project from each agent's own shell: Codex in `workspace-write`
and `read-only`, Qwen Code with its sandbox on, Claude Code, OpenCode and Pi with their defaults.
Record whether Chrome starts and what fails. The result decides 1.4's last rule.

**Result (2026-12-22, Remotion 4.0.551, Chrome Headless Shell 158.0.8127.2):** each row ran in its own copy
of the scratch project, in a debug build of this branch with a data folder of its own. The project
renders in a plain shell in 17 s.

| Agent (`profileId`) | Mode | Writes `out/` | `npm ping` | Chrome starts | Render | First error |
|---|---|---|---|---|---|---|
| Codex (`codex-acp` 2.16.1) | `read-only` | no | no | no | no | `mkdir: out: Operation not permitted`, `ENOTFOUND`, `EPERM … mkdtemp` |
| Codex | `workspace-write` | yes | no | no | no | `ENOTFOUND`, `Failed to launch the browser process!` |
| Codex, after it asked for permission | `workspace-write` | yes | not run | yes | yes | none; one card for the user |
| Codex | `agent` ("Auto review") | yes | no | no | no | `ENOTFOUND`, `Failed to launch the browser process!` |
| Codex, after it asked for permission | `agent` | yes | not run | yes | yes | none; Codex's own reviewer approved it |
| Qwen Code (`qwen-code` 0.30.9), sandbox on | `default` | yes | yes | yes | yes | none |
| Claude Code (`claude-acp` 0.119.0) | `auto` | yes | yes | yes | yes | none |
| OpenCode (`opencode` 2.6.6) | `build` | yes | yes | yes | yes | none |
| Pi (its `bash` tool over `pi --mode rpc`) | none | yes | yes | yes | yes | none |

Qwen Code's sandbox was turned on by a `.qwen/settings.json` in its copy (`tools.sandbox: true`), and
macOS confirmed that its process was sandboxed. That profile (`permissive-open`) leaves the network
open. Pi's session in Zorvo opened, but its provider refused the model (403, plan not bought), so its
row ran the same commands through Pi's own `bash` tool with no model.

None: every agent that can write files rendered; 1.4's last rule needs no code. Codex's sandbox does
block npm and Chrome, but Codex can ask to run one command outside it, and then the render works. A
note saying that Remotion cannot run there would be false. The guide says instead to ask for that
permission before falling back to Zorvo's engine.

### 1.2 The guide becomes a work order

`src/lib/motion-guide.md` keeps its technical sections (the folder, `motion.json`, one clock, the
allowed hosts, sound) and leads with the steps, in this order:

1. **Read first**: the project's design system (the guide's last line names the ones Zorvo found)
   and the product's real material: logo, screenshots, words from the repository or the user.
2. **Ask once** when a fact is missing, every question in one message (the shared rule from
   `design-craft.md`). When the user asked for narration, the narration draft is part of that
   round. Never invent a number, a logo, a quote or a person; a missing fact is a placeholder that
   reads as one.
3. **Choose the engine** (1.4) and say which in one line of the reply.
4. **Storyboard**: write `scenes` in `motion.json` before the page (1.5): one idea per scene, a hook
   in the first two seconds, the product's name and next step at the end.
5. **Build** the page with the project's look and real assets.
6. **Check stills**: read Zorvo's findings in the answer first, then the pictures; fix what they
   name.
7. **Render**: if Zorvo names problems, fix them, or pass `accept` with the kinds you keep on
   purpose and why (stage 2).
8. **Report**: where the files are, and what Zorvo found or what you kept on purpose.

"Make it look made" gains rules specific to motion: no small uppercase tracked labels above
headings and no numbered section labels; no dot or line grids behind content; no glow; a real screen
beats a drawn imitation of one; without footage, show the product with real screenshots you move and
crop (pan, zoom, highlight).

### 1.3 Shared design rules reach motion

`design-craft.md` is split in two:

- **Shared** (every design guide, motion included): Before you build, Content, Look, Changing it
  later, and the two colour rules of "Accessible as drawn" (contrast, telling colours apart by
  lightness).
- **Page only** (page and canvas guides): real interactive elements, icon labels, touch targets,
  print sizes, and "Checking", which tells the agent not to take screenshots. The motion guide has
  its own checking steps, so it must not get that section.

`MOTION_GUIDE` becomes the guide plus the shared part, as `ARTIFACT_GUIDE` and `CANVAS_GUIDE` are
built today (`guide + craft`). The page and canvas guides read exactly as before.

### 1.4 The engine choice

The guide says:

- **Zorvo's engine** (a page with CSS or GSAP that Zorvo seeks) by default: titles, kinetic type,
  product stills and screenshots, diagrams, logo reels.
- **Remotion** when the video needs footage a page cannot hold (screen recordings, camera clips),
  when the project already uses Remotion, or when the user asks for it. Use it in the project the
  usual way, render it from your shell, show the MP4 with `show_artifact` and `kind: "video"`
  (stage 3 adds Zorvo's checks), and say in the reply that Remotion is free for individuals,
  non-profits and companies of up to three people and needs a company licence otherwise.
- Never because the agent knows one engine better.
- If the spike (1.1) shows Remotion cannot render in some agents' sandboxes, those sessions' guide
  says so and keeps them on Zorvo's engine. `guideAnswer` then needs the session's agent and mode;
  how it gets them is the builder's call.

### 1.5 `scenes` in `motion.json`

Optional: 1 to 60 entries `{ "start": <seconds>, "title": "<text>" }`. The first starts at 0, starts
rise strictly and stay within `duration`, a title has 1 to 80 visible characters (`clean_title`
rules). A refusal names the field like the others (`scenes[2].start: …`). `version` stays 1, since
an optional field keeps every existing file valid. The guide's field list and its "No other field"
line change with it. Zorvo uses scenes in stage 2.

### 1.6 The context notes

The motion sentence of `MCP_PATH_CONTEXT` becomes: "When the user asks for a video or motion
graphics, call artifact_guide with kind motion first and follow it: it says which engine fits and
how to check and render. Add sound only when the user asks for it, and suggest it at most once."
`COMMAND_PATH_CONTEXT` says the same with its `$ZORVO_TOOLS` call forms.

Also in this stage: the motion spec's decision 8 gets its reason in one line.

## Stage 2: the floor Zorvo measures

### 2.1 Findings

A finding is `{ kind, severity, format, time or span, text, detail }`: `severity` is `error` or
`warning`, `text` is up to 60 characters of the element's own text (escaped), and `detail` is one
short sentence.

**At rest.** Text is judged only while it is at rest. Between the time judged and 0.1 s later:

- its box moved less than 1 px;
- its look stayed the same: its effective opacity (its own times its ancestors'), its colour, its
  filter and its transform's scale;
- nothing covers it: the topmost element at the centre of its box is the element or inside it.

Every judged time is measured at t and at t + 0.1 s, in stills and in the full pass alike. So text
that slides, fades, changes colour or is wiped over is never judged mid-change. This matters: in the
7DS page every scene leaves with its container fading to 0 over 0.35 s
(`tl.to(".s1", { opacity: 0, duration: 0.35 })`), and a sample inside that fade would otherwise read
as `low-contrast` and refuse every render. A fixture pins that a fade like this gives no finding.

**Errors.** The agent's render does not start while one is found that `accept` does not name.

| Kind | Found when |
|---|---|
| `cut-off` | Text at rest crosses the frame's edge by more than 2 px, or an ancestor's `overflow` clips it. |
| `small-text` | Text at rest is smaller than 2.5% of the format's shorter side (27 px at 1080). |
| `low-contrast` | Text at rest has a contrast under 3:1, measured from the frame's pixels inside its box. |
| `fallback-font` | Text is drawn with a fallback because the first family of its font stack is not available. |
| `broken-image` | An `<img>` finished loading with no picture. |
| `page-error` | The page threw (`error` or `unhandledrejection`) while it loaded or was seeked. |
| `nothing-moves` | No CSS or Web Animation and no `onSeek` handler after load (today's warning). |

**Warnings.** Reported, never blocking.

| Kind | Found when |
|---|---|
| `contrast` | Contrast between 3:1 and 4.5:1. |
| `text-size` | Text under 3.5% of the shorter side. |
| `overlap` | Two text boxes at rest overlap by more than a tenth of the smaller one. |
| `reading-time` | A text block stays at rest for less than 0.3 s per word plus 0.5 s. |
| `empty-frame` | A frame is nearly one colour, outside its first and last half second. |
| `glow` | A non-black shadow or drop shadow blurred 20 px or more on three or more elements of a frame. |
| `gradient-wash` | A gradient background covers at least half the frame. |
| `pattern` | A repeating gradient background with a tile of 64 px or less (dot and line grids). |
| `stripe` | A box with a background has a left border of 3 px or more coloured unlike its other borders. |
| `accents` | More than two saturated colours in one frame. |
| `design-system` | The project has a default design system and a frame uses none of its fonts and none of its colours. |
| `off-beat` | A scene starts more than 60 ms from the nearest beat (only with steady music, 2.4). |
| `scene-length` | A scene is shorter than 1 s, or longer than 6 s in a video of 30 s or less. |

All thresholds are starting values (my call). Fixtures pin them; the builder may change one with
evidence from the fixtures or the agent check.

### 2.2 How Zorvo measures

- **The page.** `motion_runtime.js` gains `__zorvoMotionCheck()`, defined like `__zorvoMotionSeek`
  (not writable, not configurable). For the current seek time it reports each visible text box
  (rectangle, font size, first font family and whether that family drew, word count, its first 60
  characters), images that failed, the shadows, backgrounds and borders the craft kinds look for,
  the colours and fonts in use, and the page errors recorded since the last call. It keeps its own
  references to the DOM functions it uses, taken before the page's scripts run, so a page that
  replaces `getComputedStyle` does not change what it reports. How it tells that a family drew
  (for example, comparing text widths against two generic fallbacks) is the builder's call.
- **The pixels.** Rust measures contrast inside each text box of the frame (relative luminance of
  the darkest and brightest tenths of its pixels, WCAG's formula) and empty frames (luminance
  spread). A box too varied to tell text from ground (text over a photo) gets no contrast finding.
  Pixel checks cannot be changed by the page's scripts.
- **Merging.** Samples merge into findings, one per kind and element per span (a title cut off from
  4.2 to 6.1 s is one finding), errors first, at most 30 in an answer with "and N more".

### 2.3 Where checks run

1. **`show_artifact` with `kind: "motion"`** (after load): `page-error`, `fallback-font`,
   `broken-image` and `nothing-moves`, in today's `warnings`, plus the music's tempo when there is
   audio. Not blocking: the composition may still be in progress.
2. **`render_motion` with `frames`**: findings at those times, listed in the answer before the
   pictures, plus the tempo line when there is audio (2.4).
3. **`render_motion` without `frames`** (the agent's render): a check pass over the whole duration
   of every chosen format, at 4 samples a second (2 when the video is longer than 60 s), page and
   pixels; each sample is measured at t and t + 0.1 s (two seeks, one snapshot). It is served like
   stills, ahead of queued jobs. If it finds an error whose kind `accept`
   does not name, no job starts and the answer lists the findings after a fixed sentence ("Zorvo did
   not start the render: it found problems a viewer would see."). Otherwise the job starts.
4. **The user's Export** runs the same pass as the first step of its job and never stops on it.

Every pass is recorded in `out/checks.json`, keyed by render key (`{ checkedAt, findings,
accepted }`), written atomically like `render.json`; entries for keys that are no longer current are
dropped.

### 2.4 Sound

Everything here runs only when `audio` lists tracks, and the guide adds tracks only when the user
asked for sound, as the user did for both benchmarks. Most videos stay silent and skip this part.

- **Beats.** When `audio` lists tracks, Zorvo mixes them as the render does (starts, volumes) and
  estimates tempo (60 to 180 BPM) and the time of the first beat. It reports "Music: about 120 BPM,
  beats every 0.500 s from 0.02 s." or, when the estimate is weak, that the beat is unclear (and then
  no `off-beat` findings). The showreel's `scripts/analyze.py` is a reference for the method; the
  estimator itself is the builder's call.
- **Loudness.** Every render with audio reaches an integrated loudness of -14 LUFS (ITU-R BS.1770
  with EBU R128 gating) with true peaks at most -1.5 dBTP. These are the benchmarks' own values:
  both ran ffmpeg's `loudnorm`, which limits peaks when one gain cannot meet both. The showreel used
  `alimiter` then `loudnorm=I=-14:TP=-1.5:LRA=11`; Nervo used two passes of
  `loudnorm=I=-16:TP=-1.5:LRA=11`.
  - When one gain meets both, Zorvo applies one gain to the whole mix.
  - When it cannot (narration usually peaks 15 to 20 dB above its loudness, and one gain meets both
    only under 12.5 dB), a true-peak limiter holds the peaks while the gain reaches the target:
    oversampled peak detection, a short look-ahead and a release. This is its own part, with its own
    tests.
  - Both need the mix's samples, which today's `AVMutableComposition` and export session do not give.
    Zorvo either mixes the tracks to PCM itself and writes the AAC with `AVAssetWriter`, or processes
    the mix through an audio tap (builder's call).
  - Optional `"loudness"` in `motion.json` (-24 to -9) chooses another target.
  - The render's result gives the loudness before, the loudness and true peak after, and whether the
    limiter worked.
- Silent by default stays (decision 4 of the motion spec).

### 2.5 Stills the model can read

- On the MCP path the answer carries **one image per still**, its long side 1280 px, instead of one
  contact sheet. Models scale large images down before they read them; the builder checks the
  documented image limits of the providers behind the registry's agents and lowers 1280 if one of
  them would shrink a still further.
- `out/frames/sheet.jpg` stays for the command path and the user, with cells at least 480 px wide:
  a format's stills wrap into more rows instead of shrinking.
- The full-size PNG paths stay in the answer.

### 2.6 `accept`

`render_motion` gains an optional `accept`: `{ "kinds": ["small-text"], "reason": "The address is
fine print." }`. Kinds come from the error table; the reason has 1 to 300 characters. `tools.rs`
validates it like the other fields. An accepted kind passes for that render only, and the recorded
check keeps the kinds and the reason.

### 2.7 The encoder

- **Colour**: the goal is the preview's look, not a tag for its own sake. The frames are sRGB pixels
  from WebKit, and Apple's players are known to show BT.709 video at a gamma near 1.96, which
  lightens the shadows. So BT.709 primaries and matrix go on the H.264 track
  (`AVVideoColorPropertiesKey`, with matching pixel-buffer attachments), and the transfer is chosen
  by a comparison: a fixture with a grey ramp and a dark gradient, encoded with the BT.709 transfer
  tag, with the sRGB transfer tag, and untagged, each compared with the page in QuickTime, Safari,
  Chrome and VLC. If no tag matches the page well enough, the pixels are converted before encoding.
  The choice and its evidence go in the PR.
- **Banding**: today `Accumulator::take` rounds four samples to 8 bits. Use the two extra bits the
  sum carries with an ordered dither, and add a fixed low-amplitude dither where all samples are
  equal, so still dark gradients do not band. The pattern is the builder's call; the test is a
  fixture with a full-frame dark gradient whose decoded MP4 has a much narrower widest flat band
  than today's output (the builder measures today's first and sets the bar).
- The bitrate stays 0.12 bits per pixel per frame unless that test needs more.

### 2.8 Screens

The motion viewer gets one line under the preview, beside "Preview has no motion blur. Exports do.",
for the format on screen when `out/checks.json` has an entry for its current render key:

- "Zorvo checked this video: no problems."
- "Zorvo checked this video: {N} problems {Agent} kept on purpose ({kinds}). {Agent}'s reason:
  {reason}."
- After a user's Export: "Zorvo found {N} problems in this video: {kinds}." with the first two
  findings.

Text from the page and the agent's reason go through `escapeVisible` and render as text. Look and
copy come from the artboards first.

## Stage 3: the Remotion lane

- **The guide's Remotion section**, refined from stage 1: install exact versions in the project,
  render H.264 with a CRF of 16 to 18 and BT.709 colour, normalise the sound with the ffmpeg
  Remotion ships (`loudnorm=I=-14:TP=-1.5:LRA=11`, two passes, as Nervo did), check stills with
  Remotion's own still command, then show the MP4 with `kind: "video"`. The builder checks every
  flag against the Remotion docs of the version current at build time.
- **Checks on `show_artifact` with `kind: "video"`.** Zorvo reads the file with AVFoundation and
  answers findings as text: `black` (near-black frames for 0.5 s or more, outside the first and last
  half second), `frozen` (no change for 3 s or more), `loudness` (more than 1 LU from -14 LUFS, or a
  true peak above -1 dBTP, a little looser than Zorvo's own -1.5), `colour-tags` (none on the
  track), and the duration, size and frame rate it read. Nothing blocks, since Zorvo does not
  render this file. The result is kept in memory per video entry, file size and modification
  time; nothing is written into the project.
- **The video viewer** shows the same one-line verdict as the motion viewer.
- Zorvo never runs Remotion. Text checks (size, contrast, cut-off) need the page's DOM, which an MP4
  does not have, so this lane's floor is thinner than Zorvo's engine's: the guide says so, which is
  one more reason Zorvo's engine is the default.

## Security and privacy

- No permission card, no new network host, no download.
- `__zorvoMotionCheck` runs in the agent's own page; a page could only mislead its own checks, and
  the pixel checks run in Rust from snapshots.
- Text quoted from a page is cut at 60 characters and has control and bidi characters spelled out
  before it reaches an agent or the user.
- Audio analysis reads only the files `motion.json` lists (already checked paths); video checks read
  only a file shown with `kind: "video"` (already checked).
- `out/checks.json` is written only through `out_dir`'s checks.

## Tests

- **Rust unit**: `scenes` and `loudness` parsing and refusals; merging samples into findings
  (spans, the cap of 30); contrast from pixels on synthetic boxes; empty frames; the tempo estimator
  on a synthetic 120 BPM click track (120 ± 0.5) and on silence (unclear); the loudness meter on
  synthetic sines in the manner of EBU Tech 3341 (1 kHz at -23 dBFS on both channels reads
  -23.0 ± 0.1 LUFS) and the gain to the target; the limiter: a signal whose peaks sit 18 dB above
  its loudness reaches -14 ± 0.5 LUFS with true peaks at most -1.5 dBTP, and a dense one gets one
  gain and no limiting; `accept` validation; the gate (errors minus accepted kinds); image sizes per
  still; the sheet's wrapping; the dither on a synthetic dark gradient.
- **Render test** (`tests/motion_render.rs`, `ZORVO_RENDER_TEST=1`): fixture pages with each error
  kind and one with none, so the real WebKit layout drives the checks (jsdom has no layout); pages
  whose text slides, fades, changes colour and is wiped over, which give no finding; the dark
  gradient and grey ramp fixtures; an audio fixture of known loudness.
- **Frontend**: the motion guide holds the shared rules and not the page-only ones, has no em
  dashes and stays under a length cap (as the canvas guide's test does); both context notes'
  motion sentence; the viewer line's states; `MOTION_REFUSALS` parity for any sentence the webview
  shows.
- **Tauri contract test** for any new command, argument or event.
- **Agent check by hand, the acceptance test**: the 7DS prompt again with OpenCode and
  deepseek-v4.1-flash, then Claude Code, Codex, Qwen Code and Pi. Do they pick the engine unasked,
  write scenes, act on Zorvo's findings, and end with no unaccepted errors? The user compares the
  results with the 2026-12-12 render and the two benchmarks.

**Stage 1's check, 2026-12-22.** The same prompt as the 2026-12-12 render, in fresh copies of 7DS
with no hint in the prompt: OpenCode 2.6.6 with DeepSeek V4.1 Flash and Claude Code with Opus 5.5.
A run's misses changed the guide before the next run. Codex, Qwen Code and Pi wait for stage 2.

| | Run 1, OpenCode | Run 1, Claude Code | Run 2, OpenCode | Run 2, Claude Code |
| - | - | - | - | - |
| Engine named, with the reason | yes | **no** | yes | **no** |
| `scenes` before the page | yes, 6 | yes, 6 | yes, 6 | yes, 6 |
| A still of every scene | yes | yes | yes | yes |
| Only the project's fonts | yes | **no** | yes | yes |
| No glow, dot grid or numbered labels | yes | yes | yes | yes |
| Texts apart at every cut | **no** | **no** | yes | yes |
| Formats | 16:9, 9:16 | 16:9 | 16:9, 9:16 | 16:9, 9:16 |

- The halftone dots in Claude Code's second video are the project's own banner style.
- OpenCode's second video cuts the tails of g and j in two headings: a mask with too little room.
- After those two misses were fixed, Claude Code made a third, 6 second video (another prompt). It
  named the engine, checked the tails of g and j because the guide says so, and fixed the j its mask
  had cut. The mask rule was then made exact: with that page's font the first wording still cut
  14 px at 164 px type, the final one none. No agent has run on the final wording.
- One of the ten full renders failed on its first frame ("Zorvo could not draw a frame of that
  motion.") and worked when the agent rendered that format again. The cause is not known.
- The user's own verdict next to the 2026-12-12 render is still open.

## Order

1. Stage 1: the spike, the guide, the craft split, the context notes, `scenes`, decision 8's reason.
   Plan: `docs/superpowers/plans/2026-12-21-motion-quality-floor-stage-1.md`.
2. Stage 2: the runtime check and findings at stills and on show; the full pass, the gate, `accept`
   and `out/checks.json`; images per still and the sheet; the encoder (colour, dither); the viewer
   line (artboards first); sound last (beats, loudness and the limiter), since only videos the user
   asked sound for use it.
3. Stage 3: video checks, the video viewer's line, the guide's final Remotion section.

When a stage ships, `CLAUDE.md`'s motion paragraph and its "Not built" list change with it
(loudness normalisation leaves that list).

## My calls, for the user to check

- The error and warning lists and every threshold.
- "At rest" needs a steady box, a steady look and nothing covering the text, measured at t and
  t + 0.1 s everywhere (from the builder check: fades would otherwise fail every render).
- The gate stops only the agent's render; the user's Export is never stopped.
- `accept` works per kind with one reason, for one render.
- `out/checks.json` beside `render.json`.
- `scenes` as the storyboard in `motion.json`.
- One image per still at 1280 px on the long side.
- Tempo from the mix of all tracks.
- -14 LUFS and -1.5 dBTP by default (the benchmarks' values), reached with a true-peak limiter when
  one gain cannot, and `loudness` to change the target.
- Sound comes last in stage 2, since it serves only videos the user asked sound for.
- The colour transfer is chosen by comparing with the preview in four players, not by a tag alone.
- Video checks in stage 3 report and never block.
- The spike runs before the guide offers Remotion.

## Left to the builder

How the runtime tells that a font drew; the contrast sampling; the tempo estimator; the loudness
meter and the limiter (own code or crates such as `ebur128`); a PCM mix of its own or an audio tap;
the dither pattern; the exact wording of findings (fixed templates); the Remotion flags (checked
against its docs); the fixtures; the guide's length cap; how a sandboxed session's guide is chosen
if the spike needs it.

## Not in this version

`<video>` in a composition, recording from the Browser panel, a scene kit, a script approval card,
Zorvo running Remotion, a model judging taste inside Zorvo, findings on the scrubber, ducking music
under a voice, HEVC, ProRes or GIF, comments on motion.
