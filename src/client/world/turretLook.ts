import { TURRET } from '../../sim/constants';
import type { TurretNet, Vec3 } from '../../sim/types';

/** Sentry turret look (world/turrets.ts), the pure parts: barrel kick, flash, sensor lens, head yaw track, hit source. */

/** Barrel kick back (m) `dt` seconds after a shot: snaps back, eases forward. */
export function recoilKick(dt: number): number {
  if (!(dt >= 0) || dt >= KICK_SEC + RETURN_SEC) return 0;
  if (dt < KICK_SEC) return KICK * (dt / KICK_SEC);
  const k = (dt - KICK_SEC) / RETURN_SEC;
  return KICK * (1 - k * k * (3 - 2 * k));
}
const KICK = 0.08, KICK_SEC = 0.025, RETURN_SEC = 0.16;
export const RECOIL_SEC = KICK_SEC + RETURN_SEC;
/** Muzzle flash size (0..1) `dt` seconds after a shot. */
export function flashSize(dt: number): number {
  if (!(dt >= 0) || dt >= FLASH_SEC) return 0;
  return 1 - dt / FLASH_SEC;
}
const FLASH_SEC = 0.06;

export type LensState = 'arming' | 'locking' | 'firing' | 'idle';
/** What the sensor lens shows at sim time `t`. */
export function lensState(tu: Pick<TurretNet, 'tgt' | 'arm'>, t: number): LensState {
  if (tu.tgt >= 0) return t < tu.arm ? 'locking' : 'firing';
  return t < tu.arm ? 'arming' : 'idle';
}
/** Lens brightness (0..1) for a state at real time `ms` (blinks). */
export function lensLevel(s: LensState, ms: number): number {
  if (s === 'arming') return Math.floor(ms / 250) % 2 ? 1 : 0.15;
  if (s === 'locking') return Math.floor(ms / 80) % 2 ? 1 : 0.2;
  if (s === 'firing') return 1;
  return 0.35;
}

/** Where a turret hit came from (its muzzle), by the hit's `turret` id; null when that turret isn't in the list. */
export function turretSource(turrets: readonly Pick<TurretNet, 'id' | 'pos'>[] | undefined, id: unknown): Vec3 | null {
  if (typeof id !== 'number') return null;
  const t = turrets?.find((x) => x.id === id);
  return t ? { x: t.pos.x, y: t.pos.y + TURRET.muzzleY, z: t.pos.z } : null;
}

/** Shortest-way blend of two angles (radians). */
export function lerpAngle(a: number, b: number, k: number): number {
  let d = b - a;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return a + d * k;
}

/** Head yaw history of one turret (sim time, yaw), newest last, at most HIST samples. */
export class YawTrack {
  private t: number[] = [];
  private y: number[] = [];
  push(time: number, yaw: number): void {
    const n = this.t.length;
    if (n && time < this.t[n - 1] - 1e-6) { this.t.length = this.y.length = 0; } // time went back (replay seek)
    else if (n && Math.abs(time - this.t[n - 1]) < 1e-6) { this.y[n - 1] = yaw; return; }
    this.t.push(time); this.y.push(yaw);
    if (this.t.length > HIST) { this.t.shift(); this.y.shift(); }
  }
  /** Yaw at sim time `time`: blended between the samples around it, held at the ends. */
  sample(time: number): number {
    const t = this.t, y = this.y, n = t.length;
    if (!n) return 0;
    if (time >= t[n - 1]) return y[n - 1];
    if (time <= t[0]) return y[0];
    let i = n - 1;
    while (i > 0 && t[i - 1] > time) i--;
    const k = (time - t[i - 1]) / (t[i] - t[i - 1] || 1);
    return lerpAngle(y[i - 1], y[i], k);
  }
}
const HIST = 6;

/**
 * Health bar over a turret (world/turrets.ts): shown only once it has been damaged (hit, not just the slow decay; the
 * user's call: a full-health turret shows nothing), full alpha out to BAR_NEAR m, faded out by BAR_FAR m.
 */
export const BAR_NEAR = 30, BAR_FAR = 45;
/** Bar alpha at `d` m from the camera (smooth fade between BAR_NEAR and BAR_FAR). */
export function barAlpha(d: number): number {
  if (!(d < BAR_FAR)) return 0;
  if (d <= BAR_NEAR) return 1;
  const k = (d - BAR_NEAR) / (BAR_FAR - BAR_NEAR);
  return 1 - k * k * (3 - 2 * k);
}
/** Filled part of the bar (0..1) at `hp`. */
export const hpFrac = (hp: number): number => Math.min(1, Math.max(0, hp / TURRET.hp));
/** Hit flash (0..1) `ms` real milliseconds after the hit. */
export function barFlash(ms: number): number {
  if (!(ms >= 0) || ms >= BAR_FLASH_MS) return 0;
  return 1 - ms / BAR_FLASH_MS;
}
export const BAR_FLASH_MS = 220;

type Hurt = { hp: number; t: number; hurt: boolean; hitMs: number };
/**
 * Which turrets have been hit, from their snapshot hp: a drop beyond the decay since the last sample (plus 1 for the
 * snapshot's rounding up) is a hit. A first sighting counts as unhurt; time going back (replay seek) or hp going up
 * resets the turret.
 */
export class TurretHurt {
  private m = new Map<number, Hurt>();
  update(list: readonly Pick<TurretNet, 'id' | 'hp'>[], time: number, ms: number): void {
    for (const t of list) {
      const h = this.m.get(t.id);
      if (!h) { this.m.set(t.id, { hp: t.hp, t: time, hurt: false, hitMs: -Infinity }); continue; }
      if (time < h.t - 1e-6 || t.hp > h.hp) { h.hp = t.hp; h.t = time; h.hurt = false; h.hitMs = -Infinity; continue; }
      const decay = (TURRET.decayPerMin / 60) * (time - h.t);
      if (h.hp - t.hp > decay + 1 + 1e-6) { h.hurt = true; h.hitMs = ms; }
      h.hp = t.hp; h.t = time;
    }
    if (this.m.size > list.length) {
      const live = new Set(list.map((t) => t.id));
      for (const id of this.m.keys()) if (!live.has(id)) this.m.delete(id);
    }
  }
  /** Has it been hit (bar shown)? */
  hurt(id: number): boolean { return this.m.get(id)?.hurt ?? false; }
  /** Real time (ms) of its last hit, -Infinity if none. */
  hitMs(id: number): number { return this.m.get(id)?.hitMs ?? -Infinity; }
}
