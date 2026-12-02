import type * as THREE from 'three/webgpu';

/**
 * Many-cluster (100-player) maps: each cluster's static island content is one group (`detail`) with a cheap
 * stand-in (`far`: slab discs + bunker wall boxes, no shadows). A cluster whose nearest island edge is more than
 * HIDE m from the camera swaps to its stand-in; it swaps back under SHOW m (hysteresis: no flicker at the line).
 *
 * Why 300 / 260 m: the shadow cascades end at 90 / 180 / 300 m (low / high / ultra), so nothing that far casts in
 * any preset; the haze gets its extra density from 250 m; and a 5 m bunker 300 m off is ~1° tall (a few pixels),
 * where the stand-in's exact wall boxes read the same. A harbor cluster is ~300 m across, so the camera's own
 * cluster and the facing side of its neighbours always stay detailed.
 */
export const CLUSTER_LOD_HIDE = 300;
export const CLUSTER_LOD_SHOW = 260;

export type Disc = { x: number; z: number; r: number };

/** Distance (m, XZ) from (x, z) to the nearest edge of any disc (≤ 0 = over one). */
export function nearestEdge(discs: readonly Disc[], x: number, z: number): number {
  let d = Infinity;
  for (const c of discs) d = Math.min(d, Math.hypot(c.x - x, c.z - z) - c.r);
  return d;
}

/** Next far/near state of a cluster `d` m away (nearest edge), with hysteresis. */
export function nextFar(wasFar: boolean, d: number, hide = CLUSTER_LOD_HIDE, show = CLUSTER_LOD_SHOW): boolean {
  return wasFar ? d > show : d > hide;
}

export type LodCluster = { detail: THREE.Object3D; far: THREE.Object3D; discs: Disc[] };

export class ClusterLod {
  private far: boolean[];
  constructor(readonly clusters: LodCluster[]) {
    this.far = clusters.map(() => false);
    for (const c of clusters) { c.detail.visible = true; c.far.visible = false; }
  }

  /** Per frame, from the render camera's position. */
  update(pos: { x: number; z: number }) {
    for (let k = 0; k < this.clusters.length; k++) {
      const c = this.clusters[k];
      const f = nextFar(this.far[k], nearestEdge(c.discs, pos.x, pos.z));
      if (f === this.far[k]) continue;
      this.far[k] = f;
      c.detail.visible = !f;
      c.far.visible = f;
    }
  }

  /** How many clusters are on their stand-in now (debug / tests). */
  farCount(): number { return this.far.filter(Boolean).length; }
}
