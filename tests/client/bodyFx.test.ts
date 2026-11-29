import { describe, expect, it } from 'vitest';
import { BodyFx } from '../../src/client/world/bodyFx';
import { emptyInventory } from '../../src/sim/economy';
import { buildMap } from '../../src/sim/map';
import type { MatchEvent, MatchEventType, PlayerState, Snapshot, Vec3 } from '../../src/sim/types';

const map = buildMap(2);
const home = map[0].center, gy = map[0].groundY;
function player(pos: Vec3, vy: number, alive = true): PlayerState {
  return {
    id: 1, name: 'p1', isBot: false, island: 0, pos, vel: { x: 0, y: vy, z: 0 }, yaw: 0, pitch: 0, hp: 100, shield: 0,
    alive, eliminated: false, kills: 0, deaths: 0, respawnAt: null, breakoutUntil: null, invulnUntil: 0, lastDamagedAt: 0,
    inv: { ...emptyInventory(), cash: 50 }, vault: emptyInventory(), locked: [], hotbar: Array(9).fill(null), selected: 0, equipped: 'fists', healAt: null, drinking: null, healLeft: 0, speedUntil: 0, reloadUntil: 0, reloadSec: 0, reloadMag: 0, nextFireAt: 0, busyUntil: 0, ads: false, bloom: 0, lastShotAt: -1e9, burst: 0, stamina: 100,
  };
}
function snap(time: number, p: PlayerState, events: [MatchEventType, Record<string, unknown>][] = []): Snapshot {
  return {
    time, tick: Math.round(time * 30), players: [p], pieces: [], loot: [], projectiles: [], generators: [], genLevels: [1, 1], sealed: [false, false], waterY: 0,
    suddenDeath: false, winner: null, potionShops: [], events: events.map(([type, data]): MatchEvent => ({ t: time, type, data })),
  } as Snapshot;
}
function pool() { const calls: number[] = []; return { calls, dust: { spawn: (..._a: number[]) => { calls.push(1); } } }; }
const cam = { x: home.x, y: gy + 2, z: home.z };
const run = (a: PlayerState, b: PlayerState, saver = false, ev: [MatchEventType, Record<string, unknown>][] = []) => {
  const f = new BodyFx(); f.setMap(map); const p = pool();
  f.push(snap(1, a), p.dust as never, cam, saver);
  f.push(snap(1.05, b, ev), p.dust as never, cam, saver);
  return { f, n: p.calls.length };
};

describe('bodyFx', () => {
  const at = (y: number, dx = 0): Vec3 => ({ x: home.x + dx, y, z: home.z });
  it('a hard landing near the camera kicks dust; a soft step, a far one or the saver less/none', () => {
    const hard = run(player(at(gy + 0.3), -8), player(at(gy), 0));
    expect(hard.f.count.land).toBe(1);
    expect(hard.n).toBeGreaterThan(0);
    expect(run(player(at(gy + 0.1), -3), player(at(gy), 0)).n).toBe(0);
    expect(run(player(at(gy + 0.3, 200), -8), player(at(gy, 200), 0)).n).toBe(0);
    expect(run(player(at(gy + 0.3), -8), player(at(gy), 0), true).n).toBeLessThan(hard.n);
  });
  it('dropping into the sea splashes, also when the water drowns them on the same snapshot', () => {
    const far = { x: home.x + map[0].radius + 3, z: home.z };
    const a = player({ ...far, y: 0.8 }, -6), b = player({ ...far, y: -0.2 }, -6, false);
    expect(run(a, b).f.count.splash).toBe(1);
    expect(run(a, player({ x: home.x, y: gy, z: home.z }, 0, false), false, [['kill', { victim: 1, inWater: true }]]).f.count.splash).toBe(1);
  });
});
