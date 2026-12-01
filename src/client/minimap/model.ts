import { PIECES } from '../../sim/constants';
import type { CenterIsland, MapDef } from '../../sim/map';
import type { MatchEvent, PieceKind, PieceState, PlayerState, TrapNet } from '../../sim/types';

/**
 * Minimap model: PURE (no DOM). What the map shows (data-driven from the MapDef, so the 100-player ring and
 * multi-cluster maps work unchanged) and which other players it may show (the fog rules).
 *
 * Fog: an enemy is drawn only while you can see it right now (line of sight, the same test the host's anti-ESP
 * interest manager uses, AND in front of you or within earshot), then its last-seen spot fades out over
 * FOG.fadeSec. An enemy gunshot within FOG.pingRadius drops a short ping on a coarse grid (where the sound came
 * from, not a live position). Sudden death shows every living player (the SD outline reveal; the host sends their
 * real positions then). Spectators and teammates are always shown. On a remote client, a player the host keeps in
 * `snap.hidden` is never drawn: its position there is stale.
 */
export const FOG = {
  /** Last-seen marker fade (s). */
  fadeSec: 3,
  /** Gunshot ping lifetime (s), reach (m) and position grid (m, matches net/interest.ts coarseGrid). */
  pingSec: 1.6,
  pingRadius: 60,
  pingGrid: 4,
  /** Half-angle of "in front of you" (rad): a generous screen-wide cone. */
  coneHalf: (70 * Math.PI) / 180,
  /** Within this (m) you sense a player whatever way you face (net/interest.ts nearRadius). */
  nearM: 10,
};
const CONE_COS = Math.cos(FOG.coneHalf);
const MAX_MARKERS = 128;
const MAX_PINGS = 32;

/** One player dot. `a`: opacity 0..1 (1 = seen now). `ally`: teammate colour. `live`: seen now (not a fading memory). */
export type Marker = { id: number; x: number; z: number; a: number; ally: boolean; live: boolean };
export type Ping = { x: number; z: number; t: number };

export type FogInput = {
  /** Sim time (s). */
  now: number;
  players: readonly PlayerState[];
  /** The player whose knowledge the map shows; null = none (pure spectator). */
  viewerId: number | null;
  /** Eliminated / spectating / replay / match over: everyone is shown. */
  spectator: boolean;
  suddenDeath: boolean;
  /** Remote client: snap.hidden is authoritative (the host's line-of-sight); `canSee` is ignored. */
  remote: boolean;
  hidden?: readonly number[];
  /** Host / solo: line of sight viewer → target (net/interest.ts InterestManager.sees). Absent = clear. */
  canSee?: (viewer: PlayerState, target: PlayerState) => boolean;
  /** Where the viewer looks (horizontal, need not be unit). */
  fwdX: number;
  fwdZ: number;
};

type Seen = { x: number; z: number; t: number };

export class MinimapFog {
  readonly markers: Marker[] = Array.from({ length: MAX_MARKERS }, () => ({ id: 0, x: 0, z: 0, a: 0, ally: false, live: false }));
  count = 0;
  readonly pings: Ping[] = Array.from({ length: MAX_PINGS }, () => ({ x: 0, z: 0, t: -1e9 }));
  private pingNext = 0;
  private seen = new Map<number, Seen>();
  private hiddenSet = new Set<number>();

  reset() { this.seen.clear(); this.count = 0; for (const p of this.pings) p.t = -1e9; }

  /** Gunshots you can hear become pings (call with each authoritative snapshot's events). */
  onEvents(events: readonly MatchEvent[], now: number, viewer: PlayerState | undefined, players: readonly PlayerState[]) {
    if (!viewer) return;
    for (const e of events) {
      if (e.type !== 'shot') continue;
      const d = e.data as { by?: number | null; from?: { x: number; z: number } };
      if (!d.from || d.by === viewer.id) continue;
      if (typeof d.by === 'number') {
        const by = players.find((p) => p.id === d.by);
        if (by && isAlly(viewer, by)) continue;
      }
      if (Math.hypot(d.from.x - viewer.pos.x, d.from.z - viewer.pos.z) > FOG.pingRadius) continue;
      const g = FOG.pingGrid, p = this.pings[this.pingNext];
      this.pingNext = (this.pingNext + 1) % MAX_PINGS;
      p.x = Math.round(d.from.x / g) * g; p.z = Math.round(d.from.z / g) * g; p.t = now;
    }
  }

  /** Recompute the player markers. */
  update(inp: FogInput) {
    const hid = this.hiddenSet;
    hid.clear();
    if (inp.remote && inp.hidden) for (const id of inp.hidden) hid.add(id);
    const me = inp.viewerId === null ? undefined : inp.players.find((p) => p.id === inp.viewerId);
    const fl = Math.hypot(inp.fwdX, inp.fwdZ) || 1, fx = inp.fwdX / fl, fz = inp.fwdZ / fl;
    let n = 0;
    for (const p of inp.players) {
      if (p.id === inp.viewerId || !p.alive || p.eliminated) { this.seen.delete(p.id); continue; }
      const ally = !!me && isAlly(me, p);
      let vis = false;
      if (!hid.has(p.id)) { // hidden on a remote client: a stale position, only a fading memory can show
        if (inp.spectator || !me || ally || inp.suddenDeath) vis = true;
        else {
          const dx = p.pos.x - me.pos.x, dz = p.pos.z - me.pos.z, d = Math.hypot(dx, dz);
          const facing = d <= FOG.nearM || (dx * fx + dz * fz) / (d || 1) >= CONE_COS;
          vis = facing && (inp.remote || !inp.canSee || inp.canSee(me, p));
        }
      }
      let s = this.seen.get(p.id);
      if (vis) {
        if (!s) { s = { x: 0, z: 0, t: 0 }; this.seen.set(p.id, s); }
        s.x = p.pos.x; s.z = p.pos.z; s.t = inp.now;
      }
      if (!s || n >= MAX_MARKERS) continue;
      const age = inp.now - s.t;
      const a = vis ? 1 : 1 - age / FOG.fadeSec;
      if (a <= 0) { this.seen.delete(p.id); continue; }
      const m = this.markers[n++];
      m.id = p.id; m.x = s.x; m.z = s.z; m.a = a; m.ally = ally; m.live = vis;
    }
    this.count = n;
  }

  /** Live pings: opacity at `now` (0 = gone). */
  pingAlpha(p: Ping, now: number): number {
    const age = now - p.t;
    return age < 0 || age > FOG.pingSec ? 0 : 1 - age / FOG.pingSec;
  }
}

export const isAlly = (a: Pick<PlayerState, 'id' | 'team'>, b: Pick<PlayerState, 'id' | 'team'>) =>
  a.id !== b.id && a.team !== undefined && a.team === b.team;

/** Every centre island: the multi-cluster maps (MapDef.centers, 100-player branch) or the one centre. */
export function mapCenters(def: MapDef): CenterIsland[] {
  const cs = (def as MapDef & { centers?: CenterIsland[] }).centers;
  return cs && cs.length ? cs : [def.center];
}

/** World bounds (m) of everything the map draws: the big map fits these. */
export function mapBounds(def: MapDef): { minX: number; maxX: number; minZ: number; maxZ: number } {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  const add = (x: number, z: number, r: number) => {
    minX = Math.min(minX, x - r); maxX = Math.max(maxX, x + r); minZ = Math.min(minZ, z - r); maxZ = Math.max(maxZ, z + r);
  };
  for (const i of def.islands) add(i.center.x, i.center.z, i.radius);
  for (const c of mapCenters(def)) add(c.center.x, c.center.z, c.radius);
  for (const d of def.docks ?? []) add(d.center.x, d.center.z, Math.max(d.half.x, d.half.z));
  if (!Number.isFinite(minX)) return { minX: -50, maxX: 50, minZ: -50, maxZ: 50 };
  const pad = 8;
  return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
}

/** Storm circles to draw: the multi-cluster zones when the snapshot has them, else the one ring. */
export function stormCircles(storm: { x: number; z: number; r: number; zones?: { x: number; z: number; r: number }[] }) {
  return storm.zones && storm.zones.length ? storm.zones : [storm];
}

/**
 * Built pieces seen from above, in their materials' colours (world/pieces.ts): burlap sandbags, timber, galvanised sheet,
 * dark steel plate, scaffold planks, ramp decking; containers in the palette of world/materials.ts CONTAINER_COLORS.
 */
export const PIECE_COLORS: Record<Exclude<PieceKind, 'container'>, string> = {
  sandbags: '#b49c6c', wood: '#9a6e44', metal: '#a3adb3', steel: '#66727b', scaffold: '#c9a466', ramp: '#b08454',
};
const CONTAINER_COLORS = ['#9a3b2a', '#1f4e79', '#2f6b3a', '#c8641e', '#d6d4cc', '#2a7f86', '#7d2430', '#46505a', '#8a8f2e'];

export function pieceColor(p: Pick<PieceState, 'id' | 'kind'>): string {
  return p.kind === 'container' ? CONTAINER_COLORS[Math.abs(p.id) % CONTAINER_COLORS.length] : PIECE_COLORS[p.kind];
}

/** Below this share of its full hp a piece draws as damaged (faded). */
export const PIECE_HURT = 0.5;
export const pieceHurt = (p: Pick<PieceState, 'kind' | 'hp'>) => p.hp < PIECES[p.kind].hp * PIECE_HURT;

/**
 * A piece's footprint from above: its 4 corners (x, z) in `out` (8 numbers), at least `minHalf` m from the centre on
 * each axis so a 10 cm wall still shows. Local x = width, local z = depth, turned by rotY like the 3D piece.
 */
export function pieceFootprint(p: Pick<PieceState, 'kind' | 'pos' | 'rotY'>, minHalf: number, out: number[]): number[] {
  const s = PIECES[p.kind], hw = Math.max(minHalf, s.w / 2), hd = Math.max(minHalf, s.d / 2);
  const c = Math.cos(p.rotY), n = Math.sin(p.rotY);
  // three's yaw: local (x, z) → world (x·cos + z·sin, −x·sin + z·cos)
  const corners = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]];
  for (let i = 0; i < 4; i++) {
    const [lx, lz] = corners[i];
    out[i * 2] = p.pos.x + lx * c + lz * n;
    out[i * 2 + 1] = p.pos.z - lx * n + lz * c;
  }
  return out;
}

/** Spike traps you may know about: your own and your teammates' (everyone's once you only watch). */
export function trapShown(t: Pick<TrapNet, 'owner'>, viewer: Pick<PlayerState, 'id' | 'team'> | undefined,
  owner: Pick<PlayerState, 'id' | 'team'> | undefined, spectator: boolean): boolean {
  if (spectator) return true;
  if (!viewer) return false;
  return t.owner === viewer.id || (!!owner && isAlly(viewer, owner));
}
