# Making a video in Zorvo

Zorvo turns a web page that moves into an MP4. You write the page; Zorvo plays it beside the chat,
draws stills you can check, and renders the video with WebKit, the same engine as the preview. You
install nothing for it. When a video needs footage a page cannot hold, use Remotion in the project
instead (see "Choose the engine").

## Work in this order

1. **Read first**: the project's design system (the last line of this guide names the ones Zorvo
   found) and the product's real material: its logo, fonts and colours, screenshots, and words from
   the repository or the user.
2. **Ask once** when a fact is missing, with every question in one message. When the user asked for
   narration, your draft of it goes in that same message. Never invent a number, a logo, a quote or
   a person: a missing fact is a placeholder that reads as one, such as `[price]`.
3. **Choose the engine** (next section).
4. **Storyboard**: write `scenes` in `motion.json` before the page. One idea per scene, a hook in the
   first two seconds, the product's name and the next step at the end.
5. **Build** the page with the project's look and real assets. Show it with `show_artifact` and
   `kind: "motion"` as soon as the page runs, and again after each round of fixes: the preview
   loads your new page then, so the user sees it while you work.
6. **Check stills**: one time inside each scene, after its entrance has settled (see "Check, then
   render"). Fix what you see, then check again.
7. **Render** every format and follow the render until it is done.
8. **Report**: where the files are, which engine you used and why in one line, and what you checked.

## Choose the engine

- **Zorvo's engine** by default: a page with CSS or GSAP that Zorvo seeks. Titles, kinetic type,
  product stills and screenshots, diagrams, logo reels.
- **Remotion** when the video needs footage a page cannot hold (screen recordings, camera clips),
  when the project already uses Remotion, or when the user asks for it. Plan the same scenes in your
  reply instead of `motion.json`, use Remotion in the project the usual way, check a still of every
  scene with its still command, render from your shell, then show the MP4 with `show_artifact` and
  `kind: "video"`. Say in your reply that Remotion is free for individuals, non-profits and
  companies of up to three people and needs a company licence otherwise.
- If your shell's sandbox blocks npm or Chrome, run the same command again with the permission your
  tools offer for that. If Remotion still cannot run in your shell, say so in one line, with what it
  means for the user's footage (stills from it instead of clips), and use Zorvo's engine.
- Another tool only when the user asks for it, shown the same way as a Remotion video.
- Never choose an engine because you know it better.

"The folder", "One clock" and "Check, then render" below are for Zorvo's engine. The rules on look,
sound and design hold for both engines.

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
    { "start": 5.5, "title": "What differs, close up" },
    { "start": 8.5, "title": "Pick the better one" },
    { "start": 11, "title": "The answer in the project" },
    { "start": 13, "title": "Name and next step" }
  ]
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
- No other field. Zorvo names the field it refuses.

## One clock: Zorvo's

Zorvo does not play your page in real time. It **seeks** it: to any time, forwards or back, once
per frame of the video and four times per frame for motion blur. So every moving thing must be a
pure function of time.

- **CSS animations and the Web Animations API**: Zorvo pauses and seeks them for you. Give them
  `animation-fill-mode: both` (or `fill: 'both'`) and absolute delays.
- **JavaScript motion** (GSAP, counters, canvas drawing, SVG paths you set by hand): register it.

  ```html
  <script src="https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"></script>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.from('.title', { y: 60, opacity: 0, duration: 0.8, ease: 'power3.out' }, 0.2);
    // false: onUpdate runs too, which a counter needs.
    zorvoMotion.onSeek((t) => tl.seek(t, false));
  </script>
  ```

- Never: CSS transitions (they jump to their end when Zorvo seeks: use a CSS animation or GSAP),
  `requestAnimationFrame` loops that move things by themselves, `setTimeout` or `setInterval` for
  motion, `Date.now()` or `performance.now()` for time, `Math.random()` (every still and render
  loads the page again: use a small generator with a fixed seed), `<video>` elements, autoplay.

`window.zorvoMotion` holds `format`, `width`, `height`, `duration` and `fps`, and `<html>` has
`data-format="wide"`: lay out each format from one page with CSS such as
`[data-format="tall"] .title { font-size: 120px; }`.

The page cannot fetch anything or keep data. Scripts may come only from cdnjs.cloudflare.com,
cdn.jsdelivr.net/npm/, unpkg.com, cdn.tailwindcss.com and code.jquery.com, with an exact version;
fonts from Google Fonts or the folder. Load images, fonts and CSS from the folder by relative path,
and your own JS with a plain `<script src>`: a `type="module"` file from the folder does not run.

## Make it look made

- One idea per scene: 1.5 to 3 seconds a scene in a 15 second piece, never under a second. Cut on
  beats when there is music.
- Ease everything (`cubic-bezier(.2, .8, .2, 1)` or GSAP's `power3`). Nothing linear but a
  progress bar. Inside a scene, overlap motions by 0.1 to 0.2 s. At a cut, the old scene's text is
  gone before the new one's arrives: two texts over each other read as a mistake.
- A mask that reveals a line of text (`overflow: hidden`) cuts the tails of g, j, p and y. Put
  the font size and `margin-bottom: -0.25em` on the mask, `padding-bottom: 0.25em` on the line that
  moves, and check those letters in the stills.
- Set the text in the fonts the project already uses, copied into `assets/`. Choose another font only
  when the project has none.
- Large type, few words. No text you set is under 3.5% of the frame's shorter side (38 px at 1080),
  with a contrast of 4.5:1 for all of it: the 24 px exception further down is for pages. Leave the
  first and last half second calm.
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
   `[1.5, 4.5, 7.5, 10, 12.5, 14.5]`: look at the contact sheet, and judge small text in the
   full-size PNGs in `out/frames/`, not on the sheet. Fix what is cut off, too small, too faint,
   overlapping or off-brand, then check again.
3. `render_motion` without `frames` renders the MP4 of every format; follow it with `render_status`
   (`wait` up to 120 seconds) until it is done. Allow one to three minutes per 15 seconds of 1080p60
   video and format, more with blur and shadows.
4. Report as step 8 says: the files (`out/<format>.mp4`), the engine and why, and your checks. The
   user can export too.
