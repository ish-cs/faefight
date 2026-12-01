import * as THREE from 'three/webgpu';
import { float, Fn, If, max, mix, perspectiveDepthToViewZ, screenSize, screenUV, smoothstep, step, uniform, vec2, vec3 } from 'three/tsl';
import type { PlayerState } from '../../sim/types';

/**
 * Sudden-death reveal: every living player is outlined through walls on every screen (and bots know where everyone
 * is: sim/match.ts botView `revealed`). A thin silhouette edge, never a fill:
 * 1. each revealed body has a hidden-from-the-camera twin on REVEAL_LAYER (same geometry + skeleton, a child of the
 *    body: follows its pose, transform and LOD); a second scene pass draws only that layer, so the mask holds the
 *    union of the revealed bodies' silhouettes regardless of walls (and their own depth);
 * 2. the post chain (world/post.ts) dilates the mask by a few screen pixels and keeps only the ring outside it, so the
 *    line is a constant width on screen and the body's own pixels are never touched;
 * 3. per ring pixel, the covered taps compare the body's depth with the scene's depth there: something in front of the
 *    body (wall, container, terrain) = occluded, drawn bright in OCC colour; a body in plain view gets a faint line,
 *    and none up close.
 */
export const REVEAL = {
  /** Line width in CSS px (× devicePixelRatio, clamped to [minPx, maxPx] device px). */
  widthCss: 1.5, minPx: 2, maxPx: 4,
  /** Occluded: the reveal colour (fully opaque). In plain view: a faint white, faded out within visNearM. */
  occColor: [1, 0.22, 0.32] as const, occAlpha: 0.95,
  visColor: [1, 1, 1] as const, visAlpha: 0.3, visNearM: 12, visFarM: 35,
  /** Scene depth this much in front of the body counts as occluding it (m, + a fraction of the distance). */
  occEpsM: 0.2, occEpsRel: 0.02,
};
/** Camera layer of the mask twins (lod.ts uses 4–7; the main camera never enables this one). */
export const REVEAL_LAYER = 8;

/**
 * Ids to outline this frame: in sudden death, every living player but the one whose eyes we are, whoever the camera
 * follows (spectating / killcam) and our own seat (a bot drives it after /spectate): never yourself, never the player
 * you're watching.
 */
export function revealIds(snap: { suddenDeath: boolean; players: readonly PlayerState[] }, viewerId: number, followId = -1, selfId = -1): Set<number> {
  const out = new Set<number>();
  if (!snap.suddenDeath) return out;
  for (const p of snap.players) if (p.alive && p.id !== viewerId && p.id !== followId && p.id !== selfId) out.add(p.id);
  return out;
}

let maskMat: THREE.MeshBasicNodeMaterial | null = null;

/** The mask material: plain opaque white, depth-tested only against other revealed bodies (its own pass). Shared. */
export function revealMaterial(): THREE.MeshBasicNodeMaterial {
  if (maskMat) return maskMat;
  maskMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff, fog: false, side: THREE.DoubleSide });
  maskMat.name = 'sdRevealMask';
  return maskMat;
}

/** The mask twin of one body mesh: same geometry and skeleton, a child of it (follows its transform and LOD visibility). */
export function revealShell(body: THREE.SkinnedMesh): THREE.SkinnedMesh {
  body.updateMatrixWorld(true);
  const s = new THREE.SkinnedMesh(body.geometry, revealMaterial());
  // A child with an identity local transform: the same world matrix as `body`, so the same bind works.
  s.bindMode = body.bindMode;
  s.bind(body.skeleton, body.bindMatrix);
  s.boundingSphere = body.boundingSphere;
  s.frustumCulled = body.frustumCulled;
  s.castShadow = false;
  s.receiveShadow = false;
  s.layers.set(REVEAL_LAYER);
  s.name = 'sdRevealShell';
  s.visible = false;
  body.add(s);
  return s;
}

/** On while anyone is outlined (set per frame by the character sync); off, the mask pass and the edge taps are skipped. */
export const revealOn = uniform(0);
/** The loading warm-up's frames: the mask pass draws (its pipelines compile there, not on the first sudden-death frame). */
export const revealWarm = { on: false };
/** Debug / e2e / perf A/B: the outline off (the reveal itself — tags, compass, bots — unchanged). */
export const revealDebug = { off: false };
/** Line width (device px of the output). */
export const revealPx = uniform(3);
export function setRevealPixelRatio(dpr: number) {
  revealPx.value = Math.min(REVEAL.maxPx, Math.max(REVEAL.minPx, REVEAL.widthCss * dpr));
}

const near = uniform(0.1), far = uniform(1000);
const RING = 8;

/**
 * The mask pass (only REVEAL_LAYER, no MSAA, 8-bit) and the edge composite for the post chain. `composite(c)` takes
 * the final display-space colour and draws the outline over it.
 */
export function revealPass(scene: THREE.Scene, camera: THREE.Camera, sceneDepth: THREE.TextureNode) {
  const mask = new THREE.PassNode(THREE.PassNode.COLOR, scene, camera, { samples: 0, type: THREE.UnsignedByteType });
  const layers = new THREE.Layers();
  layers.set(REVEAL_LAYER);
  mask.setLayers(layers);
  mask.name = 'sdRevealMask';
  // Nothing outlined: skip the pass (the composite doesn't read it then). The mask pass doesn't need the scene's
  // matrices recomputed (the scene pass already did this frame) nor its clear colour (coverage = red, cleared to 0).
  const base = mask.updateBefore.bind(mask);
  const clear = new THREE.Color();
  mask.updateBefore = (frame: THREE.NodeFrame) => {
    if (revealOn.value < 0.5) return undefined;
    const r = frame.renderer as THREE.Renderer;
    const cam = camera as THREE.PerspectiveCamera;
    near.value = cam.near;
    far.value = cam.far;
    r.getClearColor(clear);
    const alpha = r.getClearAlpha();
    r.setClearColor(0x000000, 0);
    try { return base(frame); } finally { r.setClearColor(clear, alpha); }
  };
  const cov = mask.getTextureNode('output');
  const bodyDepth = mask.getTextureNode('depth');

  const composite = Fn(([c]: [THREE.Node<'vec3'>]) => {
    const out = vec3(c).toVar();
    If(revealOn.greaterThan(0.5), () => {
      const inside = cov.sample(screenUV).r;
      const px = vec2(revealPx, revealPx).div(screenSize);
      const uvs: THREE.Node<'vec2'>[] = [];
      for (let i = 0; i < RING; i++) {
        const a = (i / RING) * Math.PI * 2;
        uvs.push(screenUV.add(px.mul(vec2(Math.cos(a), Math.sin(a)))));
      }
      // inner ring (half radius, rotated): thin limbs between the outer taps still close the line
      for (let i = 0; i < 4; i++) {
        const a = ((i + 0.5) / 4) * Math.PI * 2;
        uvs.push(screenUV.add(px.mul(vec2(Math.cos(a), Math.sin(a)).mul(0.5))));
      }
      const ring = float(0).toVar();
      for (const u of uvs) ring.assign(max(ring, cov.sample(u).r));
      const edge = ring.mul(float(1).sub(inside));
      If(edge.greaterThan(0.004), () => {
        // Covered taps: is something in front of the body there? (view distance, m)
        const occ = float(0).toVar(), n = float(0).toVar(), dist = float(1e6).toVar();
        for (const u of uvs) {
          const bd = bodyDepth.sample(u).r;
          // covered (filtered coverage) and a body texel there (depth cleared to 1 elsewhere)
          const hit = step(0.5, cov.sample(u).r).mul(float(1).sub(step(1, bd)));
          const zb = perspectiveDepthToViewZ(bd, near, far).negate();
          const zs = perspectiveDepthToViewZ(sceneDepth.sample(u).r, near, far).negate();
          occ.addAssign(hit.mul(step(zs, zb.mul(1 - REVEAL.occEpsRel).sub(REVEAL.occEpsM))));
          n.addAssign(hit);
          dist.assign(mix(dist, zb.min(dist), hit));
        }
        const k = occ.div(max(n, 1));
        const vis = smoothstep(REVEAL.visNearM, REVEAL.visFarM, dist).mul(REVEAL.visAlpha);
        // (no covered tap = the line's outermost fringe, body depth unknown: dropped, which also keeps the line crisp)
        const alpha = edge.mul(mix(vis, float(REVEAL.occAlpha), k)).mul(n.min(1));
        const col = mix(vec3(...REVEAL.visColor), vec3(...REVEAL.occColor), k);
        out.assign(mix(out, col, alpha));
      });
    });
    return out;
  });
  return { mask, composite: (c: THREE.Node<'vec3'>) => composite(c) as unknown as THREE.Node<'vec3'> };
}
