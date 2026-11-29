import { describe, expect, test } from 'vitest';
import { RECOIL_SEC, YawTrack, flashSize, lensLevel, lensState, lerpAngle, recoilKick, turretSource } from '../../src/client/world/turretLook';
import { turretLockOn } from '../../src/client/qol/alerts';
import { InputAccumulator } from '../../src/client/inputAccum';
import { TURRET } from '../../src/sim/constants';
import { NO_INPUT, type MatchEvent, type TurretNet } from '../../src/sim/types';

const tu = (id: number, x: number, z: number, extra: Partial<TurretNet> = {}): TurretNet =>
  ({ id, owner: 1, pos: { x, y: 2, z }, yaw: 0, hp: TURRET.hp, tgt: -1, fired: -1, arm: 0, ...extra });

describe('sentry turret look', () => {
  test('the barrel kicks back fast and eases forward; the flash is brief', () => {
    expect(recoilKick(-1)).toBe(0);
    expect(recoilKick(NaN)).toBe(0);
    expect(recoilKick(0)).toBe(0);
    const peak = recoilKick(0.025);
    expect(peak).toBeGreaterThan(0.05);
    const back = [0.05, 0.08, 0.12, 0.16].map(recoilKick);
    for (let i = 1; i < back.length; i++) expect(back[i]).toBeLessThan(back[i - 1]);
    expect(recoilKick(RECOIL_SEC)).toBe(0);
    expect(flashSize(0)).toBe(1);
    expect(flashSize(0.03)).toBeCloseTo(0.5, 5);
    expect(flashSize(0.06)).toBe(0);
    expect(flashSize(-0.01)).toBe(0);
  });

  test('the lens: arming, locking on (warm-up), firing, idle', () => {
    expect(lensState({ tgt: -1, arm: 5 }, 4)).toBe('arming');
    expect(lensState({ tgt: 3, arm: 5 }, 4.5)).toBe('locking');
    expect(lensState({ tgt: 3, arm: 5 }, 5)).toBe('firing');
    expect(lensState({ tgt: -1, arm: 5 }, 6)).toBe('idle');
    // Blinks while arming / locking; steady otherwise; locking blinks faster.
    const flips = (s: Parameters<typeof lensLevel>[0]) => { let n = 0; for (let ms = 0; ms < 1000; ms += 10) if (lensLevel(s, ms) !== lensLevel(s, ms + 10)) n++; return n; };
    expect(flips('arming')).toBeGreaterThan(2);
    expect(flips('locking')).toBeGreaterThan(flips('arming'));
    expect(flips('firing')).toBe(0);
    expect(flips('idle')).toBe(0);
    expect(lensLevel('firing', 0)).toBeGreaterThan(lensLevel('idle', 0));
  });

  test('head yaw: blended between snapshots at the render time, the short way round, held at the ends', () => {
    expect(lerpAngle(3, -3, 0.5)).toBeCloseTo(Math.PI, 2); // across ±π, not through 0
    const tr = new YawTrack();
    expect(tr.sample(0)).toBe(0);
    tr.push(1, 0); tr.push(1.1, 0.4); tr.push(1.2, 0.8);
    expect(tr.sample(0.5)).toBe(0);
    expect(tr.sample(1.05)).toBeCloseTo(0.2, 6);
    expect(tr.sample(1.15)).toBeCloseTo(0.6, 6);
    expect(tr.sample(9)).toBe(0.8);
    tr.push(0.5, 2); // time went back (replay seek): starts over
    expect(tr.sample(1)).toBe(2);
    const many = new YawTrack();
    for (let i = 0; i < 20; i++) many.push(i, i);
    expect(many.sample(0)).toBe(14); // keeps only the newest few
  });

  test('a turret hit comes from that turret (its muzzle), not from its owner', () => {
    expect(turretSource(undefined, 1)).toBeNull();
    expect(turretSource([tu(4, 0, 0)], 'x')).toBeNull();
    expect(turretSource([tu(4, 0, 0), tu(7, 10, -3)], 7)).toEqual({ x: 10, y: 2 + TURRET.muzzleY, z: -3 });
    expect(turretSource([tu(4, 0, 0)], 9)).toBeNull();
  });

  test('"turret spotted you": only a lock on me, the newest one', () => {
    const ev = (data: Record<string, unknown>): MatchEvent => ({ t: 1, type: 'turret', data });
    expect(turretLockOn({ events: [] }, 1)).toBeNull();
    expect(turretLockOn({ events: [ev({ what: 'lock', id: 3, pos: { x: 1, y: 0, z: 0 }, owner: 2, target: 5 })] }, 1)).toBeNull();
    expect(turretLockOn({ events: [ev({ what: 'shot', id: 3, owner: 2, target: 1, from: { x: 0, y: 0, z: 0 }, to: { x: 0, y: 0, z: 0 } })] }, 1)).toBeNull();
    expect(turretLockOn({ events: [
      ev({ what: 'lock', id: 3, pos: { x: 1, y: 0, z: 0 }, owner: 2, target: 1 }),
      ev({ what: 'lock', id: 4, pos: { x: 9, y: 0, z: 0 }, owner: 2, target: 1 }),
    ] }, 1)).toEqual({ x: 9, y: 0, z: 0 });
  });

  test('placing is one-shot: a click between two takes places once', () => {
    const acc = new InputAccumulator();
    const req = { pos: { x: 1, y: 2, z: 3 }, rotY: 0.5 };
    acc.push({ ...NO_INPUT, turret: req });
    acc.push({ ...NO_INPUT });
    expect(acc.take().turret).toEqual(req);
    acc.push({ ...NO_INPUT, turret: req }); // a held sample never repeats it
    acc.take();
    expect(acc.take().turret).toBeUndefined();
  });
});
