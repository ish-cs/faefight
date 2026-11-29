# Bot cognition P3: macro search (shadow)

Phase P3 of the bot-cognition spec (design branch `design/bot-cognition`, §3). This version runs SHADOW only: the search
picks a macro, the pick is logged and shown, and the bot does not follow it.

## What ships

- `src/sim/bots/search.ts`: the macro search.
  - It tries each candidate macro for real on a `Match.fork()`. The searching bot gets the macro as an outside intent
    (`setIntent`), and every other seat plays its own brain.
  - After a horizon of H ticks, `value(start, end, id)` scores the result. It is a hand-written h(s) over deltas:
    my elimination −10, my bunker sealed −3, me trapped −2, a rival out +2, a rival sealed +1.5, kill +1, death −1.5,
    hp +0.6/100, money +0.2/$500, seal-kit piece +0.15, gun +0.4.
  - The root is a PUCT bandit over the legal macros. The prior comes from the rule commander (0.4 extra mass on its
    macro), and each iteration is one rollout. Unvisited macros go first. A revisit draws a new determinization, which
    reseeds every rng in the fork.
  - Budgets are counts (iterations × horizon ticks), never wall-clock. That keeps headless runs deterministic per seed.
  - `MacroSearch.step(n)` slices a search; `searchNow` runs one whole; `rollout()` is a single rollout, used for the
    ground truth.
- Legal mask (`candidates`):
  - SEAL_NOW needs a dead rival with an unsealed bunker, plus a kit piece.
  - HUNT needs a sealed or trapped rival.
  - ROTATE needs a storm.
  - REGEAR needs a missing gun or kit.
  - BANK needs ≥ $150 carried.
  - DISENGAGE needs hp+shield < 150.
  - THIRD_PARTY needs ≥ 2 live rivals.
  - PUSH and FLANK need a gun.
  - HOLD is always legal, and the rule's macro is always a candidate.
- Worker (`src/client/searchShadow.ts`, hooked in `src/client/worker.ts`):
  - It searches only for bots whose brain panel is open, one search at a time, sliced at ≤ 4 ms of wall time per live
    tick, with a 4 s horizon.
  - Each result goes to the console (`[search] …`) and to `BrainDigest.search`. The brain panel shows
    `Search: PUSH → @3 (…) · vs plan REGEAR · 2 s ago, 1700 ms (shadow)` under the Plan line.
  - Wall-clock is allowed here because nothing reaches the sim.
- `scripts/ci/measure.ts` adds a `search` block to the params file:
  `{ mode: 'shadow'|'live', everySec, tiers, horizonSec, iters?, commitSec? }`.
  - It searches each seat of those tiers every everySec, staggered by seat. The UserProxy seat is never searched.
  - `live` hands the pick to `Match.setIntent`, the replay-op path.
  - Per game it records `search: {decisions, agree, picks, rules, forkTicks, wallSec}`. Search time is kept out of
    msPerTick.
  - A search-only params file (`params: {}`) plays on the defaults, exactly like no file.
- `scripts/ci/searchEval.ts` is the offline evaluation (below). `tests/sim/botSearch.test.ts` holds the tests.
- `bot-measure.yml`: the shard timeout goes from 40 to 150 min, because search runs take several times longer.
- No bot.ts change. No replay-format or NET change: the replay op `{k:'intent'}` already exists, and BrainDigest only
  travels from the worker to the page.

## Costs (measured on this Mac under load ≈ 15, node 22, PRO bots, scratch scripts bench.mts / workerBench.mts)

| Players | live tick | `fork()` | tick on a fork | one search (H = 4 s, legal macros once) |
|---|---|---|---|---|
| 2 | 0.45 ms | 1.8 ms | 0.72 ms | 4–5 rollouts, 600 fork ticks, ≈ 0.3 s CPU |
| 8 | 2.2 ms | 4.1 ms | 2.2 ms | 7 rollouts, 1050 fork ticks, ≈ 2.0 s CPU |

Fork ticks dominate the cost, and forks are cheap. One 8-player search costs about as much CPU as 15 s of the match
itself. The worker therefore runs it sliced. With 8 players and 1 watched bot over 60 s (1800 live ticks):

- tick + search per step: median 7.2 ms, p99 16.6 ms, max 23 ms;
- 0 steps over the 33 ms of a 30 Hz tick;
- one search finishes every ≈ 10 s.

That fits a host at 30 Hz with headroom. It does NOT fit a live search for every bot every few seconds: 7 bots × 2 s
CPU per decision is ≈ 2.3 s of CPU per 6 s of game. So a live version needs either an abstract model (spec §3.2) or a
planner worker (spec P7).

## Shadow identity (CI, search running in measure, `cognition-search/shadow.json`, vs main 2fab1da, no params)

- all ×20 (ladder plus FFAs): 140/140 games identical in the shard JSON (every field except msPerTick, wallSec and search), and 0 summary lines differ. The search ran 7,754 times; 82% of its picks matched the rule commander's macro.
- ffa8-mixed ×120: 120/120 identical, 0 summary lines differ. The search ran 11,053 times; 81% matched the rule commander.
- On CI runners a search costs 4.7–6.0 s of wall time per decision with 8 players (4 measure workers per runner).

## Offline evaluation (`scripts/ci/searchEval.ts`)

- **Positions:** seeded duels (PRO vs Hard) and ffa8-mixed. At each position, the first one or two live Hard/PRO bots are evaluated.
- **Ground truth:** every legal macro is rolled out for 20 s with 3 determinizations, scored with the same h(s). "Brain alone" (no intent, what main plays) is rolled out the same way.
- **eval2:** 125 positions, search horizon 4 s.
  - Best pick: search 73%, rule 71%, brain alone 66%.
  - Mean regret: 0.250, 0.278, 0.327.
  - Search vs rule: better 7, worse 7, tie 111. Most positions are flat for 4 s.
- **eval3:** 101 positions, horizons 4/8/12 s.

| chooser | all: best / regret | duel | mixed |
|---|---|---|---|
| rule commander | 74% / .200 | 82% / .081 | 48% / .549 |
| brain alone | 66% / .259 | 75% / .133 | 39% / .631 |
| search 4 s | 71% / .233 | 79% / .133 | 48% / .527 |
| search 8 s | 76% / .189 | 84% / .078 | 52% / .519 |
| search 12 s | 78% / .177 | 84% / .128 | 61% / .323 |

A 4 s search is no better than the rules: most macros change nothing in 4 s, ties go to the prior, which is the rule. A 12 s search is clearly better in FFAs and about even in duels. Following the rule commander beats the brain alone in this ground truth.

## Oracle live (search drives Hard/PRO through Match.setIntent; bridge bias 0 under push/sealNow/hunt/flank)

| run | PvH ×60 | HvM ×60 | Hard vs UserProxy ×100 | PRO vs UserProxy ×100 |
|---|---|---|---|---|
| main 2fab1da | 90% | 95% | 75% | 97% |
| search 4 s, every 6 s | 92% | 93% | 69% | 95% |
| search 12 s, every 8 s | 90% | 98% | 78% | 98% |

ffa8-mixed (seeds 1–60; placement is the mean place by tier, 1 = won):

| run | decisive | games with a ≥45 s freeze | PRO | Hard | Medium | Easy |
|---|---|---|---|---|---|---|
| main | 29 | 17 | 2.92 | 4.74 | 5.28 | 5.06 |
| rule commander live (Hard/PRO) | 31 | 16 | 2.61 | 4.55 | 5.11 | 5.73 |
| search 12 s live, every 12 s | 31 | 16 | **2.05** | **4.12** | 6.04 | 5.79 |

search 4 s, every 6 s, ffa8-mixed (114 of 120 games; 1 shard had not finished), against main on the same 114 seeds:

| run | decisive | freeze games | PRO | Hard | Medium | Easy |
|---|---|---|---|---|---|---|
| main | 60 | 28 | 2.94 | 4.55 | 5.31 | 5.20 |
| search 4 s live | 48 | 33 | 2.11 | 4.45 | 5.90 | 5.54 |

**Verdict:**
- The 12 s search is worth a live trial for Hard/PRO. In the FFA, PRO goes from 2.92 to 2.05 and Hard from 4.74 to 4.12, with decisive and freeze games no worse. The ladder and UserProxy numbers come out equal or better (both within noise).
- The 4 s search is not worth turning on. It makes PRO stronger, but decisive games drop by 12 and freeze games rise.
- **Cost blocker:** a 12 s search costs ≈ 6 s of CPU per decision with 8 players. A live version on the host needs a planner worker or an abstract model, not the sim worker.

Over ×120, rule live had decisive 57 vs 62 and freeze games 35 vs 30 against main.
