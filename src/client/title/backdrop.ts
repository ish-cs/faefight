import type { Camera } from 'three/webgpu';
import { buildMapDef } from '../../sim/map';
import { loadGameModules } from '../gameModules';
import { dayLook } from '../world/dayCycle';
import { PowerState, watchBattery } from '../power';
import { settings } from '../settings/store';
import type { Renderer } from '../render';
import loopWebm from './assets/title-loop.webm?url';
import loopMp4 from './assets/title-loop.mp4?url';
import posterJpg from './assets/title-poster.jpg?url';

/**
 * Title backdrop: the harbor at golden hour behind the menu, a slow drone shot with no players. Started by boot()
 * (main.ts) once the menu is shown, released before any match (releaseTitle).
 *
 * Default: a pre-rendered seamless loop of that shot (`assets/title-loop.*`, captured from the real renderer with
 * `?title=capture` + scratchpad tooling, see docs/ui/first-impression.md). It costs no main-thread time: building the
 * live world takes several long tasks (a ~0.75 s raster of the 2048² island surface canvas, world-build steps of
 * 60-220 ms) that froze the menu for ~1 s, plus ~26 MB of island assets. The video is ~2 MB and decodes off-thread.
 * A still frame (poster) instead under the power saver or prefers-reduced-motion. Skipped with ?title=0.
 *
 * `?title=live`: the real world renderer instead (≤ 30 fps, 0.6× render scale, shaders compiled time-sliced before the
 * first visible frame), started in a quiet moment. `?title=capture`: live, full scale, no frame loop; a test harness
 * draws frames on a periodic camera through `window.__titleCapture` to record the loop.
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
  /** The recorded loop's drone path: one period of ±sweep rad / ±bob m over sec, so its ends meet. */
  loop: { sec: 20, sweep: 0.1, bob: 0.8 },
  hiddenFrames: 3,
};

type FrameHook = (camera: Camera) => void;
type Mode = 'off' | 'video' | 'still' | 'live' | 'capture';
type Mods = Awaited<ReturnType<typeof loadGameModules>>;
interface Backdrop { readonly ready: Promise<boolean>; live: boolean; release(): void }

let active: Backdrop | null = null;
/** Set by releaseTitle: no backdrop starts after that (e.g. a quiet moment arriving once a match is loading). */
let over = false;
class Released extends Error {}

/** Which backdrop runs here, and why when it's not the default video. */
export async function titleMode(): Promise<{ mode: Mode; why: string }> {
  const q = new URLSearchParams(location.search).get('title');
  if (q === '0') return { mode: 'off', why: '?title=0' };
  if (q === 'live' || q === 'capture') return { mode: q, why: `?title=${q}` };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return { mode: 'still', why: 'prefers-reduced-motion' };
  const power = new PowerState();
  power.mode = settings.get().video.power;
  if (power.mode === 'performance') return { mode: 'still', why: 'power saver (Power = performance)' };
  if (power.mode === 'auto') {
    type Bat = { charging: boolean };
    const nav = navigator as unknown as { getBattery?: () => Promise<Bat> };
    const bat = nav.getBattery ? await Promise.race([nav.getBattery().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 300))]) : null;
    if (bat && !bat.charging) return { mode: 'still', why: 'power saver (on battery)' };
  }
  return { mode: 'video', why: 'default' };
}

/**
 * Start the backdrop. Resolves true once it's on screen (body.title-scene set), false if it was skipped, failed, or
 * released first. Never throws. `onFrame` gets the camera (title ambience): per drawn frame when live, a fixed
 * listener a few times a second otherwise.
 */
export async function startTitle(onFrame?: FrameHook): Promise<boolean> {
  if (active) return active.ready;
  if (over) return false; // a match has started since: the title is done for this page
  const { mode, why } = await titleMode();
  if (mode === 'off') { console.info(`[title] backdrop skipped: ${why}`); return false; }
  if (mode === 'live') await quietFor(TITLE_QUIET_MS);
  // released, or started by another caller, while we checked
  if (over) return false;
  const again = active as Backdrop | null;
  if (again) return again.ready;
  console.info(`[title] backdrop: ${mode} (${why})`);
  active = mode === 'video' || mode === 'still' ? new VideoBackdrop(mode === 'still', onFrame) : new TitleBackdrop(onFrame, mode === 'capture');
  return active.ready;
}

/** Live mode starts after nobody has clicked or typed for this long (ms): its build has long main-thread steps. */
const TITLE_QUIET_MS = 1200;

/** Resolves once nobody has clicked, typed or scrolled for `ms`. */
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

/**
 * Show the backdrop element. The menu skin (menus.css) paints its harbor on .menu::before and fades it out under
 * body.title-scene: the element shows at once beneath it, a crossfade. Without that layer: make the menu see-through
 * and fade the element up.
 */
function reveal(el: HTMLElement) {
  const menu = document.querySelector('.menu');
  const layered = !!menu && getComputedStyle(menu, '::before').content !== 'none' && getComputedStyle(menu).backgroundImage === 'none';
  if (layered) el.style.transition = 'none';
  else if (!document.getElementById('title-backdrop-css')) {
    const css = document.createElement('style');
    css.id = 'title-backdrop-css';
    css.textContent = 'body.title-scene .menu { background: transparent; }';
    document.head.append(css);
  }
  el.style.opacity = '1';
  document.body.classList.add('title-scene');
}

/** First in body at z 0: under the menu (fixed, later in the DOM; --z-menu in tokens.css), never interactive, hidden until shown. */
function place(el: HTMLElement) {
  el.id = 'title-backdrop';
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;object-fit:cover;z-index:0;pointer-events:none;opacity:0;transition:opacity 1.2s ease';
  document.body.prepend(el);
}

/** Where the title ambience listens from: the recorded shot's camera, roughly (on the water side, looking at the islands). */
const EAR = { matrixWorld: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, TITLE.height, 60, 1] } } as unknown as Camera;

/** The recorded loop (or its first frame as a still). */
class VideoBackdrop implements Backdrop {
  readonly ready: Promise<boolean>;
  live = false;
  private released = false;
  private el: HTMLVideoElement | HTMLImageElement;
  private ear = 0;

  constructor(still: boolean, onFrame?: FrameHook) {
    const t0 = performance.now();
    if (still) {
      const img = new Image();
      img.decoding = 'async';
      img.src = posterJpg;
      this.el = img;
    } else {
      const v = document.createElement('video');
      v.muted = true; v.loop = true; v.playsInline = true; v.autoplay = true; v.preload = 'auto';
      v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
      v.poster = posterJpg;
      v.src = v.canPlayType('video/webm; codecs="vp9"') ? loopWebm : loopMp4;
      this.el = v;
    }
    place(this.el);
    this.ready = new Promise<boolean>((res) => {
      const ok = () => {
        if (this.released) return res(false);
        reveal(this.el);
        this.live = true;
        if (onFrame) this.ear = window.setInterval(() => onFrame(EAR), 250);
        performance.mark('fi:title-ready');
        console.info(`[title] backdrop on screen in ${Math.round(performance.now() - t0)} ms (${still ? 'still' : (this.el as HTMLVideoElement).currentSrc.split('/').pop()})`);
        res(true);
      };
      const fail = () => { console.warn('[title] backdrop media failed; keeping the painted menu backdrop'); this.release(); res(false); };
      this.el.addEventListener('error', fail, { once: true });
      if (still) this.el.addEventListener('load', ok, { once: true });
      else {
        const v = this.el as HTMLVideoElement;
        v.addEventListener('playing', ok, { once: true });
        // autoplay refused (some low-power modes): show the first frame as a still
        v.addEventListener('loadeddata', () => { v.play().catch(() => { ok(); }); }, { once: true });
      }
    });
  }

  release() {
    if (this.released) return;
    this.released = true;
    this.live = false;
    clearInterval(this.ear);
    document.body.classList.remove('title-scene');
    if (this.el instanceof HTMLVideoElement) { this.el.pause(); this.el.removeAttribute('src'); this.el.load(); }
    this.el.remove();
    performance.mark('fi:title-released');
    console.info('[title] backdrop released');
  }
}

/** The real world renderer (?title=live, ?title=capture). */
class TitleBackdrop implements Backdrop {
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

  constructor(private onFrame: FrameHook | undefined, private capture: boolean) {
    place(this.canvas);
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
    const p = (label: string) => { if (steps.at(-1)?.startsWith(label) !== true) steps.push(`${label} @${Math.round(performance.now() - t0)}`); };
    p('Loading the island');
    const mods = this.mods = await loadGameModules(() => {});
    if (this.released) return false;
    p('Starting WebGPU');
    const r = await mods.render.Renderer.create(this.canvas);
    this.r = r;
    if (this.released) { this.free(); return false; }
    r.blur.play = 'off';
    r.blur.saver = true; // no motion blur on a drifting backdrop
    r.world.sky.setDynamicScale(this.capture ? 1 : TITLE.resScale);
    p('Building the island');
    const def = buildMapDef(TITLE.map.players, TITLE.map.template, TITLE.map.seed);
    // released mid-build (Play clicked): stop building at the next step instead of competing with the match load
    await r.setMap(def, 0, () => { if (this.released) throw new Released(); });
    if (this.released) { this.free(); return false; }
    r.dayNight.setCycle(TITLE.dayCycle);
    r.holdTime = TITLE.dayTime;
    this.frame(def);
    p('Compiling shaders');
    await mods.warmup.compileScenePass(r, { setPaused: () => {} }, () => {});
    if (this.released) { this.free(); return false; }
    // A few real frames while invisible: shadow passes, texture uploads and anything compileAsync can't reach.
    for (let i = 0; i < TITLE.hiddenFrames; i++) {
      await new Promise((res) => requestAnimationFrame(res));
      if (this.released) { this.free(); return false; }
      this.draw(performance.now());
    }
    await mods.warmup.compileSettled(r.gpu);
    if (this.released) { this.free(); return false; }
    p('Ready');
    reveal(this.canvas);
    this.live = true;
    window.addEventListener('resize', this.onResize);
    if (this.capture) {
      (window as unknown as { __titleCapture: unknown }).__titleCapture = { loopSec: TITLE.loop.sec, draw: (t: number) => this.drawLoop(t) };
    } else {
      // the power saver turning on while it runs (unplugged on Power = auto, or Power set to performance) ends it
      const power = () => settings.get().video.power;
      this.offPower.push(watchBattery((discharging) => { if (discharging && power() === 'auto') releaseTitle('on battery'); }));
      this.offPower.push(settings.subscribe(() => { if (power() === 'performance') releaseTitle('Power = performance'); }));
      this.raf = requestAnimationFrame(this.loop);
    }
    performance.mark('fi:title-ready');
    console.info(`[title] backdrop live in ${Math.round(performance.now() - t0)} ms (${r.backend}, ${r.world.sky.quality}): ${steps.join(', ')}`);
    return true;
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
    const t = this.still ? 0 : (now - this.t0) / 1000;
    this.drawAt(TITLE.sweep * Math.sin((2 * Math.PI * t) / TITLE.sweepSec), TITLE.bob * Math.sin((2 * Math.PI * t) / TITLE.bobSec));
  }

  /** The recorded loop's camera at t s: one period over TITLE.loop.sec, so frame t and t + sec match. */
  private drawLoop(t: number) {
    const ph = (2 * Math.PI * t) / TITLE.loop.sec;
    this.drawAt(TITLE.loop.sweep * Math.sin(ph), TITLE.loop.bob * Math.sin(ph + Math.PI / 3));
  }

  private drawAt(swing: number, bob: number) {
    const r = this.r!;
    const o = this.orbit;
    const a = o.bearing + swing;
    r.camera.position.set(o.cx + Math.sin(a) * o.radius, TITLE.height + bob, o.cz + Math.cos(a) * o.radius);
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
