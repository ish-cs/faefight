import { describe, expect, it } from 'vitest';
import { groundBelow, MAX_TAPS, pieceWall, probe, PROBE_DIRS, reflections, staticWalls, windExposure, type Wall } from '../../src/client/audio/acoustics';
import { windCutoff, windLevel, windWhistle } from '../../src/client/audio/voices';
import { SoundDirector } from '../../src/client/audio/events';
import { buildMapDef } from '../../src/sim/map';
import { emptyInventory } from '../../src/sim/economy';
import type { PieceState, PlayerState, Snapshot, Vec3 } from '../../src/sim/types';

const box = (x: number, z: number, hx: number, hz: number, h = 2.6, rotY = 0) =>
  ({ center: { x, y: h / 2, z }, half: { x: hx, y: h / 2, z: hz }, rotY });

describe('acoustic probe', () => {
  it('finds the near face of a wall along each heading, and nothing past range', () => {
    const walls = staticWalls([box(5, 0, 0.5, 3)], []);
    const d = probe({ x: 0, y: 1.6, z: 0 }, [walls], 10, new Float32Array(PROBE_DIRS));
    expect(d[0]).toBeCloseTo(4.5, 5); // +X straight at the face
    expect(d[4]).toBe(Infinity); // -X: open
    const far = probe({ x: 0, y: 1.6, z: 0 }, [walls], 4, new Float32Array(PROBE_DIRS));
    expect(far[0]).toBe(Infinity);
  });

  it('respects rotation and the wall height (a ray over its top misses)', () => {
    // a long wall along X rotated 90° → runs along Z, so it faces +X
    const walls = staticWalls([box(5, 0, 3, 0.5, 2.6, Math.PI / 2)], []);
    const d = probe({ x: 0, y: 1.6, z: 0 }, [walls], 10, new Float32Array(PROBE_DIRS));
    expect(d[0]).toBeCloseTo(4.5, 5);
    const over = probe({ x: 0, y: 3.5, z: 0 }, [walls], 10, new Float32Array(PROBE_DIRS));
    expect(over[0]).toBe(Infinity);
  });

  it('scaffold floors and ramps are open; walls count', () => {
    const pc = (kind: PieceState['kind']): PieceState => ({ id: 1, kind, owner: 0, pos: { x: 0, y: 2, z: 0 }, rotY: 0, hp: 100 });
    expect(pieceWall(pc('scaffold'))).toBeNull();
    expect(pieceWall(pc('ramp'))).toBeNull();
    const w = pieceWall(pc('metal')) as Wall;
    expect(w.y0).toBe(2); expect(w.y1).toBeCloseTo(4.5);
  });

  it('ground under the ear: island top, else the sea', () => {
    const isl = [{ center: { x: 0, y: 0, z: 0 }, radius: 10, groundY: 2 }];
    expect(groundBelow({ x: 3, y: 5, z: 0 }, isl, 0)).toBe(2);
    expect(groundBelow({ x: 30, y: 5, z: 0 }, isl, 0)).toBe(0);
  });
});

describe('wind exposure', () => {
  const open = new Float32Array(PROBE_DIRS).fill(Infinity);
  it('orders bunker < behind walls < open ground < high and open by the water', () => {
    const tucked = new Float32Array(PROBE_DIRS).fill(Infinity); tucked[0] = 0.6; tucked[1] = 1; tucked[7] = 1; tucked[4] = 1.2;
    const bunker = windExposure(open, 1.6, 20, true);
    const behind = windExposure(tucked, 1.6, 20, false);
    const ground = windExposure(open, 1.6, 20, false);
    const high = windExposure(open, 14, 1, false);
    expect(bunker).toBe(0);
    expect(behind).toBeLessThan(ground * 0.6);
    expect(ground).toBeGreaterThan(0.45); expect(ground).toBeLessThan(0.55);
    expect(high).toBeGreaterThan(0.95); expect(high).toBeLessThanOrEqual(1);
  });

  it('open ground keeps the original bed; curves are monotonic and bounded', () => {
    expect(windLevel(0.5)).toBeCloseTo(1, 1);
    expect(windLevel(0)).toBeCloseTo(0.35);
    expect(windCutoff(0)).toBeLessThan(windCutoff(0.5));
    expect(windCutoff(1)).toBeLessThanOrEqual(4800);
    expect(windWhistle(0.5)).toBe(0);
    expect(windWhistle(1)).toBeGreaterThan(0);
  });
});

describe('SoundDirector ear probe', () => {
  const def = buildMapDef(2, 'harbor', 7);
  const isl = def.islands[0];
  const me = (pos: Vec3): PlayerState => ({
    id: 0, name: 'me', isBot: false, island: 0, pos, vel: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, hp: 100, shield: 0,
    alive: true, eliminated: false, kills: 0, deaths: 0, respawnAt: null, breakoutUntil: null, invulnUntil: 0, lastDamagedAt: 0,
    inv: { ...emptyInventory(), cash: 50 }, vault: emptyInventory(), locked: [], hotbar: Array(9).fill(null), selected: 0, equipped: 'fists', healAt: null, drinking: null, healLeft: 0, speedUntil: 0, reloadUntil: 0, reloadSec: 0, reloadMag: 0, nextFireAt: 0, busyUntil: 0, ads: false, bloom: 0, lastShotAt: -1e9, burst: 0, stamina: 100,
  });
  const snap = (time: number, p: PlayerState, pieces: PieceState[] = []): Snapshot => ({
    time, tick: Math.round(time * 30), players: [p], pieces, loot: [], projectiles: [], generators: [], genLevels: [1, 1], sealed: [false, false], waterY: def.waterY,
    suddenDeath: false, winner: null, potionShops: [], events: [],
  });

  it('a wall built right next to you lowers the exposure; it never runs every snapshot', () => {
    const d = new SoundDirector();
    d.setMap(def.islands, 0, def.docks ?? [], def.statics, def.center);
    // open ground halfway between the bunker and the rim
    const a = (isl.bunker.facingYaw + 1.3), r = isl.radius * 0.55;
    const pos = { x: isl.center.x + Math.sin(a) * r, y: isl.groundY, z: isl.center.z + Math.cos(a) * r };
    d.update(snap(0, me(pos)));
    const openE = d.env.wind;
    const walls: PieceState[] = [0, Math.PI / 2, Math.PI, -Math.PI / 2].map((yaw, i) => ({
      id: 10 + i, kind: 'metal', owner: 0, rotY: yaw, hp: 400,
      pos: { x: pos.x + Math.sin(yaw) * 0.8, y: isl.groundY, z: pos.z + Math.cos(yaw) * 0.8 }, // local +Z = (sin, cos): the wall faces you
    }));
    d.update(snap(0.033, me(pos), walls)); // cached: same spot, too soon
    expect(d.env.wind).toBe(openE);
    for (let i = 2; i < 8; i++) d.update(snap(i * 0.033, me(pos), walls));
    expect(d.env.wind).toBeLessThan(openE * 0.6);
    expect(d.room.version).toBe(2); // probed twice: first snapshot + the cadence
    expect(d.room.enclosure).toBe(1); // boxed in on all sides (the walls are too close for separate taps)
    expect(d.room.taps).toEqual([]);
  });
});

describe('early reflections', () => {
  it('open ground: no taps, no enclosure', () => {
    const r = reflections(new Float32Array(PROBE_DIRS).fill(Infinity));
    expect(r.taps).toEqual([]);
    expect(r.enclosure).toBe(0);
  });

  it('an alley between containers: nearest walls first, delay = 2d/343, quieter further off, capped', () => {
    const d = new Float32Array(PROBE_DIRS).fill(Infinity);
    d[2] = 3; d[6] = 4; d[1] = 5; d[3] = 12; d[0] = 1; // the 1 m one is too close to be heard apart
    const r = reflections(d);
    expect(r.taps.map((t) => t.dir)).toEqual([2, 6, 1]);
    expect(r.taps.length).toBe(MAX_TAPS);
    expect(r.taps[0].delay).toBeCloseTo(6 / 343, 6);
    expect(r.taps[0].gain).toBeGreaterThan(r.taps[2].gain);
    expect(r.enclosure).toBeCloseTo(5 / 8);
    expect(reflections(d, 1).taps.length).toBe(1); // power saver
  });

  it('the director retunes the room after a probe; none inside a bunker', () => {
    const def = buildMapDef(2, 'harbor', 7);
    const dd = new SoundDirector();
    dd.setMap(def.islands, 0, def.docks ?? [], def.statics, def.center);
    expect(dd.room.version).toBe(0);
  });
});
