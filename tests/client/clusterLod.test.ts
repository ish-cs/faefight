import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { StaticBatch } from '../../src/client/world/geo';
import { ClusterLod, CLUSTER_LOD_HIDE, CLUSTER_LOD_SHOW, nearestEdge, nextFar } from '../../src/client/world/clusterLod';

describe('cluster LOD (100-player maps)', () => {
  it('nearest edge is distance to the closest disc rim', () => {
    const discs = [{ x: 0, z: 0, r: 20 }, { x: 100, z: 0, r: 10 }];
    expect(nearestEdge(discs, 50, 0)).toBe(30); // min(50 − 20, 50 − 10)
    expect(nearestEdge(discs, 95, 0)).toBe(-5); // over the second disc
    expect(nearestEdge([], 0, 0)).toBe(Infinity);
  });

  it('hysteresis: goes far past HIDE, comes back only under SHOW', () => {
    expect(CLUSTER_LOD_SHOW).toBeLessThan(CLUSTER_LOD_HIDE);
    expect(nextFar(false, CLUSTER_LOD_HIDE - 1)).toBe(false);
    expect(nextFar(false, CLUSTER_LOD_HIDE + 1)).toBe(true);
    // in the band: keeps whatever it was
    const mid = (CLUSTER_LOD_HIDE + CLUSTER_LOD_SHOW) / 2;
    expect(nextFar(true, mid)).toBe(true);
    expect(nextFar(false, mid)).toBe(false);
    expect(nextFar(true, CLUSTER_LOD_SHOW - 1)).toBe(false);
  });

  it('ClusterLod toggles detail / stand-in visibility without flicker in the band', () => {
    const mk = () => ({ visible: true });
    const c = { detail: mk(), far: mk(), discs: [{ x: 0, z: 0, r: 10 }] };
    const lod = new ClusterLod([c as never]);
    expect(c.detail.visible).toBe(true);
    expect(c.far.visible).toBe(false);
    lod.update({ x: 10 + CLUSTER_LOD_HIDE + 5, z: 0 });
    expect([c.detail.visible, c.far.visible, lod.farCount()]).toEqual([false, true, 1]);
    // back inside HIDE but not under SHOW: stays far
    lod.update({ x: 10 + CLUSTER_LOD_HIDE - 5, z: 0 });
    expect(c.far.visible).toBe(true);
    lod.update({ x: 10 + CLUSTER_LOD_SHOW - 5, z: 0 });
    expect([c.detail.visible, c.far.visible, lod.farCount()]).toEqual([true, false, 0]);
  });

  it('poolLight moves light materials map-wide, keeps heavy ones per cluster', () => {
    const light = new THREE.MeshStandardNodeMaterial(), heavy = new THREE.MeshStandardNodeMaterial();
    const a = new StaticBatch(), b = new StaticBatch(), all = new StaticBatch();
    for (const s of [a, b]) {
      s.add(light, new THREE.BoxGeometry(1, 1, 1)); // 12 tris
      s.add(heavy, new THREE.SphereGeometry(1, 64, 64)); // ~8k tris
    }
    expect(StaticBatch.poolLight([a, b], all, 1000)).toBe(1);
    const g = new THREE.Group();
    expect(all.build(g, 'pool').map((m) => m.material)).toEqual([light]);
    expect(g.children[0] && (g.children[0] as THREE.Mesh).geometry.getAttribute('position').count).toBe(72); // both boxes
    expect(a.build(g, 'a').map((m) => m.material)).toEqual([heavy]);
    expect(b.build(g, 'b').map((m) => m.material)).toEqual([heavy]);
  });
});
