/**
 * ?rw=1 (perf stage C feasibility, off by default): the page canvas is transferred to a render worker
 * (rw/renderWorker.ts) that owns WebGPU and draws. The page's Renderer stays as a non-drawing logic copy (aim and
 * camera raycasts, character hit meshes, audio hooks, debug) and every state change made to it is mirrored to the
 * worker: the calls below in order (snapshots, map, ghosts, predicted pieces, quality knobs), plus one frame state per
 * page frame through Renderer.remote. Arguments go by structured clone (functions dropped).
 */
import type { Renderer } from '../render';
import { lods } from '../render';
import type { RwFrame, RwOut } from './protocol';

export const rwRequested = () => typeof location !== 'undefined' && new URLSearchParams(location.search).get('rw') === '1';
export const rwSupported = () => typeof OffscreenCanvas !== 'undefined' && typeof HTMLCanvasElement !== 'undefined'
  && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function';

/** Renderer methods mirrored to the worker, by path from the Renderer ('' = itself). */
const MIRROR: [string, string[]][] = [
  ['', ['setLocalPlayer', 'setMap', 'ingest', 'resetInterp', 'pushSnapshot', 'localEvent', 'setGhost', 'setTrapGhost', 'pulseGhost',
    'setPredictedPieces', 'setPieceFades', 'killcamSlow']],
  ['gunFx', ['onEvent', 'killBeam']],
  ['traps', ['setGhost']],
  ['dayNight', ['setCycle']],
  ['world.sky', ['setGovernor', 'setDynamicScale', 'setQuality', 'setResolutionScale', 'setCompetitive']],
];

const clean = (a: unknown[]) => a.map((x) => (typeof x === 'function' ? undefined : x));

export class RenderWorkerLink {
  readonly worker: Worker;
  /** look input (page perf ms) consumed by the frame about to be sent */
  lookT: number | null = null;
  /** worker frames: GPU-done times (page perf ms) and intervals, newest last (≤600) */
  readonly doneT: number[] = [];
  readonly doneDt: number[] = [];
  /** worker-side submit CPU ms per drawn frame */
  readonly cpuMs: number[] = [];
  /** frames sent / drawn (the rest were superseded before the worker got to them) */
  sent = 0; drawn = 0;
  lastInfo = { backend: 'webgpu', drawCalls: 0, triangles: 0 };
  workerProbe: { stats: unknown; gpu: unknown } | null = null;
  errors: string[] = [];
  onLatency: ((cpu: number, gpu: number) => void) | null = null;
  onProgress: ((f: number, label: string) => void) | null = null;
  private wait = new Map<string, () => void>();
  private ready: Promise<void>;
  private fadesEmpty = true;

  constructor(canvas: HTMLCanvasElement, private r: Renderer) {
    const settings: Record<string, string> = {};
    try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i)!; if (k.startsWith('faefight')) settings[k] = localStorage.getItem(k)!; } } catch { /* private mode */ }
    const name = JSON.stringify({ search: location.search, href: location.href, settings, ...this.size(canvas) });
    this.worker = new Worker(new URL('./renderWorker.ts', import.meta.url), { type: 'module', name });
    let up: () => void, down: (e: Error) => void;
    this.ready = new Promise<void>((a, b) => { up = a; down = b; });
    this.worker.onmessage = (e: MessageEvent<RwOut>) => {
      const m = e.data;
      if (m.t === 'ready') { console.info(`[rw] render worker ready (${m.backend})`); up(); }
      else if (m.t === 'ack') this.ack(m);
      else if (m.t === 'progress') this.onProgress?.(m.f, m.label);
      else if (m.t === 'warmed' || m.t === 'recompiled') { this.wait.get(m.t)?.(); this.wait.delete(m.t); }
      else if (m.t === 'probe') this.workerProbe = { stats: m.stats, gpu: m.gpu };
      else if (m.t === 'error') { this.errors.push(m.msg); if (this.errors.length > 20) this.errors.shift(); console.error(`[rw] worker: ${m.msg}`); if (m.fatal) down(new Error(m.msg)); }
    };
    this.worker.onerror = (e) => { console.error('[rw] render worker crashed', e.message); this.errors.push(`crash: ${e.message}`); down(new Error(e.message)); };
    const off = canvas.transferControlToOffscreen();
    this.worker.postMessage({ t: 'init', canvas: off }, [off]);
    this.mirror();
    const resize = r.resize.bind(r);
    r.resize = () => { resize(); this.worker.postMessage({ t: 'size', ...this.size(canvas) }); };
    r.remote = (yaw) => this.frame(yaw);
    // draw calls / triangles are the worker's (the page's renderer draws nothing)
    r.captureInfo = () => {};
    r.info = () => ({ ...this.lastInfo });
    setInterval(() => this.worker.postMessage({ t: 'probe' }), 1000);
  }

  /** Resolves once the worker's WebGPU renderer is up (throws if it failed: no silent black screen). */
  whenReady() { return this.ready; }

  private size(c: HTMLCanvasElement) { return { w: c.clientWidth || innerWidth, h: c.clientHeight || innerHeight, dpr: devicePixelRatio }; }

  private mirror() {
    for (const [path, ms] of MIRROR) {
      let o = this.r as unknown as Record<string, unknown>;
      if (path) for (const k of path.split('.')) o = o[k] as Record<string, unknown>;
      for (const m of ms) {
        const orig = o[m] as (...a: unknown[]) => unknown;
        if (typeof orig !== 'function') throw new Error(`[rw] can't mirror ${path}.${m}: not a method`);
        const w = this.worker, self = this;
        o[m] = function (this: unknown, ...a: unknown[]) {
          if (m === 'setPieceFades') { const empty = !(a[0] as unknown[]).length; if (empty && self.fadesEmpty) return orig.apply(this, a); self.fadesEmpty = empty; }
          try { w.postMessage({ t: 'call', path, m, a: clean(a) }); } catch (e) { console.error(`[rw] ${path}.${m}: args not cloneable`, e); }
          return orig.apply(this, a);
        };
      }
    }
    // a killcam replay needs a motion callback: not mirrored yet, so the worker keeps showing the live match
  }

  private frame(yaw: number) {
    const r = this.r, c = r.camera, dv = r.debugView;
    const f: RwFrame = {
      id: ++this.sent,
      cam: { p: c.position.toArray(), q: c.quaternion.toArray() as number[], fov: c.fov, aspect: c.aspect, near: c.near, far: c.far },
      playT: (r as unknown as { playT: number | null }).playT,
      local: (r as unknown as { local: RwFrame['local'] }).local,
      yaw,
      blur: { ...r.blur },
      saver: r.world.powerSaver,
      grassK: r.world.grass.densityScale,
      lodBias: lods.bias,
      hiddenId: r.characters.hiddenId,
      debug: dv ? [dv.pos.toArray(), dv.look.toArray()] : null,
      lookT: this.lookT === null ? null : performance.timeOrigin + this.lookT,
      mainE: performance.timeOrigin + performance.now(),
    };
    this.lookT = null;
    if (f.local) f.local = { pos: { ...f.local.pos }, vel: { ...f.local.vel } };
    this.worker.postMessage({ t: 'frame', f });
  }

  private ack(m: Extract<RwOut, { t: 'ack' }>) {
    this.drawn++;
    const t = m.doneE - performance.timeOrigin;
    const prev = this.doneT[this.doneT.length - 1];
    this.doneT.push(t); if (prev !== undefined) this.doneDt.push(t - prev);
    if (this.doneT.length > 600) this.doneT.shift();
    if (this.doneDt.length > 600) this.doneDt.shift();
    this.cpuMs.push(m.cpuMs); if (this.cpuMs.length > 600) this.cpuMs.shift();
    this.lastInfo = m.info;
    if (m.lookT !== null) this.onLatency?.(m.submitE - m.lookT, m.doneE - m.lookT);
  }

  private request(kind: 'warmup' | 'recompile', reply: string) {
    return new Promise<void>((done) => { this.wait.set(reply, done); this.worker.postMessage({ t: kind }); });
  }
  /** Shader warm-up in the worker (warmup.ts warmUp on its renderer); the page's copy never draws, so never compiles. */
  warmUp() { return this.request('warmup', 'warmed'); }
  recompile() { return this.request('recompile', 'recompiled'); }
  reset() { this.doneT.length = 0; this.doneDt.length = 0; this.cpuMs.length = 0; this.sent = 0; this.drawn = 0; }
  dispose() { this.worker.terminate(); }
}
