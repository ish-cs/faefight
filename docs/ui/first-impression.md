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
- [x] **Title backdrop.** `src/client/title/backdrop.ts`: the real world renderer (Renderer + harbor map) at golden
      hour, with a slow orbiting drift camera. Cheap settings: ≤ 30 fps, 0.6× render scale, no characters, paused
      while the tab is hidden. Shaders are compiled time-sliced (`compileScenePass`) before the first visible frame,
      so the reveal has no compile hitch. It crossfades in under the menu (`body.title-scene`; the lobby agent makes
      `.menu`'s painted background fade out under it).
  - Building it takes seconds (measured 4.5–8 s on this machine under load: map build ~2.5 s, shader compile ~2–4 s),
    so boot does **not** wait for it by default: the menu appears as fast as before and the island crossfades in
    behind it when its first frame is ready. Boot holds the splash for it (and the bar then includes the real `scene`
    phase: code, WebGPU, textures, map, shader compile) only when it went live within 2.5 s of navigation on the
    previous visit (`faefight.titleReadyMs`), so a quick machine with warm caches reveals straight onto the island.
  - Clicking Play while it is still building aborts the build at its next step (it doesn't compete with the match).
  - The power saver turning on while it runs (unplugged on Power = auto, or Power = performance) releases it.
  - Skipped (painted fallback stays) under the power saver (Power = performance, or auto on battery), with no
    WebGPU adapter (the WebGL2 fallback is too slow to spend on a backdrop; also keeps CI's software GPU free), `?title=0`, with `prefers-reduced-motion` (no drift: a still frame), on phones (computer-only card) and on `?watch=1`.
  - **Released before every match** (`releaseTitle()` at the top of `startGame()`, which every match, practice, watch
    and replay goes through): renderer disposed, canvas removed, frame loop stopped, before the match's renderer exists.
- [x] **Ambient audio.** The sea and wind loops, plus a distant gull now and then, under the title. They start on the
      first user gesture (autoplay rules; AudioSystem already unlocks on the first pointerdown/keydown) and respect
      the Ambience volume and mute.
- [x] **Cache headers** (`vercel.json`): hashed build output `immutable, max-age=1y`. Fonts and the unhashed
      public assets (textures, models, characters) get `max-age=3600, stale-while-revalidate=604800`, so repeat
      visits do not wait on revalidation. index.html stays `must-revalidate`.
- [x] **Share metadata:** favicon (SVG + 180 px apple-touch-icon), a descriptive `<title>`, meta description,
      theme-color, Open Graph + Twitter `summary_large_image` with a 1200×630 card rendered from the game's own
      title scene (original art).
- [x] Measure after; before/after cold-load video (`scratchpad/fi/film2/`).
- [x] **Ghost wordmark** (reported by the lobby pass, also on origin/main): the boot splash's plain 520 ms fade left
      its big wordmark showing through the menu card for ~0.3 s. The wordmark glide fixes it: the mark moves onto the
      heading and the real heading is hidden until it lands. Checked frame by frame at 1440×900 and 1920×1080.

## After (rebased on origin/main 48b52a24, measured 2026-11-29, same harness, median of 3)

Before = origin/main 48b52a24 (prod cache headers). After = this branch with its `vercel.json` headers.

| | FCP | menu in DOM | interactive | network requests | KB before interactive | longest task | max frame gap ≤ 3 s after reveal |
|---|---|---|---|---|---|---|---|
| unthrottled cold | 52 → 52 | 95 → 97 | 830 → 1003 | 28 → 82 | 2434 → 2463 | 67 → 804 | 0 → 1017 |
| unthrottled warm | 40 → 40 | 111 → 104 | 840 → 1013 | 28 → 3 (78 from cache) | 7 → 0 | 65 → 793 | 0 → 1017 |
| Fast 4G cold | 452 → 480 | 672 → 666 | 1398 → 1583 | 28 → 58 | 2151 → 2180 | 66 → 71 | 0 → 0 |
| Fast 4G warm | 384 → 216 | 564 → 280 | 1310 → 1182 | 28 → 23 (48 from cache) | 7 → 0 | 63 → 69 | 0 → 0 |

- Interactive is ~170 ms later on a cold load: the wordmark glide (640 ms, after the card's entry animation) replaces
  the 520 ms fade. Warm loads on a slow network are faster: hashed assets are `immutable`, so no revalidation round trips.
- Unthrottled, the title backdrop goes live at ~5.5–7.5 s and loads the island's assets (~26 MB total, from cache
  when warm). Building it has one ~0.8 s main-thread task (a ~1 s frame gap) about 1.2 s after the menu appears,
  while the menu is already interactive. On Fast 4G it isn't live within 12 s, so no jank there.

## Not done (and why)

- Further splitting of the menu bundle (peerjs, sim): ~165 KB brotli costs ~150 ms on Fast 4G, and the menu is in
  the DOM by ~0.7 s there. The split would touch `main.ts` imports that the lobby agent is editing. Revisit after
  both branches land.
- KTX2/meshopt: textures are already KTX2 (`public/assets/textures`, basis transcoder). Models are small GLBs.
