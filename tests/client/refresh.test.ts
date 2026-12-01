import { describe, expect, it } from 'vitest';
import { FrameQueue, RafThrottle, RefreshProbe, THROTTLE, frameBudgetMs, snapHz } from '../../src/client/refresh';

describe('GPU frame queue limit', () => {
  it('lets frames pipeline while the oldest unfinished one is young (completion callbacks arrive late)', () => {
    const q = new FrameQueue(40, 6);
    for (let t = 0; t < 30; t += 7) { expect(q.busy(t)).toBe(false); q.submitted(t); }
    expect(q.inFlight).toBe(5);
  });

  it('holds new frames once the oldest unfinished frame is older than the latency cap, releases as it finishes', () => {
    const q = new FrameQueue(40, 6);
    const a = q.submitted(0);
    q.submitted(10);
    expect(q.busy(41)).toBe(true);
    a();
    expect(q.busy(42)).toBe(false); // oldest is now 32 ms old
  });

  it('caps the count too', () => {
    const q = new FrameQueue(40, 2);
    q.submitted(0); q.submitted(1);
    expect(q.busy(2)).toBe(true);
  });

  it('never deadlocks: a frame the GPU never reports done is dropped after 250 ms', () => {
    const q = new FrameQueue(40, 6);
    q.submitted(0);
    expect(q.busy(100)).toBe(true);
    expect(q.busy(300)).toBe(false);
  });

  it('past the cap, paces frames to the GPU completion rate instead of holding until the oldest finishes', () => {
    const q = new FrameQueue(40, Infinity);
    const dones: ((t?: number) => void)[] = [];
    for (let t = 0; t <= 36; t += 4) { expect(q.busy(t)).toBe(false); dones.push(q.submitted(t)); }
    for (let k = 0; k < 5; k++) dones.shift()!(30 + k * 5); // GPU finishes one per 5 ms
    expect(q.gpuIntervalMs).toBe(5);
    // oldest unfinished was submitted at 20: at 61 it is 41 ms old (past the cap)
    expect(q.busy(61)).toBe(false); // first paced frame
    q.submitted(61);
    expect(q.busy(63)).toBe(true); // < 5 ms since the last start
    expect(q.busy(66)).toBe(false); // one GPU interval later
  });

  it('holds outright past the hard age, and with no completion rate yet', () => {
    const q = new FrameQueue(40, Infinity, 100);
    const d = [q.submitted(0), q.submitted(1), q.submitted(2), q.submitted(3), q.submitted(4)];
    expect(q.busy(50)).toBe(true); // no rate known: old behaviour
    d.slice(0, 4).forEach((f, i) => f(20 + i));
    q.submitted(30);
    expect(q.busy(60)).toBe(false); // oldest (4) is 56 ms old, rate known → paced
    expect(q.busy(110)).toBe(true); // oldest 106 ms old > hard cap
  });

  it('a late completion after the reset does not go negative', () => {
    const q = new FrameQueue(40, 6);
    const done = q.submitted(0);
    q.busy(300);
    done();
    expect(q.inFlight).toBe(0);
  });
});

describe('display refresh estimate', () => {
  it('snaps a measured rate to the nearest common refresh', () => {
    expect(snapHz(59.7)).toBe(60);
    expect(snapHz(119.2)).toBe(120);
    expect(snapHz(143)).toBe(144);
    expect(snapHz(88)).toBe(90);
    expect(snapHz(30)).toBe(60); // never below 60: a slow start is not a slow display
  });

  it('measures from the median rAF interval, ignoring hitches', () => {
    const p = new RefreshProbe();
    for (let i = 0; i < 40; i++) p.frame(i % 9 === 0 ? 40 : 8.33);
    expect(p.hz).toBe(120);
  });

  it('defaults to 60 Hz until enough frames are seen', () => {
    const p = new RefreshProbe();
    for (let i = 0; i < 5; i++) p.frame(6.94);
    expect(p.hz).toBe(60);
  });

  it('only raises its estimate (a GPU-bound stretch must not read as a slow display)', () => {
    const p = new RefreshProbe();
    for (let i = 0; i < 40; i++) p.frame(8.33);
    for (let i = 0; i < 200; i++) p.frame(16.7);
    expect(p.hz).toBe(120);
  });

  it('frame budget: the cap when set, else the display refresh; never above the display', () => {
    expect(frameBudgetMs(0, 120)).toBeCloseTo(8.33, 2);
    expect(frameBudgetMs(60, 120)).toBeCloseTo(16.67, 2);
    expect(frameBudgetMs(120, 60)).toBeCloseTo(16.67, 2);
  });
});

describe('RafThrottle (browser 30 Hz throttle, e.g. Chrome Energy Saver)', () => {
  /** feed `sec` seconds of rAF intervals from `gen` */
  const feed = (t: RafThrottle, sec: number, gen: (i: number) => number, work = 4, active = true) => {
    let changes = 0;
    for (let ms = 0, i = 0; ms < sec * 1000; i++) { const iv = gen(i); ms += iv; if (t.frame(iv, work, active)) changes++; }
    return changes;
  };
  // measured under Chrome Energy Saver on a 120 Hz Mac: 33.3 ms, p05 32.4, p95 34.3
  const saver = (i: number) => 33.3 + ((i * 7) % 5 - 2) * 0.45;

  it('flags a steady 30 Hz with a light main thread after a few windows, and clears at 120 Hz', () => {
    const t = new RafThrottle();
    feed(t, 3, saver);
    expect(t.throttled).toBe(false); // needs THROTTLE.windows windows
    feed(t, 8, saver);
    expect(t.throttled).toBe(true);
    feed(t, 2, () => 8.33);
    expect(t.throttled).toBe(false);
  });

  it('not while idle (menus / unfocused: the game caps itself), and not at 120 or 60 Hz', () => {
    const t = new RafThrottle();
    feed(t, 20, saver, 4, false);
    expect(t.throttled).toBe(false);
    feed(t, 20, () => 8.33);
    feed(t, 20, () => 16.7);
    expect(t.throttled).toBe(false);
  });

  it('not a CPU-bound 30 fps (heavy main thread) nor a GPU-bound wobble (25 / 33 / 42 ms)', () => {
    const t = new RafThrottle();
    feed(t, 30, saver, 28);
    expect(t.throttled).toBe(false);
    feed(t, 30, (i) => [25, 33.3, 41.7, 33.3, 25, 50][i % 6]);
    expect(t.throttled).toBe(false);
    expect(THROTTLE.hz).toBe(30);
  });
});
