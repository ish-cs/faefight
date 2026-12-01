import { describe, expect, it } from 'vitest';
import { POWER, PowerState, SAVER_TRIM, WindowFocus, fpsCapTag } from '../../src/client/power';
import { FULL_KNOBS } from '../../src/client/governor';

/** a frame too slow for 60 (< 50 fps) */
const SLOW = 25;
/** feed `sec` seconds of frames of `ms` interval and `work` main-thread ms; returns how often saver changed */
const run = (p: PowerState, sec: number, ms: number, work: number) => {
  let changes = 0;
  for (let t = 0; t < sec * 1000; t += ms) if (p.frame(ms, work)) changes++;
  return changes;
};

/** feed frames until saver flips; returns the seconds it took (Infinity if it never did) */
const until = (p: PowerState, maxSec: number, ms: number, work: number) => {
  const was = p.saver;
  for (let t = 0; t < maxSec * 1000; t += ms) { p.frame(ms, work); if (p.saver !== was) return (t + ms) / 1000; }
  return Infinity;
};

describe('PowerState', () => {
  it('quality never saves, performance always does', () => {
    const p = new PowerState();
    p.mode = 'quality'; p.onBattery = true;
    run(p, 20, 40, 30);
    expect(p.saver).toBe(false);
    p.mode = 'performance'; p.onBattery = false;
    expect(p.saver).toBe(true);
  });

  it('auto saves on battery at once and stops when plugged in', () => {
    const p = new PowerState();
    expect(p.saver).toBe(false);
    p.onBattery = true;
    expect(p.saver).toBe(true);
    expect(p.reason).toBe('battery');
    p.onBattery = false;
    expect(p.saver).toBe(false);
  });

  it('auto enters on sustained slowness only (a short burst, or 85 fps on a 120 Hz panel, does not)', () => {
    const q = new PowerState();
    run(q, 20, 1000 / 85, 6);
    expect(q.saver).toBe(false);
    const p = new PowerState();
    run(p, 10, 1000 / 120, 4);
    run(p, POWER.slowSec - 1.5, SLOW, 15);
    run(p, 3, 1000 / 120, 4);
    expect(p.saver).toBe(false);
    expect(run(p, POWER.slowSec + 2, SLOW, 15)).toBe(1);
    expect(p.saver).toBe(true);
    expect(p.reason).toBe('slow frames');
  });

  it('holds at least holdSec, then leaves after exitSec of main-thread headroom', () => {
    const p = new PowerState();
    run(p, POWER.slowSec + 2, SLOW, 15);
    expect(p.saver).toBe(true);
    // capped at 60 with plenty of headroom: held until holdSec (entered ~1.7 s before this phase)
    const t = until(p, 60, 1000 / 60, 2);
    expect(t).toBeGreaterThan(POWER.holdSec - 3);
    expect(t).toBeLessThan(POWER.holdSec);
    expect(p.saver).toBe(false);
  });

  it('does not leave while the main thread stays busy', () => {
    const p = new PowerState();
    run(p, POWER.slowSec + 2, SLOW, 15);
    run(p, POWER.holdSec + POWER.exitSec + 10, 1000 / 60, 12);
    expect(p.saver).toBe(true);
  });

  it('a quick re-entry doubles the hold (no flapping)', () => {
    const p = new PowerState();
    run(p, POWER.slowSec + 2, SLOW, 15);
    until(p, 60, 1000 / 60, 2);
    expect(p.saver).toBe(false);
    // frames are slow again: back in, and this time held twice as long
    expect(until(p, 20, SLOW, 15)).toBeLessThan(POWER.slowSec + 2);
    expect(p.saver).toBe(true);
    const t = until(p, 120, 1000 / 60, 2);
    expect(t).toBeGreaterThan(2 * POWER.holdSec - 1);
    expect(t).toBeLessThan(2 * POWER.holdSec + 1);
  });

  it('caps: saver → 60 (or the lower user cap), menus → 30, plugged → user cap', () => {
    const p = new PowerState();
    expect(p.cap(0, false)).toBe(0);
    expect(p.cap(120, false)).toBe(120);
    expect(p.cap(0, true)).toBe(POWER.idleCapHz);
    p.mode = 'performance';
    expect(p.cap(0, false)).toBe(60);
    expect(p.cap(120, false)).toBe(60);
    expect(p.cap(30, false)).toBe(30);
    expect(p.cap(0, true)).toBe(POWER.idleCapHz);
  });

  it('auto on battery: a max frame cap (Vsync / 120) is kept, a lower one applies; trims stay on', () => {
    const p = new PowerState();
    p.onBattery = true;
    expect(p.saver).toBe(true);
    expect(p.cap(0, false)).toBe(0);
    expect(p.cap(120, false)).toBe(120);
    expect(p.cap(60, false)).toBe(60);
    expect(p.cap(30, false)).toBe(30);
    expect(p.cap(120, true)).toBe(POWER.idleCapHz);
    expect(p.trim(FULL_KNOBS).res).toBe(SAVER_TRIM.resMax);
    // explicit saver (performance) still caps at 60 on battery
    p.mode = 'performance';
    expect(p.cap(0, false)).toBe(POWER.capHz);
    expect(p.cap(120, false)).toBe(POWER.capHz);
    expect(p.cap(30, false)).toBe(30);
  });

  it('auto saving for slow frames (plugged in) still caps a max frame cap at 60', () => {
    const p = new PowerState();
    run(p, POWER.slowSec + 2, SLOW, 15);
    expect(p.reason).toBe('slow frames');
    expect(p.cap(0, false)).toBe(POWER.capHz);
    expect(p.cap(120, false)).toBe(POWER.capHz);
  });

  it('trims only while saving, never below the governor', () => {
    const p = new PowerState();
    expect(p.trim(FULL_KNOBS)).toBe(FULL_KNOBS);
    p.mode = 'performance';
    const t = p.trim(FULL_KNOBS);
    expect(t).toEqual({ ao: SAVER_TRIM.ao, shadowScale: 1, grass: SAVER_TRIM.grass, lodBias: SAVER_TRIM.lodBias, res: SAVER_TRIM.resMax });
    const deeper = p.trim({ ao: 2, shadowScale: 0.5, grass: 0.5, lodBias: 0.7, res: 0.6 });
    expect(deeper).toEqual({ ao: 2, shadowScale: 0.5, grass: 0.5, lodBias: 0.7, res: 0.6 });
  });
});

describe('fps30 (battery 30 fps diagnosis)', () => {
  it('a slow-frames saver left on when unplugged hands over to battery: a max frame cap is kept, not pinned at 60', () => {
    const p = new PowerState();
    run(p, POWER.slowSec + 2, SLOW, 15);
    expect(p.reason).toBe('slow frames');
    p.onBattery = true;
    p.frame(8.3, 4);
    expect(p.saver).toBe(true);
    expect(p.reason).toBe('battery');
    expect(p.cap(120, false)).toBe(120);
    expect(p.cap(0, false)).toBe(0);
    // plugged back in: no leftover slow state, full again
    p.onBattery = false;
    expect(p.saver).toBe(false);
  });

  it('auto on battery, frame cap 120, playing (not idle): cap stays 120; only menus / unfocused drop to 30', () => {
    const p = new PowerState();
    p.onBattery = true;
    run(p, 10, 8.3, 4);
    expect(p.cap(120, false)).toBe(120);
    expect(p.cap(120, true)).toBe(30);
  });

  it('WindowFocus: a blur without a matching focus event is undone by input', () => {
    const f = new WindowFocus();
    expect(f.focused).toBe(true);
    f.blur();
    expect(f.focused).toBe(false);
    f.input();
    expect(f.focused).toBe(true);
    f.blur(); f.focus();
    expect(f.focused).toBe(true);
  });

  it('fps cap tag: menu, unfocused, browser throttle, else none', () => {
    expect(fpsCapTag({ menu: true, focused: true, throttled: false })).toBe('menu · 30 fps cap');
    expect(fpsCapTag({ menu: false, focused: false, throttled: false })).toBe('unfocused · 30 fps cap');
    expect(fpsCapTag({ menu: false, focused: true, throttled: true })).toBe('browser · 30 fps cap');
    expect(fpsCapTag({ menu: false, focused: true, throttled: false })).toBeNull();
  });
});

describe('browser-capped (rAF throttled to 30 Hz)', () => {
  it('slow-frame saving neither starts nor stays on while the browser caps frames', () => {
    const p = new PowerState();
    run(p, POWER.slowSec + 2, 33.3, 4);
    expect(p.reason).toBe('slow frames'); // before the throttle is detected
    p.browserCapped = true;
    expect(p.frame(33.3, 4)).toBe(true);
    expect(p.saver).toBe(false);
    expect(p.cap(120, false)).toBe(120);
    run(p, 30, 33.3, 4);
    expect(p.saver).toBe(false);
    p.browserCapped = false;
    expect(until(p, 20, 33.3, 4)).toBeLessThan(POWER.slowSec + 1);
  });
});
