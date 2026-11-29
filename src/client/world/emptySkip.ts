import * as THREE from 'three/webgpu';
import { perfOff } from './perfFlags';

/**
 * Skip render objects with nothing to draw (perf: render submit).
 *
 * Pooled InstancedMeshes (built pieces, barriers, casings, decals…) sit in the scene at `count = 0` until used, and a
 * mesh can hold an empty drawRange. three still runs the whole per-object path for them on every pass (render
 * object lookup, refresh check, uniform/bind-group update, pipeline lookup) and only drops the draw at the very end
 * (RenderObject.getDrawParameters → null): ~45 of ~320 objects a frame at ultra in a fresh match. This drops them
 * before any of that. Runs after onBeforeRender (renderObject calls it first), so a count set there still counts.
 * Not while recording a render bundle (it would miss an object for good). `?noemptyskip` turns it off (A/B).
 */
export function isEmptyDraw(object: THREE.Object3D): boolean {
  if ((object as THREE.InstancedMesh).isInstancedMesh && (object as THREE.InstancedMesh).count === 0) return true;
  const g = (object as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
  return g?.drawRange?.count === 0;
}

export function installEmptySkip(gpu: THREE.WebGPURenderer) {
  if (perfOff('noemptyskip')) { console.info('[emptySkip] off (?noemptyskip)'); return; }
  const priv = gpu as unknown as { _renderObjectDirect?: (o: THREE.Object3D, ...a: unknown[]) => void; _currentRenderBundle?: unknown };
  const orig = priv._renderObjectDirect;
  if (typeof orig !== 'function' || !('_currentRenderBundle' in priv)) {
    console.warn('[emptySkip] three internals changed (no _renderObjectDirect / _currentRenderBundle): empty skip disabled');
    return;
  }
  // three re-reads this._renderObjectDirect into _handleObjectFunction at every render(), so the own property is used
  priv._renderObjectDirect = function (this: typeof priv, object: THREE.Object3D, ...a: unknown[]) {
    if (this._currentRenderBundle == null && isEmptyDraw(object)) return;
    return orig.call(this, object, ...a);
  };
}
