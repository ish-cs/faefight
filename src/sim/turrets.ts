import { BUILD, DT, TICK_HZ, TURRET } from './constants';
import * as dm from './dmath';
import { applyPlayerDamage, hitPiece, pelletDir, type CombatCtx } from './combat';
import { boxesOverlap } from './building';
import type { IslandLayout } from './map';
import type { Physics } from './physics';
import { BLAST_R, friendly } from './traps';
import type { MatchEvent, PlayerState, TurretNet, TurretRequest, Vec3 } from './types';
import { add, dist, dist2D, forward, norm, right, scale, sub, v3, yawOf } from './vec';
import { smokeBlocks } from './utility';

/**
 * Sentry turrets: area denial a player buys at the home shop and sets on a floor of their own island (from the
 * hotbar, like a trap). Sim-authoritative and deterministic (dmath, hash-seeded spread, id order).
 *
 * - Looks for a target every TURRET.scanSec (staggered by id): a hostile, alive, non-invulnerable player within
 *   TURRET.range of the muzzle that a ray from the muzzle reaches first (walls and pieces block it; firing slits
 *   don't, as for bullets) and no thick smoke hides. Players on the owner's island come first, then the nearest;
 *   it keeps its target while that one stays valid (unless a nearer threat is on the island and it isn't).
 * - Locking on from idle takes TURRET.warmSec ('lock' event: the "turret spotted" cue); the head swings at
 *   TURRET.turnDegPerSec and fires TURRET.rps while within TURRET.aimDeg: TURRET.dmg, no headshots, kill credit to
 *   the owner ("X via turret"), dead owner or not. Never hurts its owner or their allies.
 * - TURRET.hp, decaying TURRET.decayPerMin; bullets and fists hurt it in full, blasts by distance. Breaks with the
 *   piece it stands on and when its owner is eliminated. Not solid (nothing collides with it), like traps.
 */
export type TurretState = TurretNet & {
  /** Owner's island (index), fixed at placement: the on-island target preference. */
  island: number;
  /** Piece it stands on (breaks with it), null on the world. */
  on: number | null;
  /** Exact hp (decays every tick); TurretNet.hp is it rounded up. */
  hpF: number;
  nextFireAt: number;
};

const ev = (t: number, data: Record<string, unknown>): MatchEvent => ({ t, type: 'turret', data });
const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const rv = (v: Vec3): Vec3 => v3(r2(v.x), r2(v.y), r2(v.z));
const DEG = Math.PI / 180;
const SCAN_TICKS = Math.max(1, Math.round(TURRET.scanSec * TICK_HZ));
/** Aim point on a player: the chest (no headshots). */
const CHEST_Y = 1.1;
/** Rays start this far out of the head along the shot, clear of its own hit box. */
const MUZZLE_OUT = 0.6;
/** Hit box: the head and base as one box (half extents). */
const BOX_HALF = v3(0.35, TURRET.height / 2, 0.35);
const RANGE2 = TURRET.range * TURRET.range;

export const turretMuzzle = (t: Pick<TurretNet, 'pos'>): Vec3 => v3(t.pos.x, t.pos.y + TURRET.muzzleY, t.pos.z);
export const turretCenter = (t: Pick<TurretNet, 'pos'>): Vec3 => v3(t.pos.x, t.pos.y + TURRET.height / 2, t.pos.z);
const chest = (p: Pick<PlayerState, 'pos'>): Vec3 => v3(p.pos.x, p.pos.y + CHEST_Y, p.pos.z);
const wrap = (a: number) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

/** Whether a player stands on (within the radius of) an island. */
export const onIsland = (isl: Pick<IslandLayout, 'center' | 'radius'> | undefined, at: Vec3): boolean =>
  !!isl && dist2D(at, isl.center) <= isl.radius;

export type TurretPlacement = { ok: true; pos: Vec3; rotY: number; on: number | null } | { ok: false; reason: string };

const PROBE = 0.4;
const FLAT = 0.15;
const CORNER = 0.3;
/** Keep the base this far inside the island's edge. */
const EDGE = 0.4;

/**
 * Where a turret would go for this request, or why it can't: in reach, on a flat enough floor (world or a piece)
 * of `island` (the placer's own), with room above it, clear of stations and TURRET.minGap from other turrets.
 */
export function validateTurret(
  physics: Physics, req: TurretRequest, playerPos: Vec3, island: Pick<IslandLayout, 'center' | 'radius'> | undefined,
  turrets: readonly Pick<TurretNet, 'pos'>[],
): TurretPlacement {
  if (dist2D(req.pos, playerPos) > BUILD.reach || Math.abs(req.pos.y - playerPos.y) > BUILD.reach) return { ok: false, reason: 'too far' };
  if (!island || dist2D(req.pos, island.center) > island.radius - EDGE) return { ok: false, reason: 'only on your own island' };
  const sup = physics.probeDown(req.pos.x, req.pos.y + PROBE, req.pos.z, 2 * PROBE);
  if (!sup) return { ok: false, reason: 'nothing to set it on' };
  const r = right(req.rotY), f = forward(req.rotY);
  for (const [sa, sb] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const x = req.pos.x + (r.x * sa + f.x * sb) * CORNER, z = req.pos.z + (r.z * sa + f.z * sb) * CORNER;
    const c = physics.probeDown(x, sup.y + PROBE, z, 2 * PROBE);
    if (!c || Math.abs(c.y - sup.y) > FLAT) return { ok: false, reason: 'not flat' };
  }
  const pos = rv(v3(req.pos.x, sup.y, req.pos.z));
  const rotY = r3(req.rotY);
  const above = physics.overlapsBox(v3(pos.x, pos.y + 0.1 + TURRET.height / 2, pos.z), v3(0.3, TURRET.height / 2 - 0.05, 0.3), rotY);
  if (above.some((h) => h.type !== 'player')) return { ok: false, reason: 'blocked' };
  const zone = physics.noBuildZones().find((z) => boxesOverlap(turretCenter({ pos }), BOX_HALF, rotY, z));
  if (zone) return { ok: false, reason: zone.reason };
  if (turrets.some((t) => dist(t.pos, pos) < TURRET.minGap)) return { ok: false, reason: 'too close to a turret' };
  return { ok: true, pos, rotY, on: sup.hit.type === 'piece' ? sup.hit.id : null };
}

/** Distance along a unit ray to an axis-aligned box (centre c, half extents h), or null. */
function rayAabb(o: Vec3, d: Vec3, c: Vec3, h: Vec3, maxDist: number): number | null {
  let t0 = 0, t1 = maxDist;
  for (const [p, v, e] of [[o.x - c.x, d.x, h.x], [o.y - c.y, d.y, h.y], [o.z - c.z, d.z, h.z]]) {
    if (Math.abs(v) < 1e-9) { if (Math.abs(p) > e) return null; continue; }
    let a = (-e - p) / v, b = (e - p) / v;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    if (t0 > t1) return null;
  }
  return t0;
}

export type TurretWorld = { islands: readonly Pick<IslandLayout, 'center' | 'radius'>[] };

export class Turrets {
  list: TurretState[] = [];
  /** Shots fired / scans run (tests, perf measures). */
  stats = { shots: 0, scans: 0, rays: 0 };

  countOf(owner: number): number {
    let n = 0;
    for (const t of this.list) if (t.owner === owner) n++;
    return n;
  }

  /** Place one from `p`'s inventory on `island` (theirs). Returns the events (none when refused). */
  place(physics: Physics, p: PlayerState, req: TurretRequest, island: Pick<IslandLayout, 'center' | 'radius'> | undefined, now: number, nextId: () => number): MatchEvent[] {
    if (!p.alive || (p.inv.turrets ?? 0) <= 0) return [];
    const r = validateTurret(physics, req, p.pos, island, this.list);
    if (!r.ok) return [];
    const t: TurretState = {
      id: nextId(), owner: p.id, pos: r.pos, yaw: r.rotY, hp: TURRET.hp, hpF: TURRET.hp, tgt: -1, fired: -1,
      arm: r3(now + TURRET.armSec), island: p.island, on: r.on, nextFireAt: 0,
    };
    this.list.push(t);
    if ((p.inv.turrets ?? 0) > 1) p.inv.turrets = (p.inv.turrets ?? 0) - 1; else delete p.inv.turrets;
    p.busyUntil = now + TURRET.placeSec;
    return [ev(now, { what: 'placed', id: t.id, pos: t.pos, yaw: t.yaw, by: p.id })];
  }

  /** Whether `pl` is a target `t` may shoot now (in range, hostile, and seen from the muzzle). */
  private sees(ctx: CombatCtx, t: TurretState, pl: PlayerState, now: number, muzzle: Vec3, ownerTeam: number | undefined): boolean {
    if (!pl.alive || now < pl.invulnUntil || friendly(t.owner, pl, ownerTeam)) return false;
    const c = chest(pl);
    const dx = c.x - muzzle.x, dy = c.y - muzzle.y, dz = c.z - muzzle.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > RANGE2) return false;
    const d = Math.sqrt(d2);
    if (d < 1e-6) return true;
    this.stats.rays++;
    const hit = ctx.physics.raycast(muzzle, v3(dx / d, dy / d, dz / d), d + 0.5, undefined, true);
    if (!hit || hit.hit.type !== 'player' || hit.hit.id !== pl.id) return false;
    return !(ctx.smokes?.length && smokeBlocks(ctx.smokes, muzzle, c, now));
  }

  /** Re-pick the target: keep the current one while valid, else on-island intruders first, then the nearest. */
  private scan(ctx: CombatCtx, t: TurretState, world: TurretWorld, now: number): number {
    this.stats.scans++;
    const muzzle = turretMuzzle(t);
    const ownerTeam = ctx.players.get(t.owner)?.team;
    const isl = world.islands[t.island];
    let best: PlayerState | null = null, bestOn = false, bestD = Infinity;
    let keep: PlayerState | null = null, keepOn = false;
    for (const pl of ctx.players.values()) {
      if (!this.sees(ctx, t, pl, now, muzzle, ownerTeam)) continue;
      const on = onIsland(isl, pl.pos);
      if (pl.id === t.tgt) { keep = pl; keepOn = on; }
      const d = dist(chest(pl), muzzle);
      if ((on && !bestOn) || (on === bestOn && d < bestD)) { best = pl; bestOn = on; bestD = d; }
    }
    if (keep && (keepOn || !bestOn)) return keep.id;
    return best ? best.id : -1;
  }

  /** Break turrets whose piece or owner is gone, decay, then aim and fire. */
  tick(ctx: CombatCtx, world: TurretWorld, now: number): MatchEvent[] {
    if (!this.list.length) return [];
    const out: MatchEvent[] = [];
    const tk = Math.round(now * TICK_HZ);
    for (const t of [...this.list]) {
      const owner = ctx.players.get(t.owner);
      if ((t.on !== null && !ctx.pieces.has(t.on)) || !owner || owner.eliminated) { out.push(...this.breakTurret(t, now, null)); continue; }
      t.hpF -= (TURRET.decayPerMin / 60) * DT;
      if (t.hpF <= 0) { out.push(...this.breakTurret(t, now, null)); continue; }
    }
    for (const t of this.list) {
      // Current target gone (dead, invulnerable again): look now; else every SCAN_TICKS, staggered by id.
      const cur = t.tgt >= 0 ? ctx.players.get(t.tgt) : undefined;
      const lost = t.tgt >= 0 && (!cur || !cur.alive || now < cur.invulnUntil);
      if (lost || (tk + t.id) % SCAN_TICKS === 0) {
        const next = this.scan(ctx, t, world, now);
        if (next !== t.tgt) {
          if (next >= 0 && (t.tgt < 0 || now - t.fired > 1)) {
            t.arm = r3(Math.max(t.arm, now + TURRET.warmSec));
            out.push(ev(now, { what: 'lock', id: t.id, pos: t.pos, owner: t.owner, target: next }));
          }
          t.tgt = next;
        }
      }
      if (t.tgt < 0) continue;
      const pl = ctx.players.get(t.tgt)!;
      const muzzle = turretMuzzle(t);
      const c = chest(pl);
      const want = yawOf(sub(c, muzzle));
      const diff = wrap(want - t.yaw);
      const step = TURRET.turnDegPerSec * DEG * DT;
      t.yaw = wrap(Math.abs(diff) <= step ? want : t.yaw + Math.sign(diff) * step);
      if (now < t.arm - 1e-9 || now < t.nextFireAt - 1e-9 || Math.abs(wrap(want - t.yaw)) > TURRET.aimDeg * DEG) continue;
      out.push(...this.fire(ctx, t, pl, muzzle, c, now, tk));
    }
    return out;
  }

  private fire(ctx: CombatCtx, t: TurretState, pl: PlayerState, muzzle: Vec3, aim: Vec3, now: number, tk: number): MatchEvent[] {
    t.nextFireAt = now + 1 / TURRET.rps;
    t.fired = r3(now);
    this.stats.shots++;
    const to3 = sub(aim, muzzle);
    const h = Math.hypot(to3.x, to3.z);
    const dir = pelletDir(yawOf(to3), dm.atan2(to3.y, h), TURRET.coneDeg, tk * 1024 + t.id, 0, 1, 0);
    const o = add(muzzle, scale(dir, MUZZLE_OUT));
    const max = TURRET.range - MUZZLE_OUT;
    const out: MatchEvent[] = [];
    const ownerTeam = ctx.players.get(t.owner)?.team;
    const hit = ctx.physics.raycast(o, dir, max, undefined, true);
    const hz = ctx.castHazard?.(o, dir, hit ? hit.dist : max);
    let to: Vec3;
    if (hz && ctx.hitHazard) {
      to = add(o, scale(dir, hz.dist));
      out.push(...ctx.hitHazard(hz.id, TURRET.dmg, 'bullet', t.owner, now, to));
    } else {
      to = hit ? hit.point : add(o, scale(dir, max));
      if (hit?.hit.type === 'player') {
        const victim = ctx.players.get(hit.hit.id);
        if (victim && !friendly(t.owner, victim, ownerTeam))
          out.push(...applyPlayerDamage(ctx, victim, TURRET.dmg, t.owner, now, { part: 'body', pos: rv(hit.point), weapon: 'turret', turret: t.id }));
      } else if (hit?.hit.type === 'piece') {
        const pc = ctx.pieces.get(hit.hit.id);
        // Stops at any wall; only a hostile's pieces take the damage.
        if (pc && !friendly(t.owner, { id: pc.owner, team: ctx.players.get(pc.owner)?.team }, ownerTeam))
          out.push(...hitPiece(ctx, hit.hit.id, TURRET.dmg, 'bullet', now, t.owner, hit.point));
      }
    }
    out.unshift(ev(now, { what: 'shot', id: t.id, owner: t.owner, target: pl.id, from: rv(muzzle), to: rv(to) }));
    return out;
  }

  /** First turret along a unit ray within maxDist. */
  ray(o: Vec3, d: Vec3, maxDist: number): { id: number; dist: number } | null {
    let best: { id: number; dist: number } | null = null;
    for (const t of this.list) {
      const k = rayAabb(o, d, turretCenter(t), BOX_HALF, best ? best.dist : maxDist);
      if (k !== null && (!best || k < best.dist)) best = { id: t.id, dist: k };
    }
    return best;
  }

  /** Damage one; it breaks at 0 hp. `by`: who did it (the 'broken' event's credit). */
  damage(id: number, amount: number, by: number | null, now: number): MatchEvent[] {
    const t = this.list.find((x) => x.id === id);
    if (!t) return [];
    t.hpF -= amount;
    if (t.hpF > 0) return [];
    return this.breakTurret(t, now, by);
  }

  /** This tick's blasts (grenade / rocket / charge / barrel) damage turrets in reach. */
  onExplosions(events: readonly MatchEvent[], now: number): MatchEvent[] {
    if (!this.list.length) return [];
    const out: MatchEvent[] = [];
    for (const e of events) {
      if (e.type !== 'explosion') continue;
      const R = (e.data.radius as number | undefined) ?? BLAST_R[e.data.kind as string];
      const pos = e.data.pos as Vec3 | undefined;
      if (!R || !pos) continue;
      for (const t of [...this.list]) {
        // Measured to the nearer of the base and the head, so a blast at its foot counts in full.
        const d = Math.max(0, Math.min(dist(t.pos, pos), dist(turretMuzzle(t), pos)) - BOX_HALF.x);
        if (d < R) out.push(...this.damage(t.id, TURRET.blastDmg * (1 - d / R), (e.data.by as number | null) ?? null, now));
      }
    }
    return out;
  }

  private breakTurret(t: TurretState, now: number, by: number | null): MatchEvent[] {
    const i = this.list.indexOf(t);
    if (i < 0) return [];
    this.list.splice(i, 1);
    return [ev(now, { what: 'broken', id: t.id, pos: t.pos, yaw: r3(t.yaw), owner: t.owner, by })];
  }

  /** Snapshot list (absent when there are none). */
  net(): TurretNet[] | undefined {
    if (!this.list.length) return undefined;
    return this.list.map((t) => ({ id: t.id, owner: t.owner, pos: t.pos, yaw: r3(t.yaw), hp: Math.max(0, Math.ceil(t.hpF)), tgt: t.tgt, fired: t.fired, arm: t.arm }));
  }
}

/** Client / bot aim helper: the floor point the crosshair ray lands on, as a turret request (null when nothing in reach). */
export function turretAim(physics: Physics, eye: Vec3, dir: Vec3, yaw: number, maxDist: number): TurretRequest | null {
  const hit = physics.raycastStatic(eye, norm(dir), maxDist);
  if (!hit) return null;
  const p = hit.point;
  const top = physics.probeDown(p.x, p.y + 0.05, p.z, 0.15);
  if (!top || Math.abs(top.y - p.y) > 0.06) return null;
  return { pos: v3(p.x, top.y, p.z), rotY: yaw };
}
