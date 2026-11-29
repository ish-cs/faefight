import * as THREE from 'three/webgpu';
import { Fn, max, min, passTexture, uv, vec4 } from 'three/tsl';

/**
 * GTAO horizon taps from a depth buffer at the AO's own resolution (XeGTAO / Activision GTAO practice: the AO pass
 * reads a prefiltered depth, not the full-resolution scene depth). three's GTAONode samples the scene depth at
 * ~2× the AO resolution per axis, at 24 scattered taps per pixel; up close (a radius of hundreds of pixels) those
 * taps thrash the texture cache. This pass writes the closest depth of each AO pixel's 2×2 footprint (the same
 * gather-min GTAONode already uses for its centre depth) into an R32F target sized like the AO target, once per
 * frame, and the horizon taps read that instead. The centre depth, the normal and the AO output are unchanged.
 */
class AoTapDepthNode extends THREE.TempNode {
  private rt = new THREE.RenderTarget(1, 1, { type: THREE.FloatType, format: THREE.RedFormat, depthBuffer: false });
  private quad = new THREE.QuadMesh(new THREE.NodeMaterial());
  private mat = new THREE.NodeMaterial();
  private size = new THREE.Vector2();
  private state: unknown = undefined;
  readonly textureNode: THREE.TextureNode;

  constructor(private depth: THREE.TextureNode, private scale: () => number, reversed: boolean) {
    super('vec4');
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
    this.rt.texture.name = 'AO.tapDepth';
    this.rt.texture.minFilter = this.rt.texture.magFilter = THREE.NearestFilter;
    this.rt.texture.generateMipmaps = false;
    this.mat.name = 'AO.tapDepth';
    this.mat.fragmentNode = Fn(() => {
      const g = depth.gather().sample(uv());
      const d = reversed ? max(max(g.x, g.y), max(g.z, g.w)) : min(min(g.x, g.y), min(g.z, g.w));
      return vec4(d, 0, 0, 1);
    })();
    this.quad.material = this.mat;
    this.textureNode = passTexture(this as unknown as THREE.PassNode, this.rt.texture);
  }

  updateBefore(frame: THREE.NodeFrame): boolean | undefined {
    const r = frame.renderer as THREE.Renderer;
    // the same size GTAONode gives its own target (drawing buffer × resolutionScale)
    r.getDrawingBufferSize(this.size);
    const s = this.scale();
    this.rt.setSize(Math.max(1, Math.round(this.size.x * s)), Math.max(1, Math.round(this.size.y * s)));
    this.state = THREE.RendererUtils.resetRendererState(r, this.state as never);
    r.setRenderTarget(this.rt);
    this.quad.render(r);
    THREE.RendererUtils.restoreRendererState(r, this.state as never);
    return undefined;
  }

  setup() { return this.textureNode; }

  dispose() { this.rt.dispose(); this.mat.dispose(); super.dispose(); }
}

/**
 * The depth node to hand GTAONode: the scene depth for everything it reads (centre gather, texture size, background
 * test), except `.sample()` — only its horizon taps call that — which reads the AO-resolution tap depth.
 */
export function aoTapDepth(depth: THREE.TextureNode, scale: () => number, reversed: boolean) {
  const pass = new AoTapDepthNode(depth, scale, reversed);
  const tap = pass.textureNode;
  /** read when GTAONode (re)builds its shader: off = the full-resolution scene depth (A/B, ?noaotap) */
  const state = { on: true };
  const node = Object.create(depth) as THREE.TextureNode;
  node.sample = ((u: THREE.Node) => (state.on ? tap : depth).sample(u as THREE.Node<'vec2'>)) as THREE.TextureNode['sample'];
  return { node, pass, state };
}
