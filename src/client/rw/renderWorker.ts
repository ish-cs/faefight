/**
 * ?rw=1 render worker (perf stage C feasibility): owns the WebGPU device on the page canvas (OffscreenCanvas) and a
 * full Renderer (render.ts + world/*). The page keeps its own non-drawing Renderer for raycasts / audio / debug and
 * forwards every state change (rw/proxy.ts): method calls in order, plus one frame state per page frame (camera,
 * interpolation clock, predicted local player, blur, power-saver knobs). Draws the newest frame state once per
 * worker rAF (older ones are dropped), so a long submit here never blocks input / HUD / audio on the page.
 */
import { rwSeed } from './shim';
import { Renderer, lods } from '../render';
import { warmUp, recompileScene } from '../warmup';
import { probe } from '../perfHud';
import type { RwFrame, RwIn } from './protocol';

const post = (m: unknown) => (self as unknown as Worker).postMessage(m);
const epoch = () => performance.timeOrigin + performance.now();
let r: Renderer | null = null;
/** call messages run strictly in order (setMap is async: snapshots after it wait for the map) */
let chain: Promise<unknown> = Promise.resolve();
let pending = 0;
let paused = false;
let latest: RwFrame | null = null;
let warm: { left: number; before: (() => void) | null; done: (() => void) | null } = { left: 0, before: null, done: null };
let early: RwIn[] = [];

function resolve(path: string): Record<string, unknown> {
  if (path === 'lods') return lods as unknown as Record<string, unknown>;
  let o = r as unknown as Record<string, unknown>;
  if (path) for (const k of path.split('.')) o = o[k] as Record<string, unknown>;
  return o;
}

function call(path: string, m: string, a: unknown[]) {
  pending++;
  chain = chain.then(async () => {
    const o = resolve(path);
    const f = o?.[m] as ((...x: unknown[]) => unknown) | undefined;
    if (typeof f !== 'function') throw new Error(`[rw] no method ${path}.${m}`);
    await f.apply(o, a);
  }).catch((e) => { console.error(`[rw] ${path}.${m} failed`, e); post({ t: 'error', msg: `${path}.${m}: ${String(e?.stack ?? e).slice(0, 300)}` }); })
    .finally(() => { pending--; });
}

function apply(f: RwFrame, rr: Renderer) {
  const c = rr.camera;
  c.position.fromArray(f.cam.p);
  c.quaternion.fromArray(f.cam.q);
  if (c.fov !== f.cam.fov || c.aspect !== f.cam.aspect || c.near !== f.cam.near || c.far !== f.cam.far) {
    c.fov = f.cam.fov; c.aspect = f.cam.aspect; c.near = f.cam.near; c.far = f.cam.far; c.updateProjectionMatrix();
  }
  c.updateMatrixWorld();
  const priv = rr as unknown as { playT: number | null; debugView: Renderer['debugView'] };
  priv.playT = f.playT;
  rr.setLocal(f.local);
  Object.assign(rr.blur, f.blur);
  rr.world.powerSaver = f.saver;
  rr.world.grass.densityScale = f.grassK;
  lods.bias = f.lodBias;
  rr.characters.hiddenId = f.hiddenId;
  rr.debugView = f.debug ? { pos: c.position.clone().fromArray(f.debug[0]), look: c.position.clone().fromArray(f.debug[1]) } : null;
}

function tick() {
  requestAnimationFrame(tick);
  const rr = r, f = latest;
  if (!rr || !f || paused || pending > 0) return;
  latest = null;
  const t0 = performance.now();
  if (probe.on) probe.begin();
  apply(f, rr);
  warm.before?.();
  probe.skip();
  rr.render(f.yaw);
  rr.captureInfo();
  const cpuMs = performance.now() - t0;
  if (probe.on) probe.end(rr.info());
  const submitE = epoch();
  const dev = (rr.gpu.backend as { device?: { queue: { onSubmittedWorkDone(): Promise<void> } } }).device;
  const ack = (ok: boolean) => post({ t: 'ack', id: f.id, lookT: f.lookT, mainE: f.mainE, submitE, doneE: ok ? epoch() : submitE, cpuMs, info: rr.info() });
  if (dev) dev.queue.onSubmittedWorkDone().then(() => ack(true), () => ack(false)); else ack(false);
  if (warm.left > 0 && --warm.left === 0) { warm.before = null; const d = warm.done; warm.done = null; d?.(); }
}

const loop = {
  setPaused: (on: boolean) => { paused = on; },
  frames: (n: number, before?: () => void) => new Promise<void>((done) => { warm = { left: n, before: before ?? null, done }; }),
};

function handle(m: RwIn) {
  if (m.t === 'call') call(m.path, m.m, m.a);
  else if (m.t === 'frame') latest = m.f;
  else if (m.t === 'size') {
    (self as unknown as Record<string, number>).innerWidth = m.w; (self as unknown as Record<string, number>).innerHeight = m.h;
    (self as unknown as Record<string, number>).devicePixelRatio = m.dpr;
    r?.resize();
  } else if (m.t === 'warmup' || m.t === 'recompile') {
    const kind = m.t;
    void chain.then(async () => {
      const rr = r!;
      if (kind === 'warmup') {
        await rr.characters.ready;
        await warmUp(rr, loop, { warmUp() {} }, (f, label) => post({ t: 'progress', f, label }));
      } else await recompileScene(rr, loop);
    }).catch((e) => { console.error(`[rw] ${kind} failed`, e); post({ t: 'error', msg: `${kind}: ${String(e)}` }); })
      .finally(() => { paused = false; post({ t: kind === 'warmup' ? 'warmed' : 'recompiled' }); });
  } else if (m.t === 'probe') post({ t: 'probe', stats: probe.on ? probe.stats() : null, gpu: r?.gpuStats() ?? null });
}

self.onmessage = async (e: MessageEvent) => {
  const m = e.data as RwIn | { t: 'init'; canvas: OffscreenCanvas };
  if (m.t !== 'init') { if (r) handle(m); else early.push(m); return; }
  try {
    r = await Renderer.create(m.canvas);
    console.info(`[rw] worker renderer up: ${r.backend}, ${rwSeed.w}x${rwSeed.h} @${rwSeed.dpr}`);
    const q = early; early = [];
    for (const x of q) handle(x);
    post({ t: 'ready', backend: r.backend });
    requestAnimationFrame(tick);
  } catch (err) {
    console.error('[rw] worker renderer failed', err);
    post({ t: 'error', fatal: true, msg: String((err as Error)?.stack ?? err).slice(0, 400) });
  }
};
