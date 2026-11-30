import * as THREE from 'three/webgpu';
import { perfOff } from './perfFlags';

/**
 * Skip three's per-pass uniform refresh for static world meshes (perf: render submit).
 *
 * three's NodeMaterialObserver returns FULL for every node material on every pass (`hasNode`: any material node or a
 * shadow / AO context), so each draw re-runs its update nodes, re-compares every object-group uniform and re-checks
 * its textures and attributes, even for a mesh that has not changed since the map loaded. Objects marked with
 * `markStaticUniforms` (frozen world subtrees: islands, scatter, cosmetics) take a cheaper path once they have been
 * stable for `WARM` passes: NONE (draw with the bind groups as they are), after updating each shared (render-group)
 * bind group once per render the way three's SHARED refresh would, minus the per-object update nodes.
 *
 * The contract for a marked object: its object-group uniforms depend only on its world matrix, its material and the
 * scene's environmentIntensity (global app uniforms live in renderGroup: lightUniforms.ts, lighting.ts, sky.ts…),
 * and nothing mutates its material's plain properties without `material.needsUpdate`. What is still checked every
 * pass, any change → FULL for `WARM` more passes: world matrix, material (identity + version), geometry attribute
 * versions (and instance matrix / colour / count), every sampled texture in its bind groups (node value,
 * version, GPU generation), scene.environmentIntensity, and `bumpStaticUniforms()` (quality / map / resize).
 * `?norefskip` turns it off (A/B).
 */
const OFF = perfOff('norefskip');
/** passes of FULL after any change (≥ 2: motion-vector previous matrices settle one frame late) */
const WARM = 3;
const FULL = 2, NONE = 0;
const FLAG = 'staticUniforms';

let epoch = 0;
/** Invalidate every marked object (one FULL round): quality / resolution / map changes. */
export function bumpStaticUniforms() { epoch++; }

/** Debug / census: render-object checks this frame by outcome. */
export const refreshSkipStats = { full: 0, shared: 0, none: 0, why: {} as Record<string, number> };

/** Mark a frozen subtree's meshes (not skinned / batched: those change every frame by design). */
export function markStaticUniforms(root: THREE.Object3D) {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || (o as THREE.SkinnedMesh).isSkinnedMesh || (o as THREE.BatchedMesh).isBatchedMesh) return;
    o.userData[FLAG] = true;
  });
}

type Binding = { isSampledTexture?: boolean; isNodeUniformsGroup?: boolean; texture?: THREE.Texture; textureNode?: { value: THREE.Texture }; version?: number; generation?: number | null; groupNode?: { shared: boolean } };
type BindGroup = { bindings: Binding[] };
type RO = {
  object: THREE.Mesh; material: THREE.Material; geometry: THREE.BufferGeometry; scene: THREE.Scene;
  getBindings(): BindGroup[]; getNodeBuilderState(): { updateNodes: { updateType: string }[] };
};
type Frame = { renderId: number; updateNode(n: unknown): void };
type Nodes = { needsRefresh(ro: RO): number; getNodeFrameForRender(ro: RO): Frame; updateBefore(ro: RO): void };
type Bindings = { updateSharedForRender(ro: RO): void };
type Textures = { get(t: THREE.Texture): { generation?: number } };
type State = {
  mw: Float32Array; mat: THREE.Material; matV: number; geo: THREE.BufferGeometry; geoV: number; inst: number;
  envI: number; epoch: number; tex: Binding[]; bind: BindGroup[]; warm: number;
};

function geometryVersion(g: THREE.BufferGeometry): number {
  let v = g.index ? g.index.version : 0;
  for (const k in g.attributes) v += (g.attributes[k] as THREE.BufferAttribute).version ?? 0;
  return v;
}

function instanceVersion(o: THREE.Mesh): number {
  const im = o as unknown as THREE.InstancedMesh;
  if (!im.isInstancedMesh) return 0;
  return im.instanceMatrix.version * 3 + (im.instanceColor ? im.instanceColor.version * 7 : 0) + im.count * 131;
}

/**
 * Every sampled texture the render object binds, shared groups included: a shadow map resized by a quality or power
 * change keeps its Texture but gets a new GPU texture (generation), and a shared bind group still pointing at the
 * old one is only rebuilt by a FULL refresh of a render object that uses it.
 */
function sampledTextures(ro: RO): Binding[] {
  const out: Binding[] = [];
  for (const g of ro.getBindings()) for (const b of g.bindings) if (b.isSampledTexture) out.push(b);
  return out;
}

export function installRefreshSkip(gpu: THREE.WebGPURenderer) {
  if (OFF) { console.info('[refreshSkip] off (?norefskip)'); return; }
  const priv = gpu as unknown as { _nodes?: Nodes; _textures?: Textures; _bindings?: Bindings };
  const nodes = priv._nodes, textures = priv._textures, bindings = priv._bindings;
  if (!nodes || typeof nodes.needsRefresh !== 'function' || typeof nodes.updateBefore !== 'function' || !textures || typeof bindings?.updateSharedForRender !== 'function') {
    console.warn('[refreshSkip] three internals changed (no _nodes.needsRefresh / _textures): refresh skip disabled');
    return;
  }
  const orig = nodes.needsRefresh.bind(nodes);
  const states = new WeakMap<RO, State>();
  const seen = new Set<BindGroup>();
  const seenStates = new Set<object>();
  let seenRender = -1;
  const full = (s: State) => { s.warm = WARM; refreshSkipStats.full++; return FULL; };
  // e2e stale check (liveGraphicsStale.spec.ts): a page that defines window.__refreshSkipTrack (a Set) before load gets
  // every marked render object in it, and __refreshSkip.bump to force the full refresh it compares against
  const track = (globalThis as { __refreshSkipTrack?: Set<RO> }).__refreshSkipTrack ?? null;
  nodes.needsRefresh = (ro: RO) => {
    const t = orig(ro);
    if (t !== FULL || ro.object.userData[FLAG] !== true) return t;
    if (track) track.add(ro);
    // before anything is checked: the before-render nodes (shadow maps: a resize there destroys the texture this
    // object samples) must have run, as three's own refresh would run them before drawing. Once per render (NodeFrame).
    nodes.updateBefore(ro);
    const o = ro.object, e = o.matrixWorld.elements;
    let s = states.get(ro);
    if (!s) {
      s = { mw: new Float32Array(e), mat: ro.material, matV: ro.material.version, geo: ro.geometry, geoV: geometryVersion(ro.geometry), inst: instanceVersion(o),
        envI: ro.scene.environmentIntensity, epoch, tex: sampledTextures(ro), bind: ro.getBindings(), warm: WARM };
      states.set(ro, s);
      refreshSkipStats.full++;
      return FULL;
    }
    let why = s.epoch !== epoch ? 'epoch' : s.mat !== ro.material || s.matV !== ro.material.version ? 'material' : s.geo !== ro.geometry ? 'geometry'
      : s.bind !== ro.getBindings() ? 'bindings' : s.envI !== ro.scene.environmentIntensity ? 'envI' : '';
    if (!why) for (let i = 0; i < 16; i++) if (s.mw[i] !== e[i]) { why = 'matrix'; break; }
    if (!why && (s.geoV !== geometryVersion(ro.geometry) || s.inst !== instanceVersion(o))) why = 'attributes';
    if (!why) for (const b of s.tex) {
      const tex = b.textureNode!.value;
      if (tex !== b.texture || tex.version !== b.version || textures.get(tex).generation !== b.generation) { why = 'texture'; break; }
    }
    const changed = why !== '';
    if (changed) refreshSkipStats.why[why] = (refreshSkipStats.why[why] ?? 0) + 1;
    if (changed) {
      s.mw.set(e); s.mat = ro.material; s.matV = ro.material.version; s.geo = ro.geometry; s.geoV = geometryVersion(ro.geometry);
      s.inst = instanceVersion(o); s.envI = ro.scene.environmentIntensity; s.epoch = epoch; s.tex = sampledTextures(ro); s.bind = ro.getBindings();
      return full(s);
    }
    if (s.warm > 0) { s.warm--; refreshSkipStats.full++; return FULL; }
    // per render: each shader's per-render / per-frame update nodes once (camera, lights, app uniforms; deduplicated by
    // three's NodeFrame) — not the per-object ones a SHARED refresh would re-run for every object — and each shared
    // (render-group) bind group once. Keyed by shader, not by bind group: renderGroupPack.ts shares one render-group
    // buffer across shaders, and a shader's update nodes may feed more than that buffer (cloth wind…).
    const frame = nodes.getNodeFrameForRender(ro);
    if (frame.renderId !== seenRender) { seenRender = frame.renderId; seen.clear(); seenStates.clear(); }
    const st = ro.getNodeBuilderState();
    if (!seenStates.has(st)) {
      seenStates.add(st);
      for (const n of st.updateNodes) if (n.updateType !== 'object') frame.updateNode(n);
    }
    let fresh = false;
    for (const g of ro.getBindings()) if (g.bindings[0]?.groupNode?.shared && !seen.has(g)) { seen.add(g); fresh = true; }
    if (fresh) {
      bindings.updateSharedForRender(ro);
      refreshSkipStats.shared++;
      return NONE;
    }
    refreshSkipStats.none++;
    return NONE;
  };
  (globalThis as { __refreshSkip?: unknown }).__refreshSkip = { stats: refreshSkipStats, bump: bumpStaticUniforms }; // census / debug / e2e
  console.info('[refreshSkip] on');
}
