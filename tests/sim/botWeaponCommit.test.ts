import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { debugBrain } from '../../src/sim/bots/introspect';
import { Match } from '../../src/sim/match';
import type { Difficulty, PlayerState } from '../../src/sim/types';

/**
 * Weapon commitment: bots used to flip between the rocket launcher and a gun every few ticks (a pier shot or a
 * torch target came and went), and since a switch cancels the reload, the rocket hardly ever got reloaded. Over
 * 4-bot free-for-alls where everyone carries a rocket and a rifle, this test looks for that *thrash*: indecision,
 * not fighting.
 *
 * THRASH = a quick reversal: A → B → A with B in hand under REVERSAL_SEC and not one shot fired with B (pulled out
 * and put away again for nothing). Rifle → rocket → rifle with the rocket fired is a decision and isn't counted.
 *
 * Why not switches per bot-minute any more: that rate grows with how much bots fight, so bot changes the user wants
 * (more decisive fights, less plinking) failed it while thrashing no more than main. Seeds 1–32, per bot-minute
 * (main 885c5fc0 vs branches; rate = switches / reversals):
 *   main 885c5fc0                 2.99 / 0.145 (gun-to-gun 0.006)
 *   rifle $350 79d55110           3.23 / 0.183 (0.013)   ← failed the old 3.13 cap
 *   hook $200 v5 bfe9a54f         3.19 / 0.164 (0.028)   ← failed the old rocket cap (2.09 vs 2.04)
 *   r41d37b v4 2606943a           3.04 / 0.085 (0)       ← failed the old reload-cancel cap (0.55 vs 0.48)
 *   gun-range v1 5eab495a (BUG)   4.41 / 1.04  (0.91)    ← the SMG/pistol flip at the 42.75 m edge: 321 flips
 * Over the seeds used here (1–16): main 0.149 ± 0.035 (s.e.), gun-to-gun 0.006; gun-range v1 1.21 / 1.06.
 * Caps: reversals ≤ 0.40 (main + 7 s.e.; v1 is 3× over), gun-to-gun reversals ≤ 0.15 (v1 is 7× over). Both fail
 * the synthetic thrash below at any speed. The old fight-volume caps stay as generous sanity bounds (the values
 * before they were tightened to main's spread): switches ≤ 4.5/bot-min, rocket switches ≤ 3, reloads done ≥ 50%
 * of starts, cancelled ≤ done. Before the original fix (seed 1): 8.9 switches/bot-min (6.8 rocket), 1 of 33
 * rocket reloads done, 31 cancelled: it fails all of these.
 */
const SEEDS = Array.from({ length: 16 }, (_, i) => i + 1);
const SECS = 180;
const REVERSAL_SEC = 3;
const REVERSALS_CAP = 0.4;
const GUN_REVERSALS_CAP = 0.15;

/** One bot life: weapon in hand at each change (fists included) and each shot fired, both with sim time (s). */
type Life = { held: [number, string][]; shots: [number, string][] };

/** Quick reversals in one life (see the header); `gun` = those with neither weapon the rocket. */
function reversals(life: Life, holdSec = REVERSAL_SEC) {
  // Guns in hand in order, fists dropped (a heal, a hook or an empty gun between two guns isn't a choice of gun).
  const g: [number, string][] = [];
  for (const h of life.held) if (h[1] !== 'fists' && g[g.length - 1]?.[1] !== h[1]) g.push(h);
  let all = 0, gun = 0;
  for (let k = 1; k + 1 < g.length; k++) {
    const [a, b, back] = [g[k - 1][1], g[k], g[k + 1][0]];
    if (g[k + 1][1] !== a || back - b[0] >= holdSec) continue;
    if (life.shots.some(([t, w]) => w === b[1] && t >= b[0] && t <= back)) continue;
    all++;
    if (a !== 'rocket' && b[1] !== 'rocket') gun++;
  }
  return { all, gun };
}

async function game(seed: number) {
  const diffs: Difficulty[] = ['pro', 'hard', 'pro', 'hard'];
  const bots = new Map<number, Bot>();
  const m = await Match.create({ players: diffs.map((d) => ({ name: '', isBot: true, difficulty: d })), seed },
    { makeBot: (id, d, rng) => { const b = new Bot(id, d, rng); bots.set(id, b); return b; } });
  const players = (m as unknown as { s: { players: Map<number, PlayerState> } }).s.players;
  for (const id of bots.keys()) m.debugGive(id, { weapons: { rocket: { mag: 1, spare: 8 }, rifle: { mag: 25, spare: 100 } } });
  const prev = new Map<number, { eq: string; rl: number; mag: number }>();
  const lives = new Map<number, Life>();
  const c = { switches: 0, rocketSwitches: 0, starts: 0, done: 0, cancelled: 0, botSec: 0, whys: 0, rev: 0, gunRev: 0 };
  const endLife = (id: number) => {
    const l = lives.get(id);
    if (l) { const r = reversals(l); c.rev += r.all; c.gunRev += r.gun; }
    lives.delete(id);
  };
  m.tick(new Map());
  for (let i = 0; i < SECS * 30; i++) {
    const snap = m.tick(new Map());
    if (snap.winner !== null) break;
    const t = i / 30;
    for (const e of snap.events) if (e.type === 'shot') lives.get(e.data.by as number)?.shots.push([t, e.data.weapon as string]);
    for (const [id, p] of players) {
      if (!p.alive) { prev.delete(id); endLife(id); continue; }
      c.botSec += 1 / 30;
      const cur = { eq: p.equipped, rl: p.reloadUntil, mag: p.inv.weapons.rocket?.mag ?? 0 };
      const was = prev.get(id);
      if (!lives.has(id)) lives.set(id, { held: [[t, cur.eq]], shots: [] });
      if (was && was.eq !== cur.eq) {
        lives.get(id)!.held.push([t, cur.eq]);
        // Gun-to-gun switches only: a hand going empty (fists) is a respawn, an empty gun, a hook or a heal in hand.
        if (was.eq !== 'fists' && cur.eq !== 'fists') {
          c.switches++;
          if (was.eq === 'rocket' || cur.eq === 'rocket') c.rocketSwitches++;
        }
        if (was.eq === 'rocket' && was.rl > 0) c.cancelled++;
      }
      if (was && was.eq === 'rocket' && cur.eq === 'rocket') {
        if (was.rl === 0 && cur.rl > 0) c.starts++;
        if (was.mag === 0 && cur.mag === 1) c.done++;
      }
      prev.set(id, cur);
      // The brain panel says which weapon the bot wants in hand and why.
      if (i % 30 === 0 && debugBrain(bots.get(id)!).weapon) c.whys++;
    }
  }
  for (const id of [...lives.keys()]) endLife(id);
  m.dispose();
  return c;
}

describe('bots commit to a weapon', () => {
  test(`no weapon thrash; rocket reloads complete (4-bot FFA, ${SECS} s, seeds 1–16 pooled)`, async () => {
    const t = { switches: 0, rocketSwitches: 0, starts: 0, done: 0, cancelled: 0, botSec: 0, whys: 0, rev: 0, gunRev: 0 };
    for (const seed of SEEDS) {
      const c = await game(seed);
      for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += c[k];
    }
    const perMin = (n: number) => n / (t.botSec / 60);
    console.log(`quick reversals ${perMin(t.rev).toFixed(3)}/bot-min (gun-to-gun ${perMin(t.gunRev).toFixed(3)}); ` +
      `switches ${perMin(t.switches).toFixed(2)}/bot-min (rocket ${perMin(t.rocketSwitches).toFixed(2)}), rocket reloads ${t.done}/${t.starts} done, ${t.cancelled} cancelled by a switch`);
    expect(perMin(t.rev)).toBeLessThanOrEqual(REVERSALS_CAP);
    expect(perMin(t.gunRev)).toBeLessThanOrEqual(GUN_REVERSALS_CAP);
    // Sanity bounds on volume (see the header): far above any bot that fights hard, far below the old thrash.
    expect(perMin(t.switches)).toBeLessThanOrEqual(4.5);
    expect(perMin(t.rocketSwitches)).toBeLessThanOrEqual(3);
    expect(t.done).toBeGreaterThanOrEqual(0.5 * t.starts);
    expect(t.cancelled).toBeLessThanOrEqual(t.done);
    expect(t.whys).toBeGreaterThan(0);
  }, 1_800_000);
});

describe('the thrash measure (synthetic lives)', () => {
  /** A 60 s life swapping `a` ↔ `b` every `every` s; `fire` = shoot with each weapon right after drawing it. */
  function swaps(a: string, b: string, every: number, fire: boolean): Life {
    const life: Life = { held: [], shots: [] };
    for (let t = 0, k = 0; t < 60; t += every, k++) {
      const w = k % 2 ? b : a;
      life.held.push([t, w]);
      if (fire) life.shots.push([t + Math.min(0.3, every / 2), w]);
    }
    return life;
  }
  test('flip-flopping is thrash, at any speed under REVERSAL_SEC', () => {
    // The old rocket bug: a flip every few ticks. Per minute of this life, far over the caps.
    expect(reversals(swaps('rifle', 'rocket', 0.2, false)).all).toBeGreaterThan(100 * REVERSALS_CAP);
    // gun-range v1: SMG ↔ pistol every second or two at the reach edge.
    for (const every of [0.5, 1, 2, 2.9]) {
      const r = reversals(swaps('smg', 'pistol', every, false));
      expect(r.gun, `every ${every} s`).toBeGreaterThan(10 * GUN_REVERSALS_CAP);
      expect(r.all).toBe(r.gun);
    }
    // A heal or a hook in hand between the two doesn't hide it.
    const life: Life = { held: [[0, 'rifle'], [1, 'rocket'], [1.5, 'fists'], [2, 'rocket'], [2.5, 'rifle'], [6, 'rocket'], [7, 'rifle']], shots: [] };
    expect(reversals(life).all).toBe(2);
  });
  test('fighting hard is not thrash: every swap fires, or holds the gun a while', () => {
    // Rocket out, fire, back to the rifle and fire: 30 switches a minute, none of them indecision.
    expect(reversals(swaps('rifle', 'rocket', 2, true))).toEqual({ all: 0, gun: 0 });
    // Deliberate swaps, each gun held REVERSAL_SEC or longer, nothing fired.
    expect(reversals(swaps('smg', 'pistol', REVERSAL_SEC, false))).toEqual({ all: 0, gun: 0 });
    // A → B → C is a change of mind once, not a reversal.
    expect(reversals({ held: [[0, 'rifle'], [1, 'rocket'], [1.5, 'smg']], shots: [] }).all).toBe(0);
  });
});
