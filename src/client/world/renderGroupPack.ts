import * as THREE from 'three/webgpu';
import { renderGroup } from 'three/tsl';
import { perfOff } from './perfFlags';

/**
 * One render-group uniform buffer for (almost) every material (perf: render submit).
 *
 * three gives each material family its own copy of the shared 'render' uniform buffer, keyed by the exact set of
 * render-group uniforms its shader uses (camera matrices + the app's globals: lightUniforms.ts, lighting.ts, lod.ts…).
 * At ultra that is ~40 distinct sets, each re-filled and uploaded once per render pass: ~100 buffer updates and
 * ~1300 writeBuffer ranges a frame, all carrying the same values. This declares every known render-group uniform in
 * every material's 'render' struct (unused fields: no shader math changes), so materials share one buffer per pass and
 * it is filled once. Known = seen in an earlier material build (the set settles after the first few shaders), capped.
 *
 * Freshness: a buffer is filled by the first object drawn with it in a pass, and that object's shader may not use every
 * uniform in it any more, so the per-render update nodes (camera matrices…) of every uniform in the buffer run first
 * (three's NodeFrame runs each once per render, so the material that does use it does not run it again).
 * The big one is CSM: CSMShadowNode builds its shadowFar / camera.near / cascades uniforms afresh for every material it
 * shades (in renderGroup), which alone made every lit material's buffer unique (~90 a frame in the camera pass).
 * `shareCsmUniforms` builds them once per CSMShadowNode.
 * OFF by default: with it on, the killcam start hitched (66-100 ms frame vs 17 ms off): the body-LOD materials built on a
 * kill carry ~100 injected fields each. `?rgpack` turns it on; `window.__rgPack(on)` flips it live (all shaders rebuild).
 * The canonical field order (below) applies either way: it alone makes the WGSL the same on every load.
 */
type Node = { id: number; name?: string; groupNode?: unknown; updateType?: string; isUniformNode?: boolean; getInputType(b: unknown): string };
type NodeUniformGPU = { nodeUniform: { node: Node } };
type UniformsGroup = { groupNode?: unknown; uniforms?: NodeUniformGPU[] };
type Builder = {
  material: unknown; uniformGroups: Record<string, UniformsGroup | undefined>; bindings: Record<string, Record<string, unknown>>;
  buildCode(): void; getUniformFromNode(n: Node, type: string, stage: string, name: string | null): unknown;
};
type Frame = { updateNode(n: Node): void };
type Nodes = { nodeFrame: Frame; updateGroup(b: UniformsGroup): boolean };
type Backend = { isWebGPUBackend?: boolean; createNodeBuilder(o: unknown, r: unknown): Builder };

/** cap on injected uniforms (each ≤ 64 B: a 4 KB worst case on top of three's own) */
const CAP = 128;
const NOT_PLAIN = new Set(['texture', 'cubeTexture', 'cubeDepthTexture', 'storageTexture', 'texture3D', 'buffer', 'storageBuffer', 'indirectStorageBuffer', 'bool']);

let on = perfOff('rgpack'); // token present → on (perfOff only tests for the URL token)
/**
 * Per renderer (the title backdrop has its own): what it has seen so far must not leak into another renderer's shaders,
 * or the game's injected sets would depend on how far the backdrop got before Play (different WGSL per load).
 * `known`: render-group uniform node → its input type, in first-seen order.
 * `perSignature`: the injected set is fixed per own-uniform signature (the render-group uniforms a shader uses itself)
 * at the first build with that signature: a shader rebuilt later — another pass, a rebuilt render object, a cloned
 * material (a body LOD made on a kill) — gets exactly the code the load-time warm-up compiled, not one against a grown
 * set (a new pipeline mid-match: a killcam hitch). Cloned materials share their source's signature, so they share its set.
 */
type PackState = { known: Map<Node, string>; rank: WeakMap<Node, number>; ranked: number; perSignature: Map<string, [Node, string][]> };

/**
 * CSMShadowNode.setup() → _setupFade() / _setupStandard() create the cascade-selection nodes (shadowFar, camera.near and
 * _cascades references, all renderGroup) per material build. Built once per CSM instance instead: the returned Fn call
 * node still runs its body (setupShadowPosition, the per-cascade selection) per builder, so the shaders are identical.
 * Each CSMShadowNode is made with its final cascades / fade before any material builds (lighting.ts applyShadows).
 */
export function shareCsmUniforms(csm: object) {
  const c = csm as { _setupFade?: () => unknown; _setupStandard?: () => unknown };
  for (const k of ['_setupFade', '_setupStandard'] as const) {
    const f = c[k];
    if (typeof f !== 'function') { console.warn(`[renderGroupPack] CSMShadowNode.${k} missing: CSM uniforms not shared`); continue; }
    let memo: unknown;
    c[k] = function (this: unknown) { return on ? (memo ??= f.call(this)) : f.call(this); };
  }
}

/** Debug / census: builds seen, uniforms injected, known set size. */
export const renderGroupPackStats = { builds: 0, injected: 0, known: 0 };

function eligible(n: Node): boolean {
  return n.isUniformNode === true && n.groupNode === renderGroup && n.updateType !== 'object';
}

function pack(b: Builder, st: PackState) {
  const { known, rank, perSignature } = st;
  const g = b.uniformGroups.render;
  if (!g?.uniforms || g.groupNode !== renderGroup) return; // no render-group uniforms: nothing to share
  const stage = b.bindings.vertex?.render ? 'vertex' : b.bindings.fragment?.render ? 'fragment' : null;
  if (!stage) return;
  renderGroupPackStats.builds++;
  for (const u of g.uniforms) { const n = u.nodeUniform.node; if (!rank.has(n)) rank.set(n, st.ranked++); }
  if (on) {
    const have = new Set<Node>();
    for (const u of g.uniforms) {
      const n = u.nodeUniform.node;
      have.add(n);
      if (known.size < CAP && !known.has(n) && eligible(n)) {
        const t = n.getInputType(b);
        if (!NOT_PLAIN.has(t)) known.set(n, t);
      }
    }
    const sig = g.uniforms.map((u) => u.nodeUniform.node.id).sort((x, y) => x - y).join(',');
    let set = perSignature.get(sig);
    if (!set) perSignature.set(sig, set = [...known]);
    for (const [n, t] of set) {
      if (have.has(n)) continue;
      b.getUniformFromNode(n, t, stage, n.name || null);
      if (!rank.has(n)) rank.set(n, st.ranked++);
      renderGroupPackStats.injected++;
    }
  }
  // Canonical field order → the same WGSL on every page load. three lays the 'render' struct out in node.id order
  // (Bindings sorts the shared group by id), but ids follow node-creation order, which varies between loads (lightUniforms,
  // cloth, grass uniforms are made before or after hundreds of others depending on async loading). The struct text then
  // changed from load to load (~180 of ~420 shaders), every load missed the browser's / driver's shader caches and cold
  // compiles held the warm-up 10-30 s. First-seen order is fixed by the warm-up's build order, so fields go in that order
  // (every render-group uniform is ranked when first seen), set now for the code and kept by three's later sort for the buffer layout and share key.
  const byRank = (x: NodeUniformGPU, y: NodeUniformGPU) => {
    const a = x.nodeUniform.node, c = y.nodeUniform.node;
    return rank.get(a)! - rank.get(c)!;
  };
  g.uniforms.sort(byRank);
  Object.defineProperty(g.uniforms, 'sort', { value: (_cmp?: unknown) => Array.prototype.sort.call(g.uniforms!, byRank), configurable: true });
  renderGroupPackStats.known = known.size;
}

export function installRenderGroupPack(gpu: THREE.WebGPURenderer) {
  const priv = gpu as unknown as { backend?: Backend; _nodes?: Nodes; contextNode?: { needsUpdate: boolean } };
  const backend = priv.backend, nodes = priv._nodes;
  // WGSL only: the WebGL2 fallback's GLSL builder lays out its uniform groups differently
  if (backend && backend.isWebGPUBackend !== true) { console.info('[renderGroupPack] off (WebGL2 backend)'); return; }
  if (!backend || typeof backend.createNodeBuilder !== 'function' || !nodes || typeof nodes.updateGroup !== 'function' || !nodes.nodeFrame || !priv.contextNode) {
    console.warn('[renderGroupPack] three internals changed (no backend.createNodeBuilder / _nodes.updateGroup / contextNode): packing disabled');
    return;
  }
  const state: PackState = { known: new Map(), rank: new WeakMap(), ranked: 0, perSignature: new Map() };
  const create = backend.createNodeBuilder.bind(backend);
  backend.createNodeBuilder = (o, r) => {
    const b = create(o, r);
    const buildCode = b.buildCode;
    if (typeof buildCode !== 'function' || !b.uniformGroups || !b.bindings) return b;
    b.buildCode = function (this: Builder) {
      if (this.material !== null) pack(this, state);
      return buildCode.call(this);
    };
    return b;
  };
  const updateGroup = nodes.updateGroup.bind(nodes);
  nodes.updateGroup = (binding) => {
    const r = updateGroup(binding);
    if (r && on && binding.groupNode === renderGroup && binding.uniforms) {
      const frame = nodes.nodeFrame;
      for (const u of binding.uniforms) {
        const n = u.nodeUniform.node;
        if (n.updateType === 'render' || n.updateType === 'frame') frame.updateNode(n);
      }
    }
    return r;
  };
  (globalThis as { __rgPack?: unknown }).__rgPack = (v: boolean) => {
    on = v;
    priv.contextNode!.needsUpdate = true; // every render object's cache key changes → shaders rebuild with / without packing
  };
  (globalThis as { __rgPackStats?: unknown }).__rgPackStats = renderGroupPackStats;
  console.info(`[renderGroupPack] ${on ? 'on (?rgpack)' : 'off (field order only)'}`);
}
