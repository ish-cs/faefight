import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { bumpStaticUniforms, installRefreshSkip, markStaticUniforms, refreshSkipStats } from '../../src/client/world/refreshSkip';

const FULL = 2, NONE = 0;

/** A fake renderer exposing the three internals refreshSkip hooks: every render object is FULL (node material). */
function setup() {
  const frame = { renderId: 1, updated: [] as unknown[], updateNode(n: unknown) { this.updated.push(n); } };
  const calls = { shared: 0, before: 0 };
  const texGen = new Map<THREE.Texture, number>();
  const gpu = {
    _nodes: { needsRefresh: () => FULL, getNodeFrameForRender: () => frame, updateBefore: () => { calls.before++; } },
    _textures: { get: (t: THREE.Texture) => ({ generation: texGen.get(t) ?? 0 }) },
    _bindings: { updateSharedForRender: () => { calls.shared++; } },
  };
  installRefreshSkip(gpu as unknown as THREE.WebGPURenderer);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial());
  const scene = new THREE.Scene();
  scene.add(mesh);
  const tex = new THREE.Texture();
  const texBinding = { isSampledTexture: true, groupNode: { shared: false }, textureNode: { value: tex }, texture: tex, version: tex.version, generation: 0 };
  const shared = { bindings: [{ isNodeUniformsGroup: true, groupNode: { shared: true } }] };
  const bindings = [shared, { bindings: [texBinding] }];
  const objectNode = { updateType: 'object' }, renderNode = { updateType: 'render' };
  const ro = { object: mesh, material: mesh.material, geometry: mesh.geometry, scene, getBindings: () => bindings, getNodeBuilderState: () => ({ updateNodes: [objectNode, renderNode] }) };
  const needsRefresh = gpu._nodes.needsRefresh as unknown as (r: unknown) => number;
  const check = () => needsRefresh(ro);
  const settle = () => { for (let i = 0; i < 4; i++) { frame.renderId++; check(); } };
  return { frame, calls, mesh, scene, tex, texBinding, check, settle, objectNode, renderNode };
}

describe('refreshSkip', () => {
  it('leaves unmarked objects on three\'s FULL refresh', () => {
    const { check } = setup();
    for (let i = 0; i < 6; i++) expect(check()).toBe(FULL);
  });

  it('marked static mesh: FULL while warming up, then NONE; shared groups updated once per render without object nodes', () => {
    const { frame, calls, mesh, check, objectNode, renderNode } = setup();
    markStaticUniforms(mesh);
    expect([check(), check(), check(), check()]).toEqual([FULL, FULL, FULL, FULL]);
    frame.renderId++; frame.updated.length = 0; calls.shared = 0;
    expect(check()).toBe(NONE);
    expect(calls.shared).toBe(1);
    expect(frame.updated).toContain(renderNode);
    expect(frame.updated).not.toContain(objectNode);
    expect(check()).toBe(NONE); // same render: shared group already current
    expect(calls.shared).toBe(1);
  });

  it('any change goes back to FULL: matrix, material, attributes, texture, environment, epoch', () => {
    const { mesh, scene, tex, texBinding, check, settle } = setup();
    markStaticUniforms(mesh);
    const changes: (() => void)[] = [
      () => { mesh.position.x += 1; mesh.updateMatrixWorld(); },
      () => { mesh.material.needsUpdate = true; },
      () => { mesh.geometry.attributes.position.needsUpdate = true; },
      () => { tex.needsUpdate = true; },
      () => { texBinding.textureNode.value = new THREE.Texture(); },
      () => { scene.environmentIntensity = 0.5; },
      () => bumpStaticUniforms(),
    ];
    for (const change of changes) {
      settle();
      expect(check()).toBe(NONE);
      change();
      expect(check()).toBe(FULL);
      // three's FULL refresh syncs the binding to the texture node, as Bindings._update does
      texBinding.texture = texBinding.textureNode.value; texBinding.version = texBinding.texture.version;
    }
    expect(refreshSkipStats.why.matrix).toBeGreaterThan(0);
  });

  it('skips skinned and batched meshes when marking', () => {
    const g = new THREE.Group();
    const sk = new THREE.SkinnedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial());
    const plain = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial());
    g.add(sk, plain);
    markStaticUniforms(g);
    expect(sk.userData.staticUniforms).toBeUndefined();
    expect(plain.userData.staticUniforms).toBe(true);
  });
});
