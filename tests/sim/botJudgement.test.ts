import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { supplyTakeable as supplyTake } from '../../src/sim/center';
import { collectSupply, type CenterState } from '../../src/sim/center';
import { preset } from '../../src/sim/bots/personality';
import { buildMap } from '../../src/sim/map';
import { newPlayer } from '../../src/sim/player';
import type { Difficulty, PlayerState, Vec3 } from '../../src/sim/types';
import { v3 } from '../../src/sim/vec';

/**
 * PRO judgement from the user's replay da08b5 (4 PRO bots): the seal push, the trip home and recovering at the centre
 * are expected-value reads, not fixed rules. The math is checked on stub contexts (deterministic, no physics); the
 * replay moments themselves are swap-tested (scratchpad tools).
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

type B = {
  sealOdds(c: unknown): number; pDie(c: unknown, extra?: number): number; deathCost(c: unknown): number;
  homeRun(c: unknown): number; recoverScore(c: unknown): number; blockers(c: unknown): unknown[];
  farFoe(c: unknown): boolean; recoverSpot(c: unknown): unknown; nav: { routeTo(p: Vec3): unknown };
};
const bot = (d: Difficulty) => new Bot(0, d, mulberry32(7), preset('Vulture')) as unknown as B;

function me(hp: number, pieces: Record<string, number> = {}, shield = 0): PlayerState {
  const p = newPlayer(0, 'me', true, HOME, v3(0, map[HOME].groundY, 0));
  p.hp = hp; p.shield = shield;
  Object.assign(p.inv.pieces, pieces);
  return p;
}

/** A stub context: only what the judgement reads. */
function ctx(o: { me: PlayerState; now?: number; sealedHome?: boolean; danger?: boolean; rivalRespawnIn?: number | null; rivalDist?: number; reach?: boolean; homeWay?: unknown; enemyDist?: number; enemy?: unknown }) {
  const now = o.now ?? 300;
  const isl = map[RIVAL];
  o.me.pos = v3(isl.bunker.center.x + (o.rivalDist ?? 20), map[RIVAL].groundY, isl.bunker.center.z);
  return {
    me: o.me, home: map[HOME], rivalIsl: isl, reach: o.reach ?? true, hookFrom: null, openDoors: isl.bunker.doorways,
    rival: o.rivalRespawnIn === undefined || o.rivalRespawnIn === null ? { id: 1, alive: true, respawnAt: null } : { id: 1, alive: false, respawnAt: now + o.rivalRespawnIn },
    danger: o.danger ?? false, enemy: o.enemy ?? null, enemyDist: o.enemyDist ?? Infinity, homeWay: o.homeWay ?? null,
    view: { now, suddenDeath: false, sealed: [o.sealedHome ?? false, false, false, false], generators: [0, 0, 0, 0], pieces: [], potionShops: [], others: [] },
  };
}

describe('seal push: P(arrive and plug before the respawn)', () => {
  test('a near bunker with a full kit is a race I win; Dusk at 271 s (15 s needed, 9.6 s left) is one I lose', () => {
    const b = bot('pro');
    const near = ctx({ me: me(100, { wood: 3 }), rivalRespawnIn: 9.6, rivalDist: 15 });
    expect(b.sealOdds(near)).toBeGreaterThan(0.9);
    const far = ctx({ me: me(40, { wood: 3 }), rivalRespawnIn: 9.6, rivalDist: 90 });
    expect(b.sealOdds(far)).toBe(0);
    // No walk there and no hook: no race at all.
    expect(b.sealOdds(ctx({ me: me(100, { wood: 3 }), rivalRespawnIn: 9.6, reach: false }))).toBe(0);
  });

  test('a death on the way costs my game when my bunker is sealed, a respawn when it is not', () => {
    const b = bot('pro');
    const sealed = ctx({ me: me(40), sealedHome: true, danger: true });
    const open = ctx({ me: me(40), danger: true });
    expect(b.deathCost(sealed)).toBeGreaterThan(3 * b.deathCost(open));
    // Low hp under fire is a real chance of dying; full hp is none.
    expect(b.pDie(sealed)).toBeGreaterThan(0.2);
    expect(b.pDie(ctx({ me: me(100), danger: true }))).toBe(0);
    expect(b.pDie(ctx({ me: me(11), danger: true }))).toBeGreaterThan(b.pDie(sealed));
  });
});

describe('sealed out: go home (unseal) vs push, by the trip', () => {
  const way = (sec: number) => ({ kind: 'hook', from: v3(0, 2, 10), tip: v3(0, 2, 22), sec });
  test('PRO: a short way home (Dusk, ~9 s by hook onto his own bridge) beats the push; a long one prices itself out', () => {
    const b = bot('pro');
    b.blockers = () => [{}, {}, {}];
    const short = b.homeRun(ctx({ me: me(40), sealedHome: true, homeWay: way(9) }));
    const long = b.homeRun(ctx({ me: me(40), sealedHome: true, homeWay: way(35) }));
    expect(short).toBeGreaterThan(1.0); // over contest (~0.75) and Dusk's judged seal
    expect(long).toBe(0);
    expect(b.homeRun(ctx({ me: me(40), sealedHome: true }))).toBe(0); // no way home: nothing to score
  });

  test('Easy reads it crudely: much the same score whatever the trip', () => {
    const b = bot('easy');
    b.blockers = () => [{}, {}, {}];
    const short = b.homeRun(ctx({ me: me(40), sealedHome: true, homeWay: way(9) }));
    const long = b.homeRun(ctx({ me: me(40), sealedHome: true, homeWay: way(35) }));
    const p = bot('pro'); p.blockers = () => [{}, {}, {}];
    const pShort = p.homeRun(ctx({ me: me(40), sealedHome: true, homeWay: way(9) }));
    const pLong = p.homeRun(ctx({ me: me(40), sealedHome: true, homeWay: way(35) }));
    expect(short - long).toBeLessThan(pShort - pLong);
    expect(long).toBeGreaterThan(0.5);
  });
});

describe('recover at the centre well / potion seller', () => {
  const center = { island: { shieldWell: v3(0, 2, 0) }, gold: 0, bags: 0, steel: 0 };
  function atCenter(hp: number, o: { enemy?: unknown; enemyDist?: number } = {}) {
    const c = ctx({ me: me(hp), ...o }) as ReturnType<typeof ctx> & { view: { center?: unknown } };
    c.me.pos = v3(-7.7, 2, 4.4); // Briar at 73 s, ~9 m from the well
    c.view.center = center;
    return c;
  }
  test('Briar at 9 hp, the only foes across the water: the well beats backing off (disengage was 1.36)', () => {
    const b = bot('pro');
    b.farFoe = () => true;
    b.nav.routeTo = () => ({});
    expect(b.recoverScore(atCenter(9))).toBeGreaterThan(1.36);
  });
  test('a foe close by who can walk to me: no standing in the well', () => {
    const b = bot('pro');
    b.farFoe = () => false;
    b.nav.routeTo = () => ({});
    expect(b.recoverScore(atCenter(9, { enemy: {}, enemyDist: 10 }))).toBeLessThanOrEqual(0);
  });
  test('healthy: no recovery trip', () => {
    const b = bot('pro');
    b.farFoe = () => true;
    b.nav.routeTo = () => ({});
    expect(b.recoverScore(atCenter(90))).toBe(0);
  });
});

describe('centre supplies count only what I can take (projudge mixed seed 100)', () => {
  const full = (me: PlayerState) => { for (let i = 0; i < me.hotbar.length; i++) if (me.hotbar[i] === null) me.hotbar[i] = i === 0 ? 'sandbags' : 'wood'; };

  test('a full hotbar with a sandbag slot takes the bags, never the steel: matches collectSupply', () => {
    const me = newPlayer(1, 'p', true, HOME, v3(0, 2, 0));
    full(me);
    expect(me.hotbar.includes(null)).toBe(false);
    expect(supplyTake(me, { bags: 0, steel: 2 })).toEqual({ bags: 0, steel: 0 });
    expect(supplyTake(me, { bags: 3, steel: 2 })).toEqual({ bags: 3, steel: 0 });
    const c = { bags: 3, steel: 2 } as CenterState;
    expect(collectSupply(me, c)).toEqual({ sandbags: 3, steel: 0 });
  });

  test('a free slot takes both', () => {
    const me = newPlayer(1, 'p', true, HOME, v3(0, 2, 0));
    expect(me.hotbar.includes(null)).toBe(true);
    expect(supplyTake(me, { bags: 1, steel: 1 })).toEqual({ bags: 1, steel: 1 });
  });
});
