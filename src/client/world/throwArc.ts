import * as THREE from 'three/webgpu';
import { instancedBufferAttribute } from 'three/tsl';
import { predictThrow, type Thrower, type ThrowWorld } from '../../sim/combat';
import { THROW, TICK_HZ } from '../../sim/constants';
import type { UtilityKind } from '../../sim/types';

/**
 * Throw preview (grenade / smoke / flash being charged): a thin dotted line along the exact path the sim will fly
 * (combat.predictThrow: the same launch and stepThrown against the predictor's world, gravity and all), stopping where
 * it goes off (every throw detonates on first contact, so there are no bounce segments). Small dots, evenly spaced
 * along the arc and kept about the same size on screen, fading out toward the end; a slightly bigger dot marks the
 * end point. Two instanced draws (dots + halo) while shown, none otherwise; everything is allocated up front and warmed at load.
 */
const MAX_PTS = Math.round(THROW.fuseSec * TICK_HZ) + 2;
const MAX_DOTS = 180;
/** Spacing of the dots along the arc (m). */
const DOT_STEP = 0.45;
/** Dot radius per metre of camera distance (≈ constant screen size), clamped (m). */
const DOT_PER_M = 0.0045, DOT_MIN = 0.012, DOT_MAX = 0.2;
/** Opacity at the hand and at the far end of the arc; the end dot. */
const FADE_NEAR = 0.8, FADE_FAR = 0.22, END_ALPHA = 0.85, END_SCALE = 1.9;
const COLOR: Record<'grenade' | UtilityKind, number> = { grenade: 0xffe6d0, smoke: 0xeef3f6, flash: 0xfff7d2 };

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

export class ThrowArc {
  readonly root = new THREE.Group();
  private pts = new Float32Array(MAX_PTS * 3);
  private dots: THREE.InstancedMesh;
  private fade = new THREE.InstancedBufferAttribute(new Float32Array(MAX_DOTS + 1), 1);
  // Drawn over everything: the arc behind your own avatar, or ending in grass / behind a wall, stays readable.
  private dotMat = new THREE.MeshBasicNodeMaterial({ color: COLOR.grenade, transparent: true, depthWrite: false, depthTest: false });
  /** A soft dark halo behind each dot (same instances, drawn first, 1.7× size): the line reads on sky and sand alike. */
  private halo: THREE.InstancedMesh;
  private haloMat = new THREE.MeshBasicNodeMaterial({ color: 0x0c0f12, transparent: true, depthWrite: false, depthTest: false });
  private kind: 'grenade' | UtilityKind = 'grenade';
  /** Landing point of the last update (tests / e2e read it). */
  readonly end = { x: 0, y: 0, z: 0, hit: false, count: 0 };
  shown = false;
  get dotCount() { return this.dots.count; }

  constructor() {
    this.root.name = 'throwArc';
    this.dotMat.name = 'throwArc:dots';
    this.fade.setUsage(THREE.DynamicDrawUsage);
    this.dotMat.opacityNode = instancedBufferAttribute(this.fade, 'float') as unknown as THREE.Node<'float'>;
    const geo = new THREE.IcosahedronGeometry(1, 1);
    this.dots = new THREE.InstancedMesh(geo, this.dotMat, MAX_DOTS + 1);
    this.dots.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dots.count = 0;
    this.dots.frustumCulled = false;
    this.dots.renderOrder = 9;
    this.dots.castShadow = false;
    this.dots.receiveShadow = false;
    this.haloMat.name = 'throwArc:halo';
    const fade = instancedBufferAttribute(this.fade, 'float') as unknown as THREE.Node<'float'>;
    this.haloMat.opacityNode = fade.mul(0.6);
    this.halo = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1.7, 1), this.haloMat, MAX_DOTS + 1);
    this.halo.instanceMatrix = this.dots.instanceMatrix; // shares the dots' transforms (one upload)
    this.halo.count = 0;
    this.halo.frustumCulled = false;
    this.halo.renderOrder = 8;
    this.halo.castShadow = false;
    this.halo.receiveShadow = false;
    this.root.add(this.halo, this.dots);
    this.root.visible = false;
  }

  /** Recompute and show the arc for a throw by `who` charged to `power` (0..1), seen from `eye`. No allocations. */
  update(world: ThrowWorld, who: Thrower, kind: 'grenade' | UtilityKind, power: number, eye: THREE.Vector3) {
    if (kind !== this.kind) {
      this.kind = kind;
      this.dotMat.color.setHex(COLOR[kind]);
    }
    const r = predictThrow(world, who, kind, power, this.pts);
    const e = this.end;
    e.x = r.end.x; e.y = r.end.y; e.z = r.end.z; e.hit = r.hit; e.count = r.count;
    const pts = this.pts;
    // Arc length first, so the fade runs hand → end whatever the throw.
    let total = 0;
    for (let i = 1; i < r.count; i++) total += Math.hypot(pts[i * 3] - pts[i * 3 - 3], pts[i * 3 + 1] - pts[i * 3 - 2], pts[i * 3 + 2] - pts[i * 3 - 1]);
    // Spread the dots wider on a lob too long for MAX_DOTS, so the dotted line still runs all the way to the end
    // (at DOT_STEP it stopped ~81 m along the path, short of where a steep full-charge lob lands).
    const step = Math.max(DOT_STEP, total / (MAX_DOTS - 1));
    let carry = 0.5, run = 0; // first dot a little ahead of the hand
    this.n = 0;
    for (let i = 1; i < r.count && this.n < MAX_DOTS; i++) {
      const ax = pts[i * 3 - 3], ay = pts[i * 3 - 2], az = pts[i * 3 - 1];
      const dx = pts[i * 3] - ax, dy = pts[i * 3 + 1] - ay, dz = pts[i * 3 + 2] - az;
      const len = Math.hypot(dx, dy, dz);
      let t = carry;
      while (t <= len && this.n < MAX_DOTS) {
        const k = len > 0 ? t / len : 0;
        const u = total > 0 ? (run + t) / total : 0;
        if (total - (run + t) < step * 0.6) break; // leave room before the end dot
        this.put(eye, ax + dx * k, ay + dy * k, az + dz * k, 1, FADE_NEAR + (FADE_FAR - FADE_NEAR) * u * u);
        t += step;
      }
      carry = t - len;
      run += len;
    }
    if (r.hit) this.put(eye, e.x, e.y + 0.03, e.z, END_SCALE, END_ALPHA);
    this.dots.count = this.halo.count = this.n;
    this.dots.instanceMatrix.needsUpdate = true;
    this.fade.needsUpdate = true;
    this.root.visible = true;
    this.shown = true;
  }

  private n = 0;
  private put(eye: THREE.Vector3, x: number, y: number, z: number, scale: number, alpha: number) {
    const size = scale * Math.min(DOT_MAX, Math.max(DOT_MIN, Math.hypot(x - eye.x, y - eye.y, z - eye.z) * DOT_PER_M));
    _p.set(x, y, z);
    _m.compose(_p, _q, _s.set(size, size, size));
    this.dots.setMatrixAt(this.n, _m);
    (this.fade.array as Float32Array)[this.n++] = alpha;
  }

  /** Debug (e2e / probes): dot i's position, radius and opacity. */
  dotAt(i: number) {
    const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
    this.dots.getMatrixAt(i, m);
    m.decompose(p, q, sc);
    return { x: p.x, y: p.y, z: p.z, r: sc.x, a: (this.fade.array as Float32Array)[i] };
  }

  hide() {
    if (!this.shown) return;
    this.root.visible = false;
    this.shown = false;
  }

  /** Loading warm-up: one dot with the same material, so showing the arc mid-match never compiles a shader. */
  warmObjects(): THREE.Object3D[] {
    const one = new THREE.InstancedMesh(this.dots.geometry, this.dotMat, 1);
    one.setMatrixAt(0, _m.identity());
    const two = new THREE.InstancedMesh(this.halo.geometry, this.haloMat, 1);
    two.setMatrixAt(0, _m);
    return [one, two];
  }
}
