import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { soldierLook } from '../../src/client/characters/body';
import { makeBody, prepareAssets, type CharacterAssets } from '../../src/client/characters/loader';
import { REVEAL, revealShell } from '../../src/client/characters/revealOutline';

let assets: CharacterAssets;
beforeAll(async () => {
  const fsMod = 'node:fs'; // no @types/node in this repo
  const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as { readFileSync(p: string): Uint8Array };
  const buf = readFileSync('public/assets/characters/swat/swat.glb');
  const gltf = await new GLTFLoader().parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer, '');
  assets = prepareAssets(gltf as unknown as { scene: THREE.Object3D; animations: THREE.AnimationClip[] });
});

const bodyMeshes = (color: number) => makeBody(assets, soldierLook(7), color).lods;

describe('sudden-death reveal outline', () => {
  it('a shell per body LOD: same geometry and skeleton, a hidden child, drawn last through walls, no shadow', () => {
    for (const body of bodyMeshes(0x3aa0ff)) {
      const s = revealShell(body, 0x3aa0ff);
      expect(s.parent).toBe(body);
      expect(s.geometry).toBe(body.geometry);
      expect(s.skeleton).toBe(body.skeleton);
      expect(s.bindMatrix.equals(body.bindMatrix)).toBe(true);
      expect(s.visible).toBe(false);
      expect(s.castShadow).toBe(false);
      expect(s.renderOrder).toBe(REVEAL.renderOrder);
      const m = s.material as THREE.MeshBasicNodeMaterial;
      expect(m.depthTest).toBe(false);
      expect(m.depthWrite).toBe(false);
      expect(m.transparent).toBe(true);
    }
  });

  it('one material per colour (shared by every avatar of that colour), the colour as a uniform', () => {
    const [a] = bodyMeshes(0xff7744), [b] = bodyMeshes(0xff7744), [c] = bodyMeshes(0x22cc66);
    const sa = revealShell(a, 0xff7744), sb = revealShell(b, 0xff7744), sc = revealShell(c, 0x22cc66);
    expect(sb.material).toBe(sa.material);
    expect(sc.material).not.toBe(sa.material);
    expect((sc.material as THREE.MeshBasicNodeMaterial).color.getHex()).toBe(0x22cc66);
  });
});
