import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { nextPurchase, type Needs } from '../../src/sim/bots/plans';
import { DEFAULT_BOT_PARAMS, PARAM_RANGES } from '../../src/sim/bots/params';
import { preset } from '../../src/sim/bots/personality';
import { TURRET, WEAPONS } from '../../src/sim/constants';
import { Match } from '../../src/sim/match';
import { newPlayer } from '../../src/sim/player';
import { turretMuzzle, validateTurret } from '../../src/sim/turrets';
import type { Physics } from '../../src/sim/physics';
import { NO_INPUT, type Difficulty, type PlayerInput, type Snapshot, type Vec3 } from '../../src/sim/types';
import { add, dist, dist2D, forward, norm, scale, sub, v3 } from '../../src/sim/vec';

const TIERS: Difficulty[] = ['easy', 'medium', 'hard', 'pro'];
const physicsOf = (m: Match) => (m as unknown as { physics: Physics }).physics;
type Raw = { invulnUntil: number; spawnProtected?: boolean };
const raw = (m: Match, id: number) => (m as unknown as { s: { players: Map<number, Raw> } }).s.players.get(id)!;

/** Bot seat 1 (a Turtle: home defence comes naturally; `rolled`: its own personality) vs idle humans in the other seats. */
async function game(difficulty: Difficulty, seed = 5, humans = 1, rolled = false) {
  let bot: Bot | null = null;
  const players = [{ name: '', isBot: true, difficulty }, ...Array.from({ length: humans }, (_, i) => ({ name: `h${i + 2}`, isBot: false }))];
  const m = await Match.create({ players, seed, map: 'harbor' },
    { makeBot: (id, d, rng) => (bot = new Bot(id, d, rng, rolled ? undefined : preset('Turtle'))) });
  return { m, bot: () => bot! };
}

/** A spot on island `isl` that takes a turret, about `r` m from its centre toward angle `a`. */
function spotOn(m: Match, isl: number, a: number, r: number): Vec3 {
  const I = m.map[isl], ph = physicsOf(m);
  for (let dr = 0; dr < 6; dr += 0.5) for (const s of [1, -1]) {
    const x = I.center.x + Math.cos(a) * (r + s * dr), z = I.center.z + Math.sin(a) * (r + s * dr);
    const y = ph.isGroundAt(x, z);
    if (y === null) continue;
    if (validateTurret(ph, { pos: v3(x, y, z), rotY: 0 }, v3(x, y, z), I, []).ok) return v3(x, y, z);
  }
  throw new Error('no turret spot');
}

describe('bots and sentry turrets', { timeout: 120_000 }, () => {
  test('every tier may buy them (judgement differs, not access); knobs are in the trainer search box', () => {
    const T = DEFAULT_BOT_PARAMS.turret;
    for (const d of TIERS) {
      expect(T.carry[d], d).toBeGreaterThanOrEqual(1);
      expect(T.odds[d], d).toBeGreaterThan(0);
    }
    expect(T.odds.easy).toBeLessThan(T.odds.medium);
    expect(T.odds.medium).toBeLessThan(T.odds.pro);
    expect(T.carry.pro).toBeLessThanOrEqual(2); // home defence, not spam
    expect(T.place.easy).toBeLessThan(T.place.hard);
    for (const k of ['turret.carry.pro', 'turret.rich.easy', 'turret.odds.easy', 'turret.setScore', 'turret.engageM.hard', 'turret.routeRisk']) expect(PARAM_RANGES[k], k).toBeDefined();
  });

  test('shopping: a turret once the essentials are covered, never saved up for, with ammo money left', () => {
    const p = newPlayer(1, 'b', true, 0, v3(), 0);
    p.inv.weapons.rifle = { mag: 25, spare: 75 };
    p.hotbar[0] = 'rifle';
    const needs: Needs = { scaffolds: 0, kit: 0, charge: false, turrets: 1 };
    p.inv.cash = TURRET.price + 100;
    expect(nextPurchase(p, needs, 'easy')).toBe('turret');
    p.inv.cash = TURRET.price + 50;
    expect(nextPurchase(p, needs, 'pro')).toBeNull();
    // The seal kit comes first, unless the cash covers the kit in metal too.
    p.inv.cash = TURRET.price + 150;
    expect(nextPurchase(p, { ...needs, kit: 2 }, 'pro')).not.toBe('turret');
    p.inv.cash = 2000;
    expect(nextPurchase(p, { ...needs, kit: 2 }, 'pro')).toBe('turret');
  });

  test('every tier sets a carried turret at home; Hard and PRO set it with a clear line on the front door approach', async () => {
    for (const d of TIERS) {
      const { m, bot } = await game(d);
      const isl = m.map[0];
      m.debugGive(1, { weapons: { rifle: { mag: WEAPONS.rifle.mag, spare: 60 } }, turrets: 1, cash: 0 });
      const front = isl.bunker.doorways[0];
      const out = add(front.center, scale(forward(front.yaw), 4));
      m.debugTeleport(1, v3(out.x, isl.groundY + 0.05, out.z));
      bot().watch(true);
      let snap: Snapshot = m.tick(new Map());
      let why = '';
      for (let i = 0; i < 60 * 30 && !(snap.turrets ?? []).some((t) => t.owner === 1); i++) {
        snap = m.tick(new Map());
        if (!why && bot().currentGoal === 'trap') why = bot().debugBrain().why;
        if (!why && (bot() as unknown as { moveSrc: string }).moveSrc === 'turretSet') why = 'sentry turret on the way';
      }
      const mine = (snap.turrets ?? []).filter((t) => t.owner === 1);
      expect(mine.length, d).toBe(1);
      expect(dist2D(mine[0].pos, isl.center), d).toBeLessThan(isl.radius);
      expect(why, d).toMatch(/sentry turret/i);
      if (d === 'hard' || d === 'pro') {
        const aim = add(front.center, scale(forward(front.yaw), 6));
        const to = v3(aim.x, isl.groundY + 1.1, aim.z), mz = turretMuzzle(mine[0]);
        expect(dist(mz, to), d).toBeLessThan(TURRET.range);
        expect(physicsOf(m).raycastStatic(mz, norm(sub(to, mz)), dist(mz, to)), d).toBeNull();
      }
    }
  });

  test('rich bots buy and set turrets at least sometimes; Easy rarely, PRO the most, and never more than carry standing', async () => {
    const placed: Record<string, number> = {};
    for (const d of TIERS) {
      placed[d] = 0;
      for (const seed of [1, 2, 3, 4, 5, 6]) {
        const { m } = await game(d, seed, 2, true);
        // Kitted out (gun, decks, seal kit, heals) and rich: what's left to want is extras like a turret.
        m.debugGive(1, { weapons: { rifle: { mag: WEAPONS.rifle.mag, spare: 100 } }, pieces: { metal: 3, scaffold: 4 }, medkits: 2, cash: 2500 });
        let snap: Snapshot = m.tick(new Map());
        let most = 0;
        for (let i = 0; i < 4 * 60 * 30; i++) {
          // Staying rich: income keeps coming in (a bot banks it, and spends some of the bank).
          if (i % (45 * 30) === 0 && i > 0) m.debugGive(1, { cash: 600 });
          snap = m.tick(new Map());
          for (const e of snap.events) if (e.type === 'turret' && e.data.what === 'placed' && e.data.by === 1) placed[d]++;
          most = Math.max(most, (snap.turrets ?? []).filter((t) => t.owner === 1).length);
        }
        // (PRO renews one that's nearly decayed: one more may stand for a moment.)
        expect(most, `${d} seed ${seed}`).toBeLessThanOrEqual(DEFAULT_BOT_PARAMS.turret.carry[d] + (DEFAULT_BOT_PARAMS.turret.renewHp[d] > 0 ? 1 : 0));
      }
    }
    console.log('turrets placed in 6 x 4 min, rich:', JSON.stringify(placed));
    for (const d of TIERS) expect(placed[d], d).toBeGreaterThan(0);
    expect(placed.pro).toBeGreaterThan(placed.easy);
  }, 300_000);

  test('Medium, Hard and PRO shoot out an enemy turret that has them in range (no freeze in front of it); Hard routes around it', async () => {
    for (const d of ['medium', 'hard', 'pro'] as Difficulty[]) {
      // Seat 2's turret on its island; seats 2 and 3 then wait inside seat 3's bunker (out of the bot's sight).
      const { m, bot } = await game(d, 3, 2);
      const isl2 = m.map[1];
      const spot = spotOn(m, 1, 0, 6);
      m.debugGive(2, { turrets: 1 });
      m.debugTeleport(2, v3(spot.x - 1.5, spot.y, spot.z));
      m.tick(new Map<number, PlayerInput>([[2, { ...NO_INPUT, turret: { pos: spot, rotY: 0 } }]]));
      expect(m.debugTurrets().length, d).toBe(1);
      const b3 = m.map[2].bunker.center;
      m.debugTeleport(2, v3(b3.x + 0.5, m.map[2].groundY + 0.05, b3.z));
      m.debugTeleport(3, v3(b3.x - 0.5, m.map[2].groundY + 0.05, b3.z));
      // The bot stands on that island ~18 m from it, rifle in hand.
      m.debugGive(1, { weapons: { rifle: { mag: WEAPONS.rifle.mag, spare: 150 } }, cash: 0 });
      const ph = physicsOf(m);
      let start: Vec3 | null = null;
      for (let a = 0; a < 6.3 && !start; a += 0.3) {
        const x = spot.x + Math.cos(a) * 18, z = spot.z + Math.sin(a) * 18;
        const y = ph.isGroundAt(x, z);
        if (y === null || dist2D(v3(x, 0, z), isl2.center) > isl2.radius - 2) continue;
        const from = v3(x, y + 1.2, z), mz = turretMuzzle(m.debugTurrets()[0]);
        if (!ph.raycastStatic(from, norm(sub(mz, from)), dist(from, mz))) start = v3(x, y + 0.05, z);
      }
      expect(start, d).not.toBeNull();
      m.debugTeleport(1, start!);
      raw(m, 1).invulnUntil = 0; raw(m, 1).spawnProtected = false;
      let snap: Snapshot = m.tick(new Map());
      let brokeBy: number | null | undefined, sawRisk = false, still = 0, longest = 0, last = snap.players[0].pos;
      for (let i = 0; i < 40 * 30 && brokeBy === undefined; i++) {
        snap = m.tick(new Map());
        for (const e of snap.events) if (e.type === 'turret' && e.data.what === 'broken') brokeBy = e.data.by as number | null;
        if ((bot() as unknown as { nav: { risk: Vec3[] } }).nav.risk.length) sawRisk = true;
        const p = snap.players[0];
        if (p.alive && dist2D(p.pos, last) < 0.02) still++; else still = 0;
        longest = Math.max(longest, still);
        last = p.pos;
      }
      expect(brokeBy, d).toBe(1);
      expect(longest / 30, d).toBeLessThan(20);
      expect(sawRisk, d).toBe(d !== 'medium');
    }
  }, 300_000);
  test('counter judgement: which open doors an enemy turret covers (a sealer plugs those last), and spots out of its line to walk up by', async () => {
    const { m, bot } = await game('pro', 3, 2);
    m.tick(new Map());
    const I = m.map[1], ph = physicsOf(m), front = I.bunker.doorways[0];
    // Seat 2's turret ~7 m out of its front door.
    let spot: Vec3 | null = null;
    for (let r = 6; r < 10 && !spot; r += 0.5) {
      const p = add(front.center, scale(forward(front.yaw), r)), y = ph.isGroundAt(p.x, p.z);
      if (y !== null && validateTurret(ph, { pos: v3(p.x, y, p.z), rotY: 0 }, v3(p.x, y, p.z), I, []).ok) spot = v3(p.x, y, p.z);
    }
    expect(spot).not.toBeNull();
    m.debugGive(2, { turrets: 1 });
    m.debugTeleport(2, v3(spot!.x - 1.5, spot!.y, spot!.z));
    m.tick(new Map<number, PlayerInput>([[2, { ...NO_INPUT, turret: { pos: spot!, rotY: 0 } }]]));
    const t = m.debugTurrets()[0];
    expect(t).toBeDefined();
    type Priv = {
      turretCovers(c: unknown, t: unknown, isl: unknown): unknown[];
      hiddenSpots(c: unknown, t: unknown): Vec3[];
      turretSees(c: unknown, spot: Vec3, to: Vec3, isl: unknown, pad: number): boolean;
    };
    const b = bot() as unknown as Priv;
    const c = { view: { map: m.map, groundAt: (x: number, z: number) => ph.isGroundAt(x, z) }, openDoors: I.bunker.doorways, home: m.map[0] };
    const covers = b.turretCovers(c, t, I);
    expect(covers).toContain(front);
    // One behind the bunker has no line on the front door (its walls are in the way).
    const back = add(I.bunker.center, scale(forward(front.yaw), -7));
    const behind = { ...t, id: 999, pos: v3(back.x, ph.isGroundAt(back.x, back.z) ?? I.groundY, back.z) };
    expect(b.turretCovers(c, behind, I)).not.toContain(front);
    // Not this island's turret: covers nothing there.
    expect(b.turretCovers(c, t, m.map[2])).toEqual([]);
    const hide = b.hiddenSpots(c, t);
    expect(hide.length).toBeGreaterThan(0);
    for (const h of hide) {
      expect(dist2D(h, t.pos)).toBeLessThanOrEqual(13.5);
      expect(b.turretSees(c, t.pos, v3(h.x, h.y + 1.2, h.z), I, 0)).toBe(false);
    }
  });

  // ffa8-mixed seeds 1-400: bots owning turrets left the last two sitting on them past sudden death (decided 172 vs main
  // 182). With endLeft or fewer left of more, a new turret is turtling: PRO never buys or sets one then (Easy, poor
  // judgement, still may), and every tier above Easy goes harder at enemy ones.
  test('endgame judgement: no new turret for PRO with few left; counters push harder', async () => {
    const T = DEFAULT_BOT_PARAMS.turret;
    expect(T.endBuy.pro).toBe(0);
    expect(T.endBuy.easy).toBeGreaterThan(T.endBuy.hard);
    for (const d of ['medium', 'hard', 'pro'] as const) expect(T.endPush[d], d).toBeGreaterThan(0);
    const run = async (d: Difficulty, eliminate: number) => {
      const { m } = await game(d, 5, 7);
      for (let id = 2; id < 2 + eliminate; id++) m.debugEliminate(id);
      m.debugGive(1, { weapons: { rifle: { mag: WEAPONS.rifle.mag, spare: 100 } }, pieces: { metal: 3, scaffold: 4 }, medkits: 2, turrets: 1, cash: 2500 });
      let placed = 0;
      for (let i = 0; i < 60 * 30; i++) for (const e of m.tick(new Map()).events) if (e.type === 'turret' && e.data.what === 'placed' && e.data.by === 1) placed++;
      m.dispose();
      return placed;
    };
    // 8 players, all in: a carried turret goes down. 3 left of 8: PRO keeps pressing instead.
    expect(await run('pro', 0)).toBeGreaterThan(0);
    expect(await run('pro', 5)).toBe(0);
  });
});
