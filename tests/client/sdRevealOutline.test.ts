import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { soldierLook } from '../../src/client/characters/body';
import { makeBody, prepareAssets, type CharacterAssets } from '../../src/client/characters/loader';
import { REVEAL_LAYER, revealIds, revealShell } from '../../src/client/characters/revealOutline';
import type { PlayerState } from '../../src/sim/types';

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
  it('a mask twin per body LOD: same geometry and skeleton, a hidden child, only on the reveal layer (never the main camera)', () => {
    const cam = new THREE.PerspectiveCamera(); // the main camera: layer 0 (+ the caster layers sky.ts enables, < 8)
    for (const body of bodyMeshes(0x3aa0ff)) {
      const s = revealShell(body);
      expect(s.parent).toBe(body);
      expect(s.geometry).toBe(body.geometry);
      expect(s.skeleton).toBe(body.skeleton);
      expect(s.bindMatrix.equals(body.bindMatrix)).toBe(true);
      expect(s.visible).toBe(false);
      expect(s.castShadow).toBe(false);
      expect(s.layers.mask).toBe(1 << REVEAL_LAYER);
      expect(s.layers.test(cam.layers)).toBe(false);
      // a mask, not a glow: opaque, no blending, no fill colour to see
      const m = s.material as THREE.MeshBasicNodeMaterial;
      expect(m.transparent).toBe(false);
      expect(m.blending).toBe(THREE.NormalBlending);
    }
  });

  it('one shared mask material for every body', () => {
    const [a] = bodyMeshes(0xff7744), [c] = bodyMeshes(0x22cc66);
    expect(revealShell(c).material).toBe(revealShell(a).material);
  });

  it('never outlines yourself (or your seat after /spectate) or the player you follow; only the living, only in sudden death', () => {
    const p = (id: number, alive = true) => ({ id, alive }) as PlayerState;
    const players = [p(1), p(2), p(3), p(4, false), p(5)];
    expect([...revealIds({ suddenDeath: false, players }, 1)]).toEqual([]);
    expect([...revealIds({ suddenDeath: true, players }, 1)]).toEqual([2, 3, 5]);
    expect([...revealIds({ suddenDeath: true, players }, 1, 3)]).toEqual([2, 5]);
    expect([...revealIds({ suddenDeath: true, players }, -1, 2)]).toEqual([1, 3, 5]);
    // after /spectate: no local player (0), our old seat (1) is a bot's now, following 3
    expect([...revealIds({ suddenDeath: true, players }, 0, 3, 1)]).toEqual([2, 5]);
  });
});
