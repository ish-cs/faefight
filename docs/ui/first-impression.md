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
- [ ] **Splash = the menu's look.** Restyle the index.html splash to Harbor Ops (stencil wordmark, crane orange,
      dusk-harbor sky that matches `.menu`'s fallback), so the splash → menu hand-off is continuous. Preload the
      wordmark/menu fonts so the splash and the menu use the brand faces from the first paint.
- [ ] **Wordmark glide.** When the splash leaves, its wordmark glides and scales into the menu card's `<h1>`, and the
      rest of the splash fades. No pop.
- [ ] **Title backdrop.** `src/client/title/backdrop.ts`: the real world renderer (Renderer + harbor map) at golden
      hour, with a slow orbiting drift camera. Cheap settings: ≤ 30 fps, 0.6× render scale, no characters, paused
      while the tab is hidden. Shaders are compiled time-sliced (`compileScenePass`) before the first visible frame,
      so the reveal has no compile hitch. It crossfades in under the menu (`body.title-scene`; the lobby agent makes
      `.menu`'s painted background fade out under it).
  - Boot holds the splash for the scene only while total time is under a budget, so a fast load reveals straight
    into the 3D island. A slow load shows the menu first and fades the island in when it is ready.
  - The progress bar includes the scene phase (code chunks, GPU, textures, map, shader compile), all real.
  - Skipped (painted fallback stays) under the power saver (Power = performance, or auto on battery), with no
    WebGPU, with `prefers-reduced-motion` (no drift: a still frame), on phones (computer-only card) and on `?watch=1`.
  - **Released before every match** (`releaseTitle()` in playSolo / practice / watch / the host's and joiner's
    `launch()`): renderer disposed, canvas removed, frame loop stopped, before the match's renderer exists.
- [ ] **Ambient audio.** The sea and wind loops, plus a distant gull now and then, under the title. They start on the
      first user gesture (autoplay rules; AudioSystem already unlocks on the first pointerdown/keydown) and respect
      the Ambience volume and mute.
- [ ] **Cache headers** (`vercel.json`): hashed build output `immutable, max-age=1y`. Fonts and the unhashed
      public assets (textures, models, characters) get `max-age=3600, stale-while-revalidate=604800`, so repeat
      visits do not wait on revalidation. index.html stays `must-revalidate`.
- [ ] **Share metadata:** favicon (SVG + 180 px apple-touch-icon), a descriptive `<title>`, meta description,
      theme-color, Open Graph + Twitter `summary_large_image` with a 1200×630 card rendered from the game's own
      title scene (original art).
- [ ] Measure after; before/after cold-load video.

## Not done (and why)

- Further splitting of the menu bundle (peerjs, sim): ~165 KB brotli costs ~150 ms on Fast 4G, and the menu is in
  the DOM by ~0.7 s there. The split would touch `main.ts` imports that the lobby agent is editing. Revisit after
  both branches land.
- KTX2/meshopt: textures are already KTX2 (`public/assets/textures`, basis transcoder). Models are small GLBs.
