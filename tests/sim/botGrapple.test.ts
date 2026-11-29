import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { islandAt } from '../../src/sim/bots/nav';
import { Match } from '../../src/sim/match';
import { NO_INPUT } from '../../src/sim/types';
import type { Difficulty, Snapshot } from '../../src/sim/types';

/** Seeds of the 4-bot line-up below (PRO is player 1). */
const SEEDS = [1, 2, 3];
const LINEUP: Difficulty[] = ['pro', 'hard', 'hard', 'medium'];

/**
 * One bot match until `until` s: every hook bought (who, when) and player 1's first latch or yank at or after `giveAt`,
 * when player 1 is handed $1500 of spare cash at `giveAt` (null: never).
 */
async function play(seed: number, giveAt: number | null, until: number) {
  const m = await Match.create({ players: LINEUP.map((d) => ({ name: '', isBot: true, difficulty: d })), seed });
  let snap: Snapshot = m.tick(new Map());
  const had = new Map<number, number>();
  const buys: { id: number; t: number }[] = [];
  let given = false, used: number | null = null;
  for (let i = 0; i < until * 30 && snap.winner === null; i++) {
    if (giveAt !== null && !given && snap.time >= giveAt) { m.debugGive(1, { cash: 1500 }); given = true; }
    snap = m.tick(new Map());
    for (const e of snap.events)
      if (given && used === null && e.type === 'grapple' && e.data.by === 1 && (e.data.phase === 'latch' || e.data.phase === 'yank')) used = snap.time;
    for (const p of snap.players) {
      const n = p.inv.grapples ?? 0;
      if (n > (had.get(p.id) ?? 0) && p.alive) buys.push({ id: p.id, t: snap.time });
      had.set(p.id, n);
    }
  }
  m.dispose();
  return { buys, used };
}

describe('bots and the grappling hook', () => {
  // At $200 a hook is bought by wealth (bots/bot.ts hookWant: only out of spare cash), never early on tight cash.
  // (Replaces "bots buy and use a hook within 10 min in >= 60% of games", which encoded the old $90 early-hook buying.)
  test('cash-tight early: no bot buys a hook in the first 2:00 (it bridges instead)', async () => {
    const lines: string[] = [];
    for (const seed of SEEDS) {
      const r = await play(seed, null, 120);
      lines.push(`seed ${seed}: hooks bought ${JSON.stringify(r.buys)}`);
    }
    console.log(`early hook buys:\n  ${lines.join('\n  ')}`);
    expect(lines.filter((l) => !l.endsWith('[]'))).toEqual([]);
  }, 600_000);

  test('rich (handed $1500 spare at 1:00, hunting the others): the PRO buys a hook within 60 s and uses it within 90 s', async () => {
    const GIVE = 60;
    const lines: string[] = [];
    for (const seed of SEEDS) {
      const r = await play(seed, GIVE, GIVE + 90);
      const bought = r.buys.find((b) => b.id === 1 && b.t >= GIVE)?.t ?? null;
      const ok = bought !== null && bought - GIVE <= 60 && r.used !== null && r.used - GIVE <= 90;
      lines.push(`seed ${seed}: bought ${bought?.toFixed(0)} s, first latch/yank ${r.used?.toFixed(0)} s${ok ? '' : ' [FAIL]'}`);
    }
    console.log(`rich PRO hook:\n  ${lines.join('\n  ')}`);
    expect(lines.filter((l) => l.endsWith('[FAIL]'))).toEqual([]);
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
