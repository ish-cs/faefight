import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { bestGun } from '../../src/sim/bots/plans';
import { preset } from '../../src/sim/bots/personality';
import { PLAYER } from '../../src/sim/constants';
import { Match } from '../../src/sim/match';
import { newPlayer } from '../../src/sim/player';
import type { Physics } from '../../src/sim/physics';
import type { MatchEvent, PlayerState, Vec3 } from '../../src/sim/types';
import { v3, yawOf } from '../../src/sim/vec';

/**
 * Replay 44dc7b: a Hard bot with an SMG (range 45, fire gate 42.75 m) and a pistol (range 60) was hit 10 times by a
 * pistol from 48-52 m and never fired back: bestGun picked the SMG by preference alone. Now it takes the first gun
 * that reaches. Same replay: a PRO emptied 22 SMG rounds into a spawn-protected player; bots now hold fire on them.
 */
const physicsOf = (m: Match) => (m as unknown as { physics: Physics }).physics;
const playerOf = (m: Match, id: number) => (m as unknown as { s: { players: Map<number, PlayerState> } }).s.players.get(id)!;

/** Two open floor spots `gap` m apart on some island with a clear eye line between. */
function openPair(m: Match, gap: number): [Vec3, Vec3] {
  const ph = physicsOf(m);
  for (const isl of m.def.islands)
    for (let r = 0; r < isl.radius; r += 0.5) for (let a = 0; a < 6.28; a += 0.1) {
      const x = isl.center.x + Math.cos(a) * r, z = isl.center.z + Math.sin(a) * r;
      const y = ph.isGroundAt(x, z), y2 = ph.isGroundAt(x + gap, z);
      if (y === null || y2 === null || Math.abs(y - y2) > 0.05) continue;
      if (ph.raycastStatic(v3(x, y + PLAYER.eyeHeight, z), v3(1, 0, 0), gap, true)) continue;
      return [v3(x, y, z), v3(x + gap, y2, z)];
    }
  throw new Error(`no open pair ${gap} m apart`);
}

/** Hard bot (seat 1, SMG + pistol) vs an idle human (seat 2) `gap` m away who keeps hitting it; bot shots by weapon. */
async function duel(gap: number, opts: { shielded?: boolean } = {}) {
  let bot: Bot | null = null;
  const m = await Match.create({ players: [{ name: '', isBot: true, difficulty: 'hard' }, { name: 'human', isBot: false }], seed: 5 },
    { makeBot: (id, d, rng) => (bot = new Bot(id, d, rng, preset('Rusher'))) });
  m.tick(new Map());
  const [a, b] = openPair(m, gap);
  m.debugGive(1, { weapons: { smg: { mag: 30, spare: 90 }, pistol: { mag: 12, spare: 24 } } });
  const shots: Record<string, number> = {};
  const B = bot! as unknown as { mem: { lastHurtBy: number | null; lastHurtAt: number } };
  for (let i = 0; i < 30 * 6; i++) {
    for (const [id, pos, to] of [[1, a, b], [2, b, a]] as const) {
      m.debugTeleport(id, pos);
      const p = playerOf(m, id);
      p.spawnProtected = false;
      p.invulnUntil = id === 2 && opts.shielded ? Infinity : 0;
      if (i === 0) p.yaw = yawOf({ x: to.x - pos.x, z: to.z - pos.z });
      p.vel = v3();
    }
    const now = (m as unknown as { s: { time: number } }).s.time;
    B.mem.lastHurtBy = 2; B.mem.lastHurtAt = now; // they're shooting at me
    const snap = m.tick(new Map());
    for (const e of snap.events as MatchEvent[]) if (e.type === 'shot' && e.data.by === 1) { const w = String(e.data.weapon); shots[w] = (shots[w] ?? 0) + 1; }
  }
  const equipped = playerOf(m, 1).equipped;
  m.dispose();
  return { shots, equipped };
}

describe('bots: a gun that reaches', () => {
  test('bestGun: the first gun in preference order that reaches, else the longest-reaching one', () => {
    const inv = newPlayer(1, 'a', true, 0, v3()).inv;
    inv.weapons.smg = { mag: 30, spare: 30 };
    inv.weapons.pistol = { mag: 12, spare: 12 };
    expect(bestGun(inv, 50)).toBe('pistol'); // SMG reaches 42.75 m, the pistol 57
    expect(bestGun(inv, 20)).toBe('smg'); // both reach: the SMG
    expect(bestGun(inv, 42)).toBe('smg');
    expect(bestGun(inv, 80)).toBe('pistol'); // nothing reaches: the longest
    inv.weapons.rifle = { mag: 25, spare: 25 };
    expect(bestGun(inv, 50)).toBe('rifle');
    delete inv.weapons.rifle; delete inv.weapons.pistol;
    expect(bestGun(inv, 50)).toBe('smg'); // only gun: hold it (the fire gate holds the shot)
    inv.weapons.shotgun = { mag: 6, spare: 6 };
    expect(bestGun(inv, 50)).toBe('smg'); // SMG out-reaches the shotgun
    expect(bestGun(inv, 5)).toBe('shotgun');
    delete inv.weapons.smg;
    expect(bestGun(inv, 50)).toBe('shotgun');
  });

  test('Hard bot with SMG + pistol hit from 50 m: draws the pistol and fires back', async () => {
    const r = await duel(50);
    expect(r.equipped).toBe('pistol');
    expect(r.shots.pistol ?? 0).toBeGreaterThan(0);
    expect(r.shots.smg ?? 0).toBe(0);
  }, 60_000);

  test('Hard bot with SMG + pistol at 20 m: keeps the SMG and fires it', async () => {
    const r = await duel(20);
    expect(r.equipped).toBe('smg');
    expect(r.shots.smg ?? 0).toBeGreaterThan(0);
  }, 60_000);

  test('no fire at a spawn-protected (invulnerable) target', async () => {
    const r = await duel(20, { shielded: true });
    expect(Object.values(r.shots).reduce((s, n) => s + n, 0)).toBe(0);
  }, 60_000);
});
