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

## Offline evaluation and oracle-live results

See the results section filled in at the end of the P3 run (handover-cognition-p3.md in the scratchpad has the raw
ids).
