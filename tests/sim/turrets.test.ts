import { describe, expect, test } from 'vitest';
import { PLAYER, TURRET } from '../../src/sim/constants';
import { priceOf } from '../../src/sim/economy';
import { Match } from '../../src/sim/match';
import type { Physics } from '../../src/sim/physics';
import { decodeReplay } from '../../src/sim/replay/codec';
import { stateHash } from '../../src/sim/replay/hash';
import { Recorder } from '../../src/sim/replay/recorder';
import { ReplayRunner } from '../../src/sim/replay/runner';
import { validateTurret } from '../../src/sim/turrets';
import { NO_INPUT, type PlayerInput, type Snapshot, type Vec3 } from '../../src/sim/types';
import { v3, yawOf } from '../../src/sim/vec';
import { SnapshotEncoder } from '../../src/net/snapshotCodec';
import { WireDecoder, WireEncoder } from '../../src/net/wire';
import { sanitizeInput } from '../../src/net/sanitize';

async function match(n = 2, seed = 1) {
  return Match.create({ players: Array.from({ length: n }, (_, i) => ({ name: `p${i + 1}`, isBot: false })), map: 'harbor', seed });
}
const physicsOf = (m: Match) => (m as unknown as { physics: Physics }).physics;
const ticks = (m: Match, sec: number, inputs = new Map<number, PlayerInput>()) => {
  const all: Snapshot[] = [];
  for (let i = 0; i < Math.round(sec * 30); i++) all.push(m.tick(inputs));
  return { last: all[all.length - 1], events: all.flatMap((s) => s.events), all };
};
type Raw = { invulnUntil: number; spawnProtected?: boolean; vel: Vec3; island: number };
const raw = (m: Match, id: number) => (m as unknown as { s: { players: Map<number, Raw> } }).s.players.get(id)!;
/** Out of spawn protection, standing still at `pos`. */
function stand(m: Match, id: number, pos: Vec3) {
  m.debugTeleport(id, pos);
  const p = raw(m, id);
  p.invulnUntil = 0;
  p.spawnProtected = false;
  p.vel = v3();
}
const islandOf = (m: Match, id: number) => m.map[raw(m, id).island];

/** Flat open ground on `id`'s island with `room` m of clear, flat ground along +x (turret at the start). */
function openLane(m: Match, id: number, room = 12): Vec3 {
  const isl = islandOf(m, id);
  const ph = physicsOf(m);
  for (let r = 3; r < isl.radius - 3; r += 0.5) for (let a = 0; a < 6.28; a += 0.2) {
    const x = isl.center.x + Math.cos(a) * r, z = isl.center.z + Math.sin(a) * r;
    const y = ph.isGroundAt(x, z);
    if (y === null) continue;
    let ok = validateTurret(ph, { pos: v3(x, y, z), rotY: 0 }, v3(x, y, z), isl, []).ok;
    for (let d = 1; ok && d <= room; d += 1) {
      const yd = ph.isGroundAt(x + d, z);
      ok = yd !== null && Math.abs(yd - y) < 0.05 && dist2(x + d, z, isl.center) < isl.radius - 1 &&
        !ph.raycastStatic(v3(x, y + 1.1, z), v3(1, 0, 0), d);
    }
    if (ok) return v3(x, y, z);
  }
  throw new Error('no open lane');
}
const dist2 = (x: number, z: number, c: Vec3) => Math.hypot(x - c.x, z - c.z);
const act = (m: Match, id: number, input: Partial<PlayerInput>) => m.tick(new Map([[id, { ...NO_INPUT, ...input }]]));

/** Player 1 places a turret at `spot` (given one), standing 1.5 m behind it (−x). Returns the snapshot. */
function placeAt(m: Match, spot: Vec3, id = 1): Snapshot {
  m.debugGive(id, { turrets: 1 });
  stand(m, id, v3(spot.x - 1.5, spot.y, spot.z));
  return act(m, id, { turret: { pos: spot, rotY: 0 } });
}
const turretEvents = (evs: Snapshot['events'], what: string) => evs.filter((e) => e.type === 'turret' && e.data.what === what);

describe('sentry turrets', { timeout: 60_000 }, () => {
  test('the home shop sells them at TURRET.price; placing one uses it up', async () => {
    const m = await match();
    expect(priceOf('turret')).toBe(TURRET.price);
    m.debugGive(1, { cash: TURRET.price });
    stand(m, 1, islandOf(m, 1).shop);
    let s = act(m, 1, { shop: { buy: 'turret' } });
    expect(s.players[0].inv.turrets).toBe(1);
    expect(s.players[0].hotbar).toContain('turret');
    const spot = openLane(m, 1);
    stand(m, 1, v3(spot.x - 1.5, spot.y, spot.z));
    s = act(m, 1, { turret: { pos: spot, rotY: 0 } });
    expect(s.players[0].inv.turrets).toBeUndefined();
    expect(s.players[0].hotbar).not.toContain('turret');
    expect(s.turrets).toHaveLength(1);
    expect(s.turrets![0]).toMatchObject({ owner: 1, hp: TURRET.hp, tgt: -1 });
    expect(turretEvents(s.events, 'placed')).toHaveLength(1);
    m.dispose();
  });

  test('placing is allowed only on your own island (any number of them)', async () => {
    const m = await match();
    const other = openLane(m, 2);
    const ph = physicsOf(m);
    expect(validateTurret(ph, { pos: other, rotY: 0 }, other, islandOf(m, 1), [])).toMatchObject({ ok: false, reason: 'only on your own island' });
    expect(placeAt(m, other).turrets).toBeUndefined();
    expect(act(m, 1, {}).players[0].inv.turrets).toBe(1); // still carried
    // Several on your own island: no cap.
    const mine = openLane(m, 1);
    for (let i = 0; i < 3; i++) { placeAt(m, v3(mine.x + i * 1.5, mine.y, mine.z)); ticks(m, TURRET.placeSec + 0.1); }
    expect(m.debugTurrets()).toHaveLength(3);
    m.dispose();
  });

  test('locks on after warm-up, shoots an intruder in range for TURRET.dmg, never its owner', async () => {
    const m = await match();
    const spot = openLane(m, 1);
    placeAt(m, spot);
    stand(m, 1, v3(spot.x - 1.5, spot.y, spot.z)); // owner right beside it all along
    stand(m, 2, v3(spot.x + 10, spot.y, spot.z));
    const { events, all } = ticks(m, 4);
    const lock = turretEvents(events, 'lock');
    const shots = turretEvents(events, 'shot');
    expect(lock[0]?.data.target).toBe(2);
    expect(shots.length).toBeGreaterThan(2);
    expect(shots.every((e) => e.data.target === 2)).toBe(true);
    // No shot before arming (TURRET.armSec after placing) and the warm-up after the lock.
    expect(shots[0].t).toBeGreaterThanOrEqual(Math.max(TURRET.armSec, lock[0].t + TURRET.warmSec) - 1e-6);
    const hits = events.filter((e) => e.type === 'hit' && e.data.weapon === 'turret');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((e) => e.data.target === 2 && e.data.by === 1 && e.data.amount === TURRET.dmg)).toBe(true);
    // Fire rate: TURRET.rps.
    const gaps = shots.slice(1).map((e, i) => e.t - shots[i].t);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1 / TURRET.rps - 1e-6);
    expect(all[all.length - 1].players[0].hp).toBe(PLAYER.hp);
    m.dispose();
  });

  test('ignores players out of range or behind a wall', async () => {
    const m = await match();
    const spot = openLane(m, 1, 14);
    placeAt(m, spot);
    stand(m, 1, v3(spot.x - 1.5, spot.y, spot.z));
    // Out of range: well past TURRET.range (straight up, hovering is fine for the check).
    stand(m, 2, v3(spot.x, spot.y + TURRET.range + 3, spot.z));
    let r = ticks(m, 0.5);
    expect(turretEvents(r.events, 'lock')).toHaveLength(0);
    // In range but behind a steel wall across the lane: no lock, no hit.
    const wall = m.debugPlacePiece('steel', v3(spot.x + 4, spot.y, spot.z), Math.PI / 2, 2);
    const blocked = physicsOf(m).raycast(v3(spot.x, spot.y + TURRET.muzzleY, spot.z), v3(1, 0, 0), 10, undefined, true);
    expect(blocked?.hit).toMatchObject({ type: 'piece', id: wall });
    stand(m, 2, v3(spot.x + 8, spot.y, spot.z));
    r = ticks(m, 3, new Map([[2, { ...NO_INPUT }]]));
    expect(turretEvents(r.events, 'shot')).toHaveLength(0);
    expect(r.last.players[1].hp).toBe(PLAYER.hp);
    // Wall gone: it sees them.
    m.debugRemovePiece(wall);
    r = ticks(m, 2);
    expect(turretEvents(r.events, 'shot').length).toBeGreaterThan(0);
    m.dispose();
  });

  test('prefers an intruder on its island over a nearer player off it', async () => {
    const m = await match(3);
    const spot = openLane(m, 1, 12);
    placeAt(m, spot);
    stand(m, 1, v3(spot.x - 1.5, spot.y, spot.z));
    stand(m, 2, v3(spot.x + 4, spot.y, spot.z + 1.5)); // nearer (off the line to player 3)
    stand(m, 3, v3(spot.x + 10, spot.y, spot.z)); // farther
    // Shrink the island (for the preference check only) so player 2 counts as off it and player 3 on it.
    const isl = islandOf(m, 1) as { center: Vec3; radius: number };
    const keep = { c: { ...isl.center }, r: isl.radius };
    isl.center = v3(spot.x + 10, spot.y, spot.z);
    isl.radius = 3;
    const r = ticks(m, 3);
    expect(turretEvents(r.events, 'lock')[0]?.data.target).toBe(3);
    expect(turretEvents(r.events, 'shot').every((e) => e.data.target === 3)).toBe(true);
    isl.center = keep.c; isl.radius = keep.r;
    m.dispose();
  });

  test(`decays ${TURRET.decayPerMin} hp a minute, so it stands ${TURRET.hp / TURRET.decayPerMin} min at most`, async () => {
    const m = await match();
    const spot = openLane(m, 1);
    placeAt(m, spot);
    stand(m, 2, islandOf(m, 2).spawn);
    ticks(m, 60);
    const hp = m.debugTurrets()[0].hpF;
    expect(hp).toBeGreaterThan(TURRET.hp - TURRET.decayPerMin - 0.1);
    expect(hp).toBeLessThan(TURRET.hp - TURRET.decayPerMin + 0.1);
    // The last 3 s of its life.
    m.debugDamageTurret(m.debugTurrets()[0].id, hp - TURRET.decayPerMin / 20);
    const r = ticks(m, 4);
    expect(turretEvents(r.events, 'broken')).toHaveLength(1);
    expect(m.debugTurrets()).toHaveLength(0);
    m.dispose();
  });

  test('bullets and blasts destroy it (TURRET.hp)', async () => {
    const m = await match();
    const spot = openLane(m, 1, 6);
    placeAt(m, spot);
    const id = m.debugTurrets()[0].id;
    // Player 2 shoots it with the starting pistol from 5 m.
    const from = v3(spot.x + 5, spot.y, spot.z);
    stand(m, 2, from);
    const c = v3(spot.x, spot.y + TURRET.height / 2, spot.z);
    const yaw = yawOf(v3(c.x - from.x, 0, c.z - from.z));
    const pitch = Math.atan2(c.y - (from.y + PLAYER.eyeHeight), Math.hypot(c.x - from.x, c.z - from.z));
    const before = m.debugTurrets()[0].hpF;
    act(m, 2, { yaw, pitch, fire: true });
    const after = m.debugTurrets()[0]?.hpF ?? 0;
    expect(before - after).toBeGreaterThan(10);
    // A rocket at its foot finishes it; the break event credits the shooter.
    m.debugExplode('rocket', v3(spot.x + 0.5, spot.y + 0.1, spot.z), 2);
    const s = m.tick(new Map());
    const broke = turretEvents(s.events, 'broken');
    expect(broke).toHaveLength(1);
    expect(broke[0].data).toMatchObject({ id, by: 2, owner: 1 });
    m.dispose();
  });

  test('kills are credited to the owner, dead or not; an eliminated owner loses theirs', async () => {
    const m = await match(3);
    const spot = openLane(m, 1);
    placeAt(m, spot);
    m.debugKill(1);
    stand(m, 2, v3(spot.x + 8, spot.y, spot.z));
    m.debugSetHp(2, 15);
    const r = ticks(m, 4);
    expect(m.debugKills()).toContainEqual({ victim: 2, killer: 1 });
    const kill = r.events.find((e) => e.type === 'kill' && e.data.victim === 2);
    expect(kill?.data.via).toBe('turret');
    m.debugEliminate(1);
    const s = ticks(m, 0.2);
    expect(turretEvents(s.events, 'broken')).toHaveLength(1);
    m.dispose();
  });

  test('snapshot round-trips the wire; sanitize keeps a turret request', async () => {
    const m = await match();
    placeAt(m, openLane(m, 1));
    const snap = ticks(m, 0.5).last;
    const enc = new SnapshotEncoder();
    enc.push(snap);
    const back = new WireDecoder().decode(new WireEncoder().encode(1, enc.take(1)));
    expect(snap.turrets).toHaveLength(1);
    expect((back as Snapshot | null)?.turrets).toEqual(snap.turrets);
    expect(sanitizeInput({ ...NO_INPUT, turret: { pos: { x: 1, y: 2, z: 3 }, rotY: 0.5 } })?.turret).toEqual({ pos: { x: 1, y: 2, z: 3 }, rotY: 0.5 });
    expect(sanitizeInput({ ...NO_INPUT, turret: { pos: 'x' } })?.turret).toBeUndefined();
    m.dispose();
  });

  test('a recorded match with a firing turret replays bit-exactly', async () => {
    const setup = { players: [{ name: 'You', isBot: false }, { name: 'Foe', isBot: false }], seed: 5 };
    const m = await Match.create(setup);
    const rec = new Recorder(m, { setup, kind: 'test', localId: 1, recordedAt: 0, id: 'turret' });
    const hashes: number[] = [];
    hashes.push(stateHash(rec.tick(new Map())));
    const spot = openLane(m, 1);
    const give = { turrets: 2 };
    m.debugGive(1, give); rec.op({ k: 'give', id: 1, inv: give });
    const at = v3(spot.x - 1.5, spot.y, spot.z);
    m.debugTeleport(1, at); rec.op({ k: 'teleport', id: 1, pos: at });
    const foe = v3(spot.x + 9, spot.y, spot.z);
    let fired = 0;
    for (let t = 2; t <= 450; t++) {
      if (t === 100) { m.debugTeleport(2, foe); rec.op({ k: 'teleport', id: 2, pos: foe }); }
      const input: PlayerInput = { ...NO_INPUT, yaw: 1.5 * Math.PI, ...(t === 5 ? { turret: { pos: spot, rotY: 0.3 } } : {}) };
      const s = rec.tick(new Map([[1, input]]));
      fired += turretEvents(s.events, 'shot').length;
      hashes.push(stateHash(s));
    }
    const { bytes } = await rec.finish();
    m.dispose();
    expect(fired).toBeGreaterThan(0);
    const runner = await ReplayRunner.create(await decodeReplay(bytes), { checkpointEvery: 100 });
    for (let i = 0; i < hashes.length; i++) {
      const s = runner.step()!;
      if (stateHash(s) !== hashes[i]) throw new Error(`diverged at tick ${s.tick}`);
    }
    expect(runner.divergedAt).toBeNull();
    runner.dispose();
  });
});
