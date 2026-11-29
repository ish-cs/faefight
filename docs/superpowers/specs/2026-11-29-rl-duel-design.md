# RL duel: a bot that learns to fight from scratch (research, design)

Status: research branch `research/rl-duel` only. Nothing ships to the game; no game code path is touched
(scripts/rl-duel/* and .github/workflows/rl-duel.yml only; src/sim is imported read-only).

## Goal
(a) learn real 1v1 gunfight skill from rewards alone within days of CI compute; (b) a "generation 1 → N" video;
(c) duel win rate vs the code bots (Easy/Medium/Hard/PRO). Beating Hard in duels = candidate to plug into the bots.

## Environment (scripts/rl-duel/duel.ts)
- Real sim, 2-player **Yard** map, fight on the **centre island** (r = 10 m, three low cover walls, water around:
  walking off = death). Same movement, guns, spread, damage, LOS, regen as the game.
- Round: fork a prepared template (both teleported to the island, loadout given), teleport both to random spots
  3.5–8 m from the centre on roughly opposite sides, facing ±90° off each other. Ends on a death or 30 s (draw).
- Loadout: SMG 30+90 and pistol 12+24. No building, shopping or utility actions for the agent. (Code bots keep
  their full brain; on this island they could take free pieces from the supply generator — checked from the eval replays' `placed` events.)
- Only public API + replay ops (`teleport`, `give`) drive the match, so any round can be recorded as a standard
  `.faereplay` (`DuelEnv.reset(opp, recPath)`) and re-sims bit-exactly (`verify-replay.ts`, hashes checked).
- Seat 1 = learner (human seat). Seat 2 = `static` / `strafe` dummy, a code bot tier (shipped `Bot`), or `policy`
  (a past snapshot driven from Python).

## Observation (37 floats, egocentric, no cheating)
Own hp/shield, weapon, mag/spare, reloading, pitch, velocity (view frame), position vs island centre (view frame),
round clock; opponent (exactly the bots' LOS test: chest ray, or head over a prop) **delayed 4 ticks = 133 ms**:
visible flag, relative position/distance, signed yaw/pitch aim error, velocity, hp, time since last seen (last-seen
position when hidden); damage dealt/taken this step; 8 waist-height wall feelers (12 m).

## Action (multi-discrete, 15 Hz decisions, 2 ticks each)
move 9 (8 dirs + stop) · yaw nudge 9 (0, ±0.02, ±0.08, ±0.25, ±0.7 rad) · pitch nudge 5 · fire · ADS · jump ·
misc 4 (none / reload / SMG / pistol) · sprint. Largest yaw step = 10.5 rad/s ≤ the Hard bot hand's 11 rad/s cap.
(There is no crouch in the sim.)

## Reward
(damage dealt − damage taken)/100 + 1 kill − 1 death − 0.002 per decision. Nothing else.

## Learner (scripts/rl-duel/ppo.py)
PPO, separate 2×256 tanh MLPs for policy/value, running obs normalisation, γ 0.99, λ 0.95, clip 0.2, 4 epochs ×
4 minibatches, rollout 128 × 48 envs, entropy 0.01 → 0.003. Bridge: 3 Node processes × 16 envs, JSON lines over
stdin/stdout (chosen over a pure-TS learner: torch autograd, and the sim — not the bridge — dominates step cost).
Curriculum static → strafe → easy → medium → hard → pro: advance when the rolling 300-round win rate vs the
current stage clears 0.9 / 0.8 / 0.6 / 0.55 / 0.5. Opponent per round: 15% past snapshot (pool of 20, every
25 updates, from Easy on), 25% an earlier stage, else the current stage.

## Evaluation
Every 600 updates (~3.7 M steps) and at generation 0 (untrained): 50 duels vs each code tier with the stochastic
policy, results in eval.jsonl; the first duel vs each tier recorded as `replays/gen_XXXX_<tier>.faereplay`; the
policy saved as `gens/gen_XXXX.pt`.

## Compute
GitHub Actions (public repo), `rl-duel.yml`: manual dispatch, one ≤5.5 h job per run, checkpoint in the `rl-state`
artifact, chained with a hard stop (≤12), one job per label at a time (≤4 concurrent overall, never starving
bot-measure). The Mac only runs smoke tests (≤4 cores, heavy.sh) and video rendering.

## Video
Milestone replays → the game's own replay viewer (Playwright, headless Chromium, tab capture as in the PRO-vs-7-Hard
capture) → captioned MP4 (ffmpeg) in the scratchpad `rl-duel/`.

## Fairness notes
Turn-rate cap = Hard's; 133 ms visual latency (Hard reacts in 240 ms to a new target, then tracks continuously);
same LOS as bots. Gaps: bots also have a turn-acceleration cap and humanised aim error; the agent's aim error
feature is exact (but delayed). A scripted "perfect" aimer with this action space (bench.ts aimbot) wins 2/20 vs
Hard, 7/20 vs Medium — aim alone does not beat the bots; movement and cover have to be learned.
