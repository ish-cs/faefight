# In-match HUD pass

Branch `ui/hud-pass`, based on the shared design tokens commit (`src/client/ui/tokens.css`, `7c2a15e4`).
Scope: the in-match HUD and its overlays. Menus, the lobby and the end-of-match screen belong to the lobby/menu pass.
Low-HP heartbeat audio and camera flinch belong to the feel pass.

## Audit (before)

Screenshots come from real solo matches against 3 medium bots at 1440×900, 1280×720 and 844×390
(`scratchpad/hudpass/audit.mjs`; before = `7c2a15e4`).

| # | Area | Issue |
|---|------|-------|
| 1 | Low HP | `lowhp-vignette` is a 140 px inset red shadow. At ≤30 HP it tints about a third of the screen red, so the world is hard to read exactly when you need it. |
| 2 | Damage flash | Every hit taken calls `flash()`, which forces a synchronous layout (`void offsetWidth`). The same goes for hit markers, shield break and cash spent. |
| 3 | HP / shield / stamina | Fills animate `width` (layout on every change, every snapshot). There is no damage "chip" showing how much you just lost, and the HP number snaps. |
| 4 | Clutter | The hotbar always shows 9 slots, including 6 dashed empty ones, at full opacity. The stamina bar always shows. The cash line is repeated in the "drops if you die" note. |
| 5 | Hierarchy | Cash (40 px yellow) is the loudest element on screen, louder than HP (23 px) and ammo. HP should be the primary read. |
| 6 | 844×390 | The hotbar overlaps the HP bar, the perf box and the weapon box. Seal chips run into the compass. Nothing scales with the viewport. |
| 7 | Hit marker | A thin 16 px white X. A kill only scales it to 1.5× and turns it red, so a kill is hard to tell from a hit. |
| 8 | Kill confirm | No kill confirm near the crosshair. A kill only shows in the corner feed, and the elimination banner only appears for elimination credit. |
| 9 | Safe area | Anchors are fixed px. There is no `env(safe-area-inset-*)` and no HUD-scale setting. |
| 10 | Fonts | style.css (glass, system sizes) and skin.css (Harbor Ops) both style the HUD, which leaves mixed radii and paddings. The HUD rules live inside the menu skin file. |
| 11 | Errors | `TypeError: reading 'w'` repeats about 80 times per match. It is not HUD code, so it is noted and left alone. |

## Plan

- [x] 1. Move the HUD block out of `ui/skin.css` into `ui/hud.css` (pure move). The end screen and reduced-motion rules stay in skin.css, which the lobby pass owns.
- [x] 2. Add HUD tokens at the end of `tokens.css` (`--hud-*`): scale, edge gutter with safe-area, idle opacity, damage-chip colour and timings.
- [x] 3. Layout: anchors use `max(gutter, env(safe-area-inset-*))`. Each cluster scales with `transform: scale(var(--hud-k))` from its own corner, so nothing reflows. Narrow and short windows scale down automatically.
- [x] 4. HUD-scale setting (Gameplay → HUD, 75–125%), applied as `--hud-scale` on `<html>`.
- [x] 5. Bars: HP, shield and stamina fills use `transform: scaleX()`. A trailing damage chip drains after a short delay. The HP bar flashes on damage. All of this is GPU-composited, with no layout.
- [x] 6. Flash helper: the Web Animations API (`el.animate`) replaces the remove-class / reflow / add-class pattern, so there are no forced layouts.
- [x] 7. Contextual fade: empty hotbar slots recede (and shrink to their key in small windows), the hotbar dims when idle, stamina hides when full, and the cash note only shows at risk. Everything comes back on change.
- [x] 8. Hit markers: thicker four-stroke marker with a pop. Head = amber, kill = red, larger, with a ring.
- [x] 9. Kill confirm: a small "KILL name" line (or "ELIMINATED name" when the kill eliminates) under the crosshair (1.5 s) when the viewed player kills someone. The existing elimination banner is restyled to match.
- [x] 10. Cash counter tweens (rolling number, about 350 ms) and settles on the exact value. HP digits update immediately.
- [x] 11. Low HP: a thinner, darker edge vignette (centre stays clear). Heartbeat audio is untouched (feel pass).
- [x] 12. A/B perf: `hud.update` ms per call, plus style/layout ms per frame from CDP metrics, before vs after.
- [x] 13. Local gates: tsc, client vitest, muted e2e (liveToggles, nextMatch, endOfMatch, menuExtras, hudPass, smoke, potions, settings, shopInfo, spectateView, practice).
- [ ] 14. CI on a pushed `ci/*` branch. This is waiting on approval to push.

## Perf budget

The HUD may cost at most 0.1 ms of CPU per frame, with no per-frame layout reads. Writes are transforms, opacity and
textContent, and only when a value changes. Results are in the "Results" section below.

## Results

**Perf A/B**

- Setup: `scratchpad/hudpass/perf.mjs`, a solo match against 3 medium bots at 1280×720. Each run lasts 10 s, and HP, shield and cash change every 250 ms. The table shows the median of 3 runs.
- A = this branch before the visual pass (5bd54278: the CSS move plus the cost hook). B = bd9dadba.
- A and B were run back to back under the same machine load (load average around 25–40, because other agents' benchmarks were running). A first run of A at lower load gave hud 0.045 ms/frame.

| per frame | A | B |
|---|---|---|
| HUD JS (`hud.update` + `pushEvents`) | 0.060 ms | 0.069 ms |
| style recalc (whole page) | 0.137 ms | 0.136 ms |
| layout (whole page) | 0.080 ms | 0.065 ms |
| layouts per frame (whole page) | 0.92 | 0.59 |

The HUD stays under its 0.1 ms/frame budget. There are about a third fewer page layouts, because the bars are now transforms and there are no forced reflows on hits.

**Gates (local)**

- tsc: clean.
- Client vitest: 711/713 passed. The two failures were `clusters` (a 64 s timeout) and `migration` (loopback). Neither touches HUD code, and both passed on a rerun (19/19), so they look like flakes under load.
- Muted e2e: 14/14 passed.

**After rebasing onto main cbccb655 + the lobby pass (2026-11-29)**

- Same perf harness on the rebased build: HUD 0.044 ms/frame (0.088 per call), style 0.094 ms, layout 0.047 ms, 0.62 layouts per frame. That is under budget. The hud.ts diff adds no layout reads.
- The CSS order is skin → hud → menus. hud.css rules were cut out of skin.css, so they cascade where they did before.
- main's throw-charge ring (`setThrowCharge`, in style.css) is kept beside the new kill confirm.
- tsc is clean. Client vitest passes 761/761.
- Muted e2e: 13/14. The one failure was endOfMatch "host wins → Rematch", from the worker "checkpoint before start" race, which is fixed in the lobby base afa0eec5.

**Screens:** `scratchpad/hudpass/before/` and `after/`, at 1440×900, 1280×720 and 844×390.

**Known and left alone**

- At 844×390 the shop panel scrolls. It did that before this pass too.
- The repeated `TypeError: reading 'w'` page error is still there. It is not HUD code.

**Layout regions (2026-11-30, branch ci/hud-layout-r2)**

No HUD widget may overlap another. `tests/e2e/hudOverlap.spec.ts` checks every widget pair in 6 states (playing, shop, dead, sudden death, spectating, cinematic), at 1280×720, 1920×1080 and 1024×768, with HUD scale 0.75 and 1.25. It has no known-overlaps list now; the only exception is the modal shop / potions / vault panel.

- Top: the top-left cluster, the top-right column (`.tr`), and a new top-centre column (`hud.ts topStack`, `.tstack`). The column holds the timer, compass and seal chips, then the sealed banner, STORM, door alerts, "reopened", the spectate banner and the elimination banner, stacked in that order. It is never wider than the room between the corner columns. When it is narrow, call-outs wrap and the stencil banners size down. The compass narrows too, and still maps ±100° onto its width.
- Bottom (`ui/hudLayout.ts`): the vitals, the ammo box, the cinematic lower third and the killcam card stay where the CSS puts them. If the hotbar would touch the vitals or the ammo box, it goes compact. If it still doesn't fit, it scales down to the lane, but to no less than 0.82×. If that isn't enough, it lifts above them. Then the chat (left), the commentary status (right) and the centre call-outs (build hint, click-to-resume, commentary caption) each move up past whatever is under them. A centre item narrows to the lane (≥ 300 px) before it moves. Centre-screen messages (`.center-msg`, the death recap) are pushed below the top-centre column.
- The layout updates on ResizeObserver, on window resize, when the HUD scale or mode changes, and on a 250 ms timer. It only writes `bottom`, `top`, `max-width`, `.compact` and `--hb-fit`.
- Chat lines that have faded out stop taking up space until you open the chat.
