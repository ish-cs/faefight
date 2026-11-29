import type * as THREE from 'three/webgpu';
import type { MatchEvent, Vec3 } from '../sim/types';
import { LAND_MIN_FALL } from './audio/events';

/**
 * Body feel on the view camera (both camera modes, client visuals only; applied after the aim ray, like the
 * shake in viewmodel.ts). Position + roll only, so the screen centre (the aim) never moves:
 *
 * - landing dip: touching down after a fall sinks the eye a few cm and springs it back (knees absorbing it),
 *   deeper the harder the fall. Off with Settings → Camera bob; scaled by Screen shake.
 * - hit flinch: taking damage rolls the head a little away from where it came from and shoves it sideways a
 *   few cm, so you feel the side you were hit on before you read the arc. Scaled by Screen shake.
 *
 * Two critically damped springs, no allocation per frame.
 */

/** Landing dip depth (m) for a fall of `vy` m/s (negative = down): 3 cm at the threshold → 11 cm cap. */
export function landDip(vy: number): number {
  const over = -vy - LAND_MIN_FALL;
  return over < 0 ? 0 : Math.min(0.11, 0.03 + over * 0.012);
}

/** Flinch roll (rad, ≈0.3°..1.1°) for `amount` damage. */
export function flinchRoll(amount: number): number {
  return Math.min(0.02, 0.005 + amount * 0.00018);
}

/**
 * Side of the hit relative to the view (−1 left … 1 right, 0 = dead ahead/behind): from the attacker's
 * position and the camera yaw (three.js convention: yaw 0 looks down −z).
 */
export function hitSide(me: { x: number; z: number }, from: { x: number; z: number }, yaw: number): number {
  const dx = from.x - me.x, dz = from.z - me.z;
  const len = Math.hypot(dx, dz);
  if (len < 1e-3) return 0;
  return (dx * Math.cos(yaw) - dz * Math.sin(yaw)) / len;
}

/** Spring rates (1/s): a kick of v0 = peak × w × e peaks at `peak` after 1/w s (dip ~70 ms, flinch ~60 ms). */
const DIP_W = 14, ROLL_W = 16;

/** Critically damped spring toward 0: returns the new [x, v] packed into `s`. */
function spring(s: { x: number; v: number }, w: number, dt: number) {
  // semi-implicit Euler, sub-stepped so a long frame can't overshoot
  const n = Math.max(1, Math.ceil(dt / 0.008)), h = dt / n;
  for (let i = 0; i < n; i++) {
    s.v += (-w * w * s.x - 2 * w * s.v) * h;
    s.x += s.v * h;
  }
}

export class CamFeel {
  /** eye drop (m, positive = down) */
  private dip = { x: 0, v: 0 };
  /** roll (rad) */
  private roll = { x: 0, v: 0 };
  /** sideways shove (m, view right) */
  private shove = { x: 0, v: 0 };
  private fallVy = 0;
  private airT = 0;
  /** strongest hit taken since the last frame (0 = none), and where it came from (hasSrc false = unknown / self) */
  private pendingAmt = 0;
  private hasSrc = false;
  private srcX = 0; private srcZ = 0; private meX = 0; private meZ = 0;
  /** A/B and debugging: false = no effect. */
  enabled = true;

  /** Damage taken by `viewer` this snapshot: the strongest hit sets the flinch (attacker position from `posOf`). */
  onEvents(events: readonly MatchEvent[], viewer: number, myPos: Vec3 | null, posOf: (id: number) => Vec3 | null) {
    if (!myPos) return;
    for (const e of events) {
      if (e.type !== 'hit' || e.data.target !== viewer) continue;
      const amount = Number(e.data.amount) || 0;
      if (amount <= this.pendingAmt) continue;
      const by = e.data.by as number;
      const src = by !== viewer ? posOf(by) : null;
      this.pendingAmt = amount;
      this.hasSrc = !!src;
      if (src) { this.srcX = src.x; this.srcZ = src.z; }
      this.meX = myPos.x; this.meZ = myPos.z;
    }
  }

  /**
   * Per frame, after the shake. `vy` = the viewed player's vertical speed (m/s; NaN = not alive / no body),
   * `yaw` = camera yaw, `shake` = Settings → Screen shake (0..1), `bob` = Settings → Camera bob.
   */
  frame(dt: number, cam: THREE.PerspectiveCamera, vy: number, yaw: number, shake: number, bob: boolean) {
    if (!this.enabled || dt <= 0) return;
    dt = Math.min(dt, 0.1);
    // Landing: remember the fastest fall while airborne; touching down (|vy| small) sets the dip.
    if (Number.isNaN(vy)) { this.fallVy = 0; this.airT = 0; }
    else if (vy < -1) { this.fallVy = Math.min(this.fallVy, vy); this.airT += dt; }
    else if (Math.abs(vy) < 0.5) {
      if (this.fallVy < -LAND_MIN_FALL && this.airT > 0.12 && bob && shake > 0) this.dip.v += landDip(this.fallVy) * shake * DIP_W * Math.E;
      this.fallVy = 0; this.airT = 0;
    }
    if (this.pendingAmt > 0) {
      if (shake > 0) {
        const side = this.hasSrc ? hitSide({ x: this.meX, z: this.meZ }, { x: this.srcX, z: this.srcZ }, yaw) : 0;
        const r = flinchRoll(this.pendingAmt) * shake;
        // hit from the right → head rolls right-side-up away (positive roll = counter-clockwise) and shoves left
        this.roll.v += (side !== 0 ? side : (Math.random() < 0.5 ? -0.4 : 0.4)) * r * ROLL_W * Math.E;
        this.shove.v -= side * Math.min(0.05, 0.012 + this.pendingAmt * 0.0004) * shake * ROLL_W * Math.E;
      }
      this.pendingAmt = 0;
    }
    spring(this.dip, DIP_W, dt);
    spring(this.roll, ROLL_W, dt);
    spring(this.shove, ROLL_W, dt);
    if (Math.abs(this.dip.x) < 1e-5 && Math.abs(this.roll.x) < 1e-6 && Math.abs(this.shove.x) < 1e-5
      && Math.abs(this.dip.v) < 1e-4 && Math.abs(this.roll.v) < 1e-5 && Math.abs(this.shove.v) < 1e-4) return;
    // Position in view space (right = (cos yaw, 0, −sin yaw)), roll about the view axis.
    cam.position.x += Math.cos(yaw) * this.shove.x;
    cam.position.z -= Math.sin(yaw) * this.shove.x;
    cam.position.y -= this.dip.x;
    cam.rotation.z += this.roll.x;
    cam.updateMatrixWorld();
  }

  /** Respawn / match change / killcam: drop any motion in flight. */
  reset() {
    this.dip.x = this.dip.v = this.roll.x = this.roll.v = this.shove.x = this.shove.v = 0;
    this.fallVy = 0; this.airT = 0; this.pendingAmt = 0;
  }
}
