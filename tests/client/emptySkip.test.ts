import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { installEmptySkip, isEmptyDraw } from '../../src/client/world/emptySkip';

describe('emptySkip', () => {
  it('flags zero-count instanced meshes and empty draw ranges only', () => {
    const geo = new THREE.BoxGeometry();
    const im = new THREE.InstancedMesh(geo, undefined, 4);
    expect(isEmptyDraw(im)).toBe(false);
    im.count = 0;
    expect(isEmptyDraw(im)).toBe(true);
    const m = new THREE.Mesh(new THREE.BoxGeometry());
    expect(isEmptyDraw(m)).toBe(false);
    m.geometry.setDrawRange(0, 0);
    expect(isEmptyDraw(m)).toBe(true);
    expect(isEmptyDraw(new THREE.Group())).toBe(false);
  });

  it('drops empty objects before three touches them, except while recording a render bundle', () => {
    const drawn: THREE.Object3D[] = [];
    const gpu = { _currentRenderBundle: null as unknown, _renderObjectDirect(o: THREE.Object3D) { drawn.push(o); } };
    installEmptySkip(gpu as unknown as THREE.WebGPURenderer);
    const empty = new THREE.InstancedMesh(new THREE.BoxGeometry(), undefined, 2);
    empty.count = 0;
    const full = new THREE.Mesh(new THREE.BoxGeometry());
    gpu._renderObjectDirect(empty);
    gpu._renderObjectDirect(full);
    expect(drawn).toEqual([full]);
    gpu._currentRenderBundle = {};
    gpu._renderObjectDirect(empty);
    expect(drawn).toEqual([full, empty]);
  });
});
