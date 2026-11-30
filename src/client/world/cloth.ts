import * as THREE from 'three/webgpu';
import { abs, float, fract, min, mix, positionLocal, renderGroup, sin, step, time, uniform, uv, vec3, vertexColor } from 'three/tsl';
import type { StaticBatch } from './geo';
import { mat } from './geo';
import { mats } from './materials';
import { WIND_DIR, WIND_X, WIND_Z } from './wind';

/**
 * Flags and windsocks on the backdrop quays, moving in the shared wind (wind.ts). All cloth is one merged mesh with
 * one material: the sway is in the vertex shader (no per-frame CPU per object), the only per-frame CPU is easing
 * two uniforms (strength toward the storm / breeze, flutter on/off for the power saver). No shadow casting.
 *
 * Geometry is built already flying downwind (the direction is fixed for the match). uv.x = 0 at the attached edge
 * (the hoist / the windsock's mouth) → 1 at the free end; uv.y in 0..1 = a flag, 2..3 = a windsock.
 */

/**
 * Eased wind strength (1 = breeze, wind.ts STORM_WIND in the storm) and the flutter level (0 in the power saver).
 * Global, changing between frames → renderGroup (refreshSkip.ts: a frozen mesh's object-group uniforms are not refreshed).
 */
const strengthU = uniform(1).setGroup(renderGroup);
const flutterU = uniform(1).setGroup(renderGroup);
let target = 1;

/** Per frame: ease toward `strength` over a few seconds; `saver` drops the fast flutter (slow sway stays). */
export function clothFrame(dt: number, strength: number, saver: boolean) {
  target = strength;
  const k = 1 - Math.exp(-Math.max(0, dt) / 3);
  strengthU.value += (target - strengthU.value) * k;
  flutterU.value = saver ? 0 : 1;
}

let clothMat: THREE.MeshStandardNodeMaterial | null = null;
export function clothMaterial() {
  if (clothMat) return clothMat;
  // no vertexColors flag: the tint is read in colorNode (vertexColor()), so it isn't multiplied in twice
  const m = new THREE.MeshStandardNodeMaterial({ side: THREE.DoubleSide, roughness: 0.88, metalness: 0 });
  m.name = 'cloth';
  const u = uv().x, v = uv().y, sock = step(1.5, v);
  const p = positionLocal; // the merged dressing mesh sits at the world origin: local = world
  // slow gusts, out of phase from pole to pole
  const ph = p.x.mul(0.043).add(p.z.mul(0.061));
  const gust = sin(time.mul(0.41).add(ph.mul(7))).mul(sin(time.mul(1.07).add(ph.mul(11)))).mul(0.3).add(0.85);
  const s = min(strengthU.mul(gust), 2.4);
  const side = vec3(-WIND_Z, 0, WIND_X); // horizontal, across the wind
  const free2 = u.mul(u);
  // flag: a travelling ripple across the cloth (fuller in a gale; fixed speed: a strength-scaled phase would chirp) and a slack droop when the wind eases
  const ripple = sin(u.mul(7.5).sub(time.mul(4.6)).add(ph.mul(40))).mul(u).mul(s.mul(0.06).add(0.05)).mul(flutterU.mul(0.7).add(0.3));
  const flagOff = side.mul(ripple).add(vec3(0, free2.mul(float(1.15).sub(min(s, 1.15))).mul(-0.5), 0));
  // windsock: droops when the breeze drops, stands out in a gale, and wags a little
  const wag = sin(time.mul(2.1).add(ph.mul(30))).mul(free2).mul(0.09).mul(flutterU.mul(0.6).add(0.4));
  const sockOff = side.mul(wag).add(vec3(0, free2.mul(float(1.6).sub(min(s, 1.6))).mul(-0.4), 0));
  m.positionNode = p.add(mix(flagOff, sockOff, sock));
  // patterns: flag = tint with a pale fly half and a dark hoist band; sock = tint/white bands
  const col = vertexColor();
  const flag = mix(mix(col, vec3(0.9, 0.9, 0.86), step(0.5, v).mul(0.75)), col.mul(0.35), step(u, 0.14));
  const bands = mix(col, vec3(0.92, 0.92, 0.9), step(0.5, fract(u.mul(2.5))));
  m.colorNode = mix(flag, bands, sock);
  // fabric facing away from the sun still lets some light through: soften the backside
  m.roughnessNode = float(0.88).sub(abs(ripple).mul(0.4));
  clothMat = m;
  return m;
}

const down = (x: number, y: number, z: number) => mat(x, y, z, 0, -WIND_DIR, 0); // local +X → downwind

/** Flagpole of height h at world (x, y, z) with a fw × fh flag flying downwind from the top. */
export function flagpole(b: StaticBatch, x: number, y: number, z: number, h: number, col: number, fw = 1.9, fh = 1.15) {
  const M = mats();
  b.add(M.galv, new THREE.CylinderGeometry(0.035, 0.06, h, 8), mat(x, y + h / 2, z), 0xd8dcdc);
  b.add(M.galv, new THREE.SphereGeometry(0.07, 8, 6), mat(x, y + h + 0.05, z), 0xd8c070, false);
  const g = new THREE.PlaneGeometry(fw, fh, 12, 4).translate(fw / 2 + 0.05, 0, 0);
  b.add(clothMaterial(), g, down(x, y + h - fh / 2 - 0.12, z), col, false, true);
}

/** Windsock mast at world (x, y, z): a cone of cloth `len` long flying downwind from a hoop. */
export function windsock(b: StaticBatch, x: number, y: number, z: number, h = 5.5, len = 2.2) {
  const M = mats();
  b.add(M.galv, new THREE.CylinderGeometry(0.04, 0.06, h, 8), mat(x, y + h / 2, z), 0xd8dcdc);
  b.add(M.galv, new THREE.BoxGeometry(0.5, 0.05, 0.05), down(x + WIND_X * 0.25, y + h, z + WIND_Z * 0.25), 0xd8dcdc, false);
  const r0 = 0.28, top = y + h;
  b.add(M.galv, new THREE.TorusGeometry(r0, 0.015, 4, 16).rotateY(Math.PI / 2), down(x + WIND_X * 0.5, top, z + WIND_Z * 0.5), 0xd8dcdc, false);
  // open cone along +X, mouth at x = 0 (uv.x 0) to the tail (uv.x 1); uv.y 2..3 marks it a sock
  const g = new THREE.CylinderGeometry(r0 * 0.45, r0, len, 12, 6, true).rotateZ(-Math.PI / 2).translate(len / 2, 0, 0);
  const pos = g.getAttribute('position'), uvs = g.getAttribute('uv');
  for (let i = 0; i < pos.count; i++) uvs.setXY(i, pos.getX(i) / len, 2 + uvs.getX(i));
  b.add(clothMaterial(), g, down(x + WIND_X * 0.5, top, z + WIND_Z * 0.5), 0xe2571e, false, true);
}

/** Flag colours (original: plain harbor signal tints, no real-world flags). */
export const FLAG_COLS = [0x1f4f9a, 0xc23a2a, 0x2f7a46, 0xe2b21c];

/**
 * Three flagpoles and a windsock on the west end of a backdrop quay (the spot clusters.ts quayObstacles keeps free:
 * x −0.99..−0.93 hw, z0 + 2..12). `at` = the quay frame (islands.ts frameOf). The first slots stay clear of the
 * harbor palm at (−0.95 hw, z0 + 3).
 */
export function dressFlags(b: StaticBatch, at: (x: number, y: number, z: number) => THREE.Matrix4, hw: number, z0: number, top: number, idx: number) {
  const w = (z: number) => new THREE.Vector3().setFromMatrixPosition(at(-0.96 * hw, top, z0 + z));
  for (let k = 0; k < 3; k++) {
    const p = w(6.2 + k * 2);
    flagpole(b, p.x, p.y, p.z, 7.4 - k * 0.5, FLAG_COLS[(idx + k) % FLAG_COLS.length]);
  }
  const s = w(11.6);
  windsock(b, s.x, s.y, s.z);
}
