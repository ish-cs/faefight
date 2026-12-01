import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { PieceLayer } from '../../src/client/world/pieces';
import { PIECES } from '../../src/sim/constants';
import type { PieceKind, PieceState } from '../../src/sim/types';

// PieceLayer.sync keeps stable instance slots and rewrites only changed pieces. Whatever the edit sequence,
// every live piece must sit in exactly one slot of its kind with the matrix / damage / edge mask a full rebuild gives.
const KINDS: PieceKind[] = ['wood', 'metal', 'ramp', 'sandbags', 'steel', 'container'].filter((k) => k in PIECES) as PieceKind[];

function check(L: PieceLayer, pieces: PieceState[]) {
  const kinds = (L as unknown as { kinds: Map<string, { meshes: THREE.InstancedMesh[]; proxy: THREE.InstancedMesh; dmg: THREE.InterleavedBufferAttribute; conn: THREE.InterleavedBufferAttribute; slots: number[] }> }).kinds;
  const cellM = L.cellInfo().cellM;
  const used = new Map<string, Set<number>>();
  const m = new THREE.Matrix4(), want = new THREE.Matrix4(), q = new THREE.Quaternion();
  for (const p of pieces) {
    const info = L.info(p.id)!;
    expect(info, `piece ${p.id}`).toBeTruthy();
    expect(info.kind).toBe(p.kind);
    const key = cellM ? `${p.kind}@${Math.floor(p.pos.x / cellM)},${Math.floor(p.pos.z / cellM)}` : p.kind;
    const K = kinds.get(key)!;
    expect(K, key).toBeTruthy();
    expect(info.index).toBeLessThan(K.meshes[0].count);
    expect(K.slots[info.index]).toBe(p.id);
    const u = used.get(key) ?? new Set(); used.set(key, u);
    expect(u.has(info.index)).toBe(false);
    u.add(info.index);
    want.compose(new THREE.Vector3(p.pos.x, p.pos.y, p.pos.z), q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), p.rotY), new THREE.Vector3(1, 1, 1));
    for (const im of [...K.meshes, K.proxy]) { im.getMatrixAt(info.index, m); expect(m.elements.map((x) => +x.toFixed(5))).toEqual(want.elements.map((x) => +x.toFixed(5))); }
    expect(K.dmg.getX(info.index)).toBeCloseTo(Math.min(1, Math.max(0, 1 - p.hp / PIECES[p.kind].hp)), 5);
    expect(K.conn.getW(info.index)).toBe(L.graph.mask(p.id));
  }
  for (const [key, K] of kinds) expect(K.meshes[0].count, key).toBe(used.get(key)?.size ?? 0);
  // every layer's hull is in the raycast list exactly once
  expect(new Set(L.proxies)).toEqual(new Set([...kinds.values()].map((K) => K.proxy)));
}

// slot materials load textures (needs a DOM); slots don't depend on the material
(PieceLayer.prototype as unknown as { matFor: () => THREE.Material }).matFor = () => new THREE.MeshBasicNodeMaterial();

describe('PieceLayer stable slots', () => {
  it.each([0, 16])('random adds / removes / moves / damage / kind swaps stay consistent (incl. capacity growth), cell %i m', (cell) => {
    const L = new PieceLayer();
    L.setCell(cell);
    let rnd = 12345;
    const r = () => ((rnd = (rnd * 1103515245 + 12345) >>> 0) / 2 ** 32);
    let next = 1;
    let live: PieceState[] = [];
    const mk = (): PieceState => { const kind = KINDS[Math.floor(r() * KINDS.length)]; return { id: next++, kind, owner: 0, pos: { x: Math.round(r() * 40) * 2, y: Math.round(r() * 3) * 3, z: Math.round(r() * 40) * 2 }, rotY: Math.floor(r() * 4) * Math.PI / 2, hp: PIECES[kind].hp }; };
    for (let step = 0; step < 60; step++) {
      live = live.filter(() => r() > 0.15);
      const adds = step === 20 ? 200 : Math.floor(r() * 12); // one burst past the 64 starting capacity
      for (let i = 0; i < adds; i++) live.push(mk());
      live = live.map((p) => {
        const u = r();
        if (u < 0.1) return { ...p, hp: Math.max(1, p.hp - 10) };
        if (u < 0.13) return { ...p, pos: { ...p.pos, x: p.pos.x + 2 } };
        if (u < 0.14) { const kind = KINDS[(KINDS.indexOf(p.kind) + 1) % KINDS.length]; return { ...p, kind, hp: PIECES[kind].hp }; }
        return p;
      });
      L.sync(live.map((p) => ({ ...p, pos: { ...p.pos } })));
      check(L, live);
    }
    L.sync([]);
    check(L, []);
  });

  it('many-cluster maps: cells past the stand-in range are hidden, back under the show range; one layer per kind otherwise', () => {
    const L = new PieceLayer();
    const kinds = (L as unknown as { kinds: Map<string, { meshes: THREE.InstancedMesh[] }> }).kinds;
    const wood = (id: number, x: number, z: number): PieceState => ({ id, kind: 'wood', owner: 0, pos: { x, y: 0, z }, rotY: 0, hp: PIECES.wood.hp });
    L.sync([wood(1, 10, 10), wood(2, 1000, 10)]);
    expect(L.cellInfo()).toEqual({ cellM: 0, layers: 0, shown: 0 });
    L.cull({ x: 0, z: 0 }); // single layer: never culled
    expect(kinds.get('wood')!.meshes.every((m) => m.visible && m.count === 2)).toBe(true);
    L.setCell(128);
    L.sync([wood(1, 10, 10), wood(2, 1000, 10)]);
    expect(kinds.get('wood')!.meshes[0].count).toBe(0);
    const near = kinds.get('wood@0,0')!, far = kinds.get('wood@7,0')!;
    L.cull({ x: 0, z: 0 });
    expect(near.meshes.every((m) => m.visible)).toBe(true);
    expect(far.meshes.every((m) => !m.visible)).toBe(true); // cell x 896..1024: 896 m off
    expect(L.cellInfo()).toEqual({ cellM: 128, layers: 2, shown: 1 });
    L.cull({ x: 600, z: 0 }); // 296 m from the far cell: still hidden (hysteresis), near cell 472 m off → hidden
    expect(far.meshes[0].visible).toBe(false);
    expect(near.meshes[0].visible).toBe(false);
    L.cull({ x: 640, z: 0 }); // 256 m < show range
    expect(far.meshes[0].visible).toBe(true);
  });
});
