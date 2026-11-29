/**
 * How the static render bundle (islands.ts 'staticBundle', every preset) is submitted on WebGPU.
 *
 * 1. Staleness guard. A GPURenderBundle bakes in the GPU objects it was recorded with: bind groups (uniform buffers,
 *    textures — the cascaded shadow map —, samplers) and the pass's attachment formats. three only re-records it when
 *    the BundleGroup's version, the drawing pipeline or a geometry buffer changes. Anything else that recreates what
 *    it references left it submitting dead objects: prod, a live shadow-map resize (frame governor / power saver)
 *    destroyed the ShadowDepthTexture, every later submit failed validation and the whole scene pass was dropped
 *    (a black world, HUD and hands still drawn). So at record time each bundle keeps a snapshot of, per draw, the bind
 *    group GPU objects, the material version and every sampled texture's destroy count, plus the pass formats; before
 *    it is executed the snapshot is compared and a stale bundle is recorded again in the same frame (three already
 *    rebuilt the bind groups it now needs). This covers every recreation path — shadow resize, render-target resize
 *    (DPR / resolution scale / dynamic resolution), preset change (new shadow node, recompiled materials), disposal —
 *    without each site having to know about bundles.
 *
 * 2. Placement. three queues bundles and executes them at the END of the pass, after the transparent objects: smoke,
 *    dust, decals (no depth write) were painted over by bundled geometry behind them. 'first' executes each bundle
 *    where three draws it, before opaque and transparent objects; 'late' (default) executes it after the opaque list,
 *    right before the transparents: the near opaque objects (characters, props) fill depth first, so the map-wide
 *    bundled meshes behind them are early-z rejected instead of shaded. 'first' cost ultra (2× DPR) GPU time, so ultra
 *    on mains used to draw the bundle plain; 'late' made it a win there too (perfMatch vs main, ultra 2×: +13.5 % fps).
 *    ?bundleorder=first|late picks one (A/B).
 */
import type * as THREE from 'three/webgpu';

export type BundleOrder = 'first' | 'late';

type GPUPassLike = { executeBundles?: (b: unknown[]) => void };
type RcData = { currentPass: GPUPassLike | null; currentSets: unknown; renderBundles?: unknown[]; lateBundles?: Snap[] };
type BindGroupLike = { bindings: { isSampledTexture?: boolean; texture?: unknown }[] };
type RenderObjectLike = { material: { version: number }; getBindings(): BindGroupLike[] };
type BundleData = { bundleGPU?: unknown; renderObjects?: RenderObjectLike[]; version?: number | null; snap?: Snap };
type Snap = {
  bundle: { bundleGroup: { needsUpdate: boolean } };
  gpu: unknown;
  groups: unknown[];
  mats: number[];
  texs: unknown[];
  texDestroys: number[];
  formats: string;
  /** `gen` when this bundle was last verified in full */
  gen: number;
};
export type Backend = {
  isWebGPUBackend?: boolean;
  get(o: unknown): Record<string, unknown>;
  addBundle(rc: unknown, bundle: unknown): void;
  finishBundle(rc: unknown, bundle: unknown): void;
  finishRender(rc: unknown): void;
  destroyTexture(t: unknown, isDefault?: boolean): void;
  createBindings(...a: unknown[]): void;
  updateBindings(...a: unknown[]): void;
  deleteBindGroupData(bg: unknown): void;
  utils?: { getCurrentColorFormats?(rc: unknown): string[]; getCurrentDepthStencilFormat?(rc: unknown): string; getSampleCountRenderContext?(rc: unknown): number };
};
export type RendererLike = {
  backend: Backend;
  _currentRenderContext: unknown;
  _bundles: { get(group: unknown, camera: unknown, rc: unknown): unknown };
  _renderBundle(bundle: { bundleGroup: unknown; camera: unknown }, scene: unknown, lights: unknown): void;
  _renderTransparents(...a: unknown[]): void;
};

/** Debug counters (window.__faefight.bundleStats via render.ts): re-records forced by the guard, frames skipped. */
export const bundleStats = { records: 0, staleRerecords: 0, staleSkips: 0, checks: 0, fullChecks: 0, warned: false };

export function bundleOrderFromUrl(): BundleOrder {
  const v = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('bundleorder') : null;
  return v === 'first' ? 'first' : 'late';
}

/** Installs the guard and the placement on a WebGPU renderer (no-op on the WebGL2 fallback). */
/** Placement, read per bundle submit (live A/B: window.__faefight.bundleOrder). */
export const bundleOptions: { order: BundleOrder } = { order: bundleOrderFromUrl() };

export function installBundleSubmit(gpu: THREE.WebGPURenderer, order?: BundleOrder) {
  if (order) bundleOptions.order = order;
  const r = gpu as unknown as RendererLike;
  const be = r.backend;
  if (!be.isWebGPUBackend || typeof be.addBundle !== 'function' || typeof r._renderBundle !== 'function') return;
  const destroys = new WeakMap<object, number>();
  const formatsOf = (rc: unknown) => {
    const u = be.utils;
    return `${u?.getCurrentColorFormats?.(rc)?.join(',')}|${u?.getCurrentDepthStencilFormat?.(rc)}|${u?.getSampleCountRenderContext?.(rc)}`;
  };

  // every way a bind group's GPU object or a texture can be replaced bumps `gen`; while it is unchanged a recorded
  // bundle only needs its material versions checked (the full check is ~7 µs per bundle per pass, ×5 passes)
  let gen = 0;
  const destroyTexture = be.destroyTexture;
  be.destroyTexture = function (t, isDefault) {
    gen++;
    if (t && typeof t === 'object') destroys.set(t, (destroys.get(t) ?? 0) + 1);
    return destroyTexture.call(this, t, isDefault);
  };
  for (const k of ['createBindings', 'updateBindings', 'deleteBindGroupData'] as const) {
    const f = be[k] as (...a: unknown[]) => void;
    if (typeof f !== 'function') continue;
    be[k] = function (this: Backend, ...a: unknown[]) { gen++; return f.apply(this, a); };
  }

  const finishBundle = be.finishBundle;
  be.finishBundle = function (rc, bundle) {
    finishBundle.call(this, rc, bundle);
    const d = this.get(bundle) as BundleData;
    const groups: unknown[] = [], mats: number[] = [], texs: unknown[] = [], texDestroys: number[] = [];
    for (const ro of d.renderObjects ?? []) {
      mats.push(ro.material.version);
      for (const bg of ro.getBindings()) {
        groups.push(this.get(bg).group);
        for (const b of bg.bindings) if (b.isSampledTexture && b.texture && typeof b.texture === 'object') {
          texs.push(b.texture); texDestroys.push(destroys.get(b.texture) ?? 0);
        }
      }
    }
    d.snap = { bundle: bundle as Snap['bundle'], gpu: d.bundleGPU, groups, mats, texs, texDestroys, formats: formatsOf(rc), gen };
    bundleStats.records++;
  };

  /** true when the recorded bundle references a GPU object or state that has since been replaced */
  const isStale = (rc: unknown, d: BundleData): boolean => {
    const s = d.snap;
    bundleStats.checks++;
    if (!s || s.gpu !== d.bundleGPU) return true;
    const ros = d.renderObjects ?? [];
    if (ros.length !== s.mats.length) return true;
    for (let i = 0; i < ros.length; i++) if (ros[i].material.version !== s.mats[i]) return true;
    if (s.gen === gen) return false;
    bundleStats.fullChecks++;
    let gi = 0;
    for (const ro of ros) for (const bg of ro.getBindings()) if (be.get(bg).group !== s.groups[gi++]) return true;
    if (gi !== s.groups.length) return true;
    for (let i = 0; i < s.texs.length; i++) if ((destroys.get(s.texs[i] as object) ?? 0) !== s.texDestroys[i]) return true;
    if (s.formats !== formatsOf(rc)) return true;
    s.gen = gen; // verified against everything replaced so far
    return false;
  };

  // re-record a bundle found stale at submit, once, in the same frame
  let stale = false;
  const renderBundle = r._renderBundle;
  r._renderBundle = function (bundle, scene, lights) {
    stale = false;
    renderBundle.call(this, bundle, scene, lights);
    if (!stale) return;
    stale = false;
    const d = be.get(this._bundles.get(bundle.bundleGroup, bundle.camera, this._currentRenderContext)) as BundleData;
    d.version = null; // three's own "record again" marker (_bundleNeedsUpdate)
    bundleStats.staleRerecords++;
    renderBundle.call(this, bundle, scene, lights);
    if (stale) { // still stale right after recording: never submit it (a dropped pass is a black frame)
      stale = false;
      bundleStats.staleSkips++;
      if (!bundleStats.warned) { bundleStats.warned = true; console.warn('[render] static bundle stale right after recording; skipped this frame'); }
    }
  };

  const execute = (d: RcData, gpuBundle: unknown) => {
    d.currentPass!.executeBundles!([gpuBundle]);
    d.currentSets = { attributes: {}, bindingGroups: [], pipeline: null, index: null }; // executeBundles clears pass state
  };
  const queue = be.addBundle;
  be.addBundle = function (rc, bundle) {
    const bd = this.get(bundle) as BundleData;
    if (isStale(rc, bd)) { stale = true; return; } // _renderBundle records it again
    const d = this.get(rc) as RcData;
    if (!d.currentPass?.executeBundles || !bd.bundleGPU) { queue.call(this, rc, bundle); return; } // unexpected: three's own path
    if (bundleOptions.order === 'first') { execute(d, bd.bundleGPU); return; }
    (d.lateBundles ??= []).push(bd.snap!);
  };

  /** run the bundles held back for this pass: after its opaque list, before its transparents (or at its end) */
  const flush = (rc: unknown) => {
    const d = be.get(rc) as RcData;
    const late = d.lateBundles;
    if (!late?.length || !d.currentPass?.executeBundles) return;
    for (const s of late) {
      const bd = be.get(s.bundle) as BundleData;
      // the opaque list can still have replaced something (a shadow map first updated by a non-bundled object):
      // skip this frame rather than submit a dead binding, record it again next frame
      if (bd.snap !== s || isStale(rc, bd)) { s.bundle.bundleGroup.needsUpdate = true; bundleStats.staleSkips++; continue; }
      execute(d, s.gpu);
    }
    late.length = 0;
  };
  const renderTransparents = r._renderTransparents;
  r._renderTransparents = function (...a: unknown[]) {
    flush(this._currentRenderContext);
    return renderTransparents.apply(this, a);
  };
  const finishRender = be.finishRender;
  be.finishRender = function (rc) {
    flush(rc);
    return finishRender.call(this, rc);
  };
}
