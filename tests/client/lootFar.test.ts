import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { LootView } from '../../src/client/lootView';
import { emptyInventory } from '../../src/sim/economy';
import type { LootBag } from '../../src/sim/types';

// Many-cluster maps: bags past farM (zoom-scaled) are hidden, with hysteresis; farM = Infinity draws every bag.
// z 5: off the aim line, so no label canvas is drawn (no DOM in node)
const bag = (id: number, x: number): LootBag => ({ id, pos: { x, y: 0, z: 5 }, inv: { ...emptyInventory(), weapons: { rifle: { mag: 30, spare: 0 } } } as LootBag['inv'] });

function setup(farM: number) {
  const scene = new THREE.Scene();
  const v = new LootView(scene);
  v.farM = farM;
  v.sync([bag(1, 10), bag(2, 149), bag(3, 160), bag(4, 400)]);
  const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 2000);
  cam.position.set(0, 0, 0);
  cam.lookAt(1, 0, 0);
  const vis = () => scene.children.map((g) => g.visible);
  return { v, cam, vis };
}

describe('LootView far bags', () => {
  it('hides bags past farM, shows them again only inside farM - 20 m', () => {
    const { v, cam, vis } = setup(150);
    v.frame(0.016, 0, null, cam);
    expect(vis()).toEqual([true, true, false, false]);
    cam.position.x = 15; // bag 3 now 145 m: still hidden (hysteresis), bag 2 134 m
    v.frame(0.016, 0, null, cam);
    expect(vis()).toEqual([true, true, false, false]);
    cam.position.x = 35; // bag 3 at 125 m: back
    v.frame(0.016, 0, null, cam);
    expect(vis()).toEqual([true, true, true, false]);
  });

  it('a zoomed (narrow fov) camera keeps far bags', () => {
    const { v, cam, vis } = setup(150);
    cam.fov = 70 / 4;
    v.frame(0.016, 0, null, cam);
    expect(vis()).toEqual([true, true, true, true]);
  });

  it('farM = Infinity (≤10 islands) draws every bag', () => {
    const { v, cam, vis } = setup(Infinity);
    v.frame(0.016, 0, null, cam);
    expect(vis()).toEqual([true, true, true, true]);
  });
});
