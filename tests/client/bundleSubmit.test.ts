import { describe, expect, it } from 'vitest';
import type * as THREE from 'three/webgpu';
import { bundleStats, installBundleSubmit } from '../../src/client/bundleSubmit';

/**
 * A minimal stand-in for three's Renderer + WebGPUBackend bundle path (Renderer._renderBundle / backend.finishBundle /
 * addBundle / finishRender), enough to show when a recorded bundle is re-recorded and where it is executed.
 */
function rig(order: 'first' | 'late') {
  const data = new Map<unknown, Record<string, unknown>>();
  const get = (o: unknown) => { let d = data.get(o); if (!d) data.set(o, d = {}); return d; };
  const shadow = { name: 'ShadowDepthTexture' };
  const bg = { bindings: [{ isSampledTexture: true, texture: shadow }] };
  const mat = { version: 0 };
  const ro = { material: mat, getBindings: () => [bg] };
  const executed: string[] = [];
  let gpuSerial = 0, groupSerial = 0;
  const rc = {}, group = { version: 0, set needsUpdate(v: boolean) { if (v) this.version++; } }, camera = {}, renderBundle = { bundleGroup: group };
  get(bg).group = `group${groupSerial}`;
  const pass = { executeBundles: (b: unknown[]) => executed.push(...(b as string[])) };
  get(rc).currentPass = pass;
  const backend = {
    isWebGPUBackend: true, get, utils: { getCurrentColorFormats: () => ['bgra8unorm'], getCurrentDepthStencilFormat: () => 'depth24plus', getSampleCountRenderContext: () => 4 },
    finishBundle(_rc: unknown, b: unknown) { get(b).bundleGPU = `bundle${++gpuSerial}`; },
    addBundle(_rc: unknown, b: unknown) { executed.push(`queued:${get(b).bundleGPU}`); },
    finishRender() { executed.push('end'); },
    destroyTexture(_t: unknown) {},
    updateBindings(b: unknown) { get(b).group = `group${++groupSerial}`; },
  };
  const renderer = {
    backend, _currentRenderContext: rc,
    _bundles: { get: () => renderBundle },
    _renderBundle() {
      const d = get(renderBundle);
      if (d.bundleGPU === undefined || d.version !== group.version) { // three: record
        d.version = group.version; d.renderObjects = [ro];
        backend.finishBundle(rc, renderBundle);
      }
      backend.addBundle(rc, renderBundle);
    },
    _renderTransparents() { executed.push('transparent'); },
  };
  installBundleSubmit(renderer as unknown as THREE.WebGPURenderer, order);
  const frame = (duringOpaque?: () => void) => {
    executed.length = 0;
    (renderer._renderBundle as (b: unknown) => void).call(renderer, { bundleGroup: group, camera });
    executed.push('opaque');
    duringOpaque?.();
    renderer._renderTransparents();
    renderer.backend.finishRender();
    return [...executed];
  };
  return { frame, backend, get, bg, mat, shadow, rebind: () => backend.updateBindings.call(backend, bg) };
}

describe('static render bundle submit (bundleSubmit.ts)', () => {
  it('late: executes after the opaque list, before the transparents; replays without re-recording', () => {
    const r = rig('late');
    expect(r.frame()).toEqual(['opaque', 'bundle1', 'transparent', 'end']);
    expect(r.frame()).toEqual(['opaque', 'bundle1', 'transparent', 'end']);
  });

  it('first: executes where three draws it (before opaque)', () => {
    const r = rig('first');
    expect(r.frame()).toEqual(['bundle1', 'opaque', 'transparent', 'end']);
  });

  it('shadow map destroyed (live resize): re-recorded the same frame, the dead bundle is never submitted', () => {
    const r = rig('late');
    r.frame();
    const before = bundleStats.staleRerecords;
    r.backend.destroyTexture.call(r.backend, r.shadow);
    expect(r.frame()).toEqual(['opaque', 'bundle2', 'transparent', 'end']);
    expect(bundleStats.staleRerecords).toBe(before + 1);
    expect(r.frame()).toEqual(['opaque', 'bundle2', 'transparent', 'end']); // fresh snapshot: no more re-records
    expect(bundleStats.staleRerecords).toBe(before + 1);
  });

  it('a bind group rebuilt (new texture / buffer / sampler) or a recompiled material: re-recorded', () => {
    const r = rig('first');
    r.frame();
    r.rebind();
    expect(r.frame()).toEqual(['bundle2', 'opaque', 'transparent', 'end']);
    r.mat.version++;
    expect(r.frame()).toEqual(['bundle3', 'opaque', 'transparent', 'end']);
  });

  it('late: something replaced during the opaque list → skipped this frame, recorded again next frame', () => {
    const r = rig('late');
    r.frame();
    const skips = bundleStats.staleSkips;
    expect(r.frame(() => r.backend.destroyTexture.call(r.backend, r.shadow))).toEqual(['opaque', 'transparent', 'end']);
    expect(bundleStats.staleSkips).toBe(skips + 1);
    expect(r.frame()).toEqual(['opaque', 'bundle2', 'transparent', 'end']);
  });
});
