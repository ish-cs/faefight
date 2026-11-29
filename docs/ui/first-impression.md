# First impression: URL → interactive title

Scope: what a new visitor sees from typing faefight.vercel.app until the title/menu is interactive.
The lobby agent owns the menu and lobby layouts (`showMenu`, `skin.css`, `lobbyUi.ts`). This work owns
`index.html`, `loading.ts`, `boot()`, the title backdrop (`src/client/title/`), `vercel.json` and the share metadata.

## Baseline (origin/main 2fab1da7, measured 2026-11-28)

Harness: `scratchpad/fi/measure.mjs` (Playwright, full Chromium + WebGPU, 1440×900, CDP network). It runs against
`scratchpad/fi/vserve.mjs`, a static server that behaves like Vercel: brotli, ETag/304, and the same cache headers as
prod today (`max-age=0, must-revalidate` on everything). "Fast 4G" = 9 Mbps down, 1.5 Mbps up, 170 ms RTT. Times are
in ms from navigation start, median of 3.

| | FCP | menu in DOM | splash gone | requests (warm) | KB (cold) |
|---|---|---|---|---|---|
| unthrottled cold | 68 | 125 | 853 | – | 2425 |
| unthrottled warm | 52 | 128 | 855 | 28 revalidations | 7 |
| Fast 4G cold | 464 | 683 | 1405 | – | 2142 before splash gone |
| Fast 4G warm | 392 | 570 | 1309 | 28 revalidations (1 RTT each) | 7 |

- The first paint is already branded: an inline splash in index.html. But it is the old teal/green look, not the
  "Harbor Ops" menu, so the hand-off to the menu changes style.
- On every load, warm or cold, all hashed `/assets/*-<hash>.js|css` files are revalidated. Vercel serves them with
  `max-age=0, must-revalidate` because the repo has no `vercel.json` headers.
- The menu bundle is 165 KB brotli. The game (three 260 KB, physics 1.34 MB, render 133 KB, characters 283 KB) is
  preloaded after the menu shows. It does not block the menu.
- Main-thread jank during boot: one 60–90 ms long task (bundle eval). On Fast 4G cold, one ~220 ms frame gap before
  the first frame. No jank in the 3 s after the reveal.
- Behind the menu there is a static painted gradient and no 3D world. The page has no favicon (`data:,`), no
  description, no Open Graph/Twitter card and no theme-color.

## Plan

- [x] Measure baseline (above). Filmstrip/video: `scratchpad/fi/film-base/`.
- [x] **Splash = the menu's look.** Restyle the index.html splash to Harbor Ops (stencil wordmark, crane orange,
      dusk-harbor sky that matches `.menu`'s fallback), so the splash → menu hand-off is continuous. Preload the
      wordmark/menu fonts so the splash and the menu use the brand faces from the first paint.
- [x] **Wordmark glide.** When the splash leaves, its wordmark glides and scales into the menu card's `<h1>`, and the
      rest of the splash fades. No pop.
- [x] **Title backdrop.** `src/client/title/backdrop.ts`: the harbor at golden hour behind the menu, a slow drone
      shot with no players, crossfading in under the menu (`body.title-scene`; the lobby pass fades `.menu`'s painted
      background out under it). It starts once the menu is revealed.
  - **Default = a pre-rendered seamless loop** (`src/client/title/assets/title-loop.webm|.mp4` + `title-poster.jpg`,
    1600×900, 20 s, VP9 1.9 MB / H.264 2.2 MB / JPEG 105 KB, hashed + `immutable`). It is recorded from the real
    renderer at Ultra: `?title=capture` exposes `window.__titleCapture.draw(t)` on a periodic drone path,
    `scratchpad/fi/capture.mjs` drives it on a virtual clock (645 PNG frames at 1920×1080), and `scratchpad/fi/encode.sh`
    blends the last 1.5 s into the first 1.5 s so the loop is seamless: the seam frame differs from its neighbour like
    any two adjacent frames (PSNR 33.0 vs 33.2 dB).
  - Why not live: building the world on the menu's main thread cost ~1 s of freeze right after the menu appeared. Traced:
    a 754 ms `CanvasRenderingContext2D::FinalizeFrame` (CPU raster of the 2048² island-surface overlay canvas,
    `world/textures.ts islandSurface`: blur filters, ~220 radial gradients) plus ~10 world-build steps of 60–220 ms
    (KTX2 callbacks, `buildIslandsSteps`, `buildBackdrop`, first-frame pipeline builds). Splitting those means
    re-chunking shared world code the match uses too. It also downloaded ~26 MB of island assets. The video decodes
    off the main thread: no long task, ~2 MB.
  - A still frame (the poster) instead under the power saver (Power = performance, or auto on battery) and with
    `prefers-reduced-motion`. Skipped with `?title=0`, on phones (computer-only card) and on `?watch=1`.
  - `?title=live`: the real renderer as before (≤ 30 fps, 0.6× scale, time-sliced shader compile, started in a quiet
    moment, aborted at its next step by Play, released when the power saver turns on). For development and capture.
  - **Released before every match** (`releaseTitle()` at the top of `startGame()`): video stopped and removed (or the
    live renderer disposed) before the match's renderer exists.
- [x] **Ambient audio.** The sea and wind loops, plus a distant gull now and then, under the title. They start on the
      first user gesture (autoplay rules; AudioSystem already unlocks on the first pointerdown/keydown) and respect
      the Ambience volume and mute.
- [x] **Cache headers** (`vercel.json`): hashed build output (JS, CSS, wasm, video, images, fonts) `immutable, max-age=1y`. Fonts and the unhashed
      public assets (textures, models, characters) get `max-age=3600, stale-while-revalidate=604800`, so repeat
      visits do not wait on revalidation. index.html stays `must-revalidate`.
- [x] **Share metadata:** favicon (SVG + 180 px apple-touch-icon), a descriptive `<title>`, meta description,
      theme-color, Open Graph + Twitter `summary_large_image` with a 1200×630 card rendered from the game's own
      title scene (original art).
- [x] Measure after; before/after cold-load video (`scratchpad/fi/film3/`).
- [x] **Ghost wordmark** (reported by the lobby pass, also on origin/main): the boot splash's plain 520 ms fade left
      its big wordmark showing through the menu card for ~0.3 s. The wordmark glide fixes it: the mark moves onto the
      heading and the real heading is hidden until it lands. Checked frame by frame at 1440×900 and 1920×1080.

## After (rebased on origin/main 48b52a24, measured 2026-11-29, same harness, median of 3)

Before = origin/main 48b52a24 (prod cache headers). After = this branch with its `vercel.json` headers. "Title on
screen" = the backdrop's first frame behind the menu. Times in ms.

| | FCP | interactive | title on screen | network requests | KB total (12 s) | longest task | max frame gap ≤ 3 s after reveal |
|---|---|---|---|---|---|---|---|
| unthrottled cold | 52 → 48 | 830 → 1009 | – → 1067 | 28 → 32 | 2434 → 4516 | 67 → 64 | 0 → 0 |
| unthrottled warm | 40 → 36 | 840 → 998 | – → 1037 | 28 → 3 (28 from cache) | 7 → 0 | 65 → 62 | 0 → 0 |
| Fast 4G cold | 452 → 480 | 1398 → 1595 | – → 2075 | 28 → 32 | 2434 → 4516 | 66 → 78 | 0 → 0 |
| Fast 4G warm | 384 → 208 | 1310 → 1203 | – → 1249 | 28 → 3 (28 from cache) | 7 → 0 | 63 → 81 | 0 → 0 |

- The only long task is the boot bundle's evaluation, as on main. The live backdrop (first version of this branch)
  measured longest task 804 ms, a 1017 ms frame gap after the reveal and 28.9 MB on a cold load.
- Interactive is ~170 ms later on a cold load: the wordmark glide (640 ms, after the card's entry animation) replaces
  the 520 ms fade. Warm loads on a slow network are faster: hashed assets are `immutable`, so no revalidation round trips.
- The video starts downloading once the menu is shown (it doesn't delay the menu); +2.0 MB on a cold load.

## Re-measured on top of the lobby pass (main cbccb655 + lobby, 2026-11-29)

Same harness, 3 runs per cell. Before = the lobby build with prod headers. After = this branch with `vercel.json`.
The machine load average was 15–30 during these runs (other jobs), so absolute times are higher than in the table above.

| | interactive | title on screen | requests | KB (12 s) | longest task | tasks / frame gaps after reveal |
|---|---|---|---|---|---|---|
| unthrottled cold | 844 → 1313 | – → 1432 | 31 → 35 | 2465 → 4546 | 80 → 208 | 0 / 0 in 2 of 3 runs (see below) |
| unthrottled warm | 846 → 1374 | – → 1557 | 31 → 34 (0 revalidations) | 7 → 1 | 64 → 280 | 0 / 0 |
| Fast 4G cold | 1472 → 1773 | – → 2304 | 31 → 35 | 2465 → 4546 | 162 → 144 | 0 / 0 |
| Fast 4G warm | 1334 → 1447 | – → 1558 | 31 → 34 (0 revalidations) | 7 → 1 | 127 → 186 | 0 / 0 |

- The title layers onto the lobby pass's fading `.menu::before`: `reveal()` takes the layered path (no fallback
  style). The video shows at once under the menu while the painted layer fades out over 1.2 s, the same crossfade
  and timing as before. Checked in the built page: `body.title-scene`, `::before` opacity 0, video playing.
- The longest task is still the boot bundle's evaluation, before the reveal. It runs longer here only because of the load.
- One run (unthrottled cold #3) hit a 6.5 s machine-wide stall before its first paint (FCP 2 s, interactive 10 s).
  It logged 3 tasks (max 159 ms) and a 183 ms gap after its late reveal. The other 11 runs had none.

## Not done (and why)

- Further splitting of the menu bundle (peerjs, sim): ~165 KB brotli costs ~150 ms on Fast 4G, and the menu is in
  the DOM by ~0.7 s there. The split would touch `main.ts` imports that the lobby agent is editing. Revisit after
  both branches land.
- KTX2/meshopt: textures are already KTX2 (`public/assets/textures`, basis transcoder). Models are small GLBs.
