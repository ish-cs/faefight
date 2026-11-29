import { describe, expect, test } from 'vitest';
import { Bot, holdCrossFire } from '../../src/sim/bots/bot';
import { healStock } from '../../src/sim/bots/heal';
import { DEFAULT_BOT_PARAMS, HEAL, PARAM_RANGES } from '../../src/sim/bots/params';
import { PLAIN_STYLE, shoppingPlan, type Needs } from '../../src/sim/bots/plans';
import { newPlayer } from '../../src/sim/player';
import { mulberry32 } from '../../src/sim/rng';
import type { Difficulty, Vec3 } from '../../src/sim/types';
import { v3 } from '../../src/sim/vec';

// Fixes from the user's replay 41d37b (yard, 1 human + 7 Hard, 1v1 Hard vs Hard for the last 344 s). Each block
// fails on main (cbccb655) and passes with the fix.

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- private helpers stubbed per test
type B = Record<string, any>;
const bot = (d: Difficulty) => new Bot(1, d, mulberry32(1)) as unknown as B;
const at = (x: number, z: number) => ({ x, y: 2, z });

describe('1v1 stall: stuck on a stale bridge stub one step off my island', () => {
  test('the tip walk-back refused at the water heads landward to the nearest island', () => {
    const b = bot('hard');
    // Home island edge at x = 5; the stand lane (a bridge whose decks are gone) leads to an island far east.
    const home = { center: at(-15, 0), groundY: 2, radius: 20 }, east = { center: at(60, 0), groundY: 2, radius: 20 };
    b.nav = { ...b.nav, nodeAt: () => -1, standNodes: () => [1], nodes: [home, east], safeDir: (d: Vec3) => (d.x > 0 ? null : d) };
    b.goTo = (p: Vec3) => ({ dir: v3(Math.sign(p.x - 10), 0, 0) });
    b.moveDir = null;
    b.view = { waterY: 0, groundAt: (x: number) => (x <= 11 ? 2 : null) };
    const c = (now: number) => ({
      me: { pos: at(10, 0), alive: true, inv: { pieces: {} } }, enemy: null, danger: false, home: { index: 0, center: home.center },
      view: { now, suddenDeath: false, sealed: [false], waterY: 0, groundAt: (x: number) => (x <= 11 ? 2 : null) },
    }) as never;
    const push = { dir: v3(1, 0, 0) };
    expect(b.tipAct(c(100), push)).toBeNull();
    const walk = b.tipAct(c(100 + DEFAULT_BOT_PARAMS.drive.tipSec + 0.1), push);
    expect(walk.dir.x).toBeLessThan(0);
  });
});

describe('rde3d3d: pacing on my own bridge root, turned back by safeDir', () => {
  test('held at the edge most ticks for tipSec off every island (rival in sight too): walk off to land', () => {
    const b = bot('medium');
    b.nav = { ...b.nav, nodeAt: () => -1 };
    const c = (now: number) => ({ me: { pos: at(4.1, 61.4 + (now % 2) * 0.6), alive: true }, enemy: { id: 2 }, danger: false, view: { now } }) as never;
    const S = DEFAULT_BOT_PARAMS.drive.tipSec;
    for (let t = 100; t < 100 + S + 0.5; t += 1 / 30) b.edgeHeld(c(t), { dir: v3(1, 0, 0) }, true);
    expect(b.edgeOutUntil).toBeGreaterThan(100 + S);
    // Rarely turned back (a fight on a deck): not before 4 x tipSec.
    const f = bot('medium');
    f.nav = { ...f.nav, nodeAt: () => -1 };
    for (let t = 100; t < 100 + S + 0.5; t += 1 / 30) f.edgeHeld(c(t), { dir: v3(1, 0, 0) }, Math.round(t * 30) % 10 === 0);
    expect(f.edgeOutUntil).toBe(-Infinity);
  });
});

describe('no rifle plinking across islands', () => {
  test('Hard holds fire across the water past crossMax whatever the excuse', () => {
    expect(PARAM_RANGES['drive.crossMax.hard']).toBeDefined();
    const X = DEFAULT_BOT_PARAMS.drive.crossFire.hard, M = DEFAULT_BOT_PARAMS.drive.crossMax.hard;
    expect(M).toBeLessThanOrEqual(60);
    // Within crossMax: as before (Hard has no crossFire limit). Past it: held, hit or 1v1 (the rifle duel at 70-120 m).
    expect(holdCrossFire(M - 5, X, M, false, true)).toBe(false);
    expect(holdCrossFire(M + 10, X, M, true, false)).toBe(true);
    expect(holdCrossFire(M + 10, X, M, false, true)).toBe(true);
    // PRO: crossFire 25 with its excuses, unchanged.
    const P = DEFAULT_BOT_PARAMS.drive.crossFire.pro, PM = DEFAULT_BOT_PARAMS.drive.crossMax.pro;
    expect(holdCrossFire(P + 5, P, PM, false, true)).toBe(true);
    expect(holdCrossFire(P + 5, P, PM, true, true)).toBe(false);
    expect(holdCrossFire(P + 5, P, PM, false, false)).toBe(false);
    // Easy/Medium unchanged (Medium at 45 m broke botGaze's fight-on-foe share: 0.75 < 0.8).
    expect(holdCrossFire(200, DEFAULT_BOT_PARAMS.drive.crossFire.medium, DEFAULT_BOT_PARAMS.drive.crossMax.medium, false, true)).toBe(false);
  });
});

describe('holding fire past crossMax makes no gun churn', () => {
  const ctx = (dist: number) => {
    const me = newPlayer(1, 'b', true, 0, at(0, 0), 3000);
    me.inv.weapons.rifle = { mag: 25, spare: 100 };
    me.inv.weapons.rocket = { mag: 1, spare: 2 };
    me.equipped = 'rifle';
    return { me, enemy: { id: 2, pos: at(dist, 0) }, enemyDist: dist, view: { now: 100, docks: [{ id: 1 }] } } as never;
  };
  const armed = () => { const b = bot('hard'); b.lastEquipped = 'rifle'; b.swappedAt = 0; return b; };
  test('a rocket pick (pier shot) at someone past crossMax leaves the rifle in hand', () => {
    const M = DEFAULT_BOT_PARAMS.drive.crossMax.hard;
    expect(armed().weaponSlot(ctx(M + 10), {}, 'rocket', false, true, false, false, false)).toBe('rocket');
    const b = armed();
    expect(b.weaponSlot(ctx(M + 10), {}, 'rocket', false, true, false, false, true)).toBeNull();
    expect(b.weaponIntent.want).toBe('rifle');
  });
  test('no pier-shot rocket tries at someone past crossMax', () => {
    const b = armed();
    expect(b.dockShot(ctx(DEFAULT_BOT_PARAMS.drive.crossMax.hard + 10))).toBeNull();
  });
});

describe('potion detour only on spare cash', () => {
  test('spare cash is spendable minus what the other needs still cost', () => {
    const b = bot('hard');
    const me = newPlayer(1, 'b', true, 0, at(0, 0), 3000);
    b.spendCash = () => 3000;
    const free = b.potionSpareCash({ me } as never, { scaffolds: 0, kit: 0, charge: false });
    const tight = b.potionSpareCash({ me } as never, { scaffolds: 4, kit: 2, charge: false, medkits: 3 });
    expect(free).toBeGreaterThan(tight);
    expect(free).toBeLessThan(3000);
  });
});

describe('no purchases whose value needs a respawn or time', () => {
  const rich = () => {
    const p = newPlayer(1, 'b', true, 0, at(0, 0), 9000);
    p.inv.weapons.rifle = { mag: 25, spare: 100 };
    p.equipped = 'rifle';
    p.hotbar = ['rifle', null, null, null, null, null, null, null, null];
    p.inv.pieces.wood = 6;
    return p;
  };
  const needs = (o: Partial<Needs>): Needs => ({ scaffolds: 0, kit: 0, charge: false, genLevel: 2, ...o });
  test('rich before sudden death: a gen upgrade and a gun lock', () => {
    const plan = shoppingPlan(rich(), needs({}), 'hard', PLAIN_STYLE);
    expect(plan.items).toContain('genUpgrade');
    expect(plan.items).toContain('lock:rifle');
  });
  test('sudden death / sealed home (no respawn, generators stopped): neither', () => {
    const plan = shoppingPlan(rich(), needs({ noRespawn: true, genLevel: undefined }), 'hard', PLAIN_STYLE);
    expect(plan.items).not.toContain('genUpgrade');
    expect(plan.items).not.toContain('lock:rifle');
  });
});

describe('heals keep pace with the money', () => {
  test('rich Hard/PRO carry up to heal.richMax heals; Easy/Medium and the poor keep stockMax', () => {
    expect(PARAM_RANGES['heal.richMax.hard']).toBeDefined();
    expect(healStock(4500, 'hard', HEAL)).toBe(5);
    expect(healStock(4500, 'pro', HEAL)).toBe(5);
    expect(healStock(HEAL.richAt - 1, 'hard', HEAL)).toBe(HEAL.stockMax);
    expect(healStock(4500, 'medium', HEAL)).toBe(HEAL.stockMax);
  });
});

describe('rocket reload judgement (botWeaponCommit: the 60 m hold brought fights closer, hits cancelled reloads)', () => {
  const ctx = (dist: number, reloading: boolean) => {
    const me = newPlayer(1, 'b', true, 0, at(0, 0), 3000);
    me.inv.weapons.rifle = { mag: 25, spare: 100 };
    me.inv.weapons.rocket = { mag: 0, spare: 2 };
    me.equipped = 'rocket';
    me.reloadUntil = reloading ? 102 : 0;
    const foe = { ...newPlayer(2, 'f', true, 1, at(dist, 0), 3000), equipped: 'rifle' };
    return { me, enemy: foe, enemyDist: dist, view: { now: 100, docks: [], enemies: [foe] } } as never;
  };
  const armed = (d: Difficulty, hitBy: number | null) => {
    const b = bot(d); b.lastEquipped = 'rocket'; b.swappedAt = 99; // drew it for the shot just fired
    if (hitBy !== null) { b.mem.lastHurtBy = hitBy; b.mem.lastHurtAt = 99.8; }
    return b;
  };
  test('no reload started with an armed enemy in sight within reloadSafeM: the loaded rifle comes out', () => {
    const M = DEFAULT_BOT_PARAMS.weapon.reloadSafeM.pro;
    expect(armed('pro', null).weaponSlot(ctx(M - 5, false), {}, 'rifle', false, false, false)).toBe('rifle');
    // Out past it (or for Easy, which only minds someone right on it) the reload goes ahead: rocket stays in hand.
    expect(armed('pro', null).weaponSlot(ctx(M + 5, false), {}, 'rifle', false, false, false)).toBeNull();
    expect(armed('easy', null).weaponSlot(ctx(M - 5, false), {}, 'rifle', false, false, false)).toBeNull();
  });
  test('mid-reload, a hit from far off is finished through by Hard/PRO; Easy drops it for the rifle', () => {
    const far = DEFAULT_BOT_PARAMS.weapon.plinkM.hard + 5;
    const b = armed('hard', 2);
    expect(b.weaponSlot(ctx(far, true), {}, 'rifle', false, false, false)).toBeNull();
    expect(b.weaponIntent.why).toMatch(/finishing the reload, hit from/);
    expect(armed('easy', 2).weaponSlot(ctx(far, true), {}, 'rifle', false, false, false)).toBe('rifle');
    // A hit from close still means the loaded gun, whatever the tier.
    expect(armed('pro', 2).weaponSlot(ctx(10, true), {}, 'rifle', false, false, false)).toBe('rifle');
  });
});
