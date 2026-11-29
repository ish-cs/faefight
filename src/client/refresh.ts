/**
 * Display refresh estimate (pure). Browsers don't expose the refresh rate, so it is read off the rAF interval:
 * the median of a window of light frames (menu, loading), snapped to a common rate. The estimate only ever rises
 * (a GPU-bound stretch at 70 fps on a 120 Hz panel must not read as a 60 Hz display), so feeding every frame of the
 * match is safe. The frame governor budgets for this rate when no frame cap is set: on a 120 Hz ProMotion Mac it
 * holds 120 fps instead of settling at 60.
 */
const RATES = [60, 75, 90, 100, 120, 144, 165, 240];
const WINDOW = 30;

export function snapHz(hz: number): number {
  let best = RATES[0];
  for (const r of RATES) if (Math.abs(r - hz) < Math.abs(best - hz)) best = r;
  return best;
}

/** Target frame time: the frame cap when one is set (never faster than the display), else the display refresh. */
export function frameBudgetMs(cap: number, displayHz: number): number {
  return 1000 / (cap ? Math.min(cap, displayHz) : displayHz);
}

export class RefreshProbe {
  hz = 60;
  private win: number[] = [];

  frame(ms: number) {
    if (!(ms > 2) || ms > 100) return;
    this.win.push(ms);
    if (this.win.length < WINDOW) return;
    const s = [...this.win].sort((a, b) => a - b);
    this.win.length = 0;
    const hz = snapHz(1000 / s[s.length >> 1]);
    if (hz > this.hz) {
      this.hz = hz;
      console.info(`[refresh] display ≈ ${hz} Hz`);
    }
  }
}

/**
 * GPU queue latency cap. With vsync off, or when GPU-bound, the browser lets WebGPU work pile up: measured 0.2–0.5 s
 * from mouse-look to GPU done on ultra at 2× DPR. The frame loop asks `busy()` before starting a frame and skips the
 * rAF while the queue is too deep, so look→GPU-done latency stays near `maxAgeMs` however heavy the GPU load.
 * The cap is on age, not count: Chrome reports `onSubmittedWorkDone` ~15–25 ms after the GPU finishes, so a
 * 2-frame count cap starved a GPU that had headroom (ultra: 141 → 82 fps).
 * Pacing: once the oldest unfinished frame is past `maxAgeMs`, frames are not held until it finishes (completions
 * arrive in bursts, so that stalled the loop 40–60 ms at a time: p99 24–57 ms at ultra 2× DPR with ~240 fps
 * throughput) but started at the rate the GPU finishes them (mean interval of the last completions), which keeps
 * the queue depth, and so the latency, level. Past `hardAgeMs` (or with no rate yet) frames are held outright.
 * A frame whose completion never arrives (device lost) is forgotten after 250 ms, so the loop can't stall.
 */
export class FrameQueue {
  private times: number[] = [];
  private done: number[] = [];
  private lastGo = -Infinity;
  /** after a pacing hold: ms until the next frame is due (0 = wait for the GPU) */
  retryMs = 0;
  private gen = 0;
  constructor(private maxAgeMs = 40, private maxFrames = 6, private hardAgeMs = maxAgeMs * 2.5) {}
  get inFlight() { return this.times.length; }
  /** Mean ms between the last GPU completions (0 = not known yet). */
  get gpuIntervalMs() {
    const d = this.done;
    return d.length >= 4 ? (d[d.length - 1] - d[0]) / (d.length - 1) : 0;
  }
  /** Whether to skip this rAF; a false answer counts as the start of a frame (pacing). */
  busy(now: number): boolean {
    if (this.times.length && now - this.times[0] > 250) { this.times.length = 0; this.done.length = 0; this.gen++; }
    this.retryMs = 0;
    const hold = this.hold(now);
    if (!hold) this.lastGo = now;
    return hold;
  }
  private hold(now: number): boolean {
    if (this.times.length >= this.maxFrames) return true;
    if (!this.times.length) return false;
    const age = now - this.times[0];
    if (age <= this.maxAgeMs) return false;
    const iv = this.gpuIntervalMs;
    if (age > this.hardAgeMs || !iv) return true;
    const wait = iv - (now - this.lastGo);
    if (wait > 0) this.retryMs = wait;
    return wait > 0;
  }
  /** Call after submitting a frame; call the returned function (with the time) when the GPU has finished it. */
  submitted(now: number): (doneAt?: number) => void {
    this.times.push(now);
    const g = this.gen;
    return (doneAt?: number) => {
      if (g !== this.gen || !this.times.length) return;
      this.times.shift();
      if (doneAt !== undefined) { this.done.push(doneAt); if (this.done.length > 16) this.done.shift(); }
    };
  }
}

/** The page's display estimate: probed from page load (menu frames are light), then fed by the game loop. */
export const displayRefresh = new RefreshProbe();
if (typeof requestAnimationFrame !== 'undefined') {
  let prev = 0, n = 0;
  const tick = (t: number) => {
    if (prev) displayRefresh.frame(t - prev);
    prev = t;
    if (++n < 120) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
