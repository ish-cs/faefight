import { beforeAll, describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import { NO_INPUT, type PieceKind } from '../../src/sim/types';
import { add, forward, right, scale, v3 } from '../../src/sim/vec';
import type { IslandLayout } from '../../src/sim/map';

let m: Match;
let isl: IslandLayout;
const humans = { players: [{ name: 'a', isBot: false }, { name: 'b', isBot: false }] };

/** Place a piece as player 1 standing at `stand`, aiming at `at`. Returns the new piece id. */
function place(kind: PieceKind, stand: { x: number; z: number }, at: { x: number; y: number; z: number }, rotY: number, standY = 0): number {
  m.debugTeleport(1, v3(stand.x, isl.groundY + standY, stand.z));
  m.debugGive(1, { pieces: { [kind]: 1 } });
  m.tick(new Map());
  const snap = m.tick(new Map([[1, { ...NO_INPUT, yaw: rotY, build: { kind, pos: at, rotY, free: true } }]]));
  const ev = snap.events.find((e) => e.type === 'placed');
  if (!ev) throw new Error(`could not place ${kind}`);
  for (let i = 0; i < 100; i++) m.tick(new Map()); // wait out the build busy time
  return ev.data.piece as number;
}

const pieceIds = () => m.tick(new Map()).pieces.map((p) => p.id);

beforeAll(() => {});

describe('structural support', () => {
  test('breaking the scaffold attached to the shore drops the rest of the bridge', async () => {
    m = await Match.create(humans);
    isl = m.map[0];
    // Sideways off the island: straight ahead the bridge would reach the center island and stay up.
    const yaw = isl.bunker.facingYaw + Math.PI / 2, f = forward(yaw), r = right(yaw);
    const lane = (d: number) => add(add(isl.center, scale(f, d)), scale(r, 3));
    const a = place('scaffold', lane(20), v3(lane(23).x, isl.groundY, lane(23).z), yaw);
    const b = place('scaffold', lane(23), v3(lane(27).x, isl.groundY + 0.2, lane(27).z), yaw, 0.2);
    const c = place('scaffold', lane(27), v3(lane(31).x, isl.groundY + 0.2, lane(31).z), yaw, 0.2);
    expect(pieceIds()).toEqual(expect.arrayContaining([a, b, c]));
    m.debugDamagePiece(a, 10_000);
    const snap = m.tick(new Map());
    expect(snap.pieces.map((p) => p.id)).toEqual([]);
  });

  test('a wall stacked on sandbags falls when the sandbags break; a neighbour on the ground stays', async () => {
    m = await Match.create(humans);
    isl = m.map[0];
    const yaw = isl.bunker.facingYaw, f = forward(yaw), r = right(yaw);
    const at = (d: number, side: number) => add(add(isl.center, scale(f, d)), scale(r, side));
    const base = place('sandbags', at(4, 3), v3(at(7, 3).x, isl.groundY, at(7, 3).z), yaw);
    const top = place('sandbags', at(4, 3), v3(at(7, 3).x, isl.groundY + 1.2, at(7, 3).z), yaw);
    const side = place('wood', at(1, 6), v3(at(3, 6).x, isl.groundY, at(3, 6).z), yaw); // clear of the shop stall at (6, 6)
    m.debugDamagePiece(base, 10_000);
    const ids = m.tick(new Map()).pieces.map((p) => p.id);
    expect(ids).not.toContain(top);
    expect(ids).toContain(side);
  });

  test('collapse events say the piece collapsed, with its position', async () => {
    m = await Match.create(humans);
    isl = m.map[0];
    const yaw = isl.bunker.facingYaw, f = forward(yaw), r = right(yaw);
    const at = (d: number) => add(add(isl.center, scale(f, d)), scale(r, 3));
    const base = place('sandbags', at(4), v3(at(7).x, isl.groundY, at(7).z), yaw);
    const top = place('sandbags', at(4), v3(at(7).x, isl.groundY + 1.2, at(7).z), yaw);
    m.debugDamagePiece(base, 10_000);
    const snap = m.tick(new Map());
    const e = snap.events.find((x) => x.type === 'destroyed' && x.data.piece === top);
    expect(e?.data).toMatchObject({ collapse: true, kind: 'sandbags' });
    expect(e?.data.pos).toBeDefined();
  });
});

/** Try to place a piece as player 1 (like place()); the new piece id, or null when the build was refused. */
function tryPlace(kind: PieceKind, stand: { x: number; z: number }, at: { x: number; y: number; z: number }, rotY: number, standY = 0): number | null {
  try { return place(kind, stand, at, rotY, standY); } catch { return null; }
}

/**
 * Replay de3d3d (2026-11-29): decks chained onto another deck with a 0.1-0.2 m gap were accepted (the near-end probe
 * reaches 0.2 m past the end) but didn't touch it by support's 0.06 m rule, so they floated until any unrelated piece
 * broke, then dropped the player standing on them. Placement and support must agree.
 */
describe('decks are never placed floating (replay de3d3d)', () => {
  async function shoreDeck() {
    m = await Match.create(humans);
    isl = m.map[0];
    const yaw = isl.bunker.facingYaw + Math.PI / 2, f = forward(yaw), r = right(yaw);
    const lane = (d: number) => add(add(isl.center, scale(f, d)), scale(r, 3));
    const a = place('scaffold', lane(20), v3(lane(23).x, isl.groundY, lane(23).z), yaw);
    // An unrelated wall on the island, well away from the bridge.
    const fw = forward(isl.bunker.facingYaw), rw = right(isl.bunker.facingYaw);
    const at = (d: number, side: number) => add(add(isl.center, scale(fw, d)), scale(rw, side));
    const wall = place('wood', at(1, -6), v3(at(3, -6).x, isl.groundY, at(3, -6).z), isl.bunker.facingYaw);
    return { yaw, lane, a, wall };
  }

  const gapCases: [string, number, number][] = [
    ['in line, 0.1 m gap', 0.1, 0],
    ['in line, 0.15 m gap', 0.15, 0],
    ['in line, 0.2 m gap', 0.2, 0],
    ['angled 15°, 0.15 m gap', 0.15, Math.PI / 12],
    ['angled -15°, 0.1 m gap', 0.1, -Math.PI / 12],
  ];
  for (const [name, gap, turn] of gapCases)
    test(`a deck aimed ${name} past another deck touches it (or is refused), and an unrelated break never drops it`, async () => {
      const { yaw, lane, a, wall } = await shoreDeck();
      const rot = yaw + turn;
      // Near end of the new deck `gap` past A's far end (lane 25), along its own (turned) axis.
      const end = lane(25), fr = forward(rot);
      const c = add(end, scale(fr, gap + 2));
      const b = tryPlace('scaffold', lane(23), v3(c.x, isl.groundY + 0.2, c.z), rot, 0.2);
      const before = m.tick(new Map()).pieces.map((p) => p.id);
      expect(before).toContain(a);
      m.debugDamagePiece(wall, 10_000);
      const after = m.tick(new Map()).pieces.map((p) => p.id);
      expect(after).not.toContain(wall);
      expect(after).toContain(a);
      if (b !== null) expect(after, 'the placed deck stays up').toContain(b);
      if (turn === 0) expect(b, 'a 0.1-0.2 m gap straight ahead is closed by sliding the deck flush, not refused').not.toBeNull();
    });
});
