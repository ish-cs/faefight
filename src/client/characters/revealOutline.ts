import * as THREE from 'three/webgpu';
import { abs, clamp, dot, float, materialColor, modelViewPosition, normalLocal, normalView, positionLocal, positionViewDirection, sin, smoothstep, time } from 'three/tsl';
import type { PlayerState } from '../../sim/types';

/**
 * Sudden-death reveal: every living player is outlined through walls on every screen (and bots know where everyone
 * is: sim/match.ts botView `revealed`). One extra skinned draw per revealed body: a shell a few cm out along the
 * normals, drawn last with no depth test, glowing at its silhouette (fresnel) with a faint fill and a slow pulse,
 * so it reads as an outline in the player's colour through anything.
 */
export const REVEAL = {
  shellM: 0.035, fill: 0.14, rimPow: 2.2, pulseHz: 0.9, pulse: 0.18, renderOrder: 8,
  /** Far away the shell thickens (up to shellFarMul at shellFarM) and fills in (farFill from farFillM.x to .y): still readable at range. */
  shellFarM: 15, shellFarMul: 6, farFill: 0.6, farFillM: [20, 90] as const,
};

/** Ids to outline this frame: in sudden death, every living player but the one whose eyes we are. */
export function revealIds(snap: { suddenDeath: boolean; players: readonly PlayerState[] }, viewerId: number): Set<number> {
  const out = new Set<number>();
  if (!snap.suddenDeath) return out;
  for (const p of snap.players) if (p.alive && p.id !== viewerId) out.add(p.id);
  return out;
}

const mats = new Map<string, THREE.MeshBasicNodeMaterial>();

/** Shared outline material per colour and mesh scale (avatars share both). */
export function revealMaterial(color: number, meshScale: number): THREE.MeshBasicNodeMaterial {
  const key = `${color}:${meshScale.toFixed(5)}`;
  let m = mats.get(key);
  if (m) return m;
  m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false, fog: false, blending: THREE.AdditiveBlending, side: THREE.FrontSide });
  // Shell: positionLocal is already skinned here (NodeMaterial applies positionNode after skinning), so is normalLocal.
  const dist = modelViewPosition.length();
  const thick = clamp(dist.div(REVEAL.shellFarM), 1, REVEAL.shellFarMul);
  m.positionNode = positionLocal.add(normalLocal.mul(thick.mul(REVEAL.shellM / Math.max(1e-6, meshScale))));
  // Colour through the material's colour uniform (not a baked constant): every colour shares one shader.
  m.color.set(color);
  // Toward white at the rim, so dark team colours still glow.
  m.colorNode = materialColor.mul(0.65).add(0.35);
  const facing = abs(dot(normalView, positionViewDirection));
  const rim = float(1).sub(facing).pow(REVEAL.rimPow);
  const pulse = float(1 - REVEAL.pulse).add(sin(time.mul(Math.PI * 2 * REVEAL.pulseHz)).mul(0.5).add(0.5).mul(REVEAL.pulse));
  const fill = float(REVEAL.fill).add(smoothstep(REVEAL.farFillM[0], REVEAL.farFillM[1], dist).mul(REVEAL.farFill - REVEAL.fill));
  m.opacityNode = rim.mul(float(1).sub(fill)).add(fill).mul(pulse);
  m.name = 'sdReveal';
  mats.set(key, m);
  return m;
}

/** A shell for one body mesh: same geometry and skeleton, a child of it (follows its transform and LOD visibility). */
export function revealShell(body: THREE.SkinnedMesh, color: number): THREE.SkinnedMesh {
  body.updateMatrixWorld(true);
  const s = new THREE.SkinnedMesh(body.geometry, revealMaterial(color, body.matrixWorld.getMaxScaleOnAxis() || 1));
  // A child with an identity local transform: the same world matrix as `body`, so the same bind works.
  s.bindMode = body.bindMode;
  s.bind(body.skeleton, body.bindMatrix);
  s.boundingSphere = body.boundingSphere;
  s.frustumCulled = body.frustumCulled;
  s.castShadow = false;
  s.receiveShadow = false;
  s.renderOrder = REVEAL.renderOrder;
  s.name = 'sdRevealShell';
  s.visible = false;
  body.add(s);
  return s;
}
