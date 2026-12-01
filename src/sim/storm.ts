import * as dm from './dmath';
import { applyPlayerDamage, type CombatCtx } from './combat';
import { MAP, STORM } from './constants';
import type { IslandLayout } from './map';
import type { MatchEvent, StormSnap, StormStrike } from './types';

/**
 * Sudden-death storm (tuning and rules in constants.STORM). Everything here is a pure function of the
 * match seed and sim state: strike placement draws from the storm's own seeded stream, whose state lives in
 * StormState so a copied match (replay seeking) continues identically.
 */
export type StormState = {
  startAt: number;
  cx: number;
  cz: number;
  /** Radius at startAt (beyond the map edge), and the final circle it holds after shrinkSec. */
  r0: number;
  rf: number;
  /** mulberry32 state of the strike stream. */
  rng: number;
  nextDamageAt: number;
  /** When the next strike lands (it is announced telegraphSec before). */
  nextStrikeAt: number;
  /** Announced strikes that haven't landed yet. */
  strikes: StormStrike[];
  /**
   * Many-cluster maps: phase 1 (the first zoneSec) is a circle round each cluster's centre, closing from zr0 to zr1;
   * then the one ring (cx, cz, r0 → rf) takes over, from round every zone down onto the middle centre.
   */
  zones?: { x: number; z: number }[];
  zr0?: number;
  zr1?: number;
  zoneSec?: number;
  /** Many-cluster maps: when sudden death came (the storm started earlier, with respawns on). Ring damage ramps again
   *  from dps0 here, as an ordinary sudden death's does, instead of hitting the finale already at dpsMax. */
  sdAt?: number;
};

/** One circle of safe ground. */
export type StormCircle = { x: number; z: number; r: number };

/** Where the ring closes in: the centre island (`r` = its land radius; 0 = open water, e.g. bare test maps). */
export type StormCenter = {
  x: number; z: number; r: number; zones?: { x: number; z: number }[]; zoneR?: number;
  /** Many-cluster maps: the farthest island centre from its cluster's centre (the cluster circle ends just past it). */
  zoneIn?: number;
};

export function stormCenterOf(center: { center: { x: number; z: number }; radius: number } | null): StormCenter {
  return center ? { x: center.center.x, z: center.center.z, r: center.radius } : { x: 0, z: 0, r: 0 };
}

export function stormStartRadius(map: IslandLayout[], c: StormCenter): number {
  return Math.max(c.r, ...map.map((i) => Math.hypot(i.center.x - c.x, i.center.z - c.z) + i.radius)) + STORM.startPad;
}

/** The final circle: small, but always holding all of the centre island's land with a margin. */
export function stormFinalRadius(c: StormCenter): number {
  // A big centre (more than 8 players) is far wider than any final circle: hold its middle (the stations) like an
  // 8-player centre's land. ≤8 players: centre radius ≤ 14, unchanged.
  return Math.max(STORM.finalRadius, Math.min(c.r, STORM.bigFinalLand) + STORM.finalPad);
}

/**
 * How long the ring takes to close: STORM.shrinkSec, or longer on a big map so the wall never moves faster than
 * STORM.maxSpeed (≤8-player maps close at under 1 m/s, so they keep shrinkSec exactly).
 */
export function stormShrinkSec(st: Pick<StormState, 'r0' | 'rf' | 'zones'>): number {
  return Math.max(STORM.shrinkSec, (st.r0 - st.rf) / (st.zones ? STORM.clusterSpeed : STORM.maxSpeed));
}

/** Linear close from r0 to the final circle over shrinkSec (after the cluster phase, if any), then hold. */
export function stormRadius(st: Pick<StormState, 'r0' | 'rf' | 'startAt' | 'zones' | 'zoneSec'>, now: number): number {
  const k = Math.min(1, Math.max(0, (now - st.startAt - (st.zoneSec ?? 0)) / stormShrinkSec(st)));
  return st.r0 + (st.rf - st.r0) * k;
}

/** Still in the cluster phase (a circle per cluster)? */
export const inZonePhase = (st: Pick<StormState, 'zones' | 'zoneSec' | 'startAt'>, now: number): boolean =>
  !!st.zones && now - st.startAt < (st.zoneSec ?? 0);

/** The safe circles right now: one per cluster in the cluster phase, else the one ring. */
export function stormCircles(st: StormState, now: number): StormCircle[] {
  if (st.zones && inZonePhase(st, now)) {
    const k = Math.min(1, Math.max(0, (now - st.startAt) / st.zoneSec!));
    const r = st.zr0! + (st.zr1! - st.zr0!) * k;
    return st.zones.map((z) => ({ x: z.x, z: z.z, r }));
  }
  return [{ x: st.cx, z: st.cz, r: stormRadius(st, now) }];
}

/** The circle that matters to someone at (x, z): the one they are deepest in (or nearest the inside of). */
export function circleAt(cs: readonly StormCircle[], x: number, z: number): StormCircle {
  let best = cs[0], bestIn = -Infinity;
  for (const c of cs) { const inside = c.r - Math.hypot(x - c.x, z - c.z); if (inside > bestIn) { bestIn = inside; best = c; } }
  return best;
}

const outsideAll = (cs: readonly StormCircle[], x: number, z: number) => cs.every((c) => Math.hypot(x - c.x, z - c.z) > c.r);

/** A snapshot's storm as someone at (x, z) sees it: x/z/r of the circle that matters to them (circleAt). */
export function localStorm<T extends StormSnap>(snap: T, x: number, z: number): T {
  if (!snap.zones) return snap;
  const c = circleAt(snap.zones, x, z);
  return { ...snap, x: c.x, z: c.z, r: c.r };
}

/** Storm hp loss per second outside the ring, t s into it. */
export function stormDps(t: number): number {
  return Math.min(STORM.dpsMax, STORM.dps0 + STORM.dpsRamp * Math.max(0, t));
}

export function newStorm(map: IslandLayout[], c: StormCenter, startAt: number, seed: number): StormState {
  const st: StormState = {
    startAt, cx: c.x, cz: c.z, r0: stormStartRadius(map, c), rf: stormFinalRadius(c),
    rng: (Math.imul(seed | 0, 0x9e3779b1) ^ 0x51f15e) >>> 0,
    nextDamageAt: startAt + 1, nextStrikeAt: startAt + 3, strikes: [],
  };
  if (c.zones && c.zones.length > 1 && c.zoneR) {
    // Cluster phase: each cluster's circle closes to just past its islands' centres (the outer half of every island is
    // in the storm: a nudge inward, not a wipe), then the one ring starts round every zone and squeezes the cluster
    // winners onto the middle centre.
    const zr1 = Math.min(c.zoneR, (c.zoneIn ?? c.zoneR * 0.85) + STORM.zoneIslandPad);
    st.zones = c.zones.map((z) => ({ x: z.x, z: z.z }));
    st.zr0 = c.zoneR + STORM.startPad;
    st.zr1 = zr1;
    st.zoneSec = STORM.shrinkSec;
    st.r0 = Math.max(...c.zones.map((z) => Math.hypot(z.x - c.x, z.z - c.z))) + zr1;
  }
  return st;
}

/** One draw from the storm's mulberry32 stream. */
function rand(st: StormState): number {
  st.rng = (st.rng + 0x6d2b79f5) >>> 0;
  let t = st.rng;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Announce a strike (tests/debug: an exact spot; the storm itself uses placeStrike). */
export function addStrike(st: StormState, x: number, z: number, at: number): void {
  st.strikes.push({ x: r2(x), z: r2(z), at: r3(at) });
}

function placeStrike(ctx: CombatCtx, st: StormState, at: number): void {
  // Cluster phase: a strike at one of the cluster circles (an extra draw only on those maps).
  const cs = st.zones ? stormCircles(st, at) : null;
  const zc = cs && cs.length > 1 ? cs[Math.min(cs.length - 1, Math.floor(rand(st) * cs.length))] : null;
  const r = zc ? zc.r : stormRadius(st, at);
  const cx = zc ? zc.x : st.cx, cz = zc ? zc.z : st.cz;
  const ring = (d: number, a: number) => addStrike(st, cx + dm.cos(a) * d, cz + dm.sin(a) * d, at);
  if (rand(st) < STORM.edgeStrikeFrac) {
    // Pressure on whoever hugs the edge: just inside the ring.
    ring(Math.max(0, r - 0.5 - rand(st) * (STORM.edgeStrikeDepth - 0.5)), rand(st) * Math.PI * 2);
    return;
  }
  const out = [...ctx.players.values()].filter((p) => p.alive && (cs ? outsideAll(cs, p.pos.x, p.pos.z) : Math.hypot(p.pos.x - st.cx, p.pos.z - st.cz) > r));
  if (out.length && rand(st) < STORM.playerStrikeFrac) {
    // Near someone standing in the storm (never on top of them: the telegraph gives them a chance).
    const p = out[Math.min(out.length - 1, Math.floor(rand(st) * out.length))];
    const a = rand(st) * Math.PI * 2, off = 1.5 + rand(st) * 3.5;
    addStrike(st, p.pos.x + dm.cos(a) * off, p.pos.z + dm.sin(a) * off, at);
    return;
  }
  ring(r + 1 + rand(st) * STORM.zoneDepth, rand(st) * Math.PI * 2);
}

/** One sim tick of the storm: ring damage (once a second), announcing and landing lightning. */
export function tickStorm(ctx: CombatCtx, st: StormState, now: number): MatchEvent[] {
  const out: MatchEvent[] = [];
  const r = stormRadius(st, now);
  const cs = st.zones ? stormCircles(st, now) : null;

  if (now >= st.nextDamageAt) {
    st.nextDamageAt = now + 1;
    const dmg = stormDps(now - (st.sdAt ?? st.startAt));
    for (const p of ctx.players.values())
      if (p.alive && (cs ? outsideAll(cs, p.pos.x, p.pos.z) : Math.hypot(p.pos.x - st.cx, p.pos.z - st.cz) > r))
        out.push(...applyPlayerDamage(ctx, p, dmg, null, now, { bypassShield: true, weapon: 'storm' }));
  }

  // A jump in time (debug) doesn't unleash a backlog of strikes.
  if (st.nextStrikeAt < now + 0.1) st.nextStrikeAt = now + STORM.telegraphSec;
  while (now >= st.nextStrikeAt - STORM.telegraphSec) {
    const at = st.nextStrikeAt;
    placeStrike(ctx, st, at);
    const k = Math.min(1, (at - st.startAt) / (stormShrinkSec(st) + (st.zoneSec ?? 0)));
    const gap = STORM.strikeGap + (STORM.strikeGapMin - STORM.strikeGap) * k;
    st.nextStrikeAt = at + gap * (0.6 + 0.8 * rand(st));
  }

  const landed = st.strikes.filter((s) => now >= s.at);
  if (landed.length) st.strikes = st.strikes.filter((s) => now < s.at);
  for (const s of landed) {
    const y = ctx.physics.isGroundAt(s.x, s.z) ?? MAP.waterY;
    out.push({ t: now, type: 'lightning', data: { pos: { x: s.x, y: r2(y), z: s.z } } });
    for (const p of ctx.players.values()) {
      if (!p.alive) continue;
      const d = Math.hypot(p.pos.x - s.x, p.pos.z - s.z);
      if (d < STORM.boltRadius)
        out.push(...applyPlayerDamage(ctx, p, STORM.boltDmg * (1 - d / STORM.boltRadius), null, now, { bypassShield: true, weapon: 'lightning', pos: { x: s.x, y, z: s.z } }));
    }
  }
  return out;
}

export function stormSnap(st: StormState, now: number): StormSnap {
  const base = { x: st.cx, z: st.cz, r: r2(stormRadius(st, now)), rf: r2(st.rf), strikes: st.strikes.map((s) => ({ ...s })) };
  if (!st.zones || !inZonePhase(st, now)) return base;
  // Cluster phase: x/z/r are cluster 0's circle (the middle one); every circle in `zones`.
  const zones = stormCircles(st, now).map((c) => ({ x: c.x, z: c.z, r: r2(c.r) }));
  return { ...base, x: zones[0].x, z: zones[0].z, r: zones[0].r, zones };
}

/** How fast the ring is closing right now (m/s; 0 once it holds the final circle). */
export function stormRate(st: StormState, now: number): number {
  if (st.zones && inZonePhase(st, now)) return (st.zr0! - st.zr1!) / st.zoneSec!;
  const sec = stormShrinkSec(st), t = now - st.startAt - (st.zoneSec ?? 0);
  return t < sec ? (st.r0 - st.rf) / sec : 0;
}
