import { describe, expect, test } from 'vitest';
import { InterestManager } from '../../src/net/interest';
import { SnapshotDecoder, SnapshotEncoder } from '../../src/net/snapshotCodec';
import { buildMap, type IslandLayout } from '../../src/sim/map';
import { Match } from '../../src/sim/match';
import type { MatchSetup } from '../../src/sim/matchApi';
import { newPlayer } from '../../src/sim/player';
import type { PlayerState, Snapshot, Vec3 } from '../../src/sim/types';
import { add, rotateY, v3 } from '../../src/sim/vec';
import { revealIds } from '../../src/client/characters/revealOutline';

/** Sudden-death reveal: every living player is outlined through walls on every screen, and bots know it too. */

type View = { revealed?: { id: number; pos: Vec3 }[]; enemies: PlayerState[] };
const viewOf = (m: Match, id: number): View => (m as any).botView((m as any).s.players.get(id));
const tickN = (m: Match, n: number) => { let s!: Snapshot; for (let i = 0; i < n; i++) s = m.tick(new Map()); return s; };
const humans = (n: number, team?: (i: number) => number): MatchSetup['players'] =>
  Array.from({ length: n }, (_, i) => ({ name: `P${i + 1}`, isBot: false, ...(team ? { team: team(i) } : {}) }));

describe('sudden-death reveal: bot view', () => {
  test('off before sudden death; every living rival (not me, not the dead) once it starts', async () => {
    const m = await Match.create({ players: humans(4), seed: 3 });
    let snap = tickN(m, 2);
    expect(snap.suddenDeath).toBe(false);
    expect(viewOf(m, 1).revealed).toBeUndefined();
    expect(revealIds(snap, 1).size).toBe(0);
    (m as any).s.time = (m as any).settings.suddenDeathSec;
    snap = tickN(m, 1);
    expect(snap.suddenDeath).toBe(true);
    expect(viewOf(m, 1).revealed!.map((r) => r.id).sort()).toEqual([2, 3, 4]);
    expect(viewOf(m, 1).revealed!.find((r) => r.id === 2)!.pos).toEqual(snap.players.find((p) => p.id === 2)!.pos);
    m.debugKill(3);
    snap = tickN(m, 1);
    expect(snap.players.find((p) => p.id === 3)!.alive).toBe(false);
    expect(viewOf(m, 1).revealed!.map((r) => r.id).sort()).toEqual([2, 4]);
    // Client: the same set is outlined (the viewer's own body is not).
    expect([...revealIds(snap, 1)].sort()).toEqual([2, 4]);
    expect([...revealIds(snap, -1)].sort()).toEqual([1, 2, 4]); // replay / spectator camera: everyone alive
    m.dispose();
  });

  test('teams: teammates are not "revealed" (already shared), enemies are', async () => {
    const m = await Match.create({ players: humans(4, (i) => i % 2), seed: 4, settings: { startCash: 200, suddenDeathSec: 600, genMult: 1, teamMode: 2 } });
    tickN(m, 1);
    (m as any).s.time = 600;
    tickN(m, 1);
    expect(viewOf(m, 1).revealed!.map((r) => r.id).sort()).toEqual([2, 4]);
    m.dispose();
  });

  test("a bot remembers every revealed rival as seen, wherever they are", async () => {
    const setup: MatchSetup = { players: [{ name: 'A', isBot: false }, { name: 'B', isBot: false }, { name: 'C', isBot: true, difficulty: 'hard' }], seed: 5 };
    const m = await Match.create(setup);
    tickN(m, 2);
    const mem = () => (m as any).bots.get(3).mem as { seen: Map<number, { pos: Vec3 }> };
    (m as any).s.time = (m as any).settings.suddenDeathSec;
    const snap = tickN(m, 2);
    expect(snap.suddenDeath).toBe(true);
    for (const id of [1, 2]) {
      const s = mem().seen.get(id);
      expect(s, `rival ${id} known after the reveal`).toBeTruthy();
      const p = snap.players.find((q) => q.id === id)!;
      expect(Math.hypot(s!.pos.x - p.pos.x, s!.pos.z - p.pos.z)).toBeLessThan(1.5);
    }
    m.dispose();
  });

  test('deterministic: the same bot match through sudden death replays identically', async () => {
    const setup: MatchSetup = {
      players: Array.from({ length: 4 }, (_, i) => ({ name: '', isBot: true, difficulty: (['easy', 'medium', 'hard', 'pro'] as const)[i] })),
      seed: 11, settings: { startCash: 400, suddenDeathSec: 480, genMult: 1, teamMode: 0 },
    };
    const run = async () => {
      const m = await Match.create(JSON.parse(JSON.stringify(setup)) as MatchSetup);
      tickN(m, 30 * 10);
      (m as any).s.time = 480;
      const s = tickN(m, 30 * 30);
      const fp = JSON.stringify(s.players.map((p) => [p.id, p.pos, p.hp, p.alive, p.kills, p.yaw]));
      expect(s.suddenDeath).toBe(true);
      m.dispose();
      return fp;
    };
    expect(await run()).toBe(await run());
  }, 180_000);
});

const bunkerLocal = (map: IslandLayout[], i: number, x: number, z: number): Vec3 => {
  const b = map[i].bunker;
  const p = add(b.center, rotateY(v3(x, 0, z), b.facingYaw));
  return v3(p.x, map[i].groundY, p.z);
};
function snapOf(players: PlayerState[], opts: Partial<Snapshot> = {}): Snapshot {
  return {
    time: 10, tick: 300, players, pieces: [], loot: [],
    generators: players.map((p) => ({ island: p.island, stored: 321 })), genLevels: players.map(() => 1),
    sealed: players.map(() => false), waterY: 0, suddenDeath: false, winner: null, events: [], ...opts,
  };
}
const netView = (im: InterestManager, snap: Snapshot, viewer: number) => {
  const enc = new SnapshotEncoder();
  enc.push(snap);
  im.update(snap);
  return new SnapshotDecoder().decode(im.apply(viewer, enc.take(viewer)));
};

describe('sudden-death reveal: online (interest management)', () => {
  test('a rival hidden in a bunker corner is hidden before sudden death and revealed (exact spot) in it', () => {
    const map = buildMap(2);
    const players = map.map((isl, i) => newPlayer(i + 1, `p${i + 1}`, false, i, isl.center));
    players[1].pos = bunkerLocal(map, 1, 1.5, 1.5);
    expect(netView(new InterestManager(map), snapOf(players), 1).hidden).toEqual([2]);
    const out = netView(new InterestManager(map), snapOf(players, { suddenDeath: true }), 1);
    expect(out.hidden ?? []).not.toContain(2);
    expect(out.players[1].pos.x).toBeCloseTo(players[1].pos.x, 1);
  });

  test('a dead rival is not revealed', () => {
    const map = buildMap(2);
    const players = map.map((isl, i) => newPlayer(i + 1, `p${i + 1}`, false, i, isl.center));
    players[1].pos = bunkerLocal(map, 1, 1.5, 1.5);
    players[1].alive = false;
    expect(netView(new InterestManager(map), snapOf(players, { suddenDeath: true }), 1).hidden).toEqual([2]);
  });
});
