// Pure acoustic probes of the geometry around the listener (no Web Audio: node-testable).
//
// A handful of horizontal rays at ear height against the solid boxes near the listener (built-in cover, bunker
// walls, built pieces). Cached by the caller and re-run only every few snapshots or after moving, so the cost is a
// few dozen 2D slab tests a few times a second.

import { PIECES } from '../../sim/constants';
import { bunkerWallBoxes, type Box, type IslandLayout } from '../../sim/map';
import type { PieceState, Vec3 } from '../../sim/types';

/** A vertical box seen from above: centre, half extents in its own frame, rotation, vertical span. */
export type Wall = { x: number; z: number; hx: number; hz: number; c: number; s: number; y0: number; y1: number };

const wall = (x: number, z: number, hx: number, hz: number, rotY: number, y0: number, y1: number): Wall =>
  ({ x, z, hx, hz, c: Math.cos(rotY), s: Math.sin(rotY), y0, y1 });

/** Built-in cover and every bunker's walls (whole boxes, no slits): fixed for the match. */
export function staticWalls(statics: readonly Box[], islands: readonly IslandLayout[]): Wall[] {
  const out: Wall[] = [];
  const add = (b: Box) => out.push(wall(b.center.x, b.center.z, b.half.x, b.half.z, b.rotY, b.center.y - b.half.y, b.center.y + b.half.y));
  for (const b of statics) add(b);
  for (const isl of islands) for (const b of bunkerWallBoxes(isl.bunker, false)) add(b);
  return out;
}

/** A built piece as a wall; scaffold floors and ramps are open underneath, so they don't count. */
export function pieceWall(p: PieceState): Wall | null {
  if (p.kind === 'scaffold' || p.kind === 'ramp') return null;
  const s = PIECES[p.kind];
  return wall(p.pos.x, p.pos.z, s.w / 2, s.d / 2, p.rotY, p.pos.y, p.pos.y + s.h);
}

/** Headings probed (evenly spaced, first along +X). */
export const PROBE_DIRS = 8;

/**
 * Distance (m) from `p` along each of `out.length` horizontal headings to the first wall whose vertical span holds
 * p.y, or Infinity when nothing is within `range`. A ray starting inside a wall's footprint ignores that wall.
 */
export function probe(p: Vec3, sets: readonly (readonly Wall[])[], range: number, out: Float32Array): Float32Array {
  const n = out.length;
  out.fill(Infinity);
  for (const set of sets) for (const w of set) {
    if (p.y < w.y0 || p.y > w.y1) continue;
    const r = range + w.hx + w.hz;
    const ax = p.x - w.x, az = p.z - w.z;
    if (ax > r || ax < -r || az > r || az < -r) continue;
    // World → box-local (inverse of the sim's rotateY, as occlusion() in events.ts).
    const lx = ax * w.c - az * w.s, lz = ax * w.s + az * w.c;
    if (Math.abs(lx) <= w.hx && Math.abs(lz) <= w.hz) continue;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const dx = Math.cos(a), dz = Math.sin(a);
      const ldx = dx * w.c - dz * w.s, ldz = dx * w.s + dz * w.c;
      const t = slab(lx, lz, ldx, ldz, w.hx, w.hz);
      if (t < out[i] && t <= range) out[i] = t;
    }
  }
  return out;
}

/** Entry distance of the ray (px,pz)+t·(dx,dz), t ≥ 0, into the centred rect ±hx × ±hz; Infinity on a miss. */
function slab(px: number, pz: number, dx: number, dz: number, hx: number, hz: number): number {
  let t0 = 0, t1 = Infinity;
  if (Math.abs(dx) < 1e-9) { if (Math.abs(px) > hx) return Infinity; } else {
    let a = (-hx - px) / dx, b = (hx - px) / dx;
    if (a > b) { const x = a; a = b; b = x; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
  }
  if (Math.abs(dz) < 1e-9) { if (Math.abs(pz) > hz) return Infinity; } else {
    let a = (-hz - pz) / dz, b = (hz - pz) / dz;
    if (a > b) { const x = a; a = b; b = x; }
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
  }
  return t0 <= t1 ? t0 : Infinity;
}

/** Unit heading of probe direction i (of n). */
export function probeDir(i: number, n = PROBE_DIRS): { x: number; z: number } {
  const a = (i / n) * Math.PI * 2;
  return { x: Math.cos(a), z: Math.sin(a) };
}

/** A wall closer than this (m) on a heading shelters the ear from wind on that side (fully when touching it). */
export const SHELTER_R = 6;

/**
 * Wind exposure 0..1: 0 = inside a bunker; ~0.2 tucked in behind walls; ~0.5 on open ground; 1 high up on an open
 * spot by the water. `dists` = probe() at ear height, `height` = ear above the ground or sea below (m).
 */
export function windExposure(dists: ArrayLike<number>, height: number, shoreDist: number, inBunker: boolean): number {
  if (inBunker) return 0;
  let shelter = 0;
  for (let i = 0; i < dists.length; i++) if (dists[i] < SHELTER_R) shelter += 1 - dists[i] / SHELTER_R;
  shelter = Math.min(1, (shelter / Math.max(1, dists.length)) * 2.2);
  const h = Math.min(1, Math.max(0, (height - 2) / 10));
  const high = h * h * (3 - 2 * h);
  const edge = Math.exp(-Math.max(0, shoreDist) / 8);
  return Math.min(1, (1 - 0.75 * shelter) * (0.5 + 0.35 * high + 0.15 * edge));
}

/** Ground (or sea) height under p: the island top when over one, else the water line. */
export function groundBelow(p: Vec3, islands: readonly { center: Vec3; radius: number; groundY: number }[], waterY: number): number {
  for (const isl of islands) if (Math.hypot(p.x - isl.center.x, p.z - isl.center.z) <= isl.radius) return isl.groundY;
  return waterY;
}

/** Probe range (m) for reflections; shelter only looks at the first SHELTER_R of it. */
export const REFLECT_RANGE = 30;
/** Early-reflection taps (slap-back off nearby walls); the power saver keeps only the nearest. */
export const MAX_TAPS = 3;
const SPEED_OF_SOUND = 343;

export type Tap = { dir: number; d: number; delay: number; gain: number };

/**
 * Early reflections off the walls around the ear: the nearest `max` hits (≥ 2 m: a closer wall would only colour the
 * direct sound, a comb filter) on distinct headings, each a delayed (2d / 343 s), quieter copy from that wall. Plus how enclosed the spot
 * is (0 = open → 1 = walls on every side within 20 m), which lengthens and thickens the tail.
 */
export function reflections(dists: ArrayLike<number>, max = MAX_TAPS): { taps: Tap[]; enclosure: number } {
  const taps: Tap[] = [];
  let enclosed = 0;
  for (let i = 0; i < dists.length; i++) {
    const d = dists[i];
    if (d <= 20) enclosed++;
    if (!(d >= 2 && d <= REFLECT_RANGE)) continue;
    taps.push({ dir: i, d, delay: (2 * d) / SPEED_OF_SOUND, gain: 0.34 / (1 + d / 8) });
  }
  taps.sort((a, b) => a.d - b.d);
  return { taps: taps.slice(0, max), enclosure: enclosed / Math.max(1, dists.length) };
}
