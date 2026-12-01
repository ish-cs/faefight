import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { WEAPONS } from '../../src/sim/constants';
import { eyePos } from '../../src/sim/combat';
import * as dm from '../../src/sim/dmath';
import { Match } from '../../src/sim/match';
import { NO_INPUT, type Difficulty, type PlayerInput, type PlayerState, type Snapshot } from '../../src/sim/types';
import { dist2D, v3 as vec3, yawOf } from '../../src/sim/vec';

/**
 * Replay 54c4dd (16 players, the user won with 0 deaths): the user's rifle hit bots from 120-150 m, past the 120 m bots
 * see, 14 hits / 314 damage that no bot ever answered. Attacker perception: someone who just hit me is seen out to the
 * longest gun's reach (the tracer and the crack give them away). A scripted human rifleman (id 2) taps at a bot (id 1,
 * rifle) ~128 m away across the water, one aimed shot a second; before the first hit the bot can't see them, after it
 * the bot sees them and shoots back.
 */
const BOT_X = -64, SHOOTER_X = 64;

async function farShooter(d: Difficulty) {
  const m = await Match.create({
    players: [{ name: '', isBot: true, difficulty: d }, { name: 'rifle', isBot: false }, { name: 'a', isBot: false }, { name: 'b', isBot: false }], seed: 5,
  }, { makeBot: (id, dd, rng) => new Bot(id, dd, rng) });
  const sees = m as unknown as { botView(p: PlayerState): { enemies: PlayerState[] } };
  const players = (m as unknown as { s: { players: Map<number, PlayerState> } }).s.players;
  const me = players.get(1)!, rifleman = players.get(2)!;
  let snap: Snapshot = m.tick(new Map());
  // The first pair of spots (bot on island 0, shooter on island 2) 136-146 m apart with a clear line between them.
  const physics = (m as unknown as { physics: { raycast(o: unknown, d: unknown, len: number, skip: number, slits: boolean): unknown } }).physics;
  const y0 = m.map[0].groundY, y2 = m.map[2].groundY;
  let spot: [number, number, number, number] | null = null;
  for (const bx of [BOT_X, -68, -72, -76]) for (const bz of [-12, -6, 0, 6, 12]) for (const sx of [SHOOTER_X, 68, 72, 60]) for (const sz of [-12, -6, 0, 6, 12]) {
    if (spot) break;
    const a = vec3(bx, y0 + 1.6, bz), b = vec3(sx, y2 + 1.2, sz), d = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    if (d < 136 || d > 146) continue;
    if (!physics.raycast(a, vec3((b.x - a.x) / d, (b.y - a.y) / d, (b.z - a.z) / d), d, -1, true)) spot = [bx, bz, sx, sz];
  }
  if (!spot) throw new Error('no clear 136-146 m line between islands 0 and 2 (map changed?)');
  m.debugTeleport(1, vec3(spot[0], y0 + 0.05, spot[1]));
  m.debugTeleport(2, vec3(spot[2], y2 + 0.05, spot[3]));
  m.debugGive(1, { weapons: { rifle: { mag: WEAPONS.rifle.mag, spare: 75 } } });
  m.debugSetGenerator(0, 0);
  m.debugGive(2, { weapons: { rifle: { mag: WEAPONS.rifle.mag, spare: 75 } } });
  const botSees = () => sees.botView(me).enemies.some((e) => e.id === 2);
  const aim = (fire: boolean): Map<number, PlayerInput> => {
    const eye = eyePos(rifleman), chest = vec3(me.pos.x, me.pos.y + 1.2, me.pos.z);
    const dx = chest.x - eye.x, dz = chest.z - eye.z;
    return new Map([[2, { ...NO_INPUT, slot: 'rifle', ads: true, fire, yaw: yawOf({ x: dx, z: dz }), pitch: dm.atan2(chest.y - eye.y, Math.hypot(dx, dz)) }]]);
  };
  for (let i = 0; i < 15; i++) snap = m.tick(aim(false)); // land, draw the rifle, settle the sights
  m.debugTeleport(1, vec3(spot[0], y0 + 0.05, spot[1])); // back to the spot (it may have walked off while landing)
  snap = m.tick(aim(false));
  const dist0 = dist2D(me.pos, rifleman.pos), seenBefore = botSees();
  let hits = 0, firstHit = -1, seenAfter = false, shotBack = -1, hp = me.hp + me.shield;
  for (let i = 0; i < 10 * 30 && me.alive; i++) {
    snap = m.tick(aim(hits < 3 && i % 30 === 0));
    const now = me.hp + me.shield;
    if (now < hp) { hits++; if (firstHit < 0) firstHit = snap.time; }
    hp = now;
    // Only what happens while they're still past 120 m counts (walking in to 120 m would show them anyway).
    const far = dist2D(me.pos, rifleman.pos) > 121;
    if (firstHit >= 0 && far && botSees()) seenAfter = true;
    if (firstHit >= 0 && far && shotBack < 0 && snap.events.some((e) => e.type === 'shot' && e.data.by === 1)) shotBack = snap.time - firstHit;
  }
  m.dispose();
  return { dist0, seenBefore, hits, seenAfter, shotBack };
}

describe('under fire from beyond sight', () => {
  test('a rifleman ~128 m off: unseen until they hit me, then seen and answered (Hard and PRO)', async () => {
    for (const d of ['hard', 'pro'] as Difficulty[]) {
      const r = await farShooter(d);
      console.log(d, JSON.stringify(r));
      expect(r.dist0).toBeGreaterThan(120);
      expect(r.seenBefore).toBe(false);
      expect(r.hits).toBeGreaterThan(0);
      expect(r.seenAfter).toBe(true);
      expect(r.shotBack).toBeGreaterThanOrEqual(0);
      expect(r.shotBack).toBeLessThan(5);
    }
  }, 120_000);
});

describe('under fire: chores weighed against the hits (drive.underFire)', () => {
  const rng = () => 0.5;
  const ctx = (hp: number, hurt: number, atGen = false) => ({
    view: { now: 10, hurt: hurt ? [{ t: 9.5, by: 2, amount: hurt }] : [], enemies: [], self: { inv: {} } },
    me: { id: 1, hp, shield: 0, pos: vec3(atGen ? 0 : 20, 0, 0) },
    home: { generator: vec3(0, 0, 0), vault: vec3(50, 0, 0) }, rivalIsl: null, openDoors: [],
  }) as never;
  const score = (d: Difficulty, c: never) => {
    const b = new Bot(1, d, rng) as unknown as { firePressure(c: never): number; underFire(g: string, c: never, s: number, p: number): number };
    return b.underFire('collect', c, 0.8, b.firePressure(c));
  };
  test('no hits: unchanged; hits: a chore loses worth, more for better judgement and lower health, less when nearly done', () => {
    for (const d of ['easy', 'medium', 'hard', 'pro'] as Difficulty[]) expect(score(d, ctx(100, 0))).toBe(0.8);
    const e = score('easy', ctx(60, 30)), m = score('medium', ctx(60, 30)), h = score('hard', ctx(60, 30)), p = score('pro', ctx(60, 30));
    expect(p).toBeLessThan(h); expect(h).toBeLessThan(m); expect(m).toBeLessThan(e); expect(e).toBeLessThan(0.8);
    expect(score('hard', ctx(30, 30))).toBeLessThan(score('hard', ctx(90, 30)));
    expect(score('hard', ctx(60, 30, true))).toBeGreaterThan(h);
  });
});

/**
 * Shot-odds discipline (gunSkill.minHit) must not root a bot to the spot: a shot it won't take is no reason to plant its
 * feet or steady a scope on it (r4 mixed ×120: Medium snipers stood "steadying" on a far rival for 76-251 s, never
 * firing). A Medium bot holding only a sniper, a passive rival ~100 m off in plain sight across the water, 60 s: it
 * either shoots or gets on with something, never stands still for 30 s.
 */
describe('a long shot not taken is not stood for', () => {
  test('Medium with a sniper, a rival ~100 m off: never still ≥30 s without a shot', async () => {
    const m = await Match.create({
      players: [{ name: '', isBot: true, difficulty: 'medium' }, { name: 'r', isBot: false }, { name: 'a', isBot: false }, { name: 'b', isBot: false }], seed: 5,
    }, { makeBot: (id, dd, rng) => new Bot(id, dd, rng) });
    const players = (m as unknown as { s: { players: Map<number, PlayerState> } }).s.players;
    const physics = (m as unknown as { physics: { raycast(o: unknown, d: unknown, len: number, skip: number, slits: boolean): unknown } }).physics;
    const me = players.get(1)!;
    const y0 = m.map[0].groundY, y2 = m.map[2].groundY;
    let spot: [number, number, number, number] | null = null;
    for (const bx of [-50, -54, -58, -62]) for (const bz of [-12, -6, 0, 6, 12]) for (const sx of [46, 50, 54, 58]) for (const sz of [-12, -6, 0, 6, 12]) {
      if (spot) break;
      const a = vec3(bx, y0 + 1.6, bz), b = vec3(sx, y2 + 1.2, sz), d = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
      if (d < 96 || d > 112) continue;
      if (!physics.raycast(a, vec3((b.x - a.x) / d, (b.y - a.y) / d, (b.z - a.z) / d), d, -1, true)) spot = [bx, bz, sx, sz];
    }
    if (!spot) throw new Error('no clear 96-112 m line between islands 0 and 2 (map changed?)');
    m.debugTeleport(1, vec3(spot[0], y0 + 0.05, spot[1]));
    m.debugTeleport(2, vec3(spot[2], y2 + 0.05, spot[3]));
    m.debugGive(1, { weapons: { sniper: { mag: WEAPONS.sniper.mag, spare: 20 } } });
    m.debugSetGenerator(0, 0);
    let still = { x: me.pos.x, z: me.pos.z, t: 0 }, longest = 0, shots = 0;
    for (let i = 0; i < 60 * 30; i++) {
      const snap = m.tick(new Map());
      if (snap.events.some((e) => e.type === 'shot' && e.data.by === 1)) { shots++; still = { x: me.pos.x, z: me.pos.z, t: snap.time }; }
      if (Math.hypot(me.pos.x - still.x, me.pos.z - still.z) > 1) still = { x: me.pos.x, z: me.pos.z, t: snap.time };
      longest = Math.max(longest, snap.time - still.t);
    }
    m.dispose();
    console.log('sniper odds', JSON.stringify({ longest: Math.round(longest), shots }));
    expect(longest).toBeLessThan(30);
  }, 120_000);
});
