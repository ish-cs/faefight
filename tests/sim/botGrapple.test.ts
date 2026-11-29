import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { islandAt, lane, laneAt, landEdge, navNodes } from '../../src/sim/bots/nav';
import { Match } from '../../src/sim/match';
import { GRAPPLE } from '../../src/sim/constants';
import { NO_INPUT } from '../../src/sim/types';
import { nextPurchase, PLAIN_STYLE } from '../../src/sim/bots/plans';
import { newPlayer } from '../../src/sim/player';
import { syncFromInventory } from '../../src/sim/hotbar';
import { v3, yawOf } from '../../src/sim/vec';
import type { Difficulty, Snapshot } from '../../src/sim/types';

/** Seeds of the 4-bot line-up below (PRO is player 1). */
const SEEDS = [1, 2, 3];
const LINEUP: Difficulty[] = ['pro', 'hard', 'hard', 'medium'];

type Buy = { id: number; t: number; cash: number; spare: number };

/**
 * One bot match until `until` s: every hook bought (who, when, the cash it had and its last Bot.spareCash before the
 * buy), seconds a bot could afford a hook ($200+) while its spare cash was short of one, and player 1's first latch or
 * yank at or after `giveAt`, when player 1 is handed $1500 of spare cash at `giveAt` (null: never), and the first deck
 * it lays after that.
 */
async function play(seed: number, giveAt: number | null, until: number) {
  const spare = new Map<number, number>();
  const m = await Match.create({ players: LINEUP.map((d) => ({ name: '', isBot: true, difficulty: d })), seed }, {
    makeBot: (id, d, rng) => {
      const b = new Bot(id, d, rng), f = b.spareCash.bind(b);
      b.spareCash = (c, n) => { const v = f(c, n); spare.set(id, v); return v; };
      return b;
    },
  });
  let snap: Snapshot = m.tick(new Map());
  const had = new Map<number, number>(), cash = new Map<number, number>();
  const buys: Buy[] = [];
  let given = false, used: number | null = null, laid: number | null = null, tightSec = 0, decks = 0;
  for (let i = 0; i < until * 30 && snap.winner === null; i++) {
    if (giveAt !== null && !given && snap.time >= giveAt) { m.debugGive(1, { cash: 1500 }); given = true; }
    snap = m.tick(new Map());
    const n1 = snap.pieces.filter((x) => x.kind === 'scaffold' && x.owner === 1).length;
    if (given && laid === null && n1 > decks) laid = snap.time;
    decks = n1;
    for (const e of snap.events)
      if (given && used === null && e.type === 'grapple' && e.data.by === 1 && (e.data.phase === 'latch' || e.data.phase === 'yank')) used = snap.time;
    for (const p of snap.players) {
      const n = p.inv.grapples ?? 0;
      if (n > (had.get(p.id) ?? 0) && p.alive) buys.push({ id: p.id, t: Math.round(snap.time), cash: cash.get(p.id) ?? 0, spare: Math.round(spare.get(p.id) ?? 0) });
      had.set(p.id, n);
      const total = p.inv.cash + p.vault.cash;
      if (p.alive && total >= GRAPPLE.price && (spare.get(p.id) ?? 0) < GRAPPLE.price) tightSec += 1 / 30;
      cash.set(p.id, total);
    }
  }
  m.dispose();
  return { buys, used, laid, tightSec };
}

describe('bots and the grappling hook', () => {
  // At $200 a hook is bought by wealth (bots/bot.ts hookWant: only out of spare cash), never on tight cash early.
  // (Replaces "bots buy and use a hook within 10 min in >= 60% of games", which encoded the old $90 early-hook buying.)
  test('cash-tight early: in the first 3:00 a bot that can afford a hook but has no spare cash for one never buys it', async () => {
    const lines: string[] = [];
    let tight = 0;
    for (const seed of SEEDS) {
      const r = await play(seed, null, 180);
      tight += r.tightSec;
      for (const b of r.buys) lines.push(`seed ${seed}: ${JSON.stringify(b)}${b.spare < GRAPPLE.price ? ' [FAIL: tight]' : ''}`);
    }
    console.log(`early hook buys (${tight.toFixed(0)} bot-seconds affordable but tight):\n  ${lines.join('\n  ')}`);
    // Not vacuous: bots spent a good while able to pay $200 with the cash spoken for (decks, heals, seal kit).
    expect(tight).toBeGreaterThan(60);
    const bad = lines.filter((l) => l.endsWith('[FAIL: tight]'));
    expect(bad, bad.join('; ')).toEqual([]);
  }, 600_000);

  // Within 90 s it uses the hook, or lays the decks that finish its bridge instead (bot.ts finishBridge: a short gap its
  // decks close is bridged, not hooked over; seeds 1-2 do that, v5 hooked over at 115 s / 86 s with the decks in hand).
  test('rich (handed $1500 spare at 1:00, hunting the others): the PRO buys a hook within 60 s and, within 90 s, uses it or bridges with its decks', async () => {
    const GIVE = 60;
    const lines: string[] = [];
    for (const seed of SEEDS) {
      const r = await play(seed, GIVE, GIVE + 90);
      const bought = r.buys.find((b) => b.id === 1 && b.t >= GIVE)?.t ?? null;
      const ok = bought !== null && bought - GIVE <= 60 && (r.used !== null && r.used - GIVE <= 90 || r.laid !== null && r.laid - GIVE <= 90);
      lines.push(`seed ${seed}: bought ${bought?.toFixed(0)} s, first latch/yank ${r.used?.toFixed(0)} s, first deck ${r.laid?.toFixed(0)} s${ok ? '' : ' [FAIL]'}`);
    }
    console.log(`rich PRO hook:\n  ${lines.join('\n  ')}`);
    const bad = lines.filter((l) => l.endsWith('[FAIL]'));
    expect(bad, bad.join('; ')).toEqual([]);
  }, 600_000);

  test('never strands itself: PRO vs a passive opponent, seed 1 (it used to hook to the center with its last hook and stay there)', async () => {
    const m = await Match.create({ players: [{ name: '', isBot: true, difficulty: 'pro' }, { name: '', isBot: true, difficulty: 'easy' }], seed: 1 },
      { makeBot: (id, d, rng) => (id === 1 ? new Bot(id, d, rng) : { think: (v) => ({ ...NO_INPUT, yaw: v.self.yaw, pitch: v.self.pitch }) }) });
    let snap: Snapshot = m.tick(new Map());
    // At $200 a hook is bought only out of spare cash (bots/bot.ts hookWant), so a fresh PRO never carries one in this
    // 2-3 min game. Rich from the start instead (deterministic): it buys hooks and uses them, and must not strand itself.
    m.debugGive(1, { cash: 1500 });
    let offSince: number | null = null, worst = 0, hooks = 0;
    for (let i = 0; i < 12 * 60 * 30 && snap.winner === null; i++) {
      snap = m.tick(new Map());
      const p = snap.players[0];
      for (const e of snap.events) if (e.type === 'grapple' && e.data.by === 1 && e.data.phase === 'latch') hooks++;
      // Off every player island with no hook left: on the center or a bridge, the way a stranded bot sat.
      const off = p.alive && islandAt(m.map, p.pos) < 0 && !(p.inv.grapples ?? 0);
      if (!off) offSince = null;
      else { offSince ??= snap.time; worst = Math.max(worst, snap.time - offSince); }
    }
    m.dispose();
    console.log(`seed 1 PRO vs passive: winner ${snap.winner} at ${(snap.time / 60).toFixed(1)} min, ${hooks} hooks, longest hookless off-island stretch ${worst.toFixed(0)} s`);
    expect(hooks).toBeGreaterThan(0);
    expect(worst).toBeLessThan(60);
    expect(snap.winner).toBe(1);
  }, 600_000);

  test('cut off on the center with cash: buys a hook from the seller and hooks home, without dying', async () => {
    let bot: Bot | null = null;
    const m = await Match.create({ players: [{ name: '', isBot: true, difficulty: 'pro' }, { name: '', isBot: true, difficulty: 'easy' }], seed: 1 },
      { makeBot: (id, d, rng) => (id === 1 ? (bot = new Bot(id, d, rng)) : { think: (v) => ({ ...NO_INPUT, yaw: v.self.yaw, pitch: v.self.pitch }) }) });
    let snap: Snapshot = m.tick(new Map());
    const c = m.def.center;
    m.debugTeleport(1, { x: c.goldGen.x, y: c.goldGen.y + 0.1, z: c.goldGen.z });
    m.debugGive(1, { cash: 400 });
    const home = m.map[snap.players[0].island];
    let bought = false, homeAt: number | null = null;
    for (let i = 0; i < 90 * 30 && homeAt === null; i++) {
      snap = m.tick(new Map());
      const p = snap.players[0];
      if ((p.inv.grapples ?? 0) > 0) bought = true;
      if (p.alive && Math.hypot(p.pos.x - home.center.x, p.pos.z - home.center.z) < home.radius) homeAt = snap.time;
    }
    m.dispose();
    console.log(`cut off on the center: bought a hook ${bought}, home at ${homeAt?.toFixed(1)} s, deaths ${snap.players[0].deaths}, last note ${bot!.hookNote?.text}`);
    expect(bought).toBe(true);
    expect(homeAt).not.toBeNull();
    expect(snap.players[0].deaths).toBe(0);
  }, 300_000);
});

describe('a crossing hook never takes the decks\' last slot (plans.ts nextPurchase)', () => {
  // Mixed seed 60 (471 s freeze): a PRO with $2000 banked, one free hotbar slot and no decks bought the crossing hook
  // into it; with no slot left for decks it could neither bridge the 18-deck gap nor buy for it, and sat at its
  // generator for 8 minutes.
  // Seed 60's hotbar: pistol, medkit, smoke, flash, metal, wood, sandbags, steel = 8 of 9 (no flash: 2 free).
  const pro = (free: 1 | 2, scaffolds = 0) => {
    const p = newPlayer(1, 'p', true, 0, v3());
    p.inv.cash = 2000; p.inv.medkits = 1; p.inv.smokes = 2; p.inv.flashes = free === 1 ? 1 : 0;
    p.inv.weapons.pistol = { mag: 12, spare: 24 }; p.equipped = 'pistol';
    p.inv.pieces = { metal: 1, wood: 1, sandbags: 11, steel: 2, ...(scaffolds ? { scaffold: scaffolds } : {}) };
    p.hotbar.fill(null);
    syncFromInventory(p.hotbar, p.inv);
    return p;
  };
  const needs = { scaffolds: 18, kit: 3, charge: false, medkits: 1, grapple: 'cross' as const };
  test('one free slot, no decks: the decks first', () => {
    const p = pro(1);
    expect(p.hotbar.filter((x) => x === null).length).toBe(1);
    expect(nextPurchase(p, needs, 'pro', PLAIN_STYLE)).toBe('scaffold');
  });
  test('two free slots, or decks already carried: the hook first, as before', () => {
    const two = pro(2);
    expect(two.hotbar.filter((x) => x === null).length).toBe(2);
    expect(nextPurchase(two, needs, 'pro', PLAIN_STYLE)).toBe('grapple');
    const decks = pro(2, 4);
    expect(decks.hotbar.filter((x) => x === null).length).toBe(1); // the decks took the second free slot
    expect(nextPurchase(decks, needs, 'pro', PLAIN_STYLE)).toBe('grapple');
  });
});

describe('hook or decks (bots/bot.ts finishBridge, needs)', () => {
  // Replay 4146f0: a PRO carrying the 4 decks its 4-deck gap to the centre needed hooked over instead, died there with
  // them and never finished the stub; it bought 34 decks in that game and laid 2.
  /** Harbor seed 1, a PRO (player 1) and `n - 1` passive players; `left` decks short of a laid bridge to the centre. */
  async function setup(n: number, left: number | null, give: Parameters<Match['debugGive']>[1]) {
    const m = await Match.create({ players: Array.from({ length: n }, (_, i) => ({ name: '', isBot: true, difficulty: i ? 'easy' as const : 'pro' as const })), map: 'harbor', seed: 1 },
      { makeBot: (id, d, rng) => (id === 1 ? new Bot(id, d, rng) : { think: (v) => ({ ...NO_INPUT, yaw: v.self.yaw, pitch: v.self.pitch }) }) });
    m.tick(new Map());
    if (left !== null) {
      const nodes = navNodes(m.def.islands, m.def.center), C = m.def.islands.length, l = lane(nodes, 0, C), rotY = yawOf(l.dir);
      const s0 = landEdge(nodes[0]) + 1.5, total = Math.ceil((l.length - landEdge(nodes[C]) - s0) / 4) + 1;
      for (let k = 0; k < total - left; k++) { const c = laneAt(l, s0 + 4 * k); m.debugPlacePiece('scaffold', v3(c.x, 2, c.z), rotY, 1); }
    }
    m.debugGive(1, give);
    return m;
  }
  /** `secs` s: hook fires by player 1, decks it laid, most decks carried before its first hook fire. */
  function run(m: Match, secs: number) {
    let snap: Snapshot = m.tick(new Map());
    const mine = () => snap.pieces.filter((p) => p.kind === 'scaffold' && p.owner === 1).length;
    const start = mine(), fires: number[] = [];
    let carried = 0;
    for (let i = 0; i < secs * 30; i++) {
      snap = m.tick(new Map());
      for (const e of snap.events) if (e.type === 'grapple' && e.data.by === 1 && e.data.phase === 'fire') fires.push(+snap.time.toFixed(1));
      if (!fires.length) carried = Math.max(carried, snap.players[0].inv.pieces.scaffold ?? 0);
    }
    const laid = mine() - start;
    m.dispose();
    return { fires, laid, carried };
  }

  test('carrying the decks that finish a short gap (3 to go, 2 hooks): lays them, never hooks over', async () => {
    const r = run(await setup(2, 3, { pieces: { scaffold: 3 }, grapples: 2 }), 40);
    console.log(`short gap: ${JSON.stringify(r)}`);
    expect(r.fires).toEqual([]); // before the fix: hooked over at 8.5 s with the 3 decks in hand
    expect(r.laid).toBeGreaterThanOrEqual(3);
  }, 300_000);

  test('crossing by hook over a long gap (8 players, 10 decks to the centre, 2 hooks, $1500): stocks only the decks that get it in reach', async () => {
    const r = run(await setup(8, null, { grapples: 2, cash: 1500 }), 60);
    console.log(`long gap: ${JSON.stringify(r)}`);
    expect(r.fires.length).toBeGreaterThan(0);
    // 5 decks get it within hook reach of the centre (preDecks); before the fix it bought the whole 10-deck bridge first.
    expect(r.carried).toBeLessThanOrEqual(5);
  }, 300_000);
});
