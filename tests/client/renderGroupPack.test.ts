import * as THREE from 'three/webgpu';
import { renderGroup, objectGroup } from 'three/tsl';
import { describe, expect, it, vi } from 'vitest';

type U = { nodeUniform: { node: N } };
type N = { id: number; name?: string; groupNode: unknown; isUniformNode: boolean; updateType: string; getInputType(): string };
const node = (id: number, groupNode: unknown = renderGroup, type = 'float', updateType = 'none'): N =>
  ({ id, groupNode, isUniformNode: true, updateType, getInputType: () => type });

const laidOut: N[][] = [];

/** Minimal stand-in for three's WGSLNodeBuilder: a 'render' uniforms group and getUniformFromNode adding to it. */
function fakeBuilder(nodes: N[], built: N[][], mat?: object) {
  const group = { groupNode: renderGroup, uniforms: nodes.map((n) => ({ nodeUniform: { node: n } })) as U[] };
  return {
    material: mat ?? {}, uniformGroups: { render: group } as Record<string, typeof group>, bindings: { vertex: { render: [group] }, fragment: {} },
    getUniformFromNode(n: N) { group.uniforms.push({ nodeUniform: { node: n } }); },
    buildCode() {
      built.push(group.uniforms.map((u) => u.nodeUniform.node));
      // three's Bindings.getSharedBindGroup then sorts the shared group by node.id (buffer layout + share key)
      group.uniforms.sort((a, b) => a.nodeUniform.node.id - b.nodeUniform.node.id);
      laidOut.push(group.uniforms.map((u) => u.nodeUniform.node));
    },
  };
}

/** fresh module per call: the known-uniform set is module state */
async function fakeGpu(packing = true) {
  vi.resetModules();
  const { installRenderGroupPack } = await import('../../src/client/world/renderGroupPack');
  const built: N[][] = [];
  const queue: [N[], object | undefined][] = [];
  const frame = { updateNode: vi.fn() };
  const gpu = {
    backend: { isWebGPUBackend: true, createNodeBuilder: () => { const [n, m] = queue.shift()!; return fakeBuilder(n, built, m); } },
    _nodes: { nodeFrame: frame, updateGroup: vi.fn((_b: unknown) => true) },
    contextNode: { needsUpdate: false },
  };
  installRenderGroupPack(gpu as unknown as THREE.WebGPURenderer);
  (globalThis as unknown as { __rgPack(v: boolean): void }).__rgPack(packing); // off by default (killcam hitch)
  const build = (nodes: N[], mat?: object) => { queue.push([nodes, mat]); (gpu.backend.createNodeBuilder as (o: unknown, r: unknown) => { buildCode(): void })(null, null).buildCode(); return built.at(-1)!; };
  return { gpu, build, frame };
}

describe('renderGroupPack', () => {
  it('declares every render-group uniform seen so far in each later material: equal sets share one buffer', async () => {
    const { build } = await fakeGpu();
    const cam = node(1, renderGroup, 'mat4', 'render'), sun = node(2, renderGroup, 'vec3'), fog = node(3);
    const a = build([cam, sun]);
    expect(a.map((n) => n.id).sort()).toEqual([1, 2]);
    const b = build([cam, fog]);
    expect(b.map((n) => n.id).sort()).toEqual([1, 2, 3]);
    const c = build([sun]);
    expect(c.map((n) => n.id).sort()).toEqual([1, 2, 3]);
  });

  it('a shader keeps the set of its first build: a later rebuild or a cloned material compiles the same code', async () => {
    const { build } = await fakeGpu();
    const cam = node(1), sun = node(2), fog = node(3);
    expect(build([cam], {}).map((n) => n.id)).toEqual([1]);
    build([sun, fog]);
    expect(build([cam], {}).map((n) => n.id)).toEqual([1]);
    expect(build([cam, sun]).map((n) => n.id).sort()).toEqual([1, 2, 3]);
  });

  it('lays fields out in first-seen order, kept through three\'s sort by node.id: same build order → same WGSL whatever the ids', async () => {
    const layout = async (ids: number[]) => {
      const { build } = await fakeGpu();
      const ns = ids.map((id) => node(id));
      for (const n of ns) build([n]);
      const code = build([node(100)]).map((n) => ns.indexOf(n));
      return { code, buffer: laidOut.at(-1)!.map((n) => ns.indexOf(n)) };
    };
    const a = await layout([5, 3, 9, 7]), b = await layout([2, 8, 4, 6]);
    expect(a.code).toEqual([0, 1, 2, 3, -1]);
    expect(a.buffer).toEqual(a.code);
    expect(b).toEqual(a);
  });

  it('packing off (the default): nothing injected, fields still in first-seen order → same WGSL whatever the ids', async () => {
    const layout = async (ids: number[]) => {
      const { build } = await fakeGpu(false);
      const ns = ids.map((id) => node(id));
      build([ns[1], ns[3]]); build([ns[0]]); build([ns[2]]);
      const code = build([ns[3], ns[2], ns[1], ns[0]]).map((n) => ns.indexOf(n));
      return { code, buffer: laidOut.at(-1)!.map((n) => ns.indexOf(n)) };
    };
    const a = await layout([5, 3, 9, 7]), b = await layout([2, 8, 4, 6]);
    expect(a.code).toEqual([1, 3, 0, 2]);
    expect(a.buffer).toEqual(a.code);
    expect(b).toEqual(a);
  });

  it('never injects object-group, object-update, texture or buffer uniforms', async () => {
    const { build } = await fakeGpu();
    const per = node(10, objectGroup), objUpd = node(11, renderGroup, 'float', 'object'), tex = node(12, renderGroup, 'texture'), buf = node(13, renderGroup, 'buffer');
    build([per, objUpd, tex, buf]);
    const later = build([node(14)]);
    expect(later.map((n) => n.id)).toEqual([14]);
  });

  it('runs the per-render update nodes of a shared buffer before it is filled', async () => {
    const { gpu, frame } = await fakeGpu();
    const cam = node(1, renderGroup, 'mat4', 'render'), plain = node(2), perFrame = node(3, renderGroup, 'float', 'frame');
    const binding = { groupNode: renderGroup, uniforms: [cam, plain, perFrame].map((n) => ({ nodeUniform: { node: n } })) };
    expect(gpu._nodes.updateGroup(binding as never)).toBe(true);
    expect(frame.updateNode.mock.calls.map((c) => (c[0] as N).id)).toEqual([1, 3]);
  });

  it('builds the CSM cascade-selection nodes once per CSMShadowNode (packing on)', async () => {
    await fakeGpu(true);
    const { shareCsmUniforms } = await import('../../src/client/world/renderGroupPack');
    let made = 0;
    const csm = { _setupFade() { return { n: ++made }; }, _setupStandard() { return { n: ++made }; } };
    shareCsmUniforms(csm);
    const first = csm._setupFade();
    expect(csm._setupFade()).toBe(first);
    expect(made).toBe(1);
  });
});
