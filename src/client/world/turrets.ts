import * as THREE from 'three/webgpu';
import { instancedBufferAttribute, mix, smoothstep, step, uv, vec3 } from 'three/tsl';
import { TURRET } from '../../sim/constants';
import type { MatchEvent, TurretNet, Vec3 } from '../../sim/types';
import { merge, part, mat } from './geo';
import { SMALL_CASTER_LAYER, TINY_CASTER_LAYER } from './lod';
import type { Particles } from './particles';
import { barAlpha, barFlash, flashSize, hpFrac, lensLevel, lensState, recoilKick, TurretHurt, YawTrack } from './turretLook';

/**
 * Sentry turrets (sim/turrets.ts; snapshot `turrets`): a squat steel pedestal, a yoke that slews round on it and a
 * boxy receiver with a short barrel and a sensor pod on top. Local frame: the base at y 0, the barrel along -Z (so a
 * Y turn by the head yaw points it along forward(yaw), the sim's convention).
 *
 * Draws: five InstancedMeshes for every turret (pedestal, head, barrel, sensor lens, muzzle flash), hidden while none
 * stand; no lights. The head yaw is interpolated between snapshots at the render time; shots ('turret' events) are
 * queued and played when the render time reaches them, so the barrel kick, the flash and the tracer line up with the
 * head and the target shown. The sensor lens is the tell: amber blinking while arming, fast red while locking on,
 * solid red while it shoots, dim green (yours or an ally's) or dim red (hostile) when idle. Below a third of its hp
 * it goes scorched and smokes.
 *
 * Health bar: one more InstancedMesh of camera-facing quads (drawn only while a bar shows), one per turret that has
 * been hit (TurretHurt; never at full health): frame tinted by ownership (green yours / an ally's, red hostile), fill
 * green → yellow → red with the hp, a white flash on each hit, faded out with distance (barAlpha). Unlit, no fog.
 */

const CAP = 48;
const MUZZLE_Y = TURRET.muzzleY;
/** Barrel tip (local -Z) past the head's centre: tracers start here. */
export const BARREL_TIP = 0.74;
const LOW_HP = TURRET.hp / 3;

/** Pedestal: foot plate with corner bolts, column with a hazard band, the slewing ring. */
function baseGeometry(): THREE.BufferGeometry {
  const H = TURRET.half;
  const p: THREE.BufferGeometry[] = [];
  p.push(part(new THREE.BoxGeometry(2 * H - 0.1, 0.06, 2 * H - 0.1), mat(0, 0.03, 0), 0x3a3d38));
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    p.push(part(new THREE.BoxGeometry(0.16, 0.05, 0.16), mat(sx * (H - 0.1), 0.025, sz * (H - 0.1)), 0x2f322e));
    p.push(part(new THREE.CylinderGeometry(0.022, 0.022, 0.02, 6), mat(sx * (H - 0.1), 0.06, sz * (H - 0.1)), 0x8a857a));
  }
  p.push(part(new THREE.CylinderGeometry(0.15, 0.2, 0.12, 10), mat(0, 0.12, 0), 0x474b42));
  p.push(part(new THREE.CylinderGeometry(0.1, 0.1, 0.44, 10), mat(0, 0.4, 0), 0x50554b));
  p.push(part(new THREE.CylinderGeometry(0.104, 0.104, 0.07, 10), mat(0, 0.36, 0), 0xc9a227)); // hazard band
  p.push(part(new THREE.CylinderGeometry(0.2, 0.2, 0.05, 14), mat(0, 0.645, 0), 0x3a3d38));
  return merge(p);
}

/** Head: turntable, yoke arms, receiver, ammo box, sensor pod (lens apart). */
function headGeometry(): THREE.BufferGeometry {
  const p: THREE.BufferGeometry[] = [];
  p.push(part(new THREE.CylinderGeometry(0.21, 0.21, 0.05, 14), mat(0, 0.695, 0), 0x5b6152));
  for (const s of [-1, 1]) p.push(part(new THREE.BoxGeometry(0.05, 0.3, 0.2), mat(s * 0.2, 0.85, 0), 0x4e5446));
  p.push(part(new THREE.BoxGeometry(0.32, 0.22, 0.44), mat(0, 1.0, 0.0), 0x667058)); // receiver
  p.push(part(new THREE.BoxGeometry(0.33, 0.04, 0.3), mat(0, 1.0, 0.06), 0x454a3e)); // seam band
  p.push(part(new THREE.CylinderGeometry(0.045, 0.045, 0.46, 8), mat(0, 1.0, 0, 0, 0, Math.PI / 2), 0x3a3d38)); // trunnion
  p.push(part(new THREE.BoxGeometry(0.1, 0.15, 0.2), mat(-0.27, 0.96, 0.04), 0x5a5a3a)); // ammo box
  p.push(part(new THREE.BoxGeometry(0.11, 0.07, 0.13), mat(0, 1.145, -0.1), 0x2c2f2a)); // sensor pod
  p.push(part(new THREE.BoxGeometry(0.12, 0.02, 0.1), mat(0, 1.12, 0.16), 0x2c2f2a)); // rear vent
  return merge(p);
}

/** Barrel: shroud, barrel and muzzle brake along -Z at the muzzle height. */
function barrelGeometry(): THREE.BufferGeometry {
  const p: THREE.BufferGeometry[] = [];
  const along = (r0: number, r1: number, len: number, z0: number, col: number, seg = 8) =>
    part(new THREE.CylinderGeometry(r0, r1, len, seg), mat(0, MUZZLE_Y, z0 - len / 2, Math.PI / 2, 0, 0), col);
  p.push(along(0.055, 0.055, 0.2, -0.2, 0x3a3d38));
  p.push(along(0.032, 0.032, 0.5, -0.24, 0x262826));
  p.push(along(0.05, 0.05, 0.08, -BARREL_TIP + 0.08, 0x1e201e));
  return merge(p);
}

/** Sensor lens on the pod front and a small status dot at the back of the receiver (unlit, tinted per instance). */
function lensGeometry(): THREE.BufferGeometry {
  return merge([
    part(new THREE.CylinderGeometry(0.028, 0.028, 0.012, 10), mat(0, 1.145, -0.168, Math.PI / 2, 0, 0)),
    part(new THREE.BoxGeometry(0.04, 0.025, 0.012), mat(0, 1.0, 0.226)),
  ]);
}

/** Muzzle flash: a flat and an upright quad along -Z plus one facing it, around -Z (scaled per instance; 0 = hidden). */
function flashGeometry(): THREE.BufferGeometry {
  const q = () => new THREE.PlaneGeometry(0.22, 0.42);
  return merge([
    part(q(), mat(0, 0, -0.18, Math.PI / 2, 0, 0)),
    part(new THREE.PlaneGeometry(0.42, 0.22), mat(0, 0, -0.18, 0, Math.PI / 2, 0)),
    part(new THREE.PlaneGeometry(0.26, 0.26), mat(0, 0, -0.02)),
  ]);
}

/** One standalone turret as it stands in the world (yours, idle: dim green lens), for the shop item bake (tools/itemBake). */
export function turretModel(): THREE.Group {
  const body = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.55 });
  const lens = new THREE.MeshBasicNodeMaterial({ color: new THREE.Color(0.25, 1, 0.45) });
  const g = new THREE.Group();
  for (const geo of [baseGeometry(), headGeometry(), barrelGeometry()]) g.add(new THREE.Mesh(geo, body));
  g.add(new THREE.Mesh(lensGeometry(), lens));
  return g;
}

type Shot = { t: number; id: number; from: Vec3; to: Vec3; owner: number };
export type TurretShotFx = (from: THREE.Vector3, to: Vec3, mine: boolean) => void;

const _m = new THREE.Matrix4(), _m2 = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
const _v = new THREE.Vector3(), _c = new THREE.Color();
const _y = new THREE.Vector3(0, 1, 0), _z = new THREE.Vector3(0, 0, 1);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const WHITE = new THREE.Color(1, 1, 1), SCORCHED = new THREE.Color(0.5, 0.46, 0.4);
const LENS_BOOST = 2.6;
const RING_H = 0.5;
/** Health bar: height above the turret's base, world size at close range, and per metre of distance (keeps it legible far off). */
const BAR_Y = 1.6, BAR_W = 0.8, BAR_W_PER_M = 0.03, BAR_ASPECT = 0.13;

export class TurretLayer {
  readonly root = new THREE.Group();
  private base: THREE.InstancedMesh;
  private head: THREE.InstancedMesh;
  private barrel: THREE.InstancedMesh;
  private lens: THREE.InstancedMesh;
  private flash: THREE.InstancedMesh;
  private bar: THREE.InstancedMesh;
  /** Per bar instance: hp fraction, alpha, hit flash, friendly (0/1). */
  private barA = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
  private hurt = new TurretHurt();
  private bars = 0;
  private list: TurretNet[] = [];
  private tracks = new Map<number, YawTrack>();
  /** Shot time per turret as played (render timeline): recoil + flash. */
  private shotAt = new Map<number, number>();
  private queue: Shot[] = [];
  private shown = 0;
  private shotsPlayed = 0;
  private ghostOk = false;
  private smokeAt = 0;
  private ghost: THREE.Group;
  private ring: THREE.Mesh;
  private ghostMat = new THREE.MeshBasicNodeMaterial({ color: 0x3ddc84, transparent: true, opacity: 0.45, depthWrite: false });
  private ringMat = new THREE.MeshBasicNodeMaterial({ color: 0x3ddc84, transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide });
  /** Who counts as friendly (lens colour, tracer tint): set by the renderer. */
  isFriend: (owner: number) => boolean = () => false;
  /** Plays a shot's tracer, sparks and muzzle light (gunFx). */
  onShotFx: TurretShotFx | null = null;

  constructor() {
    this.root.name = 'turrets';
    const body = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.55 });
    body.name = 'turret:body';
    const lensMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff });
    lensMat.name = 'turret:lens';
    const flashMat = new THREE.MeshBasicNodeMaterial({ color: new THREE.Color(0xffd08a).multiplyScalar(LENS_BOOST), transparent: true, opacity: 0.9,
      depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
    flashMat.name = 'turret:flash';
    const baseGeo = baseGeometry(), headGeo = headGeometry(), barrelGeo = barrelGeometry();
    this.base = new THREE.InstancedMesh(baseGeo, body, CAP);
    this.head = new THREE.InstancedMesh(headGeo, body, CAP);
    this.barrel = new THREE.InstancedMesh(barrelGeo, body, CAP);
    this.lens = new THREE.InstancedMesh(lensGeometry(), lensMat, CAP);
    this.flash = new THREE.InstancedMesh(flashGeometry(), flashMat, CAP);
    for (const m of [this.base, this.head, this.barrel, this.lens, this.flash]) {
      m.count = 0;
      m.visible = false;
      m.frustumCulled = false; // instances are spread over the map
      this.root.add(m);
    }
    // Colour buffers up front: the warm-up compiles the pipelines with them.
    for (const m of [this.base, this.head, this.barrel, this.lens]) for (let i = 0; i < CAP; i++) m.setColorAt(i, WHITE);
    for (const m of [this.base, this.head, this.barrel]) { m.castShadow = true; m.receiveShadow = true; }
    // Shadow casting by size, like the other props (lod.ts): the pedestal into the near cascades, the head and barrel
    // (under 0.6 m, slewing every frame) into the first only. The far cascades are cached, so a moving head there only
    // costs passes for a stale shadow.
    this.base.layers.set(SMALL_CASTER_LAYER);
    this.head.layers.set(TINY_CASTER_LAYER);
    this.barrel.layers.set(TINY_CASTER_LAYER);
    this.lens.castShadow = this.flash.castShadow = false;
    this.flash.renderOrder = 4;
    this.bar = this.healthBar();
    this.root.add(this.bar);
    this.ghost = new THREE.Group();
    for (const g of [baseGeo, headGeo, barrelGeo]) {
      const m = new THREE.Mesh(g, this.ghostMat);
      m.renderOrder = 10;
      this.ghost.add(m);
    }
    // Range ring: a low open band standing at the range (a flat ring that far out is a sliver at eye height).
    this.ring = new THREE.Mesh(new THREE.CylinderGeometry(TURRET.range, TURRET.range, RING_H, 128, 1, true).translate(0, RING_H / 2, 0), this.ringMat);
    this.ring.renderOrder = 10;
    this.ring.frustumCulled = false;
    this.ghost.visible = this.ring.visible = false;
    this.root.add(this.ghost, this.ring);
  }

  /** Snapshot state (absent = none) at sim time `time`. */
  sync(turrets: TurretNet[] | undefined, time: number): void {
    const next = turrets ?? [];
    if (next === this.list) return;
    this.list = next;
    for (const t of next) {
      let tr = this.tracks.get(t.id);
      if (!tr) { tr = new YawTrack(); this.tracks.set(t.id, tr); }
      tr.push(time, t.yaw);
    }
    if (this.tracks.size > next.length) {
      const live = new Set(next.map((t) => t.id));
      for (const id of this.tracks.keys()) if (!live.has(id)) { this.tracks.delete(id); this.shotAt.delete(id); }
    }
    this.hurt.update(next, time, performance.now());
  }

  /** The health bar quads: frame in the owner's colour, hp fill, flash and fade from `barA`. */
  private healthBar(): THREE.InstancedMesh {
    this.barA.setUsage(THREE.DynamicDrawUsage);
    const a = instancedBufferAttribute(this.barA, 'vec4') as unknown as THREE.Node<'vec4'>;
    const u = uv();
    const BX = 0.03, BY = 0.2;
    const inner = step(BX, u.x).mul(step(u.x, 1 - BX)).mul(step(BY, u.y)).mul(step(u.y, 1 - BY));
    const filled = step(u.x.sub(BX).div(1 - 2 * BX), a.x);
    const hpCol = mix(mix(vec3(0.95, 0.12, 0.08), vec3(1, 0.8, 0.1), smoothstep(0.1, 0.5, a.x)), vec3(0.25, 0.9, 0.3), smoothstep(0.5, 0.85, a.x));
    const fill = mix(hpCol, vec3(1.6, 1.6, 1.6), a.z);
    const own = mix(vec3(0.85, 0.15, 0.12), vec3(0.2, 0.85, 0.45), a.w);
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false });
    m.name = 'turret:bar';
    m.colorNode = mix(own, mix(vec3(0.05, 0.06, 0.07), fill, filled), inner);
    m.opacityNode = a.y.mul(0.92);
    const bar = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), m, CAP);
    bar.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    bar.count = 0;
    bar.visible = false;
    bar.frustumCulled = false;
    bar.castShadow = bar.receiveShadow = false;
    bar.renderOrder = 11;
    return bar;
  }

  /** 'turret' events: shots queue for the render timeline; placing / breaking FX right away. */
  onEvent(e: MatchEvent, particles: Particles): void {
    if (e.type !== 'turret') return;
    const d = e.data;
    if (d.what === 'shot') {
      const from = d.from as Vec3 | undefined, to = d.to as Vec3 | undefined;
      if (!from || !to) return;
      if (this.queue.length >= 64) this.queue.shift();
      this.queue.push({ t: e.t, id: d.id as number, from, to, owner: d.owner as number });
      return;
    }
    const p = d.pos as Vec3 | undefined;
    if (!p) return;
    if (d.what === 'placed') {
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        particles.dust.spawn(p.x + Math.cos(a) * 0.4, p.y + 0.05, p.z + Math.sin(a) * 0.4, Math.cos(a) * 0.8, 0.2, Math.sin(a) * 0.8,
          rr(0.5, 0.8), 0.12, 0.35, 0.62, 0.6, 0.55, 0.4, -0.1, 2.5);
      }
    } else if (d.what === 'broken') {
      // Steel bits and the head's plates flying, sparks, a puff of dark smoke.
      for (let i = 0; i < 16; i++)
        particles.debris.spawn(p.x, p.y + rr(0.3, 1.1), p.z, rr(-3, 3), rr(2, 5), rr(-3, 3), rr(0.04, 0.12), rr(0.02, 0.05), rr(0.04, 0.1), i % 3 ? 0x4e5446 : 0x2c2f2a, rr(1.2, 2.2), p.y - 0.05);
      for (let i = 0; i < 14; i++)
        particles.sparks.spawn(p.x, p.y + 1, p.z, rr(-3, 3), rr(1, 4), rr(-3, 3), 0.35, 0.05, 0.01, 1, 0.75, 0.4, 1, 6, 1);
      for (let i = 0; i < 5; i++)
        particles.dust.spawn(p.x + rr(-0.3, 0.3), p.y + rr(0.4, 1.1), p.z + rr(-0.3, 0.3), rr(-0.4, 0.4), rr(0.4, 1), rr(-0.4, 0.4),
          rr(1.2, 2), 0.3, 1.1, 0.22, 0.21, 0.2, 0.6, -0.2, 1.5);
      this.shotAt.delete(d.id as number);
    }
  }

  /** A 'shot' event's tracer and sparks right now (killcam replays). */
  playShot(e: MatchEvent, me: number): void {
    const from = e.data.from as Vec3 | undefined, to = e.data.to as Vec3 | undefined;
    if (from && to) this.shotFx(from, to, e.data.owner === me);
  }

  private shotFx(from: Vec3, to: Vec3, mine: boolean): void {
    if (!this.onShotFx) return;
    _v.set(to.x - from.x, 0, to.z - from.z);
    const h = _v.length() || 1;
    _p.set(from.x + (_v.x / h) * BARREL_TIP, from.y, from.z + (_v.z / h) * BARREL_TIP);
    this.onShotFx(_p, to, mine);
  }

  /** Per frame, at the sim time the world is shown at; `me` = the local player id (tracer tint); `cam` faces the health bars. */
  frame(simT: number, particles: Particles, me: number, cam: THREE.Camera): void {
    // Play the shots the render time has reached (stale or far-future ones from a clock jump are dropped).
    while (this.queue.length && this.queue[0].t <= simT) {
      const s = this.queue.shift()!;
      if (simT - s.t > 0.5) continue;
      this.shotAt.set(s.id, s.t);
      this.shotsPlayed++;
      this.shotFx(s.from, s.to, s.owner === me);
    }
    if (this.queue.length && this.queue[0].t - simT > 1.5) this.queue.length = 0;

    const n = Math.min(CAP, this.list.length);
    if (n === 0 && this.shown === 0) return;
    const ms = performance.now();
    this.frameBars(n, ms, cam);
    const smoke = ms - this.smokeAt > 450;
    if (smoke) this.smokeAt = ms;
    for (let i = 0; i < n; i++) {
      const t = this.list[i];
      const yaw = this.tracks.get(t.id)?.sample(simT) ?? t.yaw;
      _p.set(t.pos.x, t.pos.y, t.pos.z);
      this.base.setMatrixAt(i, _m.compose(_p, _q.identity(), _s.set(1, 1, 1)));
      _q.setFromAxisAngle(_y, yaw);
      _m.compose(_p, _q, _s);
      this.head.setMatrixAt(i, _m);
      this.lens.setMatrixAt(i, _m);
      const fired = this.shotAt.get(t.id) ?? -1;
      const dt = fired < 0 ? -1 : simT - fired;
      this.barrel.setMatrixAt(i, _m2.copy(_m).multiply(_t.makeTranslation(0, 0, recoilKick(dt))));
      const f = flashSize(dt);
      if (f > 0) {
        const k = 0.6 + 0.6 * f;
        _m2.copy(_m).multiply(_t.makeTranslation(0, MUZZLE_Y, -BARREL_TIP)).multiply(_t2.makeRotationAxis(_z, (fired * 37.1) % (Math.PI * 2))).multiply(_t3.makeScale(k, k, k));
        this.flash.setMatrixAt(i, _m2);
      } else this.flash.setMatrixAt(i, ZERO);
      // Lens: state colour × blink; friendly idle green, hostile idle red.
      const st = lensState(t, simT);
      const lv = lensLevel(st, ms) * LENS_BOOST;
      if (st === 'arming') _c.setRGB(1 * lv, 0.62 * lv, 0.1 * lv);
      else if (st === 'idle' && this.isFriend(t.owner)) _c.setRGB(0.25 * lv, 1 * lv, 0.45 * lv);
      else _c.setRGB(1 * lv, 0.12 * lv, 0.08 * lv);
      this.lens.setColorAt(i, _c);
      const hurt = t.hp < LOW_HP;
      const col = hurt ? SCORCHED : WHITE;
      this.base.setColorAt(i, col); this.head.setColorAt(i, col); this.barrel.setColorAt(i, col);
      if (hurt && smoke) {
        particles.dust.spawn(t.pos.x + rr(-0.1, 0.1), t.pos.y + 1.1, t.pos.z + rr(-0.1, 0.1), rr(-0.15, 0.15), rr(0.5, 0.9), rr(-0.15, 0.15),
          rr(1, 1.6), 0.12, 0.5, 0.2, 0.19, 0.18, 0.5, -0.15, 1.2);
        if (Math.random() < 0.35) particles.sparks.spawn(t.pos.x, t.pos.y + 1, t.pos.z, rr(-1.5, 1.5), rr(0.5, 2), rr(-1.5, 1.5), 0.2, 0.04, 0.01, 1, 0.75, 0.4, 1, 6, 1);
      }
    }
    for (const m of [this.base, this.head, this.barrel, this.lens, this.flash]) {
      for (let i = n; i < this.shown; i++) m.setMatrixAt(i, ZERO);
      m.count = n;
      m.visible = n > 0;
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    this.shown = n;
  }

  /** Health bars of the hit turrets in range, packed into the first instances; the mesh is hidden (no draw) when none show. */
  private frameBars(n: number, ms: number, cam: THREE.Camera): void {
    let k = 0;
    const A = this.barA.array as Float32Array;
    for (let i = 0; i < n; i++) {
      const t = this.list[i];
      if (!this.hurt.hurt(t.id)) continue;
      _p.set(t.pos.x, t.pos.y + BAR_Y, t.pos.z);
      const d = _p.distanceTo(cam.position);
      const alpha = barAlpha(d);
      if (alpha <= 0) continue;
      const w = Math.max(BAR_W, d * BAR_W_PER_M);
      this.bar.setMatrixAt(k, _m.compose(_p, cam.quaternion, _s.set(w, w * BAR_ASPECT, 1)));
      A[k * 4] = hpFrac(t.hp);
      A[k * 4 + 1] = alpha;
      A[k * 4 + 2] = barFlash(ms - this.hurt.hitMs(t.id));
      A[k * 4 + 3] = this.isFriend(t.owner) ? 1 : 0;
      k++;
    }
    _s.set(1, 1, 1);
    if (k === 0 && this.bars === 0) return;
    this.bar.count = k;
    this.bar.visible = k > 0;
    this.bar.instanceMatrix.needsUpdate = true;
    this.barA.needsUpdate = true;
    this.bars = k;
  }

  /** Placement ghost and its range ring (null hides both). */
  setGhost(pos: Vec3 | null, rotY = 0, ok = false): void {
    if (!pos) { this.ghost.visible = this.ring.visible = false; return; }
    this.ghost.visible = this.ring.visible = true;
    this.ghostOk = ok;
    this.ghost.position.set(pos.x, pos.y + 0.01, pos.z);
    this.ghost.rotation.set(0, rotY, 0);
    this.ring.position.set(pos.x, pos.y - 0.1, pos.z);
    const c = ok ? 0x3ddc84 : 0xff4d4d;
    this.ghostMat.color.setHex(c).multiplyScalar(2.2);
    this.ringMat.color.setHex(c).multiplyScalar(1.6);
  }

  /** Debug / e2e: turrets drawn, shots played, the ghost as shown. */
  info(): { drawn: number; shots: number; bars: number; ghost: { x: number; y: number; z: number; ok: boolean } | null; ring: number | null } {
    const g = this.ghost;
    return {
      drawn: this.base.visible ? this.base.count : 0, shots: this.shotsPlayed, bars: this.bar.visible ? this.bar.count : 0,
      ghost: g.visible ? { x: g.position.x, y: g.position.y, z: g.position.z, ok: this.ghostOk } : null,
      ring: this.ring.visible ? TURRET.range : null,
    };
  }

  dispose(): void {
    for (const m of [this.base, this.lens, this.flash, this.bar]) { m.geometry.dispose(); (m.material as THREE.Material).dispose(); }
    this.head.geometry.dispose(); this.barrel.geometry.dispose();
    this.ring.geometry.dispose();
    this.ghostMat.dispose(); this.ringMat.dispose();
    this.root.removeFromParent();
  }
}

const _t = new THREE.Matrix4(), _t2 = new THREE.Matrix4(), _t3 = new THREE.Matrix4();
const rr = (a: number, b: number) => a + (b - a) * Math.random();
