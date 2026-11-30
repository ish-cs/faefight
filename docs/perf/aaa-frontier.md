# AAA frontier techniques: where the frame goes on 7864b9b7 and what fits WebGPU/three.js

Goal (Ishaan): ultra or better at 200–300+ fps on this Mac at 1×, well above 120 fps on battery (2× CPU throttle proxy).

## 1. Where the frame goes (measured, ultra, 1×, 8-bot match, unminified prod build, vsync off)

Tools: `tests/visual/submitCensus.mjs` (per-pass / per-object submit), a CDP self-time profile (scratchpad prof.mjs),
same-page `tests/visual/toggleAB.mjs`. Machine shared with other agents (1-min load 5–50), so only same-page
toggles and interleaved pairs are trusted.

| | main 7864b9b7 | + static bundle (on for ultra) |
|---|---|---|
| submit ms / frame (census, harbor) | 3.77 | 3.39 |
| camera pass | 2.68 ms, 165 objects | 2.33 ms, 109 objects |
| shadow cascades (×1.59 renders/frame) | 0.63 ms, 70 objects | 0.64 ms, 70 objects |
| writeBuffer calls / frame | 1379 | 1374 |

- The frame is **main-thread bound at 1×**: three's WebGPURenderer spends ~10–25 µs of JS per drawn object (render-object
  lookup, refresh check, uniform-group compare + upload, pipeline lookup, draw encoding). The GPU finishes first
  (docs/perf/ultra-120.md §1). three.js issue #30560 reports the same per-mesh overhead of WebGPURenderer vs WebGL.
- Biggest single block on main: the static dressing (~50 materials, map-wide merged meshes): 55 camera draws, 1.34 ms
  (24 µs/draw). The render bundle removes their encode/draw cost.
- The render-group (three `renderGroup`) uniform buffer is updated ~101×/frame with ~13 ranges each (~1300 of the
  1375 writeBuffers): ~40 materials each own a different subset of the 24 global app uniforms, so three keeps one shared
  bind group per subset and refreshes each one per render. Profiled uniform machinery ≈ 1.0 ms/frame at 1×, 2.0 at 2×.
- `updateMatrixWorld` 0.27 ms/frame (0.57 at 2×): 17 characters × 62 bones; needed for skinning.
- BatchedMesh per-frame cull (batchCull.ts): 0.15 ms/frame (0.26 at 2×), ~3200 instances.

## 2. Shipped here: static render bundle on low/high + power saver (ultra on mains at Retina stays plain)

Rule (world/index.ts applyBundle, unchanged from ci/bundle-reenable-r2): bundle on for low/high and whenever the power
saver runs; ultra on mains draws the same group plain. Why ultra stays plain: at 2× DPR ultra is GPU-co-limited and the
bundle draws its map-wide meshes unculled, so the frame-paced A/B (pace.mjs, interleaved, 3 clean pairs, raw
scratchpad/aaa/p3-*.txt) is worse with it: motion fps 224.9 → 221.3, p99 7.3 → 10.9 ms, GPU-done latency 27.6 → 31.8 ms;
static fps 226.6 → 214.5. At 1× DPR ultra is CPU-bound and the bundle wins (table below): a follow-up can turn it on for
ultra when the pixel ratio is ≤ 1.

Same-page toggle (toggleAB.mjs, bundle on vs off on one page, medians of 4 ABBA rounds; ultra rows use ?bundle=1):


**ultra 1x dpr1** (raw: scratchpad/aaa/tog1.txt)

| spot | main-thread ms on/off | submit on/off | frame ms on/off | p99 on/off | GPU-done fps on/off | re-records |
|---|---|---|---|---|---|---|
| harbor | 4.069 / 4.18 | 3.654 / 3.844 | 4.53 / 4.632 | 5.6 / 5.9 | 228.727 / 216.885 | 0 |
| across | 5.076 / 5.188 | 4.402 / 4.828 | 5.501 / 5.525 | 7.2 / 7.3 | 209.18 / 181.548 | 0 |
| props | 3.509 / 4.052 | 3.421 / 3.499 | 3.776 / 4.343 | 5.3 / 5.5 | 267.515 / 245.32 | 0 |

**ultra 1x dpr2** (raw: scratchpad/aaa/tog1.txt)

| spot | main-thread ms on/off | submit on/off | frame ms on/off | p99 on/off | GPU-done fps on/off | re-records |
|---|---|---|---|---|---|---|
| harbor | 3.486 / 3.71 | 3.277 / 3.346 | 4.132 / 4.211 | 12.9 / 11.8 | 245.264 / 241.755 | 0 |
| across | 4.586 / 4.731 | 4.237 / 4.242 | 5.072 / 5.179 | 7.5 / 6.6 | 205.639 / 196.215 | 0 |
| props | 4.251 / 4.901 | 3.73 / 4.184 | 4.883 / 5.381 | 16.5 / 9.9 | 207.645 / 200.428 | 0 |

**ultra 2x dpr1** (raw: scratchpad/aaa/tog1.txt)

| spot | main-thread ms on/off | submit on/off | frame ms on/off | p99 on/off | GPU-done fps on/off | re-records |
|---|---|---|---|---|---|---|
| harbor | 7.562 / 7.59 | 6.668 / 6.911 | 8.358 / 8.359 | 10.6 / 10.4 | 125.043 / 119.618 | 0 |
| across | 8.415 / 9.603 | 7.395 / 8.492 | 9.128 / 10.39 | 11.5 / 13.7 | 111.61 / 104.259 | 0 |
| props | 7.328 / 7.973 | 6.567 / 7.085 | 7.979 / 8.668 | 10.2 / 10.8 | 126.146 / 119.236 | 0 |

**high 1x dpr1** (raw: scratchpad/aaa/tog1.txt)

| spot | main-thread ms on/off | submit on/off | frame ms on/off | p99 on/off | GPU-done fps on/off | re-records |
|---|---|---|---|---|---|---|
| harbor | 3.119 / 3.227 | 3.052 / 3.073 | 3.476 / 3.581 | 4.5 / 4.5 | 292.482 / 284.334 | 0 |
| across | 3.687 / 4.006 | 3.262 / 3.936 | 4.089 / 4.427 | 5.4 / 5.8 | 245.32 / 226.258 | 0 |
| props | 3.414 / 3.537 | 3.071 / 3.302 | 3.8 / 3.937 | 4.9 / 4.9 | 266.839 / 256.792 | 0 |

**high 1x dpr2** (raw: scratchpad/aaa/tog1.txt)

| spot | main-thread ms on/off | submit on/off | frame ms on/off | p99 on/off | GPU-done fps on/off | re-records |
|---|---|---|---|---|---|---|
| harbor | 3.294 / 3.395 | 3.056 / 3.087 | 3.699 / 3.776 | 4.6 / 4.8 | 274.744 / 274.266 | 0 |
| across | 3.858 / 4.053 | 3.525 / 3.637 | 4.319 / 4.444 | 5.7 / 5.7 | 238.154 / 230.838 | 0 |
| props | 3.408 / 3.71 | 3.109 / 3.299 | 3.796 / 4.089 | 5.1 / 5.2 | 268.083 / 248.734 | 0 |

## 3. Frontier techniques vs. this engine (sources)

The frame is main-thread bound (three's WebGPURenderer spends ~10 µs of JS per drawn object: project/sort,
render-object lookup, node + binding refresh, pipeline lookup, draw encoding). GPU passes finish before the
CPU submits the next frame at 1× (docs/perf/ultra-120.md §1). So the techniques are ranked by **CPU ms removed
per frame**; GPU-only techniques only pay once the GPU becomes the limit.

| technique (who ships it) | what it removes here | fit in three.js r187 WebGPU | state |
|---|---|---|---|
| Render bundles / snapshot rendering (WebGPU `GPURenderBundle`; Babylon.js Snapshot Rendering; three `BundleGroup`, PR #28347: 8000 meshes 23.7 → 15.9 ms) | project, sort, objects.get, pipeline lookup, draw encoding for every bundled object | `BundleGroup` + bundleSubmit.ts staleness guard | static dressing/islands bundled (this doc §results) |
| Cluster/HLOD culling (UE HLOD; AC Unity cluster culling) | per-object project for small static props: cull a whole cluster, draw it as one merged mesh / one bundle | merged geometry per island cell | candidate |
| GPU-driven rendering: compute frustum + Hi-Z cull → indirect draws (Haar & Aaltonen, AC Unity, SIGGRAPH 2015; PlayCanvas indirect drawing) | the CPU per-instance loop and per-draw submit for instanced props | `drawIndexedIndirect` is core WebGPU; `multiDrawIndirect` is still experimental in Chrome (behind a flag), so one indirect draw per batch | not shipped (BatchedMesh cull is already once per frame: batchCull.ts) |
| Cached / scrolling shadow cascades (UE5 Virtual Shadow Map page caching; Insomniac CSM scrolling, SIGGRAPH 2012; CoD static+dynamic shadow copy) | re-drawing static casters every frame | far cascades cached (shadowCache.ts); near static/dynamic split measured: no gain (copy cost ≈ saving) | done where it paid |
| Frequency-split bind groups (toji.dev WebGPU best practices) | per-object uniform compares/writes for global values | renderGroup / sharedUniformGroup | global uniforms moved (handover-submit) |
| Temporal upscaling (UE5 TSR: ~0.79 ms at 100 %, 0.43 ms at 50 %; AMD FSR 2) | GPU fill | TAAU / FSR1 behind `?upscale=` | GPU not the limit at 1× → off |
| Half-res / temporal GTAO (Intel XeGTAO) | GPU AO cost | half-res AO + AO-res tap depth (aoDepth.ts) | done |
| Octahedral impostors (Brucks) | far tree/prop draws + fill | impostor.ts | done |
| OffscreenCanvas render worker (web.dev) | main-thread contention (input/HUD vs. render) — not render cost itself | parked (ci/perf-stage-c-worker) | parked |
| Fortnite 120 fps mode (Epic): drops max resolution (4K → 1440p), lowers shadows, post and view distance; Nanite/Lumen/VSM/TSR need the 120 mode off | — | the lesson: even Epic hits 120 by cutting shadow + post cost | — |

Sources
- Haar & Aaltonen, "GPU-Driven Rendering Pipelines", SIGGRAPH 2015 Advances: https://advances.realtimerendering.com/s2015/index.html
- Chrome "What's new in WebGPU 131" (multi-draw indirect, experimental): https://developer.chrome.com/blog/new-in-webgpu-131
- PlayCanvas indirect drawing: https://developer.playcanvas.com/user-manual/graphics/advanced-rendering/indirect-drawing/
- three.js BundleGroup: https://threejs.org/docs/pages/BundleGroup.html ; PR #28347: https://github.com/mrdoob/three.js/pull/28347
- Babylon.js Snapshot Rendering: https://doc.babylonjs.com/setup/support/webGPU/webGPUOptimization/webGPUSnapshotRendering
- toji.dev, Render bundles: https://toji.dev/webgpu-best-practices/render-bundles ; Bind groups: https://toji.dev/webgpu-best-practices/bind-groups
- three.js issue #30560 (WebGPURenderer per-mesh CPU overhead vs WebGL): https://github.com/mrdoob/three.js/issues/30560
- UE5 Virtual Shadow Maps (page caching): https://dev.epicgames.com/documentation/en-us/unreal-engine/virtual-shadow-maps-in-unreal-engine
- Acton, "CSM Scrolling", SIGGRAPH 2012 (Insomniac): https://advances.realtimerendering.com/s2012/insomniac/Acton-CSM_Scrolling(Siggraph2012).pdf
- UE5 Temporal Super Resolution: https://dev.epicgames.com/documentation/en-us/unreal-engine/temporal-super-resolution-in-unreal-engine
- AMD FidelityFX Super Resolution 2: https://gpuopen.com/fidelityfx-superresolution-2/
- Intel XeGTAO: https://github.com/GameTechDev/XeGTAO
- UE HLOD: https://dev.epicgames.com/documentation/en-us/unreal-engine/hierarchical-level-of-detail-in-unreal-engine
- Impostor Baker (Brucks, octahedral impostors): https://80.lv/articles/impostor-baker-for-ue4/
- web.dev OffscreenCanvas: https://web.dev/articles/offscreen-canvas
- Fortnite performance (Game Developer): https://www.gamedeveloper.com/console/-i-fortnite-i-focuses-in-on-boosting-playability-on-lower-powered-pcs

## 4. Next CPU leads (ranked by measured ms)

1. **One render-group layout for every material** (frequency-split bind groups, toji.dev): pack the 24 global app
   uniforms (lightUniforms.ts, lighting.ts, sky.ts, lod.ts, grass.ts, wetness.ts, footprints.ts, groundAO.ts) into one
   `uniformArray` in renderGroup, so materials differ only by three's camera built-ins and share a handful of render bind
   groups instead of ~40 (~101 → ~15 group refreshes per frame). Estimate −0.3 ms/frame at 1×, −0.6 at 2×.
2. **Bundle for ultra at 1× DPR** (CPU-bound there: +5..+15 % GPU-done fps above).
3. **Cluster cull for BatchedMesh** (test a cell sphere before its ~100 instance spheres): −0.1 / −0.2 ms at 1× / 2×.
4. **GPU at 2× DPR ultra** (GPU-co-limited, done-latency ~30 ms): re-run passCost.mjs / ultraCost.mjs per pass on this
   base before choosing between half-res effects, TAAU and shadow-pass trims.
