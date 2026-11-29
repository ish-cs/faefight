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

- [ ] 1. Move the HUD block out of `ui/skin.css` into `ui/hud.css` (pure move). The end screen and reduced-motion rules stay in skin.css, which the lobby pass owns.
- [ ] 2. Add HUD tokens at the end of `tokens.css` (`--hud-*`): scale, edge gutter with safe-area, idle opacity, damage-chip colour and timings.
- [ ] 3. Layout: anchors use `max(gutter, env(safe-area-inset-*))`. Each cluster scales with `transform: scale(var(--hud-k))` from its own corner, so nothing reflows. Narrow and short windows scale down automatically.
- [ ] 4. HUD-scale setting (Gameplay → HUD, 75–125%), applied as `--hud-scale` on `<html>`.
- [ ] 5. Bars: HP, shield and stamina fills use `transform: scaleX()`. A trailing damage chip drains after a short delay. The HP bar flashes on damage. All of this is GPU-composited, with no layout.
- [ ] 6. Flash helper: the Web Animations API (`el.animate`) replaces the remove-class / reflow / add-class pattern, so there are no forced layouts.
- [ ] 7. Contextual fade: empty hotbar slots collapse, the hotbar dims when idle, stamina hides when full, and the cash note only shows at risk. Everything comes back on change.
- [ ] 8. Hit markers: thicker four-stroke marker with a pop. Head = amber, kill = red, larger, with a ring.
- [ ] 9. Kill confirm: a small "ELIMINATED name" / "KNOCKED name" line under the crosshair (1.4 s) when the viewed player kills someone. The existing elimination banner is restyled to match.
- [ ] 10. Cash counter tweens (rolling number, about 350 ms) and settles on the exact value. HP digits update immediately.
- [ ] 11. Low HP: a thinner, darker edge vignette (centre stays clear). Heartbeat audio is untouched (feel pass).
- [ ] 12. A/B perf: `hud.update` ms per call, plus style/layout ms per frame from CDP metrics, before vs after.
- [ ] 13. Gates: tsc, client vitest, muted e2e (liveToggles, nextMatch, endOfMatch, menuExtras, smoke, potions, settings, shopInfo).

## Perf budget

The HUD may cost at most 0.1 ms of CPU per frame, with no per-frame layout reads. Writes are transforms, opacity and
textContent, and only when a value changes. Results are in the "Results" section below.
