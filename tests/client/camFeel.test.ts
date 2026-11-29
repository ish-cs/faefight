import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { CamFeel, flinchRoll, hitSide, landDip } from '../../src/client/camFeel';
import type { MatchEvent } from '../../src/sim/types';

const cam = () => { const c = new THREE.PerspectiveCamera(); c.rotation.order = 'YXZ'; return c; };
/** run `secs` of frames at 120 fps, re-basing the camera each frame like the game does; returns the extremes seen */
function run(f: CamFeel, secs: number, vy: (t: number) => number, shake = 1, bob = true) {
  let minY = 0, maxRoll = 0, minRoll = 0;
  for (let t = 0; t < secs; t += 1 / 120) {
    const c = cam();
    f.frame(1 / 120, c, vy(t), 0, shake, bob);
    minY = Math.min(minY, c.position.y); maxRoll = Math.max(maxRoll, c.rotation.z); minRoll = Math.min(minRoll, c.rotation.z);
  }
  return { minY, maxRoll, minRoll };
}
const hit = (by: number, target: number, amount: number): MatchEvent => ({ t: 0, type: 'hit', data: { by, target, amount } });

describe('camera feel', () => {
  it('landDip: nothing below the landing threshold, deeper for harder falls, capped', () => {
    expect(landDip(-3)).toBe(0);
    expect(landDip(-6)).toBeGreaterThan(0.03);
    expect(landDip(-12)).toBeGreaterThan(landDip(-6));
    expect(landDip(-60)).toBe(0.11);
    expect(flinchRoll(200)).toBeLessThanOrEqual(0.02);
  });
  it('hitSide: right of the view → +1, left → −1, ahead → 0 (yaw 0 looks down −z)', () => {
    expect(hitSide({ x: 0, z: 0 }, { x: 10, z: 0 }, 0)).toBeCloseTo(1);
    expect(hitSide({ x: 0, z: 0 }, { x: -10, z: 0 }, 0)).toBeCloseTo(-1);
    expect(hitSide({ x: 0, z: 0 }, { x: 0, z: -10 }, 0)).toBeCloseTo(0);
  });
  it('a hard landing dips the eye then settles back; off with camera bob off or screen shake 0', () => {
    const fall = (t: number) => (t < 0.4 ? -10 : 0);
    const r = run(new CamFeel(), 1.5, fall);
    expect(r.minY).toBeLessThan(-0.05);
    expect(r.minY).toBeGreaterThan(-0.12);
    const settled = cam(); const f = new CamFeel(); run(f, 1.5, fall); f.frame(1 / 120, settled, 0, 0, 1, true);
    expect(Math.abs(settled.position.y)).toBeLessThan(1e-3);
    expect(run(new CamFeel(), 1.5, fall, 1, false).minY).toBe(0);
    expect(run(new CamFeel(), 1.5, fall, 0, true).minY).toBe(0);
  });
  it('a hit from the right rolls the head away (positive roll), from the left the other way', () => {
    const f = new CamFeel();
    f.onEvents([hit(2, 1, 40)], 1, { x: 0, y: 0, z: 0 }, () => ({ x: 20, y: 0, z: 0 }));
    const r = run(f, 0.6, () => 0);
    expect(r.maxRoll).toBeGreaterThan(0.005);
    expect(r.minRoll).toBeGreaterThan(-1e-3);
    const g = new CamFeel();
    g.onEvents([hit(2, 1, 40)], 1, { x: 0, y: 0, z: 0 }, () => ({ x: -20, y: 0, z: 0 }));
    expect(run(g, 0.6, () => 0).minRoll).toBeLessThan(-0.005);
  });
});
