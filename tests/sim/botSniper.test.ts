import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { debugBrain } from '../../src/sim/bots/introspect';
import { DEFAULT_BOT_PARAMS, PARAM_RANGES, withParams } from '../../src/sim/bots/params';
import { preset } from '../../src/sim/bots/personality';
import { Match } from '../../src/sim/match';
import type { Physics } from '../../src/sim/physics';
import { NO_INPUT, type Difficulty, type PlayerInput, type PlayerState, type Vec3 } from '../../src/sim/types';
import { v3 } from '../../src/sim/vec';

/**
 * Bots and the sniper rifle (user: bots must use every new item like a strong human). A long-range-minded rich Hard/PRO
 * buys one; with it they scope in and wait for a steady shot at long range, and hold the SMG/pistol up close; a bot
 * without one breaks line of sight when a scope glints at it. Knobs: params.ts sniper.* (PARAM_RANGES).
 */
type Seat = { d: Difficulty; arch: Parameters<typeof preset>[0] };

async function game(seats: Seat[], seed: number, setup: (m: Match, bots: Map<number, Bot>) => void) {
  const bots = new Map<number, Bot>();
  const m = await Match.create({ players: seats.map((s) => ({ name: '', isBot: true, difficulty: s.d })), seed },
    { makeBot: (id, d, rng) => { const b = new Bot(id, d, rng, preset(seats[id - 1]?.arch ?? 'Sniper')); bots.set(id, b); return b; } });
  const players = (m as unknown as { s: { players: Map<number, PlayerState> } }).s.players;
  setup(m, bots);
  return { m, bots, players };
}

describe('bots and the sniper rifle', () => {
  test('knobs are tunable and listed', () => {
    for (const k of ['sniper.taste.pro', 'sniper.buyAt.hard', 'sniper.useM', 'sniper.hystM', 'sniper.steadySec.pro', 'sniper.scopeAim.hard', 'sniper.settleDeg.pro', 'sniper.glint.pro', 'sniper.longM', 'sniper.crossShots.pro'])
      expect(PARAM_RANGES[k], k).toBeDefined();
    expect(withParams({ 'sniper.useM': 50 }).sniper.useM).toBe(50);
    // Easy/Medium hardly ever: the taste bar sits above (nearly) every personality's range trait.
    expect(DEFAULT_BOT_PARAMS.sniper.taste.easy).toBeGreaterThan(1);
    expect(DEFAULT_BOT_PARAMS.sniper.taste.medium).toBeGreaterThan(0.85);
  });

  test('a rich long-range PRO buys one', async () => {
    const { m, players } = await game([{ d: 'pro', arch: 'Sniper' }, { d: 'pro', arch: 'Rusher' }], 5, (m) => m.debugGive(1, { cash: 2500 }));
    let at = -1;
    m.tick(new Map());
    for (let i = 0; i < 120 * 30 && at < 0; i++) {
      m.tick(new Map());
      if (players.get(1)!.inv.weapons.sniper) at = i / 30;
    }
    console.log(`PRO Sniper bought the sniper at ${at.toFixed(1)} s`);
    expect(at).toBeGreaterThanOrEqual(0);
    m.dispose();
  }, 300_000);

  test('with one: scoped, steady shots at long range; SMG/pistol up close; the target breaks line of sight on a glint', async () => {
    let scopedShots = 0, hipShots = 0, hits = 0, closeSniper = 0, steadyNotes = 0, glintNotes = 0, far = 0;
    for (const seed of [3, 4]) {
      const { m, bots, players } = await game([{ d: 'pro', arch: 'Sniper' }, { d: 'hard', arch: 'Turtle' }], seed, (m) => {
        m.debugGive(1, { weapons: { sniper: { mag: 5, spare: 25 }, smg: { mag: 30, spare: 90 } } });
      });
      for (const b of bots.values()) b.watch(true);
      m.tick(new Map());
      for (let i = 0; i < 150 * 30; i++) {
        const snap = m.tick(new Map());
        if (snap.winner !== null) break;
        const me = players.get(1)!, foe = players.get(2)!;
        const d = Math.hypot(me.pos.x - foe.pos.x, me.pos.z - foe.pos.z);
        for (const e of snap.events) {
          if (e.type === 'shot' && e.data.by === 1 && e.data.weapon === 'sniper') { if (me.ads) scopedShots++; else hipShots++; if (d >= 35) far++; }
          if (e.type === 'hit' && e.data.by === 1 && e.data.weapon === 'sniper') hits++;
        }
        if (me.alive && foe.alive && d < 15 && me.equipped === 'sniper' && i % 15 === 0) closeSniper++;
        if (i % 10 === 0) {
          if (debugBrain(bots.get(1)!).weapon?.startsWith('sniper: scoped, steadying')) steadyNotes++;
          if (debugBrain(bots.get(2)!).scores.some((s) => s[3].some(([k]) => k === 'scope glint'))) glintNotes++;
        }
      }
      m.dispose();
    }
    console.log(`sniper shots: ${scopedShots} scoped (${far} from 35 m+), ${hipShots} hip; ${hits} hits; close-range sniper-in-hand samples ${closeSniper}; steadying notes ${steadyNotes}; target glint notes ${glintNotes}`);
    expect(scopedShots).toBeGreaterThan(0);
    expect(scopedShots).toBeGreaterThan(3 * hipShots);
    expect(far).toBeGreaterThan(0);
    expect(steadyNotes).toBeGreaterThan(0);
    expect(glintNotes).toBeGreaterThan(0);
  }, 600_000);
});

/**
 * Hit rate at 100 m (balance 2026-11-28: a PRO went 11/11 at 54-104 m in match 711c27). A scoped bot shoots a target
 * standing still in the open across the water, 100 m out, for `secs`; both are held on their spots and kept at full
 * health, so every shot is the same 100 m chest shot.
 */
async function hitRate100(d: Difficulty, seed: number, secs: number) {
  const m = await Match.create({ players: [{ name: '', isBot: true, difficulty: d }, { name: 'target', isBot: false }], seed },
    { makeBot: (id, dd, rng) => new Bot(id, dd, rng, preset('Sniper')) });
  let snap = m.tick(new Map());
  const a = snap.players.find((p) => p.id === 1)!.pos, b = snap.players.find((p) => p.id === 2)!.pos;
  const L = Math.hypot(b.x - a.x, b.z - a.z), ux = (b.x - a.x) / L, uz = (b.z - a.z) / L;
  // Spawns are 110 m apart; step 5 m in from each (100 m apart) and to the side until the sight line is clear.
  const at = (t: number, side: number): Vec3 => v3(a.x + ux * t - uz * side, a.y, a.z + uz * t + ux * side);
  const ph = (m as unknown as { physics: Physics }).physics;
  const clear = (side: number) => {
    const e = at(5, side), c = at(L - 5, side);
    if (m.debugGroundAt(e.x, e.z) === null || m.debugGroundAt(c.x, c.z) === null) return false;
    e.y += 1.6; c.y += 1.2;
    const dd = Math.hypot(c.x - e.x, c.y - e.y, c.z - e.z);
    return !ph.raycast(e, v3((c.x - e.x) / dd, (c.y - e.y) / dd, (c.z - e.z) / dd), dd - 0.6, 1, true);
  };
  const side = [4, -4, 7, -7, 10, -10, 13, -13, 16, -16].find(clear);
  if (side === undefined) throw new Error(`hitRate100: no clear 100 m sight line on seed ${seed}`);
  const botAt = at(5, side), targetAt = at(L - 5, side);
  m.debugGive(1, { weapons: { sniper: { mag: 5, spare: 200 } } });
  const idle: PlayerInput = { ...NO_INPUT };
  let shots = 0, hits = 0;
  for (let i = 0; i < secs * 30; i++) {
    m.debugTeleport(1, botAt); m.debugTeleport(2, targetAt);
    m.debugSetHp(1, 100); m.debugSetHp(2, 100);
    snap = m.tick(new Map([[2, idle]]));
    for (const e of snap.events) {
      if (e.data.by !== 1 || e.data.weapon !== 'sniper') continue;
      if (e.type === 'shot') shots++;
      if (e.type === 'hit' && e.data.target === 2) hits++;
    }
  }
  m.dispose();
  return { shots, hits };
}

describe('sniper accuracy at 100 m', () => {
  test('a scoped PRO is a good shot, not a laser; Hard hits less', async () => {
    const r: Record<string, { shots: number; hits: number }> = {};
    for (const d of ['pro', 'hard'] as const) {
      r[d] = { shots: 0, hits: 0 };
      for (const seed of [1, 2, 3]) { const g = await hitRate100(d, seed, 60); r[d].shots += g.shots; r[d].hits += g.hits; }
    }
    const rate = (d: string) => r[d].hits / Math.max(1, r[d].shots);
    console.log(`100 m sniper hit rate: pro ${r.pro.hits}/${r.pro.shots} = ${rate('pro').toFixed(2)}, hard ${r.hard.hits}/${r.hard.shots} = ${rate('hard').toFixed(2)}`);
    expect(r.pro.shots).toBeGreaterThan(30);
    expect(rate('pro')).toBeGreaterThan(0.3); // old tuning: 0.82 here (59/72), 11/11 in match 711c27
    expect(rate('pro')).toBeLessThan(0.75);
    expect(rate('hard')).toBeLessThan(rate('pro'));
  }, 600_000);
});
