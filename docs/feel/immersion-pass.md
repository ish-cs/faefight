# Immersion pass (client-only feel polish)

Branch `feel/immersion-pass`. No sim changes, no NET bump. Each item: pooled, no new lights, no new draw calls,
power-saver aware, behind the existing settings. Feel changes wait for the user's OK before shipping.

## Audit: what already exists (skipped)

Surface footsteps (grass/sand/concrete/wood/hollow/metal/wet/gravel), landing + jump thuds, wall occlusion,
bunker reverb, distant-shot slap-back echo + air absorption, shore-distance wave/wind/rain ambience bed, gulls /
crickets / owls by daylight, low-HP heartbeat + muffle + vignette, shield hit/break/crack, kill + headshot stings,
hit-stop, recoil punch, explosion shake, first-person camera bob + idle sway, material impact decals and particles
(dust, sparks, splinters, sand, splash), shell casings with surface clinks, footprints, muzzle smoke + sparks,
critters (birds, fish, insects), water ripples under bridges, fire, smoke, debris.

## Ranked list (impact ÷ cost)

| # | Item | Why | Status |
|---|------|-----|--------|
| 1 | Near-miss bullet whizz / supersonic snap | The biggest missing "you are being shot at" cue; pure audio, 0 GPU | [x] done |
| 2 | Directional hit flinch (camera roll + shove away from the shooter) | Damage felt on the body, not just read from the arc | [x] done |
| 3 | Landing dip (eye sinks and springs back on hard landings) | Weight; pairs with the existing land thud | [x] done |
| 4 | Landing dust (surface-tinted) + water-entry spray | Bodies touch the world; shared dust pool | [x] done |
| 5 | Wind bed by exposure (louder/gustier high up and on the open quay edge) | Location-varying ambience | [x] done |
| 6 | Cloth in wind (flags / windsock / tarps vertex sway) | World life; needs a vertex-shader pass on the flag meshes | [x] done (flags + windsock; tarps stay draped) |
| 7 | Distant-shot tail by environment (longer tail between containers) | Small gain over the existing echo | [x] done (+ early-reflection slap-back) |
| 8 | ADS breathing (slow scope drift with a held-breath key) | Gameplay-adjacent: changes aim; needs a design call | [ ] needs user call |

## Done items: details and cost

Costs: interleaved ABBA on one page (ultra, 1600×900, vsync off, 7 bots), the "on" windows also force a
worst case (a landing puff + a sea splash in front of the camera every 250 ms). CPU microbench in node.

| Item | Files | CPU | GPU |
|------|-------|-----|-----|
| Whizz | audio/events.ts (`nearMiss`, `SoundDirector.whizz`), audio/sfx.ts (`whizz` recipe), audio/voices.ts (1 per frame) | whole `SoundDirector.update` with 6 shots: 24 µs per snapshot (30 Hz) | 0 (Web Audio: ≤3 short noise nodes per pass) |
| Camera dip + flinch | camFeel.ts (new), main.ts (3 hooks) | 1.6 µs/frame | 0 |
| Landing dust + spray | world/bodyFx.ts (new), render.ts (2 hooks) | 0.4 µs per snapshot | see A/B below |

A/B (all three items together, 12 windows × 2.5 s ABBA, worst-case stress in the on windows; machine load 20–30
from other agents): off frame 10.28 ms / GPU 12.59 ms, on frame 10.27 ms / GPU 12.46 ms → Δ GPU −0.13 ms,
Δ frame −0.01 ms. No measurable cost: below the window-to-window noise (~±1 ms at this load); the particles reuse
the existing dust draw (≤ ~25 extra sprites for ~1 s per event).

Settings: whizz follows the Effects volume. Landing dip: off with Camera bob, scaled by Screen shake. Flinch:
scaled by Screen shake (0 = off). Dust/spray counts halve in the power saver. Debug toggles:
`__faefight.camFeel(false)`, `__faefight.renderer.bodyFx.enabled = false`.

## Second batch

| Item | Files | CPU | GPU |
|------|-------|-----|-----|
| Wind bed by exposure | audio/acoustics.ts (new: ear probe + `windExposure`), events.ts (`Env.wind`, cached probe), engine.ts (wind graph: gusts → exposure low-pass → level, faint high whistle), voices.ts (curves) | probe 22–28 µs with 99–123 static walls + 300 pieces, run every 6th snapshot or after 0.75 m (≈5 Hz; power saver: every 12th / 1.5 m) → < 5 µs/frame average, < 0.03 ms worst frame | 0 |
| Flags + windsock in the shared wind | world/wind.ts (new: one heading, strength 1 → 3 in the storm), world/cloth.ts (new: one cloth material, vertex-shader ripple/droop/wag, procedural patterns), islands.ts (3 flagpoles + a windsock per backdrop quay, both maps), render.ts (1 line), engine.ts (wind bed uses the same strength) | one uniform ease per frame (< 1 µs) | interleaved ABBA, ultra 1600×900, camera parked on a quay's flags: off 10.26 ms / on 9.67 ms GPU → Δ −0.59 ms (noise); 2.6k vertices, 1 draw, no shadow casting |
| Gunshot tails + slap-back by surroundings | acoustics.ts (`reflections`, probe range 30 m), events.ts (`room`), engine.ts (3 early-reflection taps: delay → 2.6 kHz low-pass → gain → equal-power panner on the wall; echo delay/feedback by enclosure; near and own shots now send a little into the tail) | same cached probe (≤ 28 µs, ~5 Hz) + a few AudioParam sets per probe | 0 (Web Audio thread: 3 always-on delay taps) |

Wind exposure: 8 horizontal rays at ear height against built-in cover, bunker walls and built pieces (scaffold
floors and ramps are open). A wall within 6 m on a side shelters that side; height above the ground or sea below
(2 → 12 m) and the shoreline nearby open it up. Open ground (≈0.5) keeps the old bed exactly; a bunker (0) is the
old ×0.35 and dull (600 Hz); high and open (1) is +4 dB, bright (4.8 kHz) with a faint whistle. Changes ease in
over ~0.6 s, so walking behind a container fades the wind rather than switching it.

Cloth: geometry is merged into the static dressing already flying downwind (the heading is fixed per match), so
the shader only adds a travelling ripple (flags), a slack droop when the wind eases and a small wag (windsock),
with slow gusts out of phase from pole to pole. Strength eases from the breeze to a gale over ~3 s when the
sudden-death storm starts; the wind bed rises with it. Power saver: the fast flutter drops to a slow sway (the
draw itself is already below noise). Flag designs are original plain tints (no real-world flags). Grass keeps its
own literal of the same heading (grass.ts not touched).

Tails + slap-back: the ear probe (now 30 m) feeds `reflections()`: the nearest ≤ 3 walls at ≥ 2 m (closer
would only comb-filter the direct sound) on distinct headings become delay taps of 2d/343 s at 0.34/(1 + d/8),
dulled to 2.6 kHz and panned from the wall. Shots and explosions (yours too) feed them; inside a bunker the
existing room reverb takes over and the taps close. Enclosure (headings with a wall within 20 m) retunes the
distant echo: open ground → 0.34 s sparse rolling tail, boxed in → 0.14 s denser flutter (feedback 0.30 → 0.44),
and raises the tail send for near/own shots (0.10 → 0.22). Survey over 400 spots per island: harbor mostly open
(65 % no taps, mean enclosure 0.05), container yard mostly 1–3 taps (mean enclosure 0.25). Power saver: one tap.
