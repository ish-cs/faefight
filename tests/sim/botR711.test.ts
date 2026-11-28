import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { healPlan, type HealSituation } from '../../src/sim/bots/heal';
import { DEFAULT_BOT_PARAMS, HEAL, PARAM_RANGES, STRENGTH } from '../../src/sim/bots/params';
import { dryGun, nextPurchase, shoppingPlan, type Needs } from '../../src/sim/bots/plans';
import { POTIONS, TICK_HZ } from '../../src/sim/constants';
import { buyAt } from '../../src/sim/economy';
import { eyePos } from '../../src/sim/combat';
import { canPickUp } from '../../src/sim/lifecycle';
import { buildMap } from '../../src/sim/map';
import { Match } from '../../src/sim/match';
import { newPlayer } from '../../src/sim/player';
import { mulberry32 } from '../../src/sim/rng';
import { lookAt } from '../../src/sim/bots/aim';
import { emptyInventory } from '../../src/sim/economy';
import type { BotView } from '../../src/sim/bots/view';
import type { Difficulty, LootBag, PlayerState, Vec3 } from '../../src/sim/types';
import { add, dist2D, forward, scale, v3 } from '../../src/sim/vec';

// Fixes from the deep analysis of the user's replay 711c27 (harbor, 1 human + 4 PRO + 3 Hard, genMult 2, sudden death
// at 900 s). One block per fix; each fails on main (ba3a40ca) and passes with it.

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- private helpers stubbed per test
type B = Record<string, any>;
const bot = (d: Difficulty) => new Bot(1, d, mulberry32(1)) as unknown as B;
const at = (x: number, z: number) => ({ x, y: 2, z });

describe('fix 1: out-ranged / scope glint counts in sudden death too', () => {
  const sniper = { id: 2, alive: true, pos: at(95, 0), equipped: 'sniper' };
  const ctx = (sd: boolean) => ({
    me: { pos: at(0, 0), inv: { weapons: { rifle: { mag: 25, spare: 50 } } } },
    view: { now: 101, suddenDeath: sd, enemies: [sniper], storm: null },
  }) as never;
  test('a sniper glinting at a rifle PRO from across the water: break line of sight, sudden death or not', () => {
    const b = bot('pro');
    b.sameGround = () => false;
    b.outranged = { id: 2, t: 100.5 };
    b.glintNote = { id: 2, t: 100.5 };
    expect(b.outrangedBy(ctx(false))).toBe(sniper);
    expect(b.outrangedBy(ctx(true))).toBe(sniper);
    expect(b.outrangedScore(ctx(true))).toBe(DEFAULT_BOT_PARAMS.sniper.glint.pro);
    expect(b.outrangedBy(ctx(true))).not.toBeNull();
    // Still time-boxed.
    b.outranged = { id: 2, t: 101 - STRENGTH.outrangedSec - 0.1 };
    expect(b.outrangedBy(ctx(true))).toBeNull();
  });
});

describe('fix 2: whoever just hit me takes my aim (aim.hurtSec)', () => {
  const foe = (id: number, x: number) => {
    const p = newPlayer(id, 'e' + id, false, id, at(x, 0));
    p.alive = true;
    return p;
  };
  test('knob listed and tunable', () => {
    expect(PARAM_RANGES['aim.hurtSec']).toBeDefined();
    expect(DEFAULT_BOT_PARAMS.aim.hurtSec).toBeGreaterThan(0);
  });
  test('aim committed on a far rival switches at once to the one who just hit me, even a farther one', () => {
    const me = newPlayer(1, 'me', true, 0, at(0, 0));
    const human = foe(2, 150), sniper = foe(3, 160);
    const view = { now: 50, self: me, enemies: [human, sniper], others: [{ id: 2, alive: true }, { id: 3, alive: true }] } as unknown as BotView;
    const b = bot('hard');
    expect(b.aimTarget(view, human, 50).id).toBe(2);
    // 0.2 s later the sniper's bolt lands; the nearest/leader pick still says the human.
    b.mem.lastHurtBy = 3; b.mem.lastHurtAt = 50.2;
    view.now = 50.3;
    expect(b.aimTarget(view, sniper, 50.3).id).toBe(3);
    expect(b.answerNote?.text).toContain('@3');
    // And the enemy pick (context) hands the attacker over as the nearest: answering() gates it.
    expect(b.answering(view, 3)).toBe(true);
    view.now = 50.2 + DEFAULT_BOT_PARAMS.aim.hurtSec + 0.1;
    expect(b.answering(view, 3)).toBe(false);
  });
  test('the enemy pick: the attacker comes first over a nearer, non-hitting enemy', async () => {
    // A real bot view from a Match: bot 1 sees two rivals; the farther one hit it a moment ago.
    const m = await Match.create({ players: [{ name: '', isBot: true, difficulty: 'hard' }, { name: 'a', isBot: false }, { name: 'b', isBot: false }], seed: 3 });
    const players = (m as unknown as { s: { players: Map<number, PlayerState> } }).s.players;
    const b = (m as unknown as { bots: Map<number, B> }).bots.get(1)!;
    const me = players.get(1)!, near = players.get(2)!, far = players.get(3)!;
    m.tick(new Map());
    const home = me.pos;
    near.pos = add(home, v3(12, 0, 0)); far.pos = add(home, v3(25, 0, 4));
    m.debugTeleport(2, near.pos); m.debugTeleport(3, far.pos);
    m.tick(new Map());
    const view = b.view as BotView;
    expect(view.enemies.map((e) => e.id).sort()).toEqual([2, 3]);
    b.mem.lastHurtBy = 3; b.mem.lastHurtAt = view.now;
    expect(b.context(view).enemy.id).toBe(3);
    b.mem.lastHurtAt = view.now - DEFAULT_BOT_PARAMS.aim.hurtSec - 1;
    expect(b.context(view).enemy.id).toBe(2);
    m.dispose();
  }, 60_000);
});

describe('fix 3: no freezing on loot bags I can take nothing from', () => {
  const full = () => {
    const p = newPlayer(1, 'me', true, 0, at(0, 0));
    p.inv.weapons = { pistol: { mag: 12, spare: 0 }, rifle: { mag: 25, spare: 0 } } as typeof p.inv.weapons;
    p.inv.medkits = 1; p.inv.grenades = 1; p.inv.charges = 1; p.inv.traps = 1;
    p.inv.pieces = { wood: 2, sandbags: 2, scaffold: 2 };
    p.hotbar = ['pistol', 'rifle', 'medkit', 'grenade', 'charge', 'trap', 'wood', 'sandbags', 'scaffold'];
    return p;
  };
  const bag = (fill: (inv: LootBag['inv']) => void, extra: Partial<LootBag> = {}): LootBag => {
    const inv = emptyInventory(); fill(inv);
    return { id: 9, pos: at(0, 0), inv, ...extra };
  };
  test('canPickUp mirrors pickUp: a full hotbar takes no new kind; held kinds, cash, owned-gun crate ammo do', () => {
    const p = full();
    const flash = bag((i) => { i.flashes = 2; });
    expect(canPickUp(p, flash, 10)).toBe(false);
    expect(canPickUp(p, bag((i) => { i.medkits = 1; }), 10)).toBe(true);
    expect(canPickUp(p, bag((i) => { i.cash = 5; i.flashes = 1; }), 10)).toBe(true);
    expect(canPickUp(p, bag((i) => { i.weapons.sniper = { mag: 5, spare: 5 }; }, { ammoOnly: true }), 10)).toBe(false);
    expect(canPickUp(p, bag((i) => { i.weapons.rifle = { mag: 25, spare: 25 }; }, { ammoOnly: true }), 10)).toBe(true);
    expect(canPickUp(p, bag((i) => { i.medkits = 1; }, { noPickup: { id: 1, until: 11 } }), 10)).toBe(false);
    p.hotbar[8] = null;
    expect(canPickUp(p, flash, 10)).toBe(true);
  });
  test("a bot's view leaves out a bag its full hotbar can't take", async () => {
    const m = await Match.create({ players: [{ name: '', isBot: true, difficulty: 'pro' }, { name: 'x', isBot: false }], seed: 2 });
    const s = (m as unknown as { s: { players: Map<number, PlayerState>; loot: Map<number, LootBag>; nextId: number } }).s;
    const b = (m as unknown as { bots: Map<number, B> }).bots.get(1)!;
    m.tick(new Map());
    const me = s.players.get(1)!, f = full();
    me.inv = f.inv; me.hotbar = f.hotbar; me.equipped = 'pistol';
    const near = add(me.pos, v3(2, 0, 0));
    s.loot.set(900, bag((i) => { i.flashes = 2; }, { id: 900, pos: { ...near } }));
    m.tick(new Map());
    expect((b.view as BotView).loot.length).toBe(0);
    s.loot.set(901, bag((i) => { i.medkits = 2; }, { id: 901, pos: { ...near } }));
    m.tick(new Map());
    expect((b.view as BotView).loot.length).toBe(1);
    m.dispose();
  }, 60_000);
});

describe('fix 4: sudden death, no finishable bridge onto the centre: hold a defensive spot (drive.sdHold)', () => {
  const ctx = (o: { scaffold?: number; cash?: number; sd?: boolean; shop?: boolean } = {}) => ({
    me: { pos: at(60, 0), inv: { cash: o.cash ?? 1, pieces: { scaffold: o.scaffold ?? 1 } }, vault: { cash: 0 } },
    view: { now: 950, suddenDeath: o.sd ?? true, storm: { x: 0, z: 0, r: 120, rf: 18, rate: 1 } },
    centerReach: false, bridgeTo: 4,
  }) as never;
  const b = (d: Difficulty = 'hard', shop = true) => {
    const x = bot(d);
    x.nav = { ...x.nav, centerNode: 4 };
    x.scaffoldsNeeded = () => 14;
    x.shopSpot = () => (shop ? at(70, 0) : null);
    return x;
  };
  test('knob listed; broke with 1 of 14 decks: a dead end, so no "bridging there"', () => {
    expect(PARAM_RANGES['drive.sdHold.hard']).toBeDefined();
    expect(b().centerBridgeShort(ctx())).toBe(true);
    expect(b().needCenterBridge(ctx())).toBe(false);
  });
  test('decks enough, or the cash for the rest at a shop I can reach: bridge as before; pre-SD unaffected', () => {
    expect(b().centerBridgeShort(ctx({ scaffold: 14 }))).toBe(false);
    expect(b().centerBridgeShort(ctx({ cash: 13 * 40 }))).toBe(false);
    expect(b().needCenterBridge(ctx({ cash: 13 * 40 }))).toBe(true);
    expect(b('hard', false).centerBridgeShort(ctx({ cash: 13 * 40 }))).toBe(true);
    expect(b().centerBridgeShort(ctx({ sd: false }))).toBe(false);
  });
});

describe('fix 5: rich bots restock a dry sniper and drink shields mid-fight', () => {
  const needs: Needs = { scaffolds: 0, kit: 0, charge: false, sniperAmmo: true };
  const rifleman = (cash: number) => {
    const p = newPlayer(1, 'b', true, 0, at(0, 0), cash);
    p.inv.weapons = { pistol: { mag: 12, spare: 36 }, rifle: { mag: 25, spare: 75 }, sniper: { mag: 0, spare: 0 } } as typeof p.inv.weapons;
    p.hotbar = ['pistol', 'rifle', 'sniper', null, null, null, null, null, null];
    p.equipped = 'rifle';
    return p;
  };
  test('a dry sniper is on the shopping list (sniper.restock), and the plan puts the box into it', () => {
    expect(PARAM_RANGES['sniper.restock.pro']).toBeDefined();
    const p = rifleman(1000);
    expect(dryGun(p, needs)).toBe('sniper');
    expect(nextPurchase(p, needs, 'pro')).toBe('ammo');
    expect(nextPurchase(p, { ...needs, sniperAmmo: false }, 'pro')).not.toBe('ammo');
    const plan = shoppingPlan(p, needs, 'pro');
    expect(plan.items.filter((i) => i === 'ammo').length).toBe(1);
  });
  test('at its shop, a PRO with a dry sniper draws it and buys a box into it', async () => {
    const m = await Match.create({ players: [{ name: '', isBot: true, difficulty: 'pro' }, { name: 'x', isBot: false }], seed: 4 });
    const s = (m as unknown as { s: { players: Map<number, PlayerState> } }).s;
    m.tick(new Map());
    const me = s.players.get(1)!, r = rifleman(1500);
    me.inv = r.inv; me.hotbar = r.hotbar; me.equipped = 'rifle';
    const shop = buildMap(2)[0].shop;
    m.debugTeleport(1, add(shop, v3(1, 0, 0)));
    let got = -1;
    for (let i = 0; i < 20 * TICK_HZ && got < 0; i++) {
      m.tick(new Map());
      const w = me.inv.weapons.sniper;
      if (w && w.mag + w.spare > 0) got = i / TICK_HZ;
    }
    console.log(`dry sniper restocked after ${got.toFixed(1)} s`);
    expect(got).toBeGreaterThanOrEqual(0);
    m.dispose();
  }, 60_000);
  test('shield broken mid-fight, the shooter 100 m off: drink a shield potion (heal.fightShield)', () => {
    expect(PARAM_RANGES['heal.fightShield.pro']).toBeDefined();
    const p = newPlayer(1, 'p', false, 0, v3());
    for (let i = 0; i < 2; i++) { p.inv.cash += POTIONS.shieldBig.price; expect(buyAt(p, 'potion', { buy: 'shieldBig' }).ok).toBe(true); }
    p.shield = 0;
    const sit = (over: Partial<HealSituation>): HealSituation => ({ me: p, now: 100, diff: 'pro', foe: null, hurtAgo: 0.5, burst: 0, hidingFor: null, coverFirst: false, useReload: false, ...over });
    expect(healPlan(sit({ foe: { dist: 100, eff: 100, reloadLeft: 0 } }), HEAL)).toMatchObject({ act: 'use', item: 'shieldBig' });
    // Close in front of me: no drinking in their face.
    expect(healPlan(sit({ foe: { dist: 10, eff: 100, reloadLeft: 0 } }), HEAL)).toBeNull();
    // Easy/Medium: off.
    expect(healPlan(sit({ diff: 'medium', foe: { dist: 100, eff: 100, reloadLeft: 0 } }), HEAL)).toBeNull();
  });
});

describe('fix 6: Hard holds rifle fire across the water past drive.crossFire', () => {
  const map = buildMap(2);
  const center = { center: v3(0, 2, 0), radius: 14, groundY: 2, goldGen: v3(0, 2, 5), supplyGen: v3(0, 2, -5), potionShop: v3(5, 2, 0), shieldWell: v3(-5, 2, 0) };
  const onIsland = (i: number, fwd: number): Vec3 => {
    const isl = map[i];
    const p = add(isl.center, scale(forward(isl.bunker.facingYaw), fwd));
    return v3(p.x, isl.groundY, p.z);
  };
  const pulls = (d: Difficulty, meAt: Vec3, foeAt: Vec3) => {
    const self = newPlayer(0, 'bot', true, 0, meAt);
    self.inv.weapons.rifle = { mag: 999, spare: 0 };
    self.equipped = 'rifle';
    const enemy = newPlayer(1, 'foe', false, 1, foeAt);
    const exact = lookAt(eyePos(self), v3(enemy.pos.x, enemy.pos.y + 1.2, enemy.pos.z));
    self.yaw = exact.yaw; self.pitch = exact.pitch;
    const others = [1, 2].map((id) => ({ id, island: 1, alive: true, eliminated: false, respawnAt: null, kills: 0 }));
    const view: BotView = {
      now: 100, self, enemies: [enemy], others, map, pieces: [], generators: [0, 0], sealed: [false, false], hurt: [], shots: [], feed: [], loot: [],
      waterY: 0, suddenDeath: false, center: { island: center, gold: 0, bags: 0, steel: 0 },
      groundAt: (x, z) => (Math.hypot(x, z) <= center.radius ? center.groundY : map.some((isl) => dist2D({ x, z }, isl.center) <= isl.radius) ? map[0].groundY : null),
      canPlace: () => ({ ok: false, reason: 'test' }),
    } as BotView;
    const b = new Bot(0, d, mulberry32(5));
    let n = 0;
    for (let k = 0; k < 2 * TICK_HZ; k++) {
      view.now = 100 + k / TICK_HZ;
      self.pos = { ...meAt };
      const inp = b.think(view);
      self.yaw = inp.yaw; self.pitch = inp.pitch;
      if (inp.fire) n++;
    }
    return n;
  };
  test('Hard at the centre, a rival on its island 60+ m off and nobody hitting me: no rifle spray', () => {
    const me = v3(0, 2, -13), foe = onIsland(1, -20);
    expect(dist2D(me, foe)).toBeGreaterThan(60);
    expect(pulls('hard', me, foe)).toBe(0);
  });
  test('Hard on the same (centre) island still shoots at range', () => {
    expect(pulls('hard', v3(0, 2, -13), v3(0, 2, 13))).toBeGreaterThan(0);
  });
});

describe('fix 3b / 4b: no standing still on a bag out of reach, or on a bridge tip with no decks', () => {
  test('walking at a bag 6 s+ without getting closer: given up a while (a bag on a deck it cannot get onto)', () => {
    const b = bot('pro');
    const bagAt = at(3, 24);
    b.nearestLoot = () => bagAt; b.nearestCrate = () => null; b.goTo = () => ({ dir: v3(0, 0, 1) });
    const c = (now: number) => ({ me: { pos: at(3, 13), equipped: 'rifle' }, view: { now } }) as never;
    expect(b.doLoot(c(100)).dir).not.toBeNull();
    expect(b.doLoot(c(103)).dir).not.toBeNull();
    expect(b.doLoot(c(106.5)).dir).toBeNull();
    expect(b.lootBans.length).toBe(1);
  });
  test('idle on a bridge with 0 decks for drive.tipSec: walk back to its island; cut off: swim home unless that death is final', () => {
    expect(PARAM_RANGES['drive.tipSec']).toBeDefined();
    const mk = (stand: number[]) => {
      const b = bot('pro');
      b.nav = { ...b.nav, nodeAt: () => -1, standNodes: () => stand, nodes: [{ center: at(40, 0), groundY: 2, radius: 20 }] };
      b.goTo = (p: Vec3) => ({ dir: v3(Math.sign(p.x), 0, 0) });
      return b;
    };
    const c = (now: number, o: { sd?: boolean; decks?: number } = {}) => ({
      me: { pos: at(10, 0), alive: true, inv: { pieces: { scaffold: o.decks ?? 0 } } }, enemy: null, home: { index: 0, center: at(-40, 0) },
      view: { now, suddenDeath: o.sd ?? false, sealed: [false], groundAt: () => 2 },
    }) as never;
    const idle = { dir: null };
    const b = mk([0]);
    expect(b.tipAct(c(100), idle)).toBeNull();
    expect(b.tipAct(c(100 + DEFAULT_BOT_PARAMS.drive.tipSec + 0.1), idle).dir.x).toBe(1);
    const d = mk([0]);
    d.tipAct(c(100, { decks: 2 }), idle);
    expect(d.tipAct(c(120, { decks: 2 }), idle)).toBeNull();
    const cut = mk([]);
    cut.goTo = () => ({ dir: null });
    cut.tipAct(c(100), idle);
    expect(cut.tipAct(c(110), idle).dir.x).toBeLessThan(0);
    const sd = mk([]);
    sd.goTo = () => ({ dir: null });
    sd.tipAct(c(100, { sd: true }), idle);
    expect(sd.tipAct(c(110, { sd: true }), idle)).toBeNull();
  });
});
