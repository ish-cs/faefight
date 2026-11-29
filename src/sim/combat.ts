import { isAlly } from './teams';
import * as dm from './dmath';
import {
  CHARGE, DT, FLASH, GRENADE, SMOKE, THROW, MAP, PIECES, PLAYER, ROCKET, SHOTGUN_ADS_SPREAD_DEG, SHOTGUN_SPREAD_DEG, TICK_HZ, WEAPONS,
} from './constants';
import { damagePiece } from './building';
import { stressFromDamage } from './movement';
import { bloomAfterShot, coneOffset, DEG, hash01, magCap, nextBurst, recoilKick, reloadTime, shellsLoadedBy, shotDamage, spreadDeg } from './gunplay';
import type { Physics, RayHit } from './physics';
import type { MatchEvent, PieceState, PlayerState, Projectile, SmokeCloud, UtilityKind, Vec3 } from './types';
import { popFlash, popSmoke, setUtil, utilCount } from './utility';
import { add, dist, forward, norm, right, rotateY, scale, sub, v3 } from './vec';

export type Explosive = { id: number; kind: 'grenade' | 'charge' | 'rocket' | UtilityKind; owner: number; pos: Vec3; vel: Vec3; explodeAt: number };

export type CombatCtx = {
  physics: Physics;
  players: Map<number, PlayerState>;
  pieces: Map<number, PieceState>;
  explosives: Explosive[];
  /** Smoke clouds hanging now (utility.ts); absent = smoke grenades just pop with nothing left behind (tests). */
  smokes?: SmokeCloud[];
  nextId(): number;
  /** `by`: the player whose damage broke it (kill credit for whoever stood on it), null/absent for none. */
  onPieceDestroyed(id: number, by?: number | null): void;
  /** `cause`: the HitInfo weapon of the killing hit ('storm', 'lightning', 'barrel', a gun...). */
  onKill(victim: number, killer: number | null, cause?: string): void;
  /** Whether a player stands on something (spread); defaults to "vertical speed is small". */
  grounded?(id: number): boolean;
  /** A blast pushed this player (velocity change, m/s). */
  /** `rocketJump`: your own rocket launched you (the landing after it doesn't hurt). */
  onKnockback?(id: number, dv: Vec3, rocketJump?: boolean): void;
  /** Hitscan ray for a shot (lag-compensated by the match); defaults to physics.raycast. */
  castShot?(origin: Vec3, dir: Vec3, maxDist: number, shooter: number): RayHit | null;
  /** Barrels / tanks / crates (hazards.ts): the first one a ray meets, and damaging one. Absent = none. */
  castHazard?(origin: Vec3, dir: Vec3, maxDist: number): { id: number; dist: number } | null;
  hitHazard?(id: number, amount: number, source: 'bullet' | 'fist', by: number, now: number, at: Vec3): MatchEvent[];
};

const ev = (t: number, type: MatchEvent['type'], data: Record<string, unknown>): MatchEvent => ({ t, type, data });

export const eyePos = (p: PlayerState): Vec3 => v3(p.pos.x, p.pos.y + PLAYER.eyeHeight, p.pos.z);

export const aimDir = (yaw: number, pitch: number): Vec3 => {
  const c = dm.cos(pitch);
  return v3(-dm.sin(yaw) * c, dm.sin(pitch), -dm.cos(yaw) * c);
};

/** Scope glint: full when a scoped sniper points within `fullDeg` of you, gone past `coneDeg`. */
export const GLINT = { fullDeg: 4, coneDeg: 15 };
type Aimer = Pick<PlayerState, 'pos' | 'yaw' | 'pitch' | 'ads' | 'equipped'>;
/**
 * How brightly `p`'s scope glints toward the point `at` (0..1): only a scoped sniper glints, brightest straight down
 * its line of sight. The client draws it (the sun catching the lens); bots read it as a sniper about to shoot.
 */
export function scopeGlint(p: Aimer, at: Vec3): number {
  if (!p.ads || p.equipped !== 'sniper') return 0;
  const d = sub(at, v3(p.pos.x, p.pos.y + PLAYER.eyeHeight, p.pos.z));
  const len = Math.hypot(d.x, d.y, d.z);
  if (len < 1e-6) return 0;
  const f = aimDir(p.yaw, p.pitch);
  const deg = dm.acos(Math.min(1, Math.max(-1, (f.x * d.x + f.y * d.y + f.z * d.z) / len))) / DEG;
  return deg <= GLINT.fullDeg ? 1 : deg >= GLINT.coneDeg ? 0 : (GLINT.coneDeg - deg) / (GLINT.coneDeg - GLINT.fullDeg);
}
/** A scope glint bright enough to notice, toward `who`'s chest. */
export const glintsAt = (p: Aimer, who: Pick<PlayerState, 'pos'>): boolean => scopeGlint(p, v3(who.pos.x, who.pos.y + 1.2, who.pos.z)) >= 0.5;

/**
 * Direction of pellet `i` of a shot: the whole shot is thrown off by a deterministic offset inside the
 * spread cone (seeded per player per tick, so host and replays agree); shotgun pellets 1.. sit on a
 * ring around it with a little seeded jitter.
 */
export function pelletDir(yaw: number, pitch: number, coneDeg: number, seed: number, i: number, n: number, ringDeg: number): Vec3 {
  const o = coneOffset(coneDeg, hash01(seed, 0, 11), hash01(seed, 0, 12));
  let y = yaw + o.yaw, pt = pitch + o.pitch;
  if (i > 0 && n > 1) {
    const a = (2 * Math.PI * (i - 1)) / (n - 1) + (hash01(seed, i, 13) - 0.5) * 0.5;
    const r = ringDeg * DEG * (0.75 + 0.5 * hash01(seed, i, 14));
    y += dm.cos(a) * r;
    pt += dm.sin(a) * r;
  }
  return aimDir(y, pt);
}

/** Extra hit-event detail: which body part, where it landed, what did it (client fx). */
export type HitInfo = { part?: 'head' | 'body'; pos?: Vec3; weapon?: string; /** Sentry turret that fired it (sim/turrets.ts): the client points the hit marker at it, not at its owner. */ turret?: number; /** Range falloff multiplier, present only when < 1. */ falloff?: number };

/**
 * Every damage path (bullets, fists, grenades, charges, rockets, falls, debug) ends here. The shield soaks
 * damage first and the overflow hits hp, unless `bypassShield` (falls). The hit event carries the total
 * `amount`, the part the shield took (`shieldAmount`), whether it broke the shield to 0, and `info`.
 */
/** Friendly fire is off (teams.ts): damage or a blast push from a teammate (not yourself) does nothing. */
export function friendlyFire(ctx: CombatCtx, attackerId: number | null, target: PlayerState): boolean {
  if (attackerId === null || attackerId === target.id) return false;
  const a = ctx.players.get(attackerId);
  return !!a && isAlly(a, target);
}

export function applyPlayerDamage(
  ctx: CombatCtx, target: PlayerState, amount: number, attackerId: number | null, now: number,
  opts: { bypassShield?: boolean } & HitInfo = {},
): MatchEvent[] {
  if (!target.alive || now < target.invulnUntil || friendlyFire(ctx, attackerId, target)) return [];
  const had = target.shield;
  const shieldAmount = opts.bypassShield ? 0 : Math.min(had, amount);
  target.shield = had - shieldAmount;
  target.hp -= amount - shieldAmount;
  target.lastDamagedAt = now;
  if (attackerId !== null && attackerId !== target.id) target.hurtBy = { by: attackerId, at: now };
  // Getting hurt is stressful: less stamina now and slower recovery for a while (movement.ts).
  if (target.mv) { stressFromDamage(target.mv, amount); target.stamina = target.mv.stamina; }
  const broke = had > 0 && target.shield <= 0;
  const { bypassShield: _bypass, ...info } = opts;
  const out = [ev(now, 'hit', { target: target.id, by: attackerId, amount, shieldAmount, broke, ...info })];
  if (target.hp <= 0) {
    target.hp = 0;
    target.shield = 0;
    ctx.onKill(target.id, attackerId, opts.weapon);
  }
  return out;
}

export function hitPiece(
  ctx: CombatCtx, id: number, amount: number, source: 'bullet' | 'fist' | 'explosive', now: number, by: number | null, at: Vec3,
): MatchEvent[] {
  const piece = ctx.pieces.get(id);
  if (!piece) return [];
  const before = piece.hp;
  const destroyed = damagePiece(piece, amount, source);
  const out = [ev(now, 'pieceHit', {
    piece: id, kind: piece.kind, by, source, amount: before - Math.max(0, piece.hp), hp: Math.max(0, piece.hp), maxHp: PIECES[piece.kind].hp, pos: at,
  })];
  if (!destroyed) return out;
  ctx.onPieceDestroyed(id, by);
  out.push(ev(now, 'destroyed', { piece: id, kind: piece.kind, pos: pieceCenter(piece), rotY: piece.rotY }));
  return out;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const rv = (v: Vec3): Vec3 => v3(r2(v.x), r2(v.y), r2(v.z));
const r5 = (n: number) => Math.round(n * 1e5) / 1e5;

const isGrounded = (ctx: CombatCtx, p: PlayerState) => (ctx.grounded ? ctx.grounded(p.id) : Math.abs(p.vel.y) < 0.5);

/** Current spread cone (deg) for a player's next shot. */
export function playerSpread(ctx: CombatCtx, p: PlayerState, now: number): number {
  return spreadDeg(p.equipped, p, now, { speed: Math.hypot(p.vel.x, p.vel.z), grounded: isGrounded(ctx, p) });
}

export function tryFire(ctx: CombatCtx, p: PlayerState, now: number): MatchEvent[] {
  // A shotgun reload stops between shells when you pull the trigger with something loaded.
  if (p.reloadUntil > 0 && p.equipped === 'shotgun' && (p.inv.weapons.shotgun?.mag ?? 0) > 0) { p.reloadUntil = 0; p.reloadSec = 0; }
  if (!p.alive || now < p.nextFireAt || p.reloadUntil > 0) return [];
  const kind = p.equipped;
  const spec = WEAPONS[kind];
  const ammo = kind === 'fists' ? null : p.inv.weapons[kind];
  if (kind !== 'fists' && !ammo) return [];
  if (ammo && ammo.mag <= 0) {
    // Dry fire: the hammer clicks on an empty chamber (then reload if there's anything to load).
    p.nextFireAt = now + 0.3;
    tryReload(p, now);
    return [ev(now, 'dry', { by: p.id, weapon: kind })];
  }
  if (ammo) ammo.mag -= 1;
  p.nextFireAt = now + 1 / spec.rps;

  const seed = Math.round(now * TICK_HZ) * 64 + p.id;
  const cone = playerSpread(ctx, p, now);
  const burst = nextBurst(kind, p, now);
  const kick = recoilKick(kind, burst, seed);
  p.bloom = bloomAfterShot(kind, p, now);
  p.lastShotAt = now;
  p.burst = burst + 1;

  const out: MatchEvent[] = [];
  const eye = eyePos(p);
  const shot: Record<string, unknown> = { by: p.id, weapon: kind, from: eye, to: eye, kick: { pitch: r5(kick.pitch), yaw: r5(kick.yaw) } };
  if (kind === 'rocket') {
    out.push(ev(now, 'shot', shot));
    out.push(...launchRocket(ctx, p, pelletDir(p.yaw, p.pitch, cone, seed, 0, 1, 0), now));
  } else {
    const ring = p.ads ? SHOTGUN_ADS_SPREAD_DEG : SHOTGUN_SPREAD_DEG;
    const tos: Vec3[] = [];
    const hits: MatchEvent[] = [];
    for (let i = 0; i < spec.pellets; i++) {
      const dir = pelletDir(p.yaw, p.pitch, cone, seed, i, spec.pellets, ring);
      // Bullets pass bunker firing slits.
      const hit = ctx.castShot ? ctx.castShot(eye, dir, spec.range, p.id) : ctx.physics.raycast(eye, dir, spec.range, p.id, true);
      // A barrel, tank or crate in front of whatever the ray hit stops the bullet.
      const hz = ctx.castHazard?.(eye, dir, hit ? hit.dist : spec.range);
      if (hz && ctx.hitHazard) {
        const at = add(eye, scale(dir, hz.dist));
        if (i === 0) shot.to = at; else tos.push(rv(at));
        hits.push(...ctx.hitHazard(hz.id, shotDamage(kind, hz.dist, false).amount, kind === 'fists' ? 'fist' : 'bullet', p.id, now, at));
        continue;
      }
      const to = hit ? hit.point : add(eye, scale(dir, spec.range));
      if (i === 0) shot.to = to; else tos.push(rv(to));
      if (!hit) continue;
      // Range falloff (and the headshot multiplier on top) via the function the client predicts with.
      const { amount, mult } = shotDamage(kind, hit.dist, hit.hit.type === 'player' && hit.part === 'head');
      if (hit.hit.type === 'player') {
        const target = ctx.players.get(hit.hit.id);
        const range = mult < 1 ? { falloff: r2(mult) } : {};
        if (target) hits.push(...applyPlayerDamage(ctx, target, amount, p.id, now, { part: hit.part, pos: rv(hit.point), weapon: kind, ...range }));
      } else if (hit.hit.type === 'piece') {
        hits.push(...hitPiece(ctx, hit.hit.id, amount, kind === 'fists' ? 'fist' : 'bullet', now, p.id, hit.point));
      }
    }
    if (tos.length) shot.tos = tos;
    out.push(ev(now, 'shot', shot), ...hits);
  }
  // Recoil throws the shooter's aim. Bots keep it and must pull back; a human's client applies the same
  // kick to its own look angles and the next input overwrites this, so it never counts twice.
  p.pitch += kick.pitch;
  p.yaw += kick.yaw;
  if (ammo && ammo.mag === 0) tryReload(p, now);
  return out;
}

export function tryReload(p: PlayerState, now: number): void {
  const kind = p.equipped;
  if (kind === 'fists' || p.reloadUntil > 0) return;
  const ammo = p.inv.weapons[kind];
  if (!ammo || ammo.spare <= 0 || ammo.mag >= magCap(kind, ammo.mag)) return;
  p.reloadSec = reloadTime(kind, ammo.mag, ammo.spare);
  p.reloadUntil = now + p.reloadSec;
  p.reloadMag = ammo.mag;
  p.ads = false;
}

/** Finishes a pending reload once its time has passed. Switching weapons cancels (handled by caller). */
export function tickReload(p: PlayerState, now: number): void {
  if (p.reloadUntil <= 0) return;
  if (p.equipped === 'shotgun') { tickShells(p, now); return; }
  if (now < p.reloadUntil) return;
  p.reloadUntil = 0;
  p.reloadSec = 0;
  const kind = p.equipped;
  const ammo = kind === 'fists' ? undefined : p.inv.weapons[kind];
  if (!ammo) return;
  const take = Math.min(magCap(kind, ammo.mag) - ammo.mag, ammo.spare);
  ammo.mag += take;
  ammo.spare -= take;
}

/** Shotgun: each shell goes in on its beat; the reload ends after the last one (and the pump if it was empty). */
function tickShells(p: PlayerState, now: number) {
  const ammo = p.inv.weapons.shotgun;
  if (!ammo) { p.reloadUntil = 0; p.reloadSec = 0; return; }
  const start = p.reloadUntil - p.reloadSec;
  const loaded = ammo.mag - p.reloadMag;
  // Spare at the start = spare now + what's gone in since.
  const due = shellsLoadedBy(p.reloadMag, ammo.spare + loaded, now - start);
  const add = Math.min(due - loaded, ammo.spare, WEAPONS.shotgun.mag - ammo.mag);
  if (add > 0) { ammo.mag += add; ammo.spare -= add; }
  if (now >= p.reloadUntil) { p.reloadUntil = 0; p.reloadSec = 0; }
}

/** Spawns a rocket just ahead of the shooter's eye (or bursts it at once against a wall in the way). */
function launchRocket(ctx: CombatCtx, p: PlayerState, dir: Vec3, now: number): MatchEvent[] {
  const eye = eyePos(p);
  const ahead = 0.6;
  const block = ctx.physics.raycast(eye, dir, ahead, p.id);
  const e: Explosive = {
    id: ctx.nextId(), kind: 'rocket', owner: p.id, pos: add(eye, scale(dir, block ? Math.max(0, block.dist - 0.05) : ahead)),
    vel: scale(dir, ROCKET.speed), explodeAt: block ? now : now + ROCKET.fuseSec,
  };
  if (block) return explode(ctx, e, now);
  ctx.explosives.push(e);
  return [];
}

/** Launch speed (m/s) for a throw charged to `power` (0 = tap .. 1 = full, clamped); no charge = the kind's legacy speed. */
export function throwSpeed(kind: 'grenade' | UtilityKind, power: number | undefined): number {
  if (power === undefined || !Number.isFinite(power)) return kind === 'grenade' ? GRENADE.throwSpeed : kind === 'smoke' ? SMOKE.throwSpeed : FLASH.throwSpeed;
  const k = Math.max(0, Math.min(1, power));
  return THROW.minSpeed + (THROW.maxSpeed - THROW.minSpeed) * k;
}

/** Where a throw leaves the hand and how fast: from beside the eye, `speed` along the aim plus THROW.up. Writes into pos/vel. */
function launch(p: Thrower, speed: number, pos: Vec3, vel: Vec3): void {
  const dir = aimDir(p.yaw, p.pitch);
  const eye = v3(p.pos.x, p.pos.y + PLAYER.eyeHeight, p.pos.z); // eyePos, for anything with a pos
  const start = add(eye, add(scale(right(p.yaw), 0.3), scale(forward(p.yaw), 0.3)));
  pos.x = start.x; pos.y = start.y; pos.z = start.z;
  vel.x = dir.x * speed; vel.y = dir.y * speed + THROW.up; vel.z = dir.z * speed;
}

export function throwGrenade(ctx: CombatCtx, p: PlayerState, now: number, power?: number): void {
  if (!p.alive || p.inv.grenades <= 0) return;
  p.inv.grenades -= 1;
  const pos = v3(), vel = v3();
  launch(p, throwSpeed('grenade', power), pos, vel);
  ctx.explosives.push({ id: ctx.nextId(), kind: 'grenade', owner: p.id, pos, vel, explodeAt: now + THROW.fuseSec });
}

/** Throw a smoke grenade / flashbang: same charged throw and impact rule as a grenade. */
export function throwUtility(ctx: CombatCtx, p: PlayerState, kind: UtilityKind, now: number, power?: number): void {
  const n = utilCount(p.inv, kind);
  if (!p.alive || n <= 0) return;
  setUtil(p.inv, kind, n - 1);
  const pos = v3(), vel = v3();
  launch(p, throwSpeed(kind, power), pos, vel);
  ctx.explosives.push({ id: ctx.nextId(), kind, owner: p.id, pos, vel, explodeAt: now + THROW.fuseSec });
}

/** Who throws: where they stand and look (a PlayerState, or the client's own predicted view). */
export type Thrower = Pick<PlayerState, 'id' | 'pos' | 'yaw' | 'pitch'>;
/** What a thrown body needs from the world (the sim's Physics, or the client's predictor world). */
export type ThrowWorld = Pick<Physics, 'raycast' | 'surfaceBelow'>;
const _tdir = v3();

/**
 * One tick of a thrown grenade / smoke / flash: gravity, then the first surface in its path (anything solid but the
 * thrower, or the sea). Mutates pos/vel in place (no allocations of its own); true on contact, where it stops.
 * The client's throw preview runs this same function, so the drawn arc is the sim's path.
 */
export function stepThrown(world: ThrowWorld, pos: Vec3, vel: Vec3, owner: number): boolean {
  vel.y -= PLAYER.gravity * DT;
  const sx = vel.x * DT, sy = vel.y * DT, sz = vel.z * DT;
  const stepLen = Math.hypot(sx, sy, sz);
  if (stepLen > 0) {
    const inv = 1 / stepLen;
    _tdir.x = sx * inv; _tdir.y = sy * inv; _tdir.z = sz * inv;
    const wall = world.raycast(pos, _tdir, stepLen, owner);
    if (wall) {
      const k = Math.max(0, wall.dist - 0.1) * inv;
      pos.x += sx * k; pos.y += sy * k; pos.z += sz * k;
      vel.x = 0; vel.y = 0; vel.z = 0;
      return true;
    }
  }
  const nx = pos.x + sx, ny = pos.y + sy, nz = pos.z + sz;
  const floor = world.surfaceBelow(nx, pos.y + 0.05, nz, pos.y - ny + 0.1);
  if (floor !== null && ny <= floor) {
    pos.x = nx; pos.y = floor + 0.05; pos.z = nz;
    vel.x = 0; vel.y = 0; vel.z = 0;
    return true;
  }
  if (ny <= MAP.waterY) {
    // Into the sea: goes off at the surface, where it went in.
    const k = sy < 0 ? Math.min(1, Math.max(0, (pos.y - MAP.waterY) / -sy)) : 1;
    pos.x += sx * k; pos.y = MAP.waterY; pos.z += sz * k;
    vel.x = 0; vel.y = 0; vel.z = 0;
    return true;
  }
  pos.x = nx; pos.y = ny; pos.z = nz;
  return false;
}

/**
 * The path a throw from `p` charged to `power` would take (same launch + stepThrown as the sim, up to THROW.fuseSec).
 * Writes the points (x,y,z per tick, starting at the hand) into `out` (stops when it is full); `end` is where it goes
 * off and `hit` whether that is a contact (else the fuse runs out mid-air). Reuses one result object: copy what you keep.
 */
export function predictThrow(world: ThrowWorld, p: Thrower, kind: 'grenade' | UtilityKind, power: number | undefined, out: Float32Array):
  { count: number; end: Vec3; hit: boolean } {
  const r = _pred;
  launch(p, throwSpeed(kind, power), r.end, _pvel);
  const maxPts = Math.floor(out.length / 3);
  let n = 0;
  const put = () => { if (n < maxPts) { out[n * 3] = r.end.x; out[n * 3 + 1] = r.end.y; out[n * 3 + 2] = r.end.z; n++; } };
  put();
  r.hit = false;
  const ticks = Math.round(THROW.fuseSec * TICK_HZ);
  for (let i = 0; i < ticks; i++) {
    const hit = stepThrown(world, r.end, _pvel, p.id);
    put();
    if (hit) { r.hit = true; break; }
  }
  r.count = n;
  return r;
}
const _pred = { count: 0, end: v3(), hit: false };
const _pvel = v3();

export function placeCharge(ctx: CombatCtx, p: PlayerState, now: number): void {
  if (!p.alive || p.inv.charges <= 0) return;
  const eye = eyePos(p);
  const dir = norm(aimDir(p.yaw, 0));
  const hit = ctx.physics.raycast(eye, dir, 2.5, p.id);
  const pos = hit ? add(eye, scale(dir, hit.dist - 0.05)) : add(p.pos, add(scale(dir, 0.8), v3(0, 0.1, 0)));
  p.inv.charges -= 1;
  ctx.explosives.push({ id: ctx.nextId(), kind: 'charge', owner: p.id, pos, vel: v3(), explodeAt: now + CHARGE.fuseSec });
}

const pieceCenter = (pc: PieceState) => v3(pc.pos.x, pc.pos.y + PIECES[pc.kind].h / 2, pc.pos.z);
const bodyCenter = (pl: PlayerState) => v3(pl.pos.x, pl.pos.y + PLAYER.height / 2, pl.pos.z);

/** Closest point of a player's body (capsule) to `at`, and the distance to it. */
export function nearestOnBody(pl: PlayerState, at: Vec3): { point: Vec3; d: number } {
  const r = PLAYER.radius;
  const y = Math.min(pl.pos.y + PLAYER.height - r, Math.max(pl.pos.y + r, at.y));
  const axis = v3(pl.pos.x, y, pl.pos.z);
  const toward = sub(at, axis);
  const l = Math.hypot(toward.x, toward.y, toward.z);
  if (l <= r) return { point: at, d: 0 };
  return { point: add(axis, scale(toward, r / l)), d: l - r };
}

/** Closest point of a piece's box to `at` (ramps use their bounding box). */
export function nearestOnPiece(pc: PieceState, at: Vec3): { point: Vec3; d: number } {
  const s = PIECES[pc.kind];
  const c = pieceCenter(pc);
  const local = rotateY(sub(at, c), -pc.rotY);
  const cl = v3(Math.max(-s.w / 2, Math.min(s.w / 2, local.x)), Math.max(-s.h / 2, Math.min(s.h / 2, local.y)), Math.max(-s.d / 2, Math.min(s.d / 2, local.z)));
  const point = add(c, rotateY(cl, pc.rotY));
  return { point, d: dist(point, at) };
}

function rocketBlast(ctx: CombatCtx, e: Explosive, now: number, out: MatchEvent[]) {
  const R = ROCKET.radius, full = ROCKET.fullRadius;
  const k = (d: number) => (d <= full ? 1 : Math.max(0, 1 - (d - full) / (R - full)));
  for (const pl of ctx.players.values()) {
    if (!pl.alive) continue;
    const { point, d } = nearestOnBody(pl, e.pos);
    if (d >= R) continue;
    // Something solid between the blast and the body takes most of it (a quarter gets through).
    let shield = 1;
    if (d > 0.3) {
      const block = ctx.physics.raycast(e.pos, norm(sub(point, e.pos)), d - 0.05);
      if (block && !(block.hit.type === 'player' && block.hit.id === pl.id)) shield = 0.25;
    }
    const f = k(d) * shield;
    const self = pl.id === e.owner;
    const dmg = self ? Math.min(ROCKET.selfDmgMax, ROCKET.playerDmg * f * ROCKET.selfMult) : ROCKET.playerDmg * f;
    out.push(...applyPlayerDamage(ctx, pl, dmg, e.owner, now, { pos: rv(point), weapon: 'rocket' }));
    if (pl.alive && ctx.onKnockback && !friendlyFire(ctx, e.owner, pl)) {
      const away = norm(sub(bodyCenter(pl), e.pos));
      // Your own blast is a rocket jump: a strong launch up and away from it (constants.ts ROCKET).
      if (self) ctx.onKnockback(pl.id, v3(away.x * ROCKET.selfKnock * f, ROCKET.selfKnockUp * f, away.z * ROCKET.selfKnock * f), true);
      else ctx.onKnockback(pl.id, v3(away.x * ROCKET.knock * f, away.y * ROCKET.knock * f * 0.5 + ROCKET.knockUp * f, away.z * ROCKET.knock * f));
    }
  }
  for (const pc of [...ctx.pieces.values()]) {
    const { point, d } = nearestOnPiece(pc, e.pos);
    if (d < R) out.push(...hitPiece(ctx, pc.id, ROCKET.pieceDmg * k(d), 'explosive', now, e.owner, point));
  }
}

function explode(ctx: CombatCtx, e: Explosive, now: number): MatchEvent[] {
  // Smoke / flash: no blast (and no 'explosion' event, so nothing reacts to them as one).
  if (e.kind === 'smoke') return ctx.smokes ? [popSmoke(ctx.smokes, e.id, e.owner, e.pos, now)] : [];
  if (e.kind === 'flash') return [popFlash(ctx.physics, ctx.players.values(), e.owner, e.pos, now)];
  const out: MatchEvent[] = [ev(now, 'explosion', { kind: e.kind, pos: e.pos, by: e.owner })];
  if (e.kind === 'rocket') {
    rocketBlast(ctx, e, now, out);
  } else if (e.kind === 'grenade') {
    for (const pl of ctx.players.values()) {
      const d = dist(bodyCenter(pl), e.pos);
      if (d < GRENADE.radius) out.push(...applyPlayerDamage(ctx, pl, GRENADE.dmg * (1 - d / GRENADE.radius), e.owner, now, { weapon: 'grenade' }));
    }
    for (const pc of [...ctx.pieces.values()]) {
      const d = dist(pieceCenter(pc), e.pos);
      if (d < GRENADE.radius) out.push(...hitPiece(ctx, pc.id, GRENADE.dmg * (1 - d / GRENADE.radius), 'explosive', now, e.owner, pieceCenter(pc)));
    }
  } else {
    for (const pl of ctx.players.values())
      if (dist(bodyCenter(pl), e.pos) < CHARGE.playerRadius) out.push(...applyPlayerDamage(ctx, pl, CHARGE.playerDmg, e.owner, now, { weapon: 'charge' }));
    for (const pc of [...ctx.pieces.values()])
      if (dist(pieceCenter(pc), e.pos) < CHARGE.radius) out.push(...hitPiece(ctx, pc.id, CHARGE.pieceDmg, 'explosive', now, e.owner, pieceCenter(pc)));
  }
  return out;
}

/** Live explosives as the snapshot shows them. */
export function projectiles(explosives: Explosive[]): Projectile[] {
  return explosives.map((e) => ({ id: e.id, kind: e.kind, pos: { ...e.pos }, vel: { ...e.vel } }));
}

/** Rocket flight for one tick: slight drop; bursts on the first thing in its path (players too, not the shooter). */
function flyRocket(ctx: CombatCtx, e: Explosive, now: number) {
  e.vel.y -= ROCKET.gravity * DT;
  const step = scale(e.vel, DT);
  const stepLen = Math.hypot(step.x, step.y, step.z);
  const dir = scale(step, 1 / stepLen);
  const hit = ctx.physics.raycast(e.pos, dir, stepLen, e.owner);
  // Rockets burst on a barrel / crate in their path too.
  const hz = ctx.castHazard?.(e.pos, dir, hit ? hit.dist : stepLen);
  const stop = hz ? hz.dist : hit?.dist;
  if (stop !== undefined) {
    e.pos = add(e.pos, scale(dir, Math.max(0, stop - 0.05)));
    e.explodeAt = now;
    return;
  }
  e.pos = add(e.pos, step);
}

/** Moves thrown grenades (gravity; they go off on first contact) and rockets, and detonates anything due. */
export function tickExplosives(ctx: CombatCtx, now: number): MatchEvent[] {
  const out: MatchEvent[] = [];
  for (const e of ctx.explosives) {
    if (e.kind === 'rocket') { flyRocket(ctx, e, now); continue; }
    if ((e.kind !== 'grenade' && e.kind !== 'smoke' && e.kind !== 'flash') || (e.vel.x === 0 && e.vel.y === 0 && e.vel.z === 0)) continue;
    // Impact rule: frag, smoke and flash all go off on first contact (THROW).
    if (stepThrown(ctx.physics, e.pos, e.vel, e.owner)) e.explodeAt = now;
  }
  const due = ctx.explosives.filter((e) => now >= e.explodeAt);
  ctx.explosives.splice(0, ctx.explosives.length, ...ctx.explosives.filter((e) => now < e.explodeAt));
  for (const e of due) out.push(...explode(ctx, e, now));
  return out;
}
