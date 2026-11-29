import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { preset } from '../../src/sim/bots/personality';
import { lane, laneAt } from '../../src/sim/bots/nav';
import type { BotView, OtherStatus } from '../../src/sim/bots/view';
import { MAP, PIECES, WEAPONS } from '../../src/sim/constants';
import { buildMap } from '../../src/sim/map';
import { newPlayer } from '../../src/sim/player';
import type { PieceKind, PieceState, PlayerState, Vec3 } from '../../src/sim/types';
import { add, dist2D, forward, scale, v3, yawOf } from '../../src/sim/vec';

/**
 * Fixes from the user's replay 8beb1e (harbor, the user vs 7 Hard bots; an anticlimactic win: the last Hard bot let the
 * user seal its bunker and was then sniped), plus de3d3d (7 Medium bots shopping to death under fire). Hand-made views
 * (no physics), one block per decision the bot got wrong; each fails on main (c397a2c7) and passes with the fix.
 */
const map = buildMap(4);
const HOME = 0, RIVAL = 1;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let nextId = 1000;
/** Scaffolds along the lane from island a toward b, from its shore out to `upTo` m short of b's land (0: finished). */
function bridge(a: number, b: number, upTo = 0): PieceState[] {
  const l = lane(map, a, b);
  const out: PieceState[] = [];
  for (let s = 18; s < l.length - 16 - upTo; s += 3.8) {
    const p = laneAt(l, s);
    out.push({ id: nextId++, kind: 'scaffold', owner: 0, pos: v3(p.x, map[a].groundY - PIECES.scaffold.h, p.z), rotY: yawOf(l.dir), hp: 200 });
  }
  return out;
}

/** A plug of `kind` just outside each listed doorway of `island`'s bunker (owner 9: a rival). */
function plugs(island: number, doors: number[], kind: PieceKind): PieceState[] {
  return doors.map((i) => {
    const d = map[island].bunker.doorways[i];
    const out = forward(d.yaw), off = MAP.bunker.wall / 2 + PIECES[kind].d / 2 + 0.05;
    return { id: nextId++, kind, owner: 9, pos: v3(d.center.x + out.x * off, d.center.y - 0.01, d.center.z + out.z * off), rotY: d.yaw, hp: PIECES[kind].hp };
  });
}

const status = (id: number, island: number, over: Partial<OtherStatus> = {}): OtherStatus =>
  ({ id, island, alive: true, eliminated: false, respawnAt: null, kills: 0, ...over });

/** Me (id 0, home island 0), armed with a rifle, standing at `pos`. */
function me(pos: Vec3, inv: Partial<PlayerState['inv']> = {}): PlayerState {
  const pl = newPlayer(0, 'me', true, HOME, v3(pos.x, map[HOME].groundY, pos.z));
  pl.inv.weapons.rifle = { mag: WEAPONS.rifle.mag, spare: 60 };
  pl.hotbar[1] = 'rifle';
  pl.equipped = 'rifle';
  Object.assign(pl.inv, inv);
  for (const k of Object.keys(inv.pieces ?? {}) as PieceKind[]) if (!pl.hotbar.includes(k)) pl.hotbar[pl.hotbar.indexOf(null)] = k;
  return pl;
}

/** The rival (id 1, home island 1) standing at `pos`. */
function rival(pos: Vec3, equipped: 'fists' | 'rifle' = 'fists', hp = 100): PlayerState {
  const p = newPlayer(1, 'user', false, RIVAL, v3(pos.x, map[HOME].groundY, pos.z));
  p.hp = hp;
  if (equipped === 'rifle') { p.inv.weapons.rifle = { mag: WEAPONS.rifle.mag, spare: 60 }; p.equipped = 'rifle'; }
  return p;
}

function view(self: PlayerState, pieces: PieceState[], o: Partial<BotView> = {}): BotView {
  const onPieces = (x: number, z: number): number | null => {
    let top: number | null = null;
    for (const p of pieces) {
      const sz = PIECES[p.kind];
      const dx = x - p.pos.x, dz = z - p.pos.z, c = Math.cos(-p.rotY), sn = Math.sin(-p.rotY);
      const lx = dx * c + dz * sn, lz = -dx * sn + dz * c;
      if (Math.abs(lx) <= sz.w / 2 && Math.abs(lz) <= sz.d / 2) top = Math.max(top ?? -Infinity, p.pos.y + sz.h);
    }
    return top;
  };
  return {
    now: 400, self, enemies: [], others: [status(1, RIVAL), status(2, 2, { eliminated: true }), status(3, 3, { eliminated: true })], map, pieces,
    generators: [0, 0, 0, 0], sealed: [false, false, false, false], hurt: [], shots: [], feed: [], loot: [], waterY: 0, suddenDeath: false,
    groundAt: (x, z) => (map.some((i) => Math.hypot(x - i.center.x, z - i.center.z) <= i.radius) ? map[0].groundY : onPieces(x, z)),
    canPlace: () => ({ ok: false, reason: 'test' }),
    ...o,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- private helpers reached into per test
type B = Record<string, any>;
const hardBot = () => new Bot(0, 'hard', mulberry32(7), preset('Vulture')) as unknown as B;
/** A fresh Hard bot that saw the rival at `seenAt` (`seenT` s before the view's clock), then lost sight of them. */
function sawRival(v: BotView, seenAt: Vec3, seenT: number, b = hardBot(), equipped: 'fists' | 'rifle' = 'fists'): B {
  b.think({ ...v, now: v.now - seenT, enemies: [rival(seenAt, equipped)] });
  return b;
}
const scores = (b: B, c: unknown, goals: string[]) => Object.fromEntries(goals.map((g) => [g, b.drive(g, c, b.score(g, c))]));
const homeIn = (d: number) => add(map[HOME].center, scale(forward(map[HOME].bunker.facingYaw), d));

describe('fix 1: someone on my island just now: no bridge out', () => {
  test('rival seen 3 s ago on my island: no bridge to anywhere (it bridged for the user\'s home with the user on its island)', () => {
    const self = me(homeIn(9), { pieces: { scaffold: 30, metal: 3 }, cash: 100 });
    const v = view(self, []);
    const b0 = hardBot();
    b0.think(v);
    expect(b0.context(v).bridgeTo).not.toBeNull(); // nobody around: a bridge out (center or rival)
    const b = sawRival(v, homeIn(-6), 3, hardBot(), 'rifle');
    // An unarmed one, or one 30 m off, is no reason to stay (credible threats only: FFA pushes stalled).
    expect(sawRival(v, homeIn(-6), 3).context(v).bridgeTo).not.toBeNull();
    expect(sawRival(v, homeIn(-21), 3, hardBot(), 'rifle').context(v).bridgeTo).not.toBeNull();
    const c = b.context(v);
    expect(c.bridgeTo).toBeNull();
    expect(b.score('bridge', c)).toBe(0);
    // Seen there 9 s ago (past INTRUDER_SEC): bridging resumes.
    expect(sawRival(v, homeIn(-6), 9, hardBot(), 'rifle').context(v).bridgeTo).not.toBeNull();
  });
});

describe('fix 2: sealed out with no walk home: get home', () => {
  // On the rival's island (no bridge back), my bunker sealed behind me.
  const away = add(map[RIVAL].center, scale(forward(map[RIVAL].bunker.facingYaw), 9));
  test('the bridge goes home from where I stand, scored like unsealing, not offence', () => {
    const self = me(away, { pieces: { scaffold: 30, metal: 3 }, cash: 100 });
    const v = view(self, [], { sealed: [true, false, false, false] });
    const b = hardBot();
    b.think(v);
    const c = b.context(v);
    expect(c.homeReach).toBe(false);
    expect(c.bridgeTo).toBe(HOME);
    expect(c.bridgeFrom).toBe(RIVAL);
    expect(b.score('bridge', c)).toBeGreaterThanOrEqual(0.85);
    expect(b.offence('bridge', c)).toBe(false);
  });
  test('my own bridge out ends short of here: closed from this end, fewer decks than a new one (it had jumped a 1-deck gap)', () => {
    const self = me(away, { pieces: { scaffold: 5 }, cash: 0 });
    const pieces = bridge(HOME, RIVAL, 16);
    const v = view(self, pieces, { sealed: [true, false, false, false], canPlace: (_k, pos) => ({ ok: true, pos }) });
    const b = hardBot();
    b.think(v);
    const c = b.context(v);
    expect(c.bridgeTo).toBe(HOME);
    expect(b.scaffoldsNeeded(c)).toBeLessThanOrEqual(4);
    expect(b.scaffoldsTo(RIVAL, HOME)).toBeGreaterThan(5);
    // Walks to this shore's end of the lane, then lays the deck at the tip of the bridge from home.
    const l = lane(map, HOME, RIVAL);
    const walk = b.homeGap(c);
    expect(walk.dir).not.toBeNull();
    const rim = laneAt(l, l.length - Math.sqrt(map[RIVAL].radius ** 2 - 9) + 0.6);
    self.pos = v3(rim.x, self.pos.y, rim.z);
    const lay = b.homeGap(b.context(v));
    expect(lay.build?.kind).toBe('scaffold');
    expect(dist2D(lay.build.pos, pieces[pieces.length - 1].pos)).toBeLessThan(4.5);
  });
});

describe('fix 3: a known intruder plugging my doorway beats the push', () => {
  test('defend over bridge with the rival seen at my door 1 s ago and a plug going up', () => {
    const self = me(homeIn(9), { pieces: { scaffold: 30, metal: 3 }, cash: 100 });
    const v = view(self, plugs(HOME, [0], 'wood'));
    const b = sawRival(v, homeIn(-8), 1);
    const c = b.context(v);
    const s = scores(b, c, ['defend', 'bridge', 'attack']);
    expect(b.plugging(c)).toBe(true);
    expect(s.defend).toBeGreaterThan(Math.max(s.bridge, s.attack));
  });
});

describe('fix 4: an intruder gone out of sight close by: search, don\'t shop', () => {
  test('at the counter with a plan, the 47 hp user 10 m off behind a wall seen 10 s ago: guard walks to the spot', () => {
    const shop = map[HOME].shop;
    const self = me(add(shop, v3(1, 0, 0)), { cash: 2000 });
    const v = view(self, []);
    const seen = add(shop, v3(-9, 0, 4));
    const b = sawRival(v, seen, 10);
    const c = b.context(v);
    expect(b.lurker(c)).not.toBeNull();
    const s = scores(b, c, ['guard', 'shop']);
    expect(s.guard).toBeGreaterThan(s.shop);
    const act = b.doGuard(c);
    expect(act.dir).not.toBeNull();
    expect(dist2D(add(self.pos, act.dir), seen)).toBeLessThan(dist2D(self.pos, seen));
    // Searched (stood on the spot, nobody): done with that sighting.
    self.pos = v3(seen.x, self.pos.y, seen.z);
    b.doGuard(b.context(v));
    expect(b.lurker(b.context(v))).toBeNull();
    // Last seen 30 m off: not a lurker (shopping goes on).
    expect(sawRival(v, add(shop, v3(-30, 0, 0)), 10).lurker(c)).toBeNull();
  });
});

describe('fix 5: shot from 7 m behind while my eyes are on a job: turn to the shooter', () => {
  test('within a second the view swings toward the attacker (gaze turn rate), from a deck-laying face', () => {
    const self = me(homeIn(9), { pieces: { scaffold: 30 } });
    self.yaw = 0; self.pitch = 0;
    const ahead = add(self.pos, scale(forward(0), 10));
    const from = add(self.pos, scale(forward(0), -7));
    const b = hardBot();
    b.pick = () => 'bridge';
    b.goal = 'bridge';
    b.act = () => ({ dir: null, face: ahead });
    const angleTo = (p: Vec3) => {
      const want = Math.atan2(-(p.x - self.pos.x), -(p.z - self.pos.z));
      const d = Math.abs(((self.yaw - want + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
      return d;
    };
    const start = angleTo(from);
    for (let i = 0; i < 24; i++) {
      const now = 400 + i / 30;
      const inp = b.think(view(self, [], { now, hurt: [{ t: 400, by: 1, amount: 30 }], shots: [{ t: 400, by: 1, from, to: self.pos }] }));
      self.yaw = inp.yaw; self.pitch = inp.pitch;
    }
    expect(angleTo(from)).toBeLessThan(start - 0.5);
  });
});

describe('fix 10 + de3d3d: under fire, the job yields', () => {
  const shop = map[HOME].shop;
  const hit = (amount: number, n: number, now = 400) => Array.from({ length: n }, (_, i) => ({ t: now - i * 0.5, by: 1, amount }));
  test('laying a deck while hit for 40 in 2 s: bridge scores 0 (stood still taking 70)', () => {
    const self = me(homeIn(9), { pieces: { scaffold: 30, metal: 3 }, cash: 100 });
    const b = hardBot();
    b.think(view(self, []));
    const v = view(self, [], { hurt: hit(20, 2) });
    const c = b.context(v);
    expect(b.score('bridge', c)).toBe(0);
    expect(b.score('bridge', b.context(view(self, [])))).toBeGreaterThan(0);
  });
  test('shot from out of sight at the shop: no shopping, running for it (floored); low hp floors it above a trapped-rival finish', () => {
    const self = me(add(shop, v3(1, 0, 0)), { cash: 2000 });
    const b = hardBot();
    b.think(view(self, []));
    const v = view(self, [], { hurt: hit(20, 3) });
    const c = b.context(v);
    expect(b.score('shop', c)).toBe(0);
    expect(b.score('disengage', c)).toBeGreaterThanOrEqual(1);
    self.hp = 40;
    expect(b.score('disengage', b.context(v))).toBeGreaterThan(1.8);
  });
  test('under my bail-out line and still being hit: bank scores 0 (it tied disengage at 15 hp)', () => {
    const self = me(homeIn(9), { cash: 2500 });
    self.hp = 15;
    const b = hardBot();
    b.think(view(self, []));
    const quiet = view(self, [], { now: 420 });
    b.mem.lastHurtAt = 300;
    const was = b.score('bank', b.context(quiet));
    b.mem.lastHurtAt = 419.5;
    expect(b.score('bank', b.context(quiet))).toBe(0);
    expect(was).toBeGreaterThan(0);
  });
});
