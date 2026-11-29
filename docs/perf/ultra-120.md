# Ultra at 120 fps, on battery too (GPU side)

Goal (Ishaan): "even off charge I want to play ultra quality at 120 fps+". This note covers the GPU side of the ultra
preset: what each pass costs on the M4 Max, which AAA techniques fit three.js/WebGPU, and what shipped. The CPU side
(render worker, static render bundle) is tracked separately (perf-aaa-plan stages C/B).

## 1. Where ultra's frame goes (measured)

Harness: `tests/visual/ultraCost.mjs` (new). Ultra, 8-player match, unminified prod build, vsync off, dynamic
resolution off, power mode Quality. Every variant switches ONE pass off live (no recompile) and is measured between
two `base` windows in the same page, so machine-load drift cancels. Metric: GPU-done fps → frame ms (GPU timestamps
are inflated on Apple GPUs, see frame-budget.md). `cpu` = main-thread work per frame.

Main 2fab1da7, AC power, machine shared with other agents (1-min load 15–40), so single numbers swing ±1 ms;
the paired medians below are what to read. Raw: `scratchpad/u120/cost*.txt`, `props.txt`, `harbor.txt`.

| view (ultra, 2× DPR) | frame ms (GPU-done fps) | main-thread ms | scene pass | GTAO | output-res pass | shadows | grass | ocean | bloom |
|---|---|---|---|---|---|---|---|---|---|
| 1600×900, across, still | 7.72 (130) | 7.20 | 0.75 | ≈0 | 0.32 | — | 0.40 | ≈0 | ≈0 |
| 1728×1117 (native), across, still | 7.12 (140) | 6.59 | 0.66 | 0.27 | 0.24 | 1.05 | ≈0 | — | — |
| native, across, look sweep | 11.2 (89) | 9.38 | 1.18 | 0.55 | — | ≈2.3 | 0.29 | — | — |
| native, props (looking down at props) | 10.96 (91) | 9.20 | 1.87 | 1.47 | 0.99 | 1.29 | — | — | — |
| native, harbor | 9.29 (108) | 8.17 | 0.87 | 0.28 | 1.08 | 1.47 | — | — | — |
| native, across, **3× CPU throttle** | 25.2 (40) | 23.1 | (noisy) | — | (noisy) | 5.32 | ≈0 | — | — |

"saved ms" per pass = frame ms with that pass shrunk to ~nothing, paired against the neighbouring base windows.
Per cascade (look sweep): cascade 0 ≈ 1.4 ms, cascade 1 ≈ 1.1 ms (every 2nd frame), far cascades ≈ 0.5 ms each.
CPU profile while sweeping (`--profile=1`): shadow passes = 18 % of main-thread samples; 22 % of that is the
scene-graph walk (`project`: ~1770 visible objects per pass, ~1300 of them character bones), the rest is per-draw.

**The ultra frame is main-thread bound, not GPU bound.** At native Retina (1728×1117 @2×) the main thread is
~6.6 ms of a ~7.1 ms frame. Removing the *entire* scene fill (scene pass at 5 % resolution) buys ≈ 0.7 ms; GTAO,
bloom, grass, ocean and the output-resolution grade pass are each ≤ 0.3 ms and inside the noise. Lowering the
upscaler input (0.7 → 0.6) buys nothing measurable. So TAAU, FSR, checkerboarding, half-res AO/bloom or a lower
dynamic-resolution floor cannot move ultra's fps on this Mac: the GPU already finishes before the CPU submits the
next frame. The pass that does cost real time is the **shadow cascades, and almost all of that cost is CPU draw
submission** (≈ 10 µs per draw in three's renderer: ~80–100 shadow draws per frame), which grows with the CPU
throttle (3× throttle: shadows ≈ 5 ms of a 25 ms frame).

On battery macOS lowers CPU clocks and moves work to efficiency cores; the M-series Max GPU keeps most of its clock.
That makes the gap on battery a CPU gap first.

## 2. Techniques considered (AAA → this engine), ranked by ms saved here vs visual cost

"Have" = already in the engine before this work. Saved ms are from the table above (best case = the whole pass).

| # | technique (AAA source) | state here | ms it can save at ultra | visual cost | verdict |
|---|---|---|---|---|---|
| 1 | Prefiltered AO-resolution depth for GTAO taps (XeGTAO / Activision GTAO) | **new (aoDepth.ts)** | part of GTAO's 0.3 (far views) – 1.5 ms (close-up views) | none visible (same centre depth, normals, output) | shipped, on |
| 2 | Cached / amortised shadow cascades (Far Cry 4, UE5 VSM caching) | have: far cascades cached, cascade 1 every 2nd frame | cascade 1 every 3rd frame and far `minAge` 3–4 measured inside the noise (≤ 0.4 ms) | far shadows lag 1–2 more frames | not shipped; the remaining shadow cost is cascade 0 + per-draw CPU |
| 3 | Static/dynamic split of the near cascades (cache static casters, draw movers on a copy) | not done | up to ~1–1.5 ms CPU while moving (cascades 0–1) | none if right | needs world-anchored (scrolling) cascades + depth copy; next structural item (see §4) |
| 4 | Render bundles for static casters in shadow passes | partly (islands.ts twins; bundle agent) | CPU | none | bundle agent's lane; ultra is CPU-bound, so its "off on ultra" GPU reason no longer holds (sent to that agent) |
| 5 | Temporal upscaling (TAAU, Karis 2014) / FSR 1 | have both behind `?upscale=` | ≤ 0.6 ms (input 0.7→0.6 measured 0.1) | wires vanish, foliage dithers (frame-budget.md) | rejected again: GPU isn't the limit |
| 6 | Dynamic resolution (Binks 2011) | have (governor, input scale only) | ≈ 0 on ultra (scale test above) | softer | keep as is |
| 7 | Half-res bloom chain (Jimenez 2014) | have (0.35× output, 5 mips) | ≈ 0 measured | — | nothing left |
| 8 | Half-res GTAO + temporal/bilateral upsample | have half-res; no temporal | a quarter-res AO would save < 0.3 ms at far views | halos on edges without a depth-aware upsample | not worth it after #1 |
| 9 | Hi-Z occlusion culling (Haar & Aaltonen 2015) | not done | CPU-side only pays if draws are culled before submit; GPU-side needs indirect draws (three/webgpu: not for regular meshes) | none | stage D (GPU-driven) — not a GPU win here |
| 10 | Impostors for far props/trees (Brucks 2018) | have (impostor.ts, LOD) | — | — | nothing new |
| 11 | Grass density fade / LOD (Ghost of Tsushima) | have (rank-sorted blades, instanceCount by distance) | ≤ 0.4 ms whole pass | — | nothing new |
| 12 | Checkerboard rendering (Wihlidal 2017) | not done | ≤ half of the scene pass (0.3–0.9 ms) | needs MSAA sample positions + resolve; ghosting | no (GPU not the limit; WebGPU has no programmable sample positions) |
| 13 | Variable-rate shading | not in WebGPU | — | — | n/a |
| 14 | Frame pacing (Ladavac 2019) | have (FrameQueue 40 ms cap, power-mode caps, refresh probe) | — | — | keep |

### Sources
- Karis, "High Quality Temporal Supersampling", SIGGRAPH 2014 Advances in Real-Time Rendering (UE4 TAA/TAAU).
- AMD GPUOpen, "FidelityFX Super Resolution 1.0" (EASU + RCAS), 2021 — gpuopen.com/fidelityfx-superresolution.
- Jimenez, Wu, Pesce, Jarabo, "Practical Real-Time Strategies for Accurate Indirect Occlusion" (GTAO), SIGGRAPH 2016
  course / Activision tech report ATVI-TR-16-01 (half-res + spatial/temporal denoise).
- Jimenez, "Next Generation Post Processing in Call of Duty: Advanced Warfare", SIGGRAPH 2014 (13-tap downsample
  bloom chain at decreasing resolution).
- McAuley, "Rendering the World of Far Cry 4", GDC 2015 (cached far shadow cascades, update one cascade per frame).
- Epic Games, "Virtual Shadow Maps" (UE5 docs): static/dynamic page caching, invalidation only where casters move.
- Haar & Aaltonen, "GPU-Driven Rendering Pipelines", SIGGRAPH 2015 (Assassin's Creed Unity: Hi-Z occlusion culling,
  indirect draws).
- Brucks, "Octahedral Impostors" (Fortnite), 2018 (shrubs/trees as baked billboards at distance).
- Wohllaib, "Procedural Grass in Ghost of Tsushima", GDC 2021 (density fade + LOD by distance).
- Wihlidal, "4K Checkerboard in Battlefield 1 and Mass Effect Andromeda", GDC 2017.
- Binks, "Dynamic Resolution Rendering", Intel / GDC 2011.
- Ladavac, "The Elusive Frame Timing", GDC 2019 (frame pacing: stable present intervals beat a higher, jittery rate).
- WebGPU spec: no variable-rate shading, no mesh shaders; `timestamp-query` is optional and coarse on Apple GPUs.

## 3. Shipped

**AO-resolution tap depth for GTAO** (`world/aoDepth.ts`, wired in `post.ts`). three's GTAONode reads the full
scene depth (ultra: 0.7× of native, ~2× the AO target per axis) at 24 scattered horizon taps per pixel; up close the
taps span hundreds of pixels and miss the texture cache. One small pass per frame writes each AO pixel's closest depth
(the 2×2 gather-min GTAONode already uses for its centre) into an R32F target sized like the AO target; only the
horizon taps read it. Centre depth, normals, radius, falloff and output are unchanged (XeGTAO and Activision GTAO
both feed the AO pass a prefiltered depth for the same reason). `?noaotap` restores the old taps; the harness flips
it live (`aotapOff` variant).

| A/B (ultra, native Retina 2×, same page, 4 paired rounds) | old taps vs new: frame ms saved | GTAO total after |
|---|---|---|
| props (looking down at props/characters) | **0.63** (rounds −0.42 −0.84 −1.16 +0.72 for old) | 0.64 (was 1.47) |
| harbor | 0.19 | 0.43 |

Screens (same spot, tap on | tap off | AO off): `scratchpad/u120/shots/cmp-tap2-{props,harbor}.jpg`, full frames
`tap2-{props,harbor}-{base,aotapOff,ao}.png`. Contact AO under sandbags, container stacks and boots reads the
same with the new taps. (Pixel diffs between shots are dominated by moving bots, grass wind and water, so the
check is visual.)

Not shipped: cascade cadence changes (cascade 1 every 3rd frame, far `minAge` 3/4) measured inside the noise.

## 4. Gap to 120 on battery

- Plugged in, ultra at native Retina, 8 bots: 89–140 GPU-done fps depending on view and motion on this (shared,
  loaded) Mac; the main thread is 85–93 % of every frame. The GPU side of ultra is no longer what stands between the
  game and 120.
- **On battery the frame is CPU-bound twice over**: (1) slower/efficiency cores stretch the ~6.5–9.5 ms of main-thread
  work (3× CDP throttle: 25 ms frames, shadows alone ≈ 5 ms); (2) **Power mode Auto turns the saver on whenever the
  battery discharges, and the saver caps at 60 fps** (power.ts `POWER.capHz`). With Auto, ultra on battery can never
  exceed 60, whatever the renderer does. Today the player must set Power → Quality to get past 60 on battery.
- Remaining structural work, in order of ms: render submission per draw (render worker + bundles: the other two
  agents), shadow-pass submission (static/dynamic split of cascades 0–1 with world-anchored cascades; bundles for
  shadow casters), and the per-pass scene-graph walk over ~1300 character bones (keep bones out of the render
  traversal).
