import { describe, expect, it } from 'vitest';
import {
  FOG, MinimapFog, mapBounds, mapCenters, pieceColor, pieceFootprint, pieceHurt, PIECE_COLORS, trapShown, type FogInput,
} from '../../src/client/minimap/model';
import { PIECES } from '../../src/sim/constants';
import type { PieceState } from '../../src/sim/types';
import { buildMapDef } from '../../src/sim/map';
import type { MatchEvent, PlayerState } from '../../src/sim/types';
import { defaultKeymap, findConflicts } from '../../src/client/keymap';
import { defaultSettings, sanitizeSettings } from '../../src/client/settings/store';

const pl = (id: number, x: number, z: number, extra: Partial<PlayerState> = {}) =>
  ({ id, pos: { x, y: 0, z }, vel: { x: 0, y: 0, z: 0 }, alive: true, eliminated: false, island: id - 1, ...extra }) as PlayerState;

// Me at the origin looking along +x.
const input = (players: PlayerState[], o: Partial<FogInput> = {}): FogInput => ({
  now: 10, players, viewerId: 1, spectator: false, suddenDeath: false, remote: false, fwdX: 1, fwdZ: 0, ...o,
});
const shown = (f: MinimapFog) => Array.from({ length: f.count }, (_, i) => f.markers[i]);
const ids = (f: MinimapFog) => shown(f).map((m) => m.id).sort();

describe('minimap fog', () => {
  it('shows an enemy in front with line of sight; hides one behind you or behind a wall', () => {
    const f = new MinimapFog();
    const front = pl(2, 40, 5), behind = pl(3, -40, 0), walled = pl(4, 30, -3);
    f.update(input([pl(1, 0, 0), front, behind, walled], { canSee: (_a, b) => b.id !== 4 }));
    expect(ids(f)).toEqual([2]);
    expect(shown(f)[0]).toMatchObject({ a: 1, live: true, ally: false });
  });

  it('senses anyone within earshot whatever way you face', () => {
    const f = new MinimapFog();
    f.update(input([pl(1, 0, 0), pl(2, -FOG.nearM + 1, 0)]));
    expect(ids(f)).toEqual([2]);
  });

  it('a lost enemy fades from its last-seen spot, then is gone', () => {
    const f = new MinimapFog();
    const e = pl(2, 40, 0);
    f.update(input([pl(1, 0, 0), e]));
    e.pos = { x: 60, y: 0, z: 0 };
    f.update(input([pl(1, 0, 0), e], { now: 10 + FOG.fadeSec / 2, canSee: () => false }));
    expect(shown(f)[0]).toMatchObject({ id: 2, x: 40, live: false });
    expect(shown(f)[0].a).toBeCloseTo(0.5, 5);
    f.update(input([pl(1, 0, 0), e], { now: 10 + FOG.fadeSec + 0.01, canSee: () => false }));
    expect(f.count).toBe(0);
  });

  it('remote client: the host hidden list is authoritative (its stale positions are never drawn)', () => {
    const f = new MinimapFog();
    f.update(input([pl(1, 0, 0), pl(2, 40, 0), pl(3, 30, 0)], { remote: true, hidden: [3], canSee: () => false }));
    expect(ids(f)).toEqual([2]);
  });

  it('sudden death reveals every living player (not hidden ones on a remote, not the dead)', () => {
    const f = new MinimapFog();
    const ps = [pl(1, 0, 0), pl(2, -80, 0), pl(3, 0, -90), pl(4, 10, 10, { alive: false }), pl(5, 5, 5, { eliminated: true })];
    f.update(input(ps, { suddenDeath: true, canSee: () => false }));
    expect(ids(f)).toEqual([2, 3]);
    const r = new MinimapFog(); // a fresh client: nothing remembered
    r.update(input(ps, { suddenDeath: true, remote: true, hidden: [3] }));
    expect(ids(r)).toEqual([2]);
  });

  it('spectators see everyone alive; teammates always show', () => {
    const f = new MinimapFog();
    f.update(input([pl(1, 0, 0, { alive: false }), pl(2, -80, 0), pl(3, 0, -90)], { spectator: true, viewerId: null, canSee: () => false }));
    expect(ids(f)).toEqual([2, 3]);
    const g = new MinimapFog();
    g.update(input([pl(1, 0, 0, { team: 0 }), pl(2, -80, 0, { team: 0 }), pl(3, -60, 0, { team: 1 })], { canSee: () => false }));
    expect(shown(g)).toEqual([expect.objectContaining({ id: 2, ally: true })]);
  });

  it('enemy gunshots within earshot ping a coarse spot; yours, allies and far ones do not', () => {
    const f = new MinimapFog();
    const me = pl(1, 0, 0, { team: 0 });
    const ps = [me, pl(2, 0, 0, { team: 0 }), pl(3, 0, 0, { team: 1 })];
    const shot = (by: number | null, x: number, z: number): MatchEvent => ({ t: 10, type: 'shot', data: { by, weapon: 'rifle', from: { x, y: 1, z } } }) as MatchEvent;
    f.onEvents([shot(1, 5, 5), shot(2, 5, 5), shot(3, 21, 33), shot(null, 0, FOG.pingRadius + 1)], 10, me, ps);
    const live = f.pings.filter((p) => f.pingAlpha(p, 10) > 0);
    expect(live).toEqual([{ x: 20, z: 32, t: 10 }]);
    expect(f.pingAlpha(live[0], 10 + FOG.pingSec + 0.01)).toBe(0);
  });

  it('scales to 100 players with a fixed marker pool (no growth per update)', () => {
    const f = new MinimapFog();
    const ps = [pl(1, 0, 0), ...Array.from({ length: 99 }, (_, i) => pl(i + 2, Math.cos(i) * 200, Math.sin(i) * 200))];
    const pool = f.markers;
    f.update(input(ps, { spectator: true }));
    expect(f.count).toBe(99);
    expect(f.markers).toBe(pool);
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) f.update(input(ps, { now: 10 + i * 0.1, canSee: () => true }));
    expect((performance.now() - t0) / 1000).toBeLessThan(0.5); // ms per update, far below the 12 Hz budget
  });
});

describe('minimap map data', () => {
  it('bounds cover every island and the centre; centres fall back to the one centre', () => {
    const def = buildMapDef(8);
    const b = mapBounds(def);
    for (const i of def.islands) {
      expect(i.center.x - i.radius).toBeGreaterThanOrEqual(b.minX);
      expect(i.center.z + i.radius).toBeLessThanOrEqual(b.maxZ);
    }
    expect(mapCenters(def)).toEqual([def.center]);
    const multi = { ...def, centers: [def.center, { ...def.center, center: { x: 900, y: 0, z: 0 } }] };
    expect(mapCenters(multi)).toHaveLength(2);
    expect(mapBounds(multi).maxX).toBeGreaterThanOrEqual(900 + def.center.radius);
  });

  it('settings default on / medium / turning, sanitise junk, and the big-map key is free', () => {
    const d = defaultSettings().gameplay;
    expect([d.minimap, d.minimapSize, d.minimapRotate]).toEqual([true, 'medium', true]);
    const s = sanitizeSettings({ gameplay: { minimap: false, minimapSize: 'huge', minimapRotate: 'x' } }).gameplay;
    expect([s.minimap, s.minimapSize, s.minimapRotate]).toEqual([false, 'medium', true]);
    expect(defaultKeymap().map).toEqual(['KeyG']);
    expect(findConflicts(defaultKeymap())).toEqual([]);
  });

  it('built pieces: real footprint turned like the 3D piece, material colours, faded when hurt', () => {
    const wall = { id: 3, kind: 'wood', pos: { x: 10, y: 0, z: 20 }, rotY: 0, hp: PIECES.wood.hp } as PieceState;
    const q = pieceFootprint(wall, 0, []);
    // unturned: 2 m along x, 0.2 m along z
    expect(Math.max(q[0], q[2], q[4], q[6]) - Math.min(q[0], q[2], q[4], q[6])).toBeCloseTo(2);
    expect(Math.max(q[1], q[3], q[5], q[7]) - Math.min(q[1], q[3], q[5], q[7])).toBeCloseTo(0.2);
    // a quarter turn (three's yaw): the 2 m side now runs along z
    const t = pieceFootprint({ ...wall, rotY: Math.PI / 2 }, 0, []);
    expect(Math.max(t[1], t[3], t[5], t[7]) - Math.min(t[1], t[3], t[5], t[7])).toBeCloseTo(2);
    // a thin sheet still gets a visible width
    const m = pieceFootprint({ ...wall, kind: 'metal' }, 0.5, []);
    expect(Math.max(m[1], m[3], m[5], m[7]) - Math.min(m[1], m[3], m[5], m[7])).toBeCloseTo(1);
    expect(pieceColor(wall)).toBe(PIECE_COLORS.wood);
    expect(pieceColor({ id: 5, kind: 'container' })).toMatch(/^#[0-9a-f]{6}$/);
    expect(pieceColor({ id: 5, kind: 'container' })).toBe(pieceColor({ id: -5, kind: 'container' })); // predicted ids are negative
    expect(pieceHurt(wall)).toBe(false);
    expect(pieceHurt({ ...wall, hp: PIECES.wood.hp * 0.4 })).toBe(true);
  });

  it('traps: only your own and your team\'s, unless you only watch', () => {
    const me = pl(1, 0, 0, { team: 1 }), mate = pl(2, 0, 0, { team: 1 }), foe = pl(3, 0, 0, { team: 2 });
    expect(trapShown({ owner: 1 }, me, me, false)).toBe(true);
    expect(trapShown({ owner: 2 }, me, mate, false)).toBe(true);
    expect(trapShown({ owner: 3 }, me, foe, false)).toBe(false);
    expect(trapShown({ owner: 3 }, pl(1, 0, 0), pl(3, 0, 0), false)).toBe(false); // free-for-all: no team
    expect(trapShown({ owner: 3 }, undefined, foe, true)).toBe(true);
    expect(trapShown({ owner: 3 }, undefined, foe, false)).toBe(false);
  });
});
