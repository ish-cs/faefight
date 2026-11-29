import type { Camera } from 'three/webgpu';
import { buildMapDef } from '../../sim/map';
import { loadGameModules } from '../gameModules';
import { dayLook } from '../world/dayCycle';
import { PowerState, watchBattery } from '../power';
import { settings } from '../settings/store';
import type { Renderer } from '../render';

/**
 * Title backdrop: the real world renderer behind the menu. The harbor map sits at golden hour while a slow drone
 * camera drifts over it, with no players. Started by boot() (main.ts) and released before any match (releaseTitle):
 * the match's own renderer never shares the GPU with it.
 *
 * Cheap on purpose: ≤ 30 fps, 0.6× render scale, no motion blur, no characters, nothing drawn while the tab is
 * hidden (no rAF). Shaders compile time-sliced (warmup.compileScenePass) and a few frames are drawn hidden before the
 * first visible one, so the reveal never hitches. Skipped (the menu's painted backdrop stays) under the power saver,
 * without WebGPU, or with ?title=0. With prefers-reduced-motion the camera holds still.
 *
 * Visible = `body.title-scene`; the menu CSS fades its painted background out under it.
 */

export const TITLE = {
  fpsCap: 30,
  resScale: 0.6,
  /** Match time / sudden-death time held on the day cycle: phase 0.7 = golden hour (dayCycle.ts KEYS). */
  dayTime: 70, dayCycle: 100,
  map: { players: 4, template: 'harbor' as const, seed: 7 },
  /** Drone path: sweeps ±sweep rad about the sun-facing bearing over sweepSec. Height bobs ±bob m over bobSec. */
  sweep: 0.55, sweepSec: 140, height: 15, bob: 2, bobSec: 47, radius: 0.92,
  hiddenFrames: 3,
};

type Progress = (frac: number, label: string) => void;
type Mods = Awaited<ReturnType<typeof loadGameModules>>;

let active: TitleBackdrop | null = null;
/** Set by releaseTitle: no backdrop starts after that (e.g. a quiet moment arriving once a match is loading). */
let over = false;
class Released extends Error {}
/** When the backdrop went live on the last visit (ms after navigation start): boot() holds the splash for it if quick. */
const READY_KEY = 'faefight.titleReadyMs';

/**
 * How long boot() should hold the splash (ms after navigation start) so the menu is revealed straight over the island:
 * only when it was live that soon on the last visit (warm HTTP + shader caches on a quick machine), else 0 (the menu
 * shows at once and the island fades in behind it when ready).
 */
export function titleHoldUntil(maxMs: number): number {
  let last = NaN;
  try { last = Number(localStorage.getItem(READY_KEY)); } catch { /* storage off */ }
  return last > 0 && last <= maxMs ? last + 400 : 0;
}

/** Why the backdrop won't run here (null = it can). */
export async function titleSkipReason(): Promise<string | null> {
  if (new URLSearchParams(location.search).get('title') === '0') return '?title=0';
  const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<unknown> } }).gpu;
  // no adapter = the game would run on its WebGL2 fallback: too slow to spend on a backdrop
  if (!gpu || !(await gpu.requestAdapter().catch(() => null))) return 'no WebGPU adapter';
  const power = new PowerState();
  power.mode = settings.get().video.power;
  if (power.mode === 'performance') return 'power saver (Power = performance)';
  if (power.mode === 'auto') {
    type Bat = { charging: boolean };
    const nav = navigator as unknown as { getBattery?: () => Promise<Bat> };
    const bat = nav.getBattery ? await Promise.race([nav.getBattery().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 300))]) : null;
    if (bat && !bat.charging) return 'power saver (on battery)';
  }
  return null;
}

/**
 * Start the backdrop. Resolves true once its first frame is on screen (body.title-scene set), false if it was skipped,
 * failed, or released first. Never throws. `onFrame` runs once per drawn frame with the camera (title ambience).
 */
export async function startTitle(onProgress: Progress, onFrame?: (camera: Camera) => void): Promise<boolean> {
  if (active) return active.ready;
  if (over) return false; // a match has started since: the title is done for this page
  const skip = await titleSkipReason();
  if (skip) { console.info(`[title] backdrop skipped: ${skip}`); return false; }
  // released, or started by another caller, while we checked
  if (over) return false;
  const again = active as TitleBackdrop | null;
  if (again) return again.ready;
  active = new TitleBackdrop(onProgress, onFrame);
  return active.ready;
}

/**
 * Resolves once nobody has clicked, typed or scrolled for `ms`. The backdrop's build has a few long main-thread steps
 * (world build, texture upload, first frames: 0.3-1.3 s each on a laptop), so boot starts it in a quiet moment rather
 * than under someone's first clicks.
 */
export function quietFor(ms: number): Promise<void> {
  return new Promise((res) => {
    let timer = 0;
    const evs = ['pointerdown', 'keydown', 'wheel'] as const;
    const done = () => { for (const e of evs) window.removeEventListener(e, poke, true); res(); };
    const poke = () => { clearTimeout(timer); timer = window.setTimeout(done, ms); };
    for (const e of evs) window.addEventListener(e, poke, true);
    poke();
  });
}

/** Stop and free the backdrop (before a match loads). Safe to call any time, any number of times. */
export function releaseTitle(why = 'a match is loading') {
  over = true;
  if (active) console.info(`[title] releasing: ${why}`);
  active?.release();
  active = null;
}

export function titleLive(): boolean { return !!active?.live; }

class TitleBackdrop {
  readonly ready: Promise<boolean>;
  live = false;
  private released = false;
  private canvas = document.createElement('canvas');
  private r: Renderer | null = null;
  private mods: Mods | null = null;
  private raf = 0;
  private last = 0;
  private t0 = performance.now();
  private still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  private orbit = { cx: 0, cz: 0, radius: 60, bearing: 0, lookY: 3 };
  private onResize = () => this.r?.resize();
  private offPower: (() => void)[] = [];

  constructor(private onProgress: Progress, private onFrame?: (camera: Camera) => void) {
    this.canvas.id = 'title-backdrop';
    this.canvas.setAttribute('aria-hidden', 'true');
    // First in body at z 0: under the menu (fixed, later in the DOM; --z-menu in tokens.css), never interactive; hidden until its first frame is drawn.
    this.canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:0;pointer-events:none;opacity:0;transition:opacity 1.2s ease';
    document.body.prepend(this.canvas);
    this.ready = this.start().catch((err) => {
      if (err instanceof Released) { this.free(); return false; }
      console.warn('[title] backdrop failed; keeping the painted menu backdrop', err);
      this.release();
      return false;
    });
  }

  private async start(): Promise<boolean> {
    const t0 = performance.now();
    const steps: string[] = [];
    const p = (f: number, label: string) => {
      if (steps.at(-1)?.startsWith(label) !== true) steps.push(`${label} @${Math.round(performance.now() - t0)}`);
      this.onProgress(f, label);
    };
    p(0, 'Loading the island');
    const mods = this.mods = await loadGameModules((d, t) => p(0.35 * d / t, 'Loading the island'));
    if (this.released) return false;
    p(0.35, 'Starting WebGPU');
    const r = await mods.render.Renderer.create(this.canvas);
    this.r = r;
    if (this.released) { this.free(); return false; }
    r.blur.play = 'off';
    r.blur.saver = true; // no motion blur on a drifting backdrop
    r.world.sky.setDynamicScale(TITLE.resScale);
    p(0.55, 'Building the island');
    const def = buildMapDef(TITLE.map.players, TITLE.map.template, TITLE.map.seed);
    // released mid-build (Play clicked): stop building at the next step instead of competing with the match load
    await r.setMap(def, 0, () => { if (this.released) throw new Released(); });
    if (this.released) { this.free(); return false; }
    r.dayNight.setCycle(TITLE.dayCycle);
    r.holdTime = TITLE.dayTime;
    this.frame(def);
    p(0.7, 'Compiling shaders');
    await mods.warmup.compileScenePass(r, { setPaused: () => {} }, (l, t) => p(0.7 + 0.28 * l / t, 'Compiling shaders'));
    if (this.released) { this.free(); return false; }
    // A few real frames while invisible: shadow passes, texture uploads and anything compileAsync can't reach.
    for (let i = 0; i < TITLE.hiddenFrames; i++) {
      await new Promise((res) => requestAnimationFrame(res));
      if (this.released) { this.free(); return false; }
      this.draw(performance.now());
    }
    await mods.warmup.compileSettled(r.gpu);
    if (this.released) { this.free(); return false; }
    p(1, 'Ready');
    this.reveal();
    this.live = true;
    window.addEventListener('resize', this.onResize);
    // the power saver turning on while it runs (unplugged on Power = auto, or Power set to performance) ends it
    const power = () => settings.get().video.power;
    this.offPower.push(watchBattery((discharging) => { if (discharging && power() === 'auto') releaseTitle('on battery'); }));
    this.offPower.push(settings.subscribe(() => { if (power() === 'performance') releaseTitle('Power = performance'); }));
    this.raf = requestAnimationFrame(this.loop);
    performance.mark('fi:title-ready');
    try { localStorage.setItem(READY_KEY, String(Math.round(performance.now()))); } catch { /* storage off: no learned hold */ }
    console.info(`[title] backdrop live in ${Math.round(performance.now() - t0)} ms (${r.backend}, ${r.world.sky.quality}): ${steps.join(', ')}`);
    return true;
  }

  /**
   * The menu skin (menus.css) paints its harbor on .menu::before and fades it out under body.title-scene: the canvas
   * shows at once beneath it, a crossfade. Without that layer: make the menu see-through and fade the canvas up.
   */
  private reveal() {
    const menu = document.querySelector('.menu');
    const layered = !!menu && getComputedStyle(menu, '::before').content !== 'none' && getComputedStyle(menu).backgroundImage === 'none';
    if (layered) this.canvas.style.transition = 'none';
    else if (!document.getElementById('title-backdrop-css')) {
      const css = document.createElement('style');
      css.id = 'title-backdrop-css';
      css.textContent = 'body.title-scene .menu { background: transparent; }';
      document.head.append(css);
    }
    this.canvas.style.opacity = '1';
    document.body.classList.add('title-scene');
  }

  /** Orbit about the islands' centroid, facing the low sun (backlit water). */
  private frame(def: ReturnType<typeof buildMapDef>) {
    const isl = def.islands;
    const cx = isl.reduce((s, i) => s + i.center.x, 0) / isl.length, cz = isl.reduce((s, i) => s + i.center.z, 0) / isl.length;
    const reach = Math.max(...isl.map((i) => Math.hypot(i.center.x - cx, i.center.z - cz) + i.radius));
    // dayNight sets the sun from spherical coords (x = sin az, z = cos az); stand on the far side, looking sunward.
    const az = (dayLook(TITLE.dayTime / TITLE.dayCycle).sunAz * Math.PI) / 180;
    const bearing = az + Math.PI; // camera opposite the sun's azimuth
    this.orbit = { cx, cz, radius: reach * TITLE.radius, bearing, lookY: def.islands[0].groundY + 1 };
  }

  private loop = (now: number) => {
    if (this.released) return;
    this.raf = requestAnimationFrame(this.loop);
    if (now - this.last < 1000 / TITLE.fpsCap - 2) return;
    this.last = now;
    this.draw(now);
  };

  private draw(now: number) {
    const r = this.r!;
    const t = this.still ? 0 : (now - this.t0) / 1000;
    const o = this.orbit;
    const a = o.bearing + TITLE.sweep * Math.sin((2 * Math.PI * t) / TITLE.sweepSec);
    const h = TITLE.height + TITLE.bob * Math.sin((2 * Math.PI * t) / TITLE.bobSec);
    r.camera.position.set(o.cx + Math.sin(a) * o.radius, h, o.cz + Math.cos(a) * o.radius);
    // look past the centre, a little low: the horizon sits in the upper third
    r.camera.lookAt(o.cx - Math.sin(a) * o.radius * 0.35, o.lookY, o.cz - Math.cos(a) * o.radius * 0.35);
    r.camera.updateMatrixWorld();
    r.render(0);
    this.onFrame?.(r.camera);
  }

  release() {
    if (this.released) return;
    this.released = true;
    this.live = false;
    cancelAnimationFrame(this.raf);
    window.removeEventListener('resize', this.onResize);
    for (const off of this.offPower.splice(0)) off();
    document.body.classList.remove('title-scene');
    this.free();
    performance.mark('fi:title-released');
    console.info('[title] backdrop released');
  }

  private free() {
    this.canvas.remove();
    const r = this.r, mods = this.mods;
    this.r = null;
    // dispose only once an in-flight compile settles (main.ts teardown: disposing under it fails pipeline builds)
    if (r) void (mods ? mods.warmup.compileSettled(r.gpu) : Promise.resolve()).then(() => r.gpu.dispose());
  }
}
