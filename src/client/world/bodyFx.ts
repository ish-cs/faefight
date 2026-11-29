import type { IslandLayout } from '../../sim/map';
import type { Snapshot, Vec3 } from '../../sim/types';
import { isLanding, surfaceAt, type Surface } from '../audio/events';
import type { Particles } from './particles';

/**
 * Bodies meeting the world, from snapshot diffs (client visuals only, every player near the camera):
 * - a landing after a real fall kicks a low ring of dust off the surface landed on (sand puffs most, concrete a
 *   faint grey breath, wood a few motes; metal / scaffold nothing visible);
 * - dropping into the sea throws a crown of spray and a short white bloom on the surface.
 * Spawned into the shared impact dust pool (no new draw call, no light); counts halve in the power saver.
 */

/** dust tint + how much a landing kicks up (0 = none) per surface */
const LAND: Record<Surface, { c: [number, number, number]; n: number }> = {
  sand: { c: [0.84, 0.75, 0.56], n: 8 }, wet: { c: [0.55, 0.5, 0.4], n: 3 }, grass: { c: [0.55, 0.52, 0.38], n: 4 },
  gravel: { c: [0.62, 0.6, 0.56], n: 5 }, concrete: { c: [0.74, 0.72, 0.68], n: 6 }, wood: { c: [0.62, 0.54, 0.42], n: 3 },
  hollow: { c: [0, 0, 0], n: 0 }, metal: { c: [0, 0, 0], n: 0 }, water: { c: [0, 0, 0], n: 0 },
};
const SPRAY: [number, number, number] = [0.86, 0.9, 0.93];
/** only bodies this close to the camera (m) */
const RANGE = 45;
/** falling at least this fast (m/s) through the water line = a splash */
const SPLASH_VY = 3;

export class BodyFx {
  private prev: Snapshot | null = null;
  private map: IslandLayout[] = [];
  /** A/B and debugging */
  enabled = true;
  /** debugging / e2e: puffs and splashes spawned so far */
  readonly count = { land: 0, splash: 0 };

  setMap(map: IslandLayout[]) { this.map = map; this.prev = null; }

  /** Call once per new snapshot (not under a replay). `saver` = power saver on. */
  push(s: Snapshot, dust: Particles['dust'], cam: { x: number; y: number; z: number }, saver: boolean) {
    const prev = this.prev;
    this.prev = s;
    if (!prev || !this.enabled) return;
    const k = saver ? 0.5 : 1;
    for (const p of s.players) {
      if (s.hidden?.includes(p.id)) continue;
      const dx = p.pos.x - cam.x, dz = p.pos.z - cam.z;
      if (dx * dx + dz * dz > RANGE * RANGE) continue;
      let was = null;
      for (const q of prev.players) if (q.id === p.id) { was = q; break; }
      if (!was || !was.alive) continue;
      const moved = Math.hypot(p.pos.x - was.pos.x, p.pos.z - was.pos.z);
      // into the sea (the water drowns: `p` may already be dead, so the drowning kill also counts below)
      const fell = was.pos.y > s.waterY + 0.15 && was.vel.y < -SPLASH_VY;
      let drowned = false;
      for (const e of s.events) if (e.type === 'kill' && e.data.victim === p.id && e.data.inWater) drowned = true;
      if (fell && ((p.pos.y <= s.waterY + 0.15 && moved < 6) || drowned)) {
        this.count.splash++;
        this.splash(dust, was.pos.x, s.waterY, was.pos.z, -was.vel.y, k);
      } else if (p.alive && isLanding(was.vel.y, p.vel.y, moved, p.pos.y > s.waterY + 0.2)) {
        const land = LAND[surfaceAt(p.pos, s.pieces, this.map)];
        if (!land.n) continue;
        this.count.land++;
        this.landPuff(dust, p.pos, -was.vel.y, land.c, Math.round(land.n * k));
      }
    }
  }

  private landPuff(dust: Particles['dust'], at: Vec3, fall: number, [r, g, b]: [number, number, number], n: number) {
    const hard = Math.min(1, (fall - 4.5) / 10);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.6, s = 0.9 + hard * 1.4 + Math.random() * 0.5;
      // low, outward, quickly slowed by drag; settles a touch (grav) like real grit
      dust.spawn(at.x + Math.cos(a) * 0.25, at.y + 0.06, at.z + Math.sin(a) * 0.25, Math.cos(a) * s, 0.25 + Math.random() * 0.35, Math.sin(a) * s,
        0.8 + Math.random() * 0.5, 0.16, 0.75 + hard * 0.45, r, g, b, 0.5 + hard * 0.15, 0.4, 3.2);
    }
  }

  private splash(dust: Particles['dust'], x: number, y: number, z: number, fall: number, k: number) {
    const hard = Math.min(1, (fall - SPLASH_VY) / 10);
    const n = Math.round((8 + hard * 6) * k);
    const [r, g, b] = SPRAY;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, s = 0.6 + Math.random() * 1.2;
      dust.spawn(x + Math.cos(a) * 0.35, y + 0.05, z + Math.sin(a) * 0.35, Math.cos(a) * s, 2.2 + hard * 2.5 + Math.random() * 1.5, Math.sin(a) * s,
        0.55 + Math.random() * 0.3, 0.05, 0.16, r, g, b, 0.8, 9, 0.5);
    }
    // white bloom on the surface where they went in
    dust.spawn(x, y + 0.04, z, 0, 0.15, 0, 0.8, 0.3, 1.1 + hard * 0.5, r, g, b, 0.45, 0, 2);
  }
}
