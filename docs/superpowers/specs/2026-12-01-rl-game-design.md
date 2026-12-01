# RL on full games: judge, offline learning, self-play (research, design)

Status: research only (branch `research/rl-game`). Nothing ships until a learned bot beats the code bots under the
standard bot gates (AGENT-RULES.md). Decisions this follows: plan-next.md items 11 and 12 (the user's, 2026-11-30).

## 1. Goal

A bot that wins real FAEFight matches (1v1 → 4-player → 8-player FFA), not just gunfights, and plays like a human.
The user's approach, in order:

1. **Common-sense priors**: observation features a new human already knows (wall / bridge / water edge, doorway open or
   shut, "sealing + eliminating wins", "money buys items", "storm hurts"), early shaped rewards that fade out, and
   action masks for physically impossible actions only. No strategy rules.
2. **Learn from replays first**: the user's private replays give the HUMAN feel; a large bot-game library gives WHAT
   wins.
3. **A judge**: a win-probability model V(s). Each decision's grade is how much it moved V (per moment, not per game),
   including counterfactual alternatives ("sealing here would have been +15 % vs the shopping you did").
4. **Advantage-weighted imitation / offline RL**, then **self-play RL**.
5. **Hierarchical**: the learner picks high-level goals and targets; the existing code skills execute them.
6. **Human-like movement and aim** is a top priority throughout.

## 2. Phase 1 (done): what exists now

| piece | file | what it does |
|---|---|---|
| dataset generator | `scripts/rl-game/gen.ts` | headless bot games, replay + one feature row per player every 0.5 s |
| runner workflow | `.github/workflows/rl-game.yml` | `mode=gen` (one runner, chained like rl-duel.yml), `mode=judge` |
| judge v0 | `scripts/rl-game/judge.py` | gradient-boosted P(win \| state), 5-fold out-of-fold by game; seal + decision report |
| user-replay indexer | `scripts/rl-game/userReplays.ts` | LOCAL ONLY: index, (obs, action) prototype, human-likeness baselines |

### 2.1 Game mix (gen.ts `specOf(seed)`)

A seed names one game: size 1v1 35 % / 4p 30 % / 8p 35 %; tiers all-one-tier 40 % (easy/medium/hard/pro) or each seat
random 60 %; map harbor or yard; default bots (personality archetypes rolled by the bot's seeded rng). 1v1 games cap at
25 min, FFAs at sudden death + 180 s (as scripts/ci/measure.ts).

### 2.2 Row schema (per player still in the game, every 15 ticks)

State: tier, archetype, alive, hp, shield, carried and banked cash, kills, deaths, guns / good gun / ammo, pieces,
medkits, potions, grenades, generator level, own bunker sealed, trapped, respawn countdown, players left, rivals alive /
sealed, nearest rival distance and hp, rivals within 30 m, cumulative damage out/in, seals so far, kill lead, storm,
sudden death, water level, home / centre distance.
Decision: the bot's goal (`Bot.currentGoal`, 21 goals), its target (`currentTarget`), the commander's macro (shadow intent).
Events in the last 0.5 s: sealed someone (and whether the owner was dead; whether I killed them), killed, died, got
sealed, bought, damage out/in.
Outcome (filled at game end): placement, win, elimination time, game length.

### 2.3 Throughput (headless, 1 process, rows + replay recording on)

Measured 2026-12-01, hard bots, first 300 s of a match, one process (`gen.ts bench`):

| | 1v1 ms/tick | 4p ms/tick | 8p ms/tick | 8p sim-s per wall-s |
|---|---:|---:|---:|---:|
| this Mac (M-series, shared, load 10–19) | 1.58 | 2.84 | 5.57 | 6.0 |
| GitHub ubuntu-latest (4 vCPU), 1 process | 0.69 | 1.13 | 3.08 | 10.8 |
| GitHub, 4 processes at once (per process) | – | – | 7.8 | 4.3 (×4 = 17) |

Whole games in the first gen run (4 processes, mixed tiers, full length): 1v1 0.81 ms/tick (189 s sim, 5 s wall),
4p 1.82 (416 s, 23 s), 8p 4.41 (774 s, 103 s). 100 min on one runner = 504 games (167 / 154 / 183), 1.85 M rows,
40 MB with replays.

### 2.4 User replays (local only)

`userReplays.ts` on ~/Downloads (2026-12-01): 24 replays, 212 min; players 2:8, 3:1, 4:3, 8:11, 16:1; 20 solo / 4
host, 2 maps, 6 builds; the user won 10. 80 k (obs, action) pairs at 10 Hz from recorded data. Baselines: turn rate
p50 0 / p90 49 / p99 488°/s, 69 % of ticks not turning; strafe switches 0.28/s (0.14–0.39); fire held 4 % of alive
ticks. Only 7 full + 4 partial matches re-sim on today's code (§6).

## 3. The judge

v0: `HistGradientBoostingClassifier` on 40 state features → P(win). Labels: 1 for the eventual winner's rows. Report:
calibration (Brier vs the naive "1 / players left", ECE, reliability table, per player count), then grades:

- **Seal Δ**: V just after the 0.5 s window with the seal minus just before ("instant") and V 10 s after minus before,
  each as EXCESS over the same Δ for non-seal moments with the same player count and match phase (survivors drift up
  as rivals drop out). Broken down by time, player count, hp, gear, tier; seal types aggressive (sealed a rival I just
  killed), vulture (sealed a rival someone else killed), live (rival alive); sealer style by damage per minute.
- **Decision grades**: at each goal switch, A = V(t + 10 s) − V(t − 0.5 s) minus the drift baseline; ranked by goal ×
  context (players, phase, hurt/healthy, rich/poor) with 95 % intervals; top 10 helpful / harmful.
- **Counterfactual coach (prototype)**: a regressor A(s, goal); at each decision the best alternative goal and its
  predicted gain.

v0 result (run 46595837545, 504 games / 1.85 M rows): AUC 0.77, Brier 0.159 vs naive 0.173 (1v1 0.166 vs 0.250, 8p
0.152 vs 0.155), ECE 6.2 pts, overconfident at the top (95.8 % predicted → 78.5 % won). v0.1 (committed, not yet run)
regularises harder and adds out-of-fold isotonic recalibration. First findings: a seal adds +5.8 % win chance at once
(+6.6 % after 10 s, ±0.6) over a normal moment, more in 1v1 (+8.7 %) than 8p (+5.8 %), more later in the match
(+4.6 % at 0–3 min → ~+10 % at 6–12 min), more for healthy, geared, aggressive sealers; vulture seals (a rival someone
else killed) are the weakest (+3.1 %). Full report: faefight-ops/rl/game/judge-46595837545/report.md.

Known limits of v0, fixed in v1:

1. **Confounding.** A bot picks a goal because of the state, so A is an association. v1 gets real counterfactuals from
   the sim itself: `Match.fork()` at a decision point, force each candidate macro via `setIntent` (what
   `src/sim/bots/search.ts` already does for bot-cognition P3), roll out 10–30 s with the code bots, score the end
   state with V. Those rollouts are exact "what if you'd done X" labels for a Q-model (and the post-match "key moments"
   coach the user mentioned).
2. **Monte-Carlo labels** are noisy in 8p. v1 trains V with TD(λ) targets on the same rows (bootstrapped from its own
   predictions 10 s ahead), per-player-count heads, and adds the commander's fact vector (`Bot.commandFactsNow`:
   rival briefs, doors open, respawn windows) so V sees what a human sees.
3. **Observation honesty.** v0 reads some true state (rival hp when not seen). The policy in phases 2–3 only gets the
   bot's own view and memory (CommandFacts); the judge may keep privileged features (it is a critic, never acted on at
   play time).

## 4. Phase 2: learn from data (offline)

### 4.1 Action space (hierarchical, the user's choice)

Every 0.5–1 s the learner picks `(macro, target, risk)`:

- `macro` ∈ the 10 commander macros (`src/sim/bots/intent.ts`: push, sealNow, bankThenPush, disengageHeal, flank,
  rotate, regear, hold, hunt, thirdParty);
- `target` ∈ live rivals (or none), `risk` ∈ {0.25, 0.5, 0.75}.

It reaches the sim as `Match.setIntent(id, intent)` with `src: 'policy'`, which is a recorded replay op
(`{k:'intent'}`), so every learner game re-runs exactly from its replay. The goal brain then executes it with its own
skills (pathing, building, bridging, shopping, aim): the code is the learner's "hands". Later (phase 3+) a finer
head adds goal-level choices (21 goals) through `Bot.goalBias`, and learned skills replace code ones one at a time
(the duel policy as the close-fight skill once it passes the human-likeness checks below).

Action masks: physical only (`policyCandidates` minus its strategy filters: no sealNow without pieces, no target that
is eliminated, no shop without cash).

### 4.2 Observation

The bot's own view and memory only (FOV cone + LOS, hearing, HUD, memory with age; delayed by the reaction line: §6), egocentric, normalised: CommandFacts (hp, shield, cash, gun, kit, trapped, intruder,
hurt-ago, rival briefs with dist / seal / doors open / respawn / busy) + the common-sense features: "water edge within
N m" and "storm side", "my doorway open", "how many pieces seal rival X's bunker", "price of the next useful item vs my
cash". Rivals as a permutation-invariant set (shared encoder + max/mean pool) so 1v1 / 4p / 8p use one network.

### 4.3 Training order

1. **Behaviour cloning on bot data** (volume): π(macro, target | s) from the commander's decisions in the bot games
   (the macro column; at v0 the commander is in shadow mode, so the logged macro is what the rules would do; the goal
   column is what the bots actually did — both are logged).
2. **Advantage-weighted regression (AWR)**: same data, weights exp(A / β) clipped at 20, A from the judge (v1
   counterfactual Q where available, else the 10 s ΔV). Copies the good decisions, avoids the bad ones, inside won and
   lost games alike. Can exceed the bots it learned from.
3. **User prior**: the user's replays labelled with macros (`scripts/replays/macros.ts` already labels what the user
   did per 5 s window) as a KL prior on π for human-style strategy (small data: 24 replays, ~3.5 h; a prior, not the
   teacher).
4. Offline eval before any self-play: agreement with held-out winners' decisions; judge-scored A of the policy's picks
   on held-out states vs the bots' picks (> 0 required to continue).

## 5. Phase 3: self-play RL

- **Env**: a full headless match (gen.ts `playGame` with a policy hook): the learner drives 1..n seats through
  `setIntent` every 0.5–1 s; the other seats are code bots of a sampled tier or league snapshots.
- **Learner**: PPO (as scripts/rl-duel/ppo.py), CPU, decisions not ticks: an 8p match is ~2 k decisions per learner
  seat, so the "steps" are cheap; the env ticks in between are the cost (§2.3).
- **Reward**: terminal win / placement (main) + **potential-based shaping with the judge**: r += γV(s') − V(s). This is
  policy-invariant (it can't change which policy is optimal) yet gives dense per-moment credit, so it is the clean
  version of "grade each decision". Plus the user's fading common-sense shaping (progress toward a seal, out of water /
  storm, buying useful items when rich), annealed to 0 over the first ~30 % of training, and the per-feedback terms
  (seal → kill → out, sudden-death draws bad, hoarding / idling penalties), and the §6 jitter penalty (macro flip-flops within 2 s cost).
- **Curriculum**: 1v1 vs Easy → Medium → Hard → PRO, then 4p, then 8p; a league of past snapshots (sampled with
  prioritised fictitious self-play) so it never overfits the code bots.
- **Tiers**: checkpoints of different strength (judgement and skill, never item gates).
- **Eval gates**: the standard bot gates (ladder ≥ 80 %, mixed ×120 decided / freeze / worst / home-sit / tier order,
  UserProxy, MvE) plus the Hard-beats-user ≥ 70 % target, AND the §6 human-likeness gates.

## 6. Human-likeness and honest perception (top priority, built in from the start)

Lesson from the duel (faefight-ops/rl/humanlike.md, local): gen 26 wins as a twitchy robot. Strafe switches 1.79/s in
combat vs the user's 0.30; 8.6 % of alive ticks at the hard turn cap vs 0.8 %; first shot 267 ms after a sighting vs
~500 ms; 10–20 m hit rate 0.85 vs ~0.31. And `duel.ts` gave it 360° vision (enemy position whenever there was line of
sight, regardless of facing). None of that may happen here. Built in from day one, for every learned component:

1. **FOV-limited perception.** The learner never reads the snapshot. Its observation is built only from what the code
   bots already get: `BotView` (src/sim/bots/view.ts) through the same view cone + line-of-sight test, peripheral and
   hearing cues (gunfire / building / footsteps within range, direction only, no exact position), the HUD's public
   status (`OtherStatus`: scoreboard, respawn timers, bounty, trapped) and the bot's MEMORY of last-seen positions with
   age. A rival out of view is "last seen at X, Y s ago", never a live position. Unit test: an enemy directly behind
   the agent with clear LOS must not change its observation.
2. **Reaction delay.** Observations reach the policy through a delay line, 200–250 ms at PRO / Hard, longer for lower
   tiers (aim.ts `reactSec` per tier is the scale: easy 0.95 s, medium 0.5 s, hard 0.24 s), with ±30 ms jitter. Applies
   to new sightings and to state changes the agent reacts to.
3. **Turn-rate and acceleration limits** on any learned aim: max yaw speed and max yaw acceleration per tier, chosen
   so the p99 turn rate stays ≤ the user's (~530°/s) and time at the cap ≤ 2 %; overshoot-and-settle comes from the
   acceleration limit, not a scripted wobble.
4. **Jitter penalty**: a cost per change of strafe direction and per sign change of yaw velocity, plus a minimum commit
   time for a movement direction (~250 ms), so strafing looks like a human's (~0.3 switches/s), not frame jiggle.
5. **Human-likeness metrics are EVAL GATES**, next to the win-rate gates. A checkpoint is rejected when any is outside
   the user band (rl/tools/humanlike.mts definitions; numbers re-measured on the 7 + 4 usable user matches):

   | metric | user | gate |
   |---|---|---|
   | strafe switches / s in combat | 0.30 | ≤ 0.6 |
   | alive ticks at > 600°/s | 0.8 % | ≤ 2 % |
   | turn rate p50 / p90 | 0 / ~60°/s | p90 ≤ 120°/s |
   | reaction to first shot (median, SMG/pistol) | ~500 ms | ≥ 350 ms |
   | hit rate 5–20 m, SMG/pistol | ~0.3 | ≤ 0.5 (tier-scaled; PRO may reach the top) |

   Plus the existing botGaze / botWeaponCommit / jitter tests whenever a learned skill drives a seat.

What this means for the hierarchy: in phases 2–3 the learner picks macros every 0.5–1 s and the code skills move and
aim, so the low-level feel is the code bots' (already FOV-gated with tiered reaction and turn caps). The gates still run
on every checkpoint, because a macro policy can make the hands twitchy too (flip-flopping goals → strafe flips). A
learned low-level skill (e.g. the duel policy) may only replace a code skill after it is retrained under 1–4 and passes
the table above. The gen 26 duel policy fails 4 of 5 and is not used as-is.

**User data is small.** Only 7 full + 4 partial user matches re-sim on today's code (older builds diverge at tick 30;
re-sim tools: faefight-ops/rl/tools/). So:
- per-tick (obs, action) at full fidelity: ~27 min of alive time. Enough to MEASURE human-likeness and to fit a small
  discriminator / style prior, not to train a policy;
- strategy-level labels (macro per 5 s window) work on all 24 replays from the recorded data alone
  (`scripts/replays/macros.ts`, `scripts/rl-game/userReplays.ts`): ~3.5 h, a KL prior on the macro policy, not a teacher;
- the bulk of learning signal comes from bot games (volume) and self-play; the user data shapes style and gates it;
- every new user match recorded on the current build adds full-fidelity data: worth asking the user to play a few
  on the research build once phase 2 starts.
GAIL-style discriminator: later option, local only (private data).

## 7. Compute plan

One runner (4 vCPU, 4 processes), measured:

| workload | per runner-day |
|---|---|
| bot-game dataset (the gen mix) | ~7 000 games, ~27 M player-rows, ~0.6 GB with replays |
| 8p sim | ~2.6 M sim-seconds = 78 M ticks; decisions at 0.5 s: 5 M for one learner seat, 42 M if all 8 seats learn |
| 1v1 sim | ~14 M sim-seconds; 28 M decisions per learner seat |

Hierarchical decisions are cheap (a small MLP); the env ticks between them are the cost, so phase 3 is env-bound.
The duel PPO used ~20 M steps to plateau; a macro policy at 0.5 s with judge shaping should need far fewer decisions
(a guess to be measured, not a promise), so 1v1 curricula fit in days on one runner and 8p in about a week.
Speed-ups if needed: far-bot LOD (bots far from any learner seat decide at a lower rate), skip replay recording during
RL (record 1 in 20), and fork-and-reuse match starts. Rules: one runner at a time (concurrency group rl-game-gen),
never scheduled, chains capped at 12 jobs. The Mac does no RL compute (shared machine).

## 8. Privacy

The user's replays (~/Downloads/*.faereplay) and everything derived from them (index, obs-action pairs, baselines)
live in /Users/ish/_Projects/faefight-ops/rl/user-replays/, never in the repo or a CI artifact. `userReplays.ts`
refuses an output directory inside the repo.
