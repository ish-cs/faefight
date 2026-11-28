import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import type { Difficulty } from '../../src/sim/types';
import { v3 } from '../../src/sim/vec';

type Snap = ReturnType<Match['tick']>;
/** Longest stretch (s) bot 1 stayed within 1 m of one spot (the bot-measure frozen metric, sampled every 15 ticks). */
function frozenMax(m: Match, sec: number, each?: (s: Snap) => void): number {
  let anchor: { x: number; z: number; t: number } | null = null, worst = 0;
  for (let i = 0; i < sec * 30; i++) {
    const s = m.tick(new Map());
    each?.(s);
    if (i % 15) continue;
    const p = s.players.find((x) => x.id === 1)!;
    if (!anchor || Math.hypot(p.pos.x - anchor.x, p.pos.z - anchor.z) > 1) anchor = { x: p.pos.x, z: p.pos.z, t: s.time };
    worst = Math.max(worst, s.time - anchor.t);
  }
  return worst;
}

async function duel(difficulty: Difficulty, seed: number) {
  const m = await Match.create({ players: [{ name: 'a', isBot: true, difficulty }, { name: 'b', isBot: false }], map: 'harbor', seed });
  m.tick(new Map());
  return m;
}

// bot-measure ffa8-mixed x120 on b9927337: ~20 of 34 frozen games were an Easy bot standing 45-90 s at its shop,
// buying "17× scaffold" one deck per 3 s (seed 4 p8: $340 -> 17 decks from 2:05 to 2:54). A stack of the same piece
// goes at drive.stackBuySec per extra unit.
describe('shop: a stack of decks', () => {
  test('an Easy bot buys a bridge worth of decks without standing at the counter for most of a minute', async () => {
    const m = await duel('easy', 4);
    const home = m.def.islands[0];
    m.debugTeleport(1, v3(home.shop.x, home.groundY + 0.1, home.shop.z));
    m.debugGive(1, { cash: 340 });
    let decks = 0, bought = -1;
    const still = frozenMax(m, 40, (s) => {
      const n = s.players.find((x) => x.id === 1)!.inv.pieces.scaffold ?? 0;
      if (n > decks) { decks = n; bought = s.time; }
    });
    if (process.env.SS_TRACE) console.log('decks', decks, 'last bought', bought.toFixed(1), 'frozen', still.toFixed(1));
    m.dispose();
    // b9927337: 9 decks, the last at 28 s (a deck per 3 s), frozen 35 s.
    expect(decks).toBeGreaterThanOrEqual(9);
    expect(bought).toBeLessThan(21);
    expect(still).toBeLessThan(25);
  }, 120_000);
});

// Same runs: Hard/PRO bots at the start stood 45-48 s at their generator ("nothing better to do: waiting at my
// generator", seeds 30/84/92/94/119) saving for a rifle. The generator fills whether I stand there or not: after
// drive.idleWatchSec a saving bot walks a lookout on its island (toward the lanes) and comes back.
describe('generator: saving up', () => {
  test('a Hard bot saving up at the start does not stand at its generator for 45 s', async () => {
    const m = await duel('hard', 92);
    const far = m.def.islands[1];
    m.debugTeleport(2, v3(far.center.x, far.groundY + 0.1, far.center.z));
    let watched = false;
    const br = m.botBrain(1) as unknown as { currentGoal: string; lookout: unknown; style: object };
    // The rifle-first shopper (seed 92's Hard: longGun, upgradeFirst) saves from $50 to $300 with nothing to buy meanwhile.
    br.style = { ...br.style, upgradeFirst: true, longGun: true };
    const still = frozenMax(m, 70, () => { if (br.currentGoal === 'collect' && br.lookout) watched = true; });
    if (process.env.SS_TRACE) console.log('frozen', still.toFixed(1), 'watched', watched);
    m.dispose();
    expect(still).toBeLessThan(30);
    expect(watched).toBe(true);
  }, 120_000);
});
