import { describe, expect, test } from 'vitest';
import { CHARGE, ECONOMY, LIFECYCLE, MAP, MEDKIT, PIECES, PLAYER, WEAPONS } from '../../src/sim/constants';
import { nextPurchase, PLAIN_STYLE } from '../../src/sim/bots/plans';
import { newPlayer } from '../../src/sim/player';
import { buildMapDef, VAULT_HALF, withinWalls, type IslandLayout, type MapTemplate } from '../../src/sim/map';
import { Match } from '../../src/sim/match';
import { Physics } from '../../src/sim/physics';
import { freeSpawnSpot } from '../../src/sim/lifecycle';
import { atOwnVault, vaultUpgradePrice } from '../../src/sim/vault';
import { VAULT, withParams } from '../../src/sim/bots/params';
import { Bot } from '../../src/sim/bots/bot';
import { NO_INPUT, type Difficulty, type PieceKind, type PlayerInput, type Snapshot } from '../../src/sim/types';
import { add, dist2D, forward, rotateY, scale, sub, v3 } from '../../src/sim/vec';
import type { Vec3 } from '../../src/sim/types';

/** Vault position in bunker-local space (x lateral, z: + toward the back wall). */
const local = (isl: IslandLayout, p: Vec3) => rotateY(sub(p, isl.bunker.center), -isl.bunker.facingYaw);
/** Standing spot in front of the vault, on the bunker floor. */
const atVaultSpot = (isl: IslandLayout) => add(isl.vault, scale(forward(isl.bunker.facingYaw), 0.9));

describe('vault inside the bunker: placement on every map', () => {
  const half = MAP.bunker.interior / 2;
  for (const template of ['harbor', 'yard'] as MapTemplate[])
    for (const n of [2, 3, 4, 6, 8])
      test(`${template} ×${n}: on the floor at the back wall, clear of doors / slits / spawn, usable from the spawn`, async () => {
        const def = buildMapDef(n, template, 7);
        const ph = await Physics.create(def);
        try {
          for (const isl of def.islands) {
            const l = local(isl, isl.vault);
            // On the floor, inside the room, flush with the back wall (+Z), centred between the two back slits.
            expect(isl.vault.y).toBe(isl.groundY);
            expect(withinWalls(isl, isl.vault)).toBe(true);
            expect(Math.abs(l.x)).toBeLessThan(1e-6);
            expect(l.z + VAULT_HALF.z).toBeLessThanOrEqual(half + 1e-6);
            expect(l.z - VAULT_HALF.z).toBeGreaterThan(0.5);
            // Back-wall slits sit at lateral ±outer/4 (0.6 wide) and start at slit.y0: the safe is narrower and lower.
            const outer = MAP.bunker.interior + 2 * MAP.bunker.wall;
            expect(VAULT_HALF.x).toBeLessThan(outer / 4 - MAP.bunker.slit.width / 2);
            expect(2 * VAULT_HALF.y).toBeLessThan(MAP.bunker.slit.y0);
            // Clear of every doorway (a player-wide lane through each stays open).
            for (const d of isl.bunker.doorways) expect(dist2D(d.center, isl.vault)).toBeGreaterThan(VAULT_HALF.x + MAP.bunker.doorWidth / 2 + PLAYER.radius);
            // The spawn spot is free and the vault is in reach from it, inside the walls.
            const sp = freeSpawnSpot(ph, isl);
            expect(dist2D(sp, isl.spawn)).toBeLessThan(1e-6);
            expect(atOwnVault({ pos: sp }, isl)).toBe(true);
            // Not usable from outside the back wall, though that is within the use radius.
            const behind = add(isl.bunker.center, rotateY(v3(0, 0, half + MAP.bunker.wall + PLAYER.radius + 0.05), isl.bunker.facingYaw));
            expect(dist2D(behind, isl.vault)).toBeLessThan(ECONOMY.interactRadius);
            expect(atOwnVault({ pos: behind }, isl)).toBe(false);
          }
        } finally { ph.dispose?.(); }
      });
});

const humans = { players: [{ name: 'you', isBot: false }, { name: 'friend', isBot: false }] };
const inputs = (id: number, i: Partial<PlayerInput>) => new Map([[id, { ...NO_INPUT, ...i }]]);

describe('vault inside the bunker: rules', () => {
  test('items go in and out only at the vault; remote (Lv2) deposits take cash only', async () => {
    const m = await Match.create(humans);
    const isl = m.map[0];
    m.debugGive(1, { cash: 2000, charges: 2, medkits: 2 });
    m.debugTeleport(1, atVaultSpot(isl));
    m.tick(new Map());
    let snap = m.tick(inputs(1, { vault: { deposit: { charges: 1 } } }));
    expect(snap.players[0].vault.charges).toBe(1);
    // Behind the back wall: within the use radius of the safe, but outside the bunker.
    const behind = add(isl.bunker.center, rotateY(v3(0, 0, MAP.bunker.interior / 2 + MAP.bunker.wall + PLAYER.radius + 0.1), isl.bunker.facingYaw));
    m.debugTeleport(1, behind);
    for (let i = 0; i < 40; i++) m.tick(new Map()); // past the 1 s busy time
    snap = m.tick(inputs(1, { vault: { withdraw: { charges: 1 } } }));
    expect(snap.players[0].vault.charges).toBe(1);
    expect(snap.players[0].inv.charges).toBe(1);
    // Buy Lv2 (remote) at the vault, then from the yard: cash goes in, items don't.
    m.debugTeleport(1, atVaultSpot(isl));
    for (let i = 0; i < 40; i++) m.tick(new Map());
    snap = m.tick(inputs(1, { vault: { upgrade: true } }));
    expect(snap.players[0].vaultLevel).toBe(2);
    m.debugTeleport(1, add(isl.center, scale(forward(isl.bunker.facingYaw), 2)));
    for (let i = 0; i < 40; i++) m.tick(new Map());
    const v0 = snap.players[0].vault.cash;
    snap = m.tick(inputs(1, { vault: { deposit: { medkits: 1 } } }));
    expect(snap.players[0].vault.medkits).toBe(0);
    snap = m.tick(inputs(1, { vault: { deposit: { cash: 100 } } }));
    expect(snap.players[0].vault.cash).toBeGreaterThanOrEqual(v0 + 100);
    for (let i = 0; i < 40; i++) m.tick(new Map());
    snap = m.tick(inputs(1, { vault: { withdraw: { cash: 50 } } }));
    expect(snap.players[0].vault.cash).toBeGreaterThanOrEqual(v0 + 100);
    // Back at the vault: the withdraw works.
    m.debugTeleport(1, atVaultSpot(isl));
    for (let i = 0; i < 40; i++) m.tick(new Map());
    snap = m.tick(inputs(1, { vault: { withdraw: { charges: 1 } } }));
    expect([snap.players[0].vault.charges, snap.players[0].inv.charges]).toEqual([0, 2]);
    m.dispose();
  });
});

/** Plug all three doorways of island `isl` from outside (owner = the sieger), like botTrapped.test.ts. */
function seal(m: Match, isl: IslandLayout, kind: PieceKind, owner: number) {
  return isl.bunker.doorways.map((d) => {
    const out = forward(d.yaw), off = MAP.bunker.wall / 2 + PIECES[kind].d / 2 + 0.05;
    return m.debugPlacePiece(kind, v3(d.center.x + out.x * off, d.center.y - 0.01, d.center.z + out.z * off), d.yaw, owner);
  });
}

/** Kill player `id`, seal its bunker in steel, run to the trapped respawn. */
function trappedRespawn(m: Match, id: number, sieger: number): Snapshot {
  const isl = m.map[m.tick(new Map()).players.find((p) => p.id === id)!.island];
  m.debugKill(id);
  seal(m, isl, 'steel', sieger);
  let snap = m.tick(new Map());
  for (let i = 0; i < 30 * (LIFECYCLE.respawnSec + 1) && !snap.players.find((p) => p.id === id)!.alive; i++) snap = m.tick(new Map());
  expect(snap.players.find((p) => p.id === id)!.breakoutUntil).not.toBeNull();
  return snap;
}

describe('trapped respawn with a charge stored in the vault', () => {
  test('a human grabs it, blasts the steel plug in the front doorway and escapes inside the window', async () => {
    const m = await Match.create({ ...humans, seed: 3 });
    const isl = m.map[0];
    m.debugGive(1, { charges: 1, medkits: 1 });
    m.debugTeleport(1, atVaultSpot(isl));
    m.tick(new Map());
    m.tick(inputs(1, { vault: { deposit: { charges: 1, medkits: 1 }, loadout: { items: { medkit: 1 }, keep: 0, buy: false } } }));
    let snap = trappedRespawn(m, 1, 2);
    const me = () => snap.players.find((p) => p.id === 1)!;
    const t0 = snap.time;
    // The respawn loadout still restocks into a sealed bunker (the medkit); the charge it doesn't list stays in the
    // vault: you walk over and take it.
    expect([me().inv.medkits, me().inv.charges, me().vault.charges, me().vault.medkits]).toEqual([1, 0, 1, 0]);
    // From the spawn spot: take the charge (the vault is in reach), wait out the 1 s busy time, place it on the
    // front plug the spawn faces, step back to the vault, wait for the blast.
    snap = m.tick(inputs(1, { yaw: me().yaw, vault: { withdraw: { charges: 1 } } }));
    expect(me().inv.charges).toBe(1);
    while (me().busyUntil > snap.time) snap = m.tick(inputs(1, { yaw: me().yaw }));
    snap = m.tick(inputs(1, { yaw: me().yaw, placeCharge: true }));
    expect(me().inv.charges).toBe(0);
    m.debugTeleport(1, atVaultSpot(isl));
    let escaped = false;
    while (snap.time < t0 + LIFECYCLE.breakoutSec && !escaped && !me().eliminated) {
      snap = m.tick(new Map());
      escaped ||= snap.events.some((e) => e.type === 'escaped' && e.data.player === 1);
    }
    expect(escaped).toBe(true);
    expect(snap.time - t0).toBeLessThan(CHARGE.fuseSec + 2);
    expect(me().alive && !me().eliminated).toBe(true);
    m.dispose();
  });

  test('control: the same steel seal with an empty vault eliminates', async () => {
    const m = await Match.create({ ...humans, seed: 3 });
    let snap = trappedRespawn(m, 1, 2);
    for (let i = 0; i < 30 * (LIFECYCLE.breakoutSec + 1); i++) snap = m.tick(new Map());
    expect(snap.players.find((p) => p.id === 1)!.eliminated).toBe(true);
    m.dispose();
  });
});

describe('bots and the vault inside the bunker', () => {
  const bots = (d: Difficulty) => ({ players: [{ name: 'b', isBot: true, difficulty: d }, { name: 'h', isBot: false }], seed: 5 });

  for (const d of ['easy', 'medium', 'hard', 'pro'] as Difficulty[]) {
    test(`${d}: trapped with a stored charge, grabs it and blasts out of an all-steel seal`, async () => {
      const m = await Match.create(bots(d));
      const isl = m.map[0];
      for (let i = 0; i < 30; i++) m.tick(new Map());
      // Store the charge the way a player would: at the vault.
      m.debugGive(1, { charges: 1 });
      m.debugTeleport(1, atVaultSpot(isl));
      (m as unknown as { s: { players: Map<number, { vault: { charges: number }; inv: { charges: number } }> } }).s.players.get(1)!.inv.charges = 0;
      (m as unknown as { s: { players: Map<number, { vault: { charges: number } }> } }).s.players.get(1)!.vault.charges = 1;
      let snap = trappedRespawn(m, 1, 2);
      const me = () => snap.players.find((p) => p.id === 1)!;
      const t0 = snap.time;
      let escaped = false;
      while (snap.time < t0 + LIFECYCLE.breakoutSec + 0.5 && !escaped && !me().eliminated) {
        snap = m.tick(new Map());
        escaped ||= snap.events.some((e) => e.type === 'escaped' && e.data.player === 1);
      }
      expect(me().vault.charges).toBe(0);
      expect(escaped).toBe(true);
      m.dispose();
    });
  }

  for (const d of ['hard', 'pro'] as Difficulty[]) {

    // This life's stash rolls forced on (Hard rolls 0.85 / 0.8 per life; the tier test below checks the chances):
    // the test is about the trips, not the dice. With cash banked the respawn restock buys the loadout's medkits
    // (VaultParams.buy), so no medkit is stored: it would only be pulled out at the respawn and put back (replay 7430d6).
    test(`${d}: rich at home, buys a charge and stores it in the vault; no medkit churn while the restock covers it`, async () => {
      const P = withParams({ [`vault.stashCharge.${d}`]: 1, [`vault.stashMed.${d}`]: 1 });
      const m = await Match.create(bots(d), { makeBot: (id, diff, rng) => new Bot(id, diff, rng, undefined, P) });
      for (let i = 0; i < 30; i++) m.tick(new Map());
      m.debugGive(1, { cash: 5000 });
      let snap = m.tick(new Map());
      const me = () => snap.players.find((p) => p.id === 1)!;
      for (let i = 0; i < 30 * 90 && !(me().vault.charges > 0); i++) snap = m.tick(new Map());
      expect(me().vault.charges).toBe(1);
      for (let i = 0; i < 30 * 20; i++) snap = m.tick(new Map());
      expect(me().vault.cash).toBeGreaterThan(VAULT.medkits[d] * MEDKIT.price);
      expect(me().vault.medkits).toBe(0);
      m.dispose();
    });
  }

  // User rule (2026-11-30): no fixed $ sum. An intelligent player buys what this trip needs (ammo, the first heal, a
  // first smoke, the seal kit, the crossing's decks) and stashes what's left. Replay 7430d6: turtles bought metal every
  // visit and no bot stored a charge in 730 s, so a good judge stashes before a turtle's building pieces; a weaker judge
  // counts those wants as needs and stashes only after them.
  test('the stash charge comes from the surplus after this trip\'s needs, no fixed sum', () => {
    const p = newPlayer(1, 'p', false, 0, v3());
    p.inv.weapons.smg = { mag: 30, spare: 90 };
    p.equipped = 'smg';
    p.inv.pieces.metal = 3;
    const turtle = { ...PLAIN_STYLE, buildFirst: true };
    const needs = { scaffolds: 0, kit: 3, charge: false, stashCharge: true, stashFirst: true };
    // Kit in hand, no crossing: exactly the charge's price spare is enough (no fixed sum on top).
    p.inv.cash = CHARGE.price;
    expect(nextPurchase(p, needs, 'hard', PLAIN_STYLE)).toBe('charge');
    expect(nextPurchase(p, needs, 'pro', PLAIN_STYLE)).toBe('charge');
    // A builder's pieces are a need too, what a strong player funds first (botBuildTiers: Hard built 147 < 1.8x Easy
    // with the charge ahead of them): the pieces first, the charge from what's left after them.
    const builder = { ...needs, build: { metal: 6 } };
    expect(nextPurchase(p, builder, 'hard', turtle)).toBe('metal');
    expect(nextPurchase(p, { ...builder, stashFirst: false }, 'hard', turtle)).toBe('metal');
    p.inv.pieces.metal = 9;
    expect(nextPurchase(p, builder, 'hard', turtle)).toBe('charge');
    expect(nextPurchase(p, { ...builder, stashFirst: false }, 'hard', turtle)).toBe('charge');
    // So is the first gun upgrade (the SMG here): its price stays spare before the charge.
    p.inv.weapons = { pistol: { mag: 12, spare: 36 } } as typeof p.inv.weapons;
    p.equipped = 'pistol';
    p.hotbar = ['pistol', null, null, null, null, null, null, null, null];
    expect(nextPurchase(p, needs, 'pro', PLAIN_STYLE)).not.toBe('charge');
    p.inv.cash = CHARGE.price + WEAPONS.smg.price;
    expect(nextPurchase(p, needs, 'pro', PLAIN_STYLE)).toBe('charge');
    p.inv.weapons = { smg: { mag: 30, spare: 90 } } as typeof p.inv.weapons;
    p.equipped = 'smg';
    p.inv.cash = CHARGE.price;
    p.inv.pieces.metal = 3;
    // The crossing's decks are a need: they come first, the charge once they're bought and cash is left over.
    const cross = { ...needs, scaffolds: 10 };
    p.inv.cash = CHARGE.price + 10 * PIECES.scaffold.price - 1;
    expect(nextPurchase(p, cross, 'hard', PLAIN_STYLE)).toBe('scaffold');
    p.inv.cash += 1;
    expect(nextPurchase(p, cross, 'hard', PLAIN_STYLE)).toBe('charge');
    p.inv.pieces.scaffold = 10;
    p.inv.cash = CHARGE.price;
    expect(nextPurchase(p, cross, 'hard', PLAIN_STYLE)).toBe('charge');
    p.inv.pieces.scaffold = 0;
    // The seal kit is a need: cash for the kit only, no charge.
    p.inv.pieces.metal = 0;
    p.inv.cash = CHARGE.price + 3 * PIECES.metal.price - 1;
    expect(nextPurchase(p, needs, 'hard', PLAIN_STYLE)).toBe('metal');
    p.inv.cash += 1;
    expect(nextPurchase(p, needs, 'hard', PLAIN_STYLE)).toBe('charge');
    // So is the first heal: its price stays spare too; with the surplus, it is bought first on the same visit.
    const heal = { ...needs, medkits: 1 };
    expect(nextPurchase(p, heal, 'hard', PLAIN_STYLE)).toBe('medkit');
    p.inv.medkits = 1;
    p.inv.cash -= MEDKIT.price;
    expect(nextPurchase(p, heal, 'hard', PLAIN_STYLE)).toBe('metal');
    p.inv.medkits = 0;
    p.inv.cash += 2 * MEDKIT.price;
    expect(nextPurchase(p, heal, 'hard', PLAIN_STYLE)).toBe('medkit');
    p.inv.medkits = 1;
    p.inv.cash -= MEDKIT.price;
    expect(nextPurchase(p, heal, 'hard', PLAIN_STYLE)).toBe('charge');
  });

  test('stashJudge: Hard and PRO judge their needs well, Easy and Medium count their wants too', () => {
    expect(VAULT.stashJudge).toEqual({ easy: false, medium: false, hard: true, pro: true });
  });

  // Replay 7430d6: a Hard bot bought vault Lv2 for $250 at ~$530 and later died sealed in with no charge stored.
  test('the vault upgrade waits until the breakout charge is stored (or its price is spare too)', async () => {
    const P = withParams({ 'vault.stashCharge.hard': 1 });
    const m = await Match.create(bots('hard'), { makeBot: (id, diff, rng) => new Bot(id, diff, rng, undefined, P) });
    const bot = (m as unknown as { bots: Map<number, Bot> }).bots.get(1)!;
    const snap = m.tick(new Map());
    const me = structuredClone(snap.players.find((p) => p.id === 1)!);
    me.inv.medkits = 1;
    const price = vaultUpgradePrice(1)!;
    me.vault.cash = 0; me.inv.cash = price + VAULT.upgradeAt.hard + 30;
    expect(bot.wantsVaultUpgrade(me)).toBe(false);
    me.vault.charges = 1;
    expect(bot.wantsVaultUpgrade(me)).toBe(true);
    me.vault.charges = 0; me.inv.cash += CHARGE.price;
    expect(bot.wantsVaultUpgrade(me)).toBe(true);
    m.dispose();
  });

  test('every tier may store and grab; tiers differ in how often and how fast', () => {
    const v = VAULT;
    const order = ['easy', 'medium', 'hard', 'pro'] as const;
    for (let k = 0; k < order.length; k++) {
      expect(v.stashCharge[order[k]]).toBeGreaterThan(0);
      expect(v.stashMed[order[k]]).toBeGreaterThan(0);
      if (k > 0) {
        expect(v.stashCharge[order[k]]).toBeGreaterThan(v.stashCharge[order[k - 1]]);
        expect(v.grabSec[order[k]]).toBeLessThan(v.grabSec[order[k - 1]]);
      }
    }
    expect(v.stashCharge.pro).toBe(1);
  });
});
