import * as dm from './dmath';
import { CENTER, DOCK, GRAPPLE, MAP } from './constants';
import type { Vec3 } from './types';
import type { GameSettings } from './settings';
import { placeProps, type PropSpawn } from './propPlace';
import { add, forward, right, rotateY, scale, v3, yawOf } from './vec';

export type Doorway = { center: Vec3; yaw: number; width: number };
export type Bunker = { center: Vec3; facingYaw: number; doorways: Doorway[] };

/** The front doorway is doorways[0]: it faces along facingYaw (out toward the island front / map center). */
export const FRONT_DOOR = 0;
export const frontDoor = (b: Bunker): Doorway => {
  const d = b.doorways[FRONT_DOOR];
  if (!d) throw new Error('frontDoor: bunker has no doorways');
  return d;
};
/** Yaw that looks from `from` through the centre of the bunker's front doorway (falls back to facingYaw on top of it). */
export function spawnYaw(b: Bunker, from: Vec3): number {
  const d = frontDoor(b).center;
  const dx = d.x - from.x, dz = d.z - from.z;
  return Math.hypot(dx, dz) < 1e-6 ? b.facingYaw : yawOf({ x: dx, z: dz });
}
export type IslandLayout = {
  index: number;
  center: Vec3;
  radius: number;
  groundY: number;
  bunker: Bunker;
  spawn: Vec3;
  generator: Vec3;
  /** On the bunker floor against the back wall (VAULT_BACK_M in from the bunker centre); owner-only. */
  vault: Vec3;
  shop: Vec3;
  /** Which cluster (index into mapCenters) the island rings; absent on a one-cluster map (= 0). */
  cluster?: number;
};

/** The vault sits this far behind the bunker centre (bunker-local +Z): flush with the back wall's inner face. */
export const VAULT_BACK_M = 1.63;
/** The floor safe's half extents (1.0 × 0.7 × 0.7 m): physics PROP_HALF.vault, the bots' bunker grid, the client model. */
export const VAULT_HALF: Vec3 = { x: 0.5, y: 0.35, z: 0.35 };
/** Where the vault stood before it moved into the bunker (8 m in front of the island centre): the bots' yard spot. */
export const yardSpot = (isl: IslandLayout): Vec3 => {
  const f = forward(isl.bunker.facingYaw);
  return v3(isl.center.x + f.x * 8, isl.groundY, isl.center.z + f.z * 8);
};

/** Inside the bunker's outer footprint (room + doorway recesses), 2D. */
export function withinWalls(isl: IslandLayout, pos: Vec3): boolean {
  const b = isl.bunker;
  const l = rotateY(v3(pos.x - b.center.x, 0, pos.z - b.center.z), -b.facingYaw);
  const h = MAP.bunker.interior / 2 + MAP.bunker.wall;
  return Math.abs(l.x) <= h && Math.abs(l.z) <= h;
}
export type Box = { center: Vec3; half: Vec3; rotY: number };

/** Layout templates. `harbor` is the original map; every template has a neutral center island. */
export type MapTemplate = 'harbor' | 'yard';
/** What the host picks in the lobby: a template, or a random one per match. */
export type MapChoice = MapTemplate | 'random';
export const MAP_TEMPLATES: MapTemplate[] = ['harbor', 'yard'];
export const MAP_NAMES: Record<MapTemplate, string> = { harbor: 'Harbor', yard: 'Container Yard' };
export const isMapChoice = (x: unknown): x is MapChoice => x === 'random' || (MAP_TEMPLATES as unknown[]).includes(x);
export const isMapTemplate = (x: unknown): x is MapTemplate => (MAP_TEMPLATES as unknown[]).includes(x);

/**
 * Built-in map cover: solid, indestructible boxes (physics `world`, camera blockers, bot obstacles).
 * `island` = player island index, or -1 for the center island.
 */
export type StaticBox = Box & { role: 'cover'; island: number; look: 'container' | 'barrier' };

/** Purely decorative props: breakable (sim-authoritative hp), never collide with players, pieces, seals or support. */
export type CosmeticKind = 'barrel' | 'crate' | 'fence' | 'palm' | 'lamp' | 'bollard';
export type CosmeticDef = { id: number; kind: CosmeticKind; pos: Vec3; rotY: number };
/** Hit shape (vertical cylinder standing on pos) and hit points per cosmetic kind. */
export const COSMETIC: Record<CosmeticKind, { r: number; h: number; hp: number }> = {
  barrel: { r: 0.35, h: 0.95, hp: 30 },
  crate: { r: 0.45, h: 0.8, hp: 40 },
  fence: { r: 1.0, h: 1.1, hp: 40 },
  palm: { r: 0.3, h: 7, hp: 80 },
  lamp: { r: 0.2, h: 5, hp: 60 },
  bollard: { r: 0.25, h: 0.6, hp: 60 },
};

/**
 * Gameplay props (hazards.ts): explosive fuel barrels and propane tanks, breakable supply crates with loot.
 * Static positions at dock spots, never in a bunker, doorway or no-build zone (hazardSpotProblem). No colliders:
 * players walk past them; bullets and blasts hit them. `island` = player island index, -1 = center island.
 * Pushable later: the hazard's live position is sim state seeded from `pos` (see Hazards.moveTo).
 */
export type HazardKind = 'barrel' | 'propane' | 'crate';
export type HazardDef = { id: number; kind: HazardKind; pos: Vec3; rotY: number; island: number };

/**
 * One breakable section of a wooden pier (constants DOCK, sim/docks.ts): a solid deck box while it stands, open
 * water once an explosion breaks it. `island` = the player island it runs out from; `row` 0 is the section at the
 * island rim, counting outward. Box local X = across the pier, local Z = along it (like StaticBox).
 */
export type DockDef = Box & { id: number; island: number; row: number };

/** Neutral island at the middle of the ring: anyone may use its stations. */
export type CenterIsland = {
  center: Vec3;
  radius: number;
  groundY: number;
  /** Bonus cash generator (2× rate, high cap, anyone collects). */
  goldGen: Vec3;
  /** Accumulates free building pieces; collect by interacting. */
  supplyGen: Vec3;
  /** Potion seller NPC (interaction point). */
  potionShop: Vec3;
  /** Standing within CENTER.wellRadius of this point refills shield. */
  shieldWell: Vec3;
};

/**
 * How far a grappling hook reaches on this map: GRAPPLE.range, but at least GRAPPLE.gapMargin short of the narrowest
 * water between two player islands, so hooking over to a rival always takes a few decks of bridge first
 * (harbor: 36 m apart → 26 m; container yard: 26 m apart → 18 m). Deterministic per map.
 */
export function grappleRange(islands: readonly { center: Vec3; radius: number }[]): number {
  let gap = Infinity;
  for (let i = 0; i < islands.length; i++) for (let j = i + 1; j < islands.length; j++) {
    const a = islands[i], b = islands[j];
    gap = Math.min(gap, Math.hypot(a.center.x - b.center.x, a.center.z - b.center.z) - a.radius - b.radius);
  }
  return Math.max(8, Math.min(GRAPPLE.range, gap - GRAPPLE.gapMargin));
}

export type MapDef = {
  template: MapTemplate;
  name: string;
  seed: number;
  /** Kill plane (sea); constant all match (sudden death brings the storm, not a tide). */
  waterY: number;
  islands: IslandLayout[];
  /** The centre island (cluster 0's on a many-cluster map: the middle one, where the storm ends). */
  center: CenterIsland;
  /** Many-cluster maps only: every cluster's centre island, by cluster (centers[0] === center). See mapCenters. */
  centers?: CenterIsland[];
  statics: StaticBox[];
  cosmetics: CosmeticDef[];
  hazards: HazardDef[];
  /** Wooden pier sections (breakable); absent on hand-made maps (practice range, tests). */
  docks?: DockDef[];
  /** Set by the match: the rules in force (clamped) and the palette colour per island (index = island). */
  settings?: GameSettings;
  colors?: number[];
  /** Tier A gameplay props (props.ts): dynamic bodies at these spawns. Optional for hand-built maps (tests). */
  props?: PropSpawn[];
};

type TemplateSpec = {
  radius: number;
  gap: number;
  /** Center island radius bounds, and the island→center gap it grows toward. */
  centerR: [number, number];
  centerGap: number;
  /** Smallest island→center gap (the ring grows to keep it; harbor never needs to). */
  minCenterGap: number;
};
const SPEC: Record<MapTemplate, TemplateSpec> = {
  harbor: { radius: MAP.islandRadius, gap: MAP.gap, centerR: [10, 14], centerGap: 36, minCenterGap: 8 },
  yard: { radius: 19, gap: 26, centerR: [10, 13], centerGap: 26, minCenterGap: 8 },
};

/** Pick the template for a match. Random never repeats `last` (the previous map this host played). */
export function resolveMapChoice(choice: MapChoice, last: MapTemplate | null, rng: () => number = Math.random): MapTemplate {
  if (choice !== 'random') return choice;
  const pool = MAP_TEMPLATES.filter((t) => t !== last);
  return pool[Math.min(pool.length - 1, Math.floor(rng() * pool.length))];
}

/** Player islands only. `harbor` reproduces the original (pre-MapDef) map exactly. */
export function buildMap(playerCount: number, template: MapTemplate = 'harbor'): IslandLayout[] {
  return buildMapDef(playerCount, template).islands;
}

export function buildMapDef(playerCount: number, template: MapTemplate = 'harbor', seed = 1): MapDef {
  if (!Number.isInteger(playerCount) || playerCount < 2 || playerCount > MAX_MAP_PLAYERS) throw new Error(`buildMap: playerCount must be 2..${MAX_MAP_PLAYERS}, got ${playerCount}`);
  const spec = SPEC[template];
  if (!spec) throw new Error(`buildMap: unknown template ${String(template)}`);
  const r = spec.radius;
  const g = MAP.groundY;
  // Many centres, many circles (100-player design 2026-11-30): more than CLUSTER_MAX players split evenly into
  // clusters, each today's map for its own count (a ring of islands round its own centre island), laid out on a
  // hex grid a bridgeable island gap apart. ≤ CLUSTER_MAX players: one cluster at the origin = today's map exactly.
  const sizes = clusterSizes(playerCount);
  const multi = sizes.length > 1;
  const geo = sizes.map((m) => clusterGeo(spec, m));
  const places = multi ? clusterPlaces(geo, sizes, r, spec.gap) : [{ x: 0, z: 0, phi: 0 }];
  const islands: IslandLayout[] = [];
  const statics: StaticBox[] = [];
  const cosmetics: CosmeticDef[] = [];
  const cosmetic = (kind: CosmeticKind, pos: Vec3, rotY: number) => cosmetics.push({ id: cosmetics.length + 1, kind, pos, rotY });
  const hazards: HazardDef[] = [];
  const hazard = (kind: HazardKind, pos: Vec3, rotY: number, island: number) => hazards.push({ id: hazards.length + 1, kind, pos, rotY, island });
  const centers: CenterIsland[] = [];

  for (let k = 0; k < sizes.length; k++) {
    const m = sizes[k], { ring, centerR, centerDist, two } = geo[k], P = places[k];
    // 3+ players: the center island sits at the ring's centre (the only point equally far from every island).
    // 2 players: it sits off to the side on the bisector, so it is not a stepping stone on the direct route;
    // island→center is half the island gap, so going via the center costs the same bridging as going direct.
    const c0 = two ? v3(0, 0, Math.sqrt(centerDist * centerDist - ring * ring)) : v3(P.x, 0, P.z);
    for (let j = 0; j < m; j++) {
      const i = islands.length;
      const a = Math.PI + (2 * Math.PI * j) / m + P.phi;
      const center = v3(P.x + dm.cos(a) * ring, 0, P.z + dm.sin(a) * ring);
      const inward = v3(-dm.cos(a), 0, -dm.sin(a));
      const facingYaw = yawOf(inward);
      const lat = right(facingYaw);
      const at = (fwd: number, side: number): Vec3 => {
        const p = add(add(center, scale(inward, fwd)), scale(lat, side));
        return v3(p.x, g, p.z);
      };
      const bunkerCenter = at(-(r - 7), 0);
      const off = MAP.bunker.interior / 2 + MAP.bunker.wall / 2;
      const doorways: Doorway[] = [0, Math.PI / 2, -Math.PI / 2].map((d) => {
        const yaw = facingYaw + d;
        const c = add(bunkerCenter, scale(forward(yaw), off));
        return { center: v3(c.x, g, c.z), yaw, width: MAP.bunker.doorWidth };
      });
      islands.push({
        index: i,
        center,
        radius: r,
        groundY: g,
        bunker: { center: bunkerCenter, facingYaw, doorways },
        spawn: bunkerCenter,
        generator: at(6, -6),
        // Inside the bunker, on the floor at the back wall between its two slits (user design 2026-11-29).
        vault: at(-(r - 7) - VAULT_BACK_M, 0),
        shop: at(6, 6),
        ...(multi ? { cluster: k } : {}),
      });

      // Island-local statics and cosmetics: identical on every island, rotated with it.
      // Box local X runs along the island's lateral axis, local Z along -forward (toward the bunker).
      const stat = (fwd: number, side: number, half: Vec3) => {
        const c = at(fwd, side);
        statics.push({ center: v3(c.x, g + half.y, c.z), half, rotY: facingYaw, role: 'cover', island: i, look: 'container' });
      };
      const cos = (kind: CosmeticKind, fwd: number, side: number, rot = 0) => cosmetic(kind, at(fwd, side), facingYaw + rot);
      const haz = (kind: HazardKind, fwd: number, side: number, rot = 0) => hazard(kind, at(fwd, side), facingYaw + rot, i);
      const CH = 2.59 / 2, CL = 6.06 / 2, CW = 2.44 / 2;
      if (template === 'yard') {
        // Container cover: a 1-high stack and a 2-high stack (high ground) on the flanks, a 1-high wall at the front.
        stat(1, -9.5, v3(CW, CH, CL));
        stat(1, 9.5, v3(CW, 2 * CH, CL));
        stat(13.5, 0, v3(CL, CH, CW));
        for (const s of [-1, 1]) {
          cos('lamp', -4, s * 13);
          cos('fence', -r + 1.4, s * 6.5);
          cos('fence', -r + 1.9, s * 8.6, s * 0.25);
        }
        cos('barrel', -2, 12.5); cos('barrel', -2.8, 13.1); cos('barrel', -2.2, 13.8);
        cos('crate', -3, -12.5, 0.2); cos('crate', -3.9, -12.9, -0.1);
        cos('crate', 9, -4.5, 0.4); cos('barrel', 10, 4.2);
        for (let q = 0; q < 10; q++) {
          const t = ((q + 0.5) / 10) * Math.PI * 2;
          cos('bollard', dm.cos(t) * (r - 0.45), dm.sin(t) * (r - 0.45));
        }
        // Hazards: a fuel barrel + propane pair on the front quay (they chain), a lone barrel on the far flank,
        // two supply crates (back corner by the lamp, beside the shop).
        haz('barrel', 7, 12.5); haz('propane', 8.6, 13.9, 0.4); haz('barrel', 6, -13);
        haz('crate', -6, 14.5, 0.3); haz('crate', 10.5, 7, -0.2);
      } else {
        // Harbor: the mooring bollards along the coping, plus a little yard clutter.
        for (let q = 0; q < 14; q++) {
          const t = ((q + 0.5) / 14) * Math.PI * 2;
          cos('bollard', dm.cos(t) * (r - 0.45), dm.sin(t) * (r - 0.45));
        }
        for (const s of [-1, 1]) { cos('palm', -14, s * 11, s); cos('lamp', 3, s * 15); }
        cos('barrel', -4, 10); cos('barrel', -4.7, 10.6); cos('barrel', -3.9, 10.9);
        cos('crate', -3, -11, 0.3); cos('crate', -3.8, -11.5, -0.2);
        cos('fence', -r + 1.4, 8); cos('fence', -r + 1.4, -8);
        // Hazards: a fuel barrel + propane pair on the quay toward the lamp (they chain), a lone propane tank on
        // the other side, two supply crates (back left by the palm, front right past the vault).
        haz('barrel', -1.5, 13.5); haz('propane', 0.6, 14.8, 0.5); haz('propane', 10, -13.5);
        haz('crate', -7, -15, 0.3); haz('crate', 13, -3, -0.2);
      }
    }

    // Center island: shield well in the middle, three stations around it, low concrete barriers between them.
    // Its statics and hazards carry island -1 - k (cluster k's centre; -1 on a one-cluster map).
    const own = -1 - k;
    const polar = (rad: number, deg: number, y = g) => v3(c0.x + dm.cos((deg * Math.PI) / 180) * rad, y, c0.z + dm.sin((deg * Math.PI) / 180) * rad);
    centers.push({
      center: c0, radius: centerR, groundY: g,
      shieldWell: v3(c0.x, g, c0.z),
      goldGen: polar(CENTER.stationRadius, 90),
      supplyGen: polar(CENTER.stationRadius, 210),
      potionShop: polar(CENTER.stationRadius, 330),
    });
    for (const deg of [30, 150, 270]) {
      // Long side (local X) tangential, so the barrier faces the middle.
      statics.push({ center: polar(7.3, deg, g + 0.55), half: v3(1.1, 0.55, 0.32), rotY: -(deg * Math.PI) / 180 + Math.PI / 2, role: 'cover', island: own, look: 'barrier' });
    }
    for (const deg of [60, 180, 300]) cosmetic('lamp', polar(centerR - 1.2, deg), 0);
    for (const [rad, deg, kind] of [[8.2, 112, 'barrel'], [8.5, 120, 'barrel'], [8.2, 240, 'crate'], [8.6, 0, 'crate']] as const)
      cosmetic(kind, polar(rad, deg), (deg * Math.PI) / 180);
    // Center hazards: a barrel + propane pair and a lone barrel near the rim, three supply crates between stations.
    const hr = Math.min(8.6, centerR - 1.8);
    for (const [deg, kind] of [[65, 'barrel'], [72, 'propane'], [190, 'barrel'], [125, 'crate'], [245, 'crate'], [345, 'crate']] as const)
      hazard(kind, polar(hr, deg), (deg * Math.PI) / 180, own);
  }

  const center = centers[0];
  return {
    template, name: MAP_NAMES[template], seed,
    waterY: MAP.waterY,
    islands, center, statics, cosmetics, hazards,
    props: placeProps({ islands, center, ...(multi ? { centers } : {}), statics, cosmetics, seed, avoid: hazards.map((h) => h.pos) }),
    docks: buildDocks(islands, centers),
    ...(multi ? { centers } : {}),
  };
}

/** Most players a generated map holds (one island + bunker each). */
export const MAX_MAP_PLAYERS = 100;

/** Up to this many players share one centre (today's map); more split into clusters of about this size. */
export const CLUSTER_MAX = 10;

/** Players per cluster: [n] up to CLUSTER_MAX, else ⌈n / CLUSTER_MAX⌉ clusters as even as can be (16 → 8+8, 100 → 10×10). */
export function clusterSizes(n: number): number[] {
  if (n <= CLUSTER_MAX) return [n];
  const k = Math.ceil(n / CLUSTER_MAX), base = Math.floor(n / k);
  return Array.from({ length: k }, (_, i) => base + (i < n % k ? 1 : 0));
}

/** One cluster's ring and centre for m players: today's whole-map formula. */
function clusterGeo(spec: TemplateSpec, m: number) {
  const r = spec.radius;
  const two = m === 2;
  const base = (r + spec.gap / 2) / dm.sin(Math.PI / m);
  const ring = two ? base : Math.max(base, r + spec.centerR[0] + spec.minCenterGap);
  const centerR = two ? spec.centerR[0] : Math.min(spec.centerR[1], Math.max(spec.centerR[0], ring - r - spec.centerGap));
  const centerDist = r + centerR + Math.max(spec.minCenterGap, spec.gap / 2);
  return { ring, centerR, centerDist, two };
}

/** Hex-grid slots (unit spacing) in the order clusters fill them: the middle, its 6 neighbours, then the next ring. */
const HEX_SLOTS: [number, number][] = (() => {
  const s3 = Math.sqrt(3);
  const at = (d: number, deg: number): [number, number] => [d * dm.cos((deg * Math.PI) / 180), d * dm.sin((deg * Math.PI) / 180)];
  return [[0, 0], ...[0, 60, 120, 180, 240, 300].map((a) => at(1, a)), ...[30, 150, 270, 90, 210, 330].map((a) => at(s3, a)),
    ...[0, 120, 240, 60, 180, 300].map((a) => at(2, a))];
})();

/**
 * Where each cluster's centre sits (and its turn, so one island faces the middle cluster): hex slots scaled so the
 * narrowest water between islands of different clusters is exactly `gap` (today's island gap: bridgeable, and as
 * hookable as any other gap).
 */
function clusterPlaces(geo: { ring: number }[], sizes: number[], r: number, gap: number): { x: number; z: number; phi: number }[] {
  if (sizes.length > HEX_SLOTS.length) throw new Error(`buildMap: ${sizes.length} clusters, at most ${HEX_SLOTS.length}`);
  const slots = HEX_SLOTS.slice(0, sizes.length);
  const phis = slots.map(([x, z], k) => (k === 0 ? 0 : dm.atan2(-z, -x) - Math.PI));
  const local = sizes.map((m, k) => Array.from({ length: m }, (_, j) => {
    const a = Math.PI + (2 * Math.PI * j) / m + phis[k];
    return [dm.cos(a) * geo[k].ring, dm.sin(a) * geo[k].ring] as const;
  }));
  const minGap = (D: number) => {
    let best = Infinity;
    for (let a = 0; a < slots.length; a++) for (let b = a + 1; b < slots.length; b++)
      for (const [ax, az] of local[a]) for (const [bx, bz] of local[b]) {
        const dx = slots[a][0] * D + ax - slots[b][0] * D - bx, dz = slots[a][1] * D + az - slots[b][1] * D - bz;
        best = Math.min(best, Math.sqrt(dx * dx + dz * dz) - 2 * r);
      }
    return best;
  };
  const maxRing = Math.max(...geo.map((c) => c.ring));
  let lo = 2 * maxRing, hi = 2 * (maxRing + r) + 2 * gap;
  for (let it = 0; it < 60; it++) { const mid = (lo + hi) / 2; if (minGap(mid) < gap) lo = mid; else hi = mid; }
  return slots.map(([x, z], k) => ({ x: x * hi, z: z * hi, phi: phis[k] }));
}

/** Every centre island of a map (one per cluster; one on a ≤ CLUSTER_MAX map and on hand-made maps). */
export function mapCenters(def: { center: CenterIsland; centers?: CenterIsland[] }): CenterIsland[] {
  return def.centers ?? [def.center];
}

/** Cluster (= index into mapCenters) an island belongs to. */
export const clusterOf = (isl: { cluster?: number }): number => isl.cluster ?? 0;

/** Index into mapCenters of the centre a static / hazard / prop `island` code (-1 - k) names, or -1 for a player island. */
export const centerOfCode = (island: number): number => (island < 0 ? -1 - island : -1);

/** Lateral offset of the bots' bridge lanes (bots/nav.ts LANE_OFFSET): each pier runs along one. */
const PIER_SIDE = 3;

/**
 * A pier per player island, out from the front rim along the lane the bots bridge on toward the island in front
 * (the center island; with 2 players the rival), so a pier is a head start on that bridge and a broken section is
 * a gap the bridge has to span. Its length leaves at least DOCK.minWater to the far shore (no pier when that
 * leaves less than DOCK.minLen).
 */
function buildDocks(islands: IslandLayout[], centers: CenterIsland[]): DockDef[] {
  const out: DockDef[] = [];
  const two = islands.length === 2;
  for (const isl of islands) {
    const center = centers[clusterOf(isl)];
    const target = two ? islands[1 - isl.index] : { center: center.center, radius: center.radius };
    const r = isl.radius, yaw = isl.bunker.facingYaw;
    const inward = forward(yaw), lat = right(yaw);
    // Where the far shore starts along the lane, and where the pier starts (just inside the rim at its outer edge).
    const edge = PIER_SIDE + DOCK.width / 2;
    const farShore = Math.hypot(target.center.x - isl.center.x, target.center.z - isl.center.z) - Math.sqrt(target.radius * target.radius - PIER_SIDE * PIER_SIDE);
    const start = Math.sqrt(r * r - edge * edge) - 0.05;
    const len = Math.min(DOCK.maxLen, Math.floor((farShore - DOCK.minWater - start) / DOCK.chunk) * DOCK.chunk);
    if (len < DOCK.minLen) continue;
    for (let row = 0; row < len / DOCK.chunk; row++) {
      const c = add(add(isl.center, scale(inward, start + (row + 0.5) * DOCK.chunk)), scale(lat, PIER_SIDE));
      out.push({
        id: out.length + 1, island: isl.index, row,
        center: v3(c.x, isl.groundY + DOCK.lip - DOCK.deck / 2, c.z),
        half: v3(DOCK.width / 2, DOCK.deck / 2, DOCK.chunk / 2), rotY: yaw,
      });
    }
  }
  return out;
}

/**
 * Static, indestructible concrete boxes that make up a bunker (walls with door gaps, lintels, roof).
 * With `slits` (default) every door-wall segment and the back wall have a firing slit: bullets and sight pass
 * through, a player can't (see bunkerSlitBoxes for the plugs that stop players and explosives). Without slits the
 * walls are whole boxes with the same footprints: what seal detection uses, so slits never change a seal.
 */
export function bunkerWallBoxes(b: Bunker, slits = true): Box[] {
  return bunkerParts(b, slits).walls;
}

/** The firing slit openings as boxes: physics plugs them for players and explosives, never for bullets. */
export function bunkerSlitBoxes(b: Bunker): Box[] {
  return bunkerParts(b, true).slits;
}

function bunkerParts(b: Bunker, withSlits: boolean): { walls: Box[]; slits: Box[] } {
  const { interior, wall, height, doorWidth, doorHeight, slit } = MAP.bunker;
  const outer = interior + 2 * wall;
  const walls: Box[] = [];
  const slits: Box[] = [];
  const push = (out: Box[], local: Vec3, half: Vec3) => {
    const c = add(b.center, rotateY(local, b.facingYaw));
    out.push({ center: c, half, rotY: b.facingYaw });
  };
  const off = interior / 2 + wall / 2;
  // Sides in bunker-local space: front (-Z), left (-X), right (+X) have doors; back (+Z) is solid.
  const sides: { normal: Vec3; door: boolean }[] = [
    { normal: v3(0, 0, -1), door: true },
    { normal: v3(-1, 0, 0), door: true },
    { normal: v3(1, 0, 0), door: true },
    { normal: v3(0, 0, 1), door: false },
  ];
  for (const s of sides) {
    const along = s.normal.x !== 0 ? v3(0, 0, 1) : v3(1, 0, 0);
    const base = scale(s.normal, off);
    const halfFor = (lenAlong: number, hy: number) =>
      s.normal.x !== 0 ? v3(wall / 2, hy, lenAlong / 2) : v3(lenAlong / 2, hy, wall / 2);
    const box = (out: Box[], a: number, len: number, y0: number, y1: number) => {
      const p = add(base, scale(along, a));
      push(out, v3(p.x, (y0 + y1) / 2, p.z), halfFor(len, (y1 - y0) / 2));
    };
    /** A wall piece centred at `a` along the side, with one slit in its middle when slits are on. */
    const piece = (a: number, len: number) => {
      if (!withSlits) { box(walls, a, len, 0, height); return; }
      box(walls, a, len, 0, slit.y0);
      box(walls, a, len, slit.y1, height);
      const side = (len - slit.width) / 2;
      for (const sign of [-1, 1]) box(walls, a + sign * (slit.width / 2 + side / 2), side, slit.y0, slit.y1);
      box(slits, a, slit.width, slit.y0, slit.y1);
    };
    if (!s.door) {
      // Back wall: two slits, as two halves.
      for (const sign of [-1, 1]) piece(sign * outer / 4, outer / 2);
      continue;
    }
    const seg = (outer - doorWidth) / 2;
    const segOff = doorWidth / 2 + seg / 2;
    for (const sign of [-1, 1]) piece(sign * segOff, seg);
    box(walls, 0, doorWidth, doorHeight, height);
  }
  push(walls, v3(0, height + 0.1, 0), v3(outer / 2, 0.1, outer / 2));
  return { walls, slits };
}

/** Water between each playable disc and its harbor backdrop quay (local +Z behind the island). */
export const HARBOR_CHANNEL = 14;

/** Harbor backdrop frame in the island's local space (client scenery and the sim's crane share it). */
export function harborBackdropFrame(isl: IslandLayout, n: number) {
  const ring = Math.hypot(isl.center.x, isl.center.z);
  const z0 = isl.radius + HARBOR_CHANNEL;
  const hw = Math.max(25, Math.min(60, (ring + z0) * dm.sin(Math.PI / n) - 8));
  return { z0, hw, top: isl.groundY + 0.2 };
}

/** Ship-to-shore crane frame (client `crane()` in props.ts): legs at (±gx, ±gz), beams at lowBeamY and legH. */
export const CRANE = { legH: 28, gx: 8, gz: 8, lowBeamY: 10 };

/**
 * Solid parts of a crane players can build against and climb onto: the four legs, the low side beams
 * and the top girder frame (the boom, struts and machinery up top stay scenery). `base` = leg feet.
 */
export function craneBoxes(base: Vec3, yaw: number): Box[] {
  const { legH: LH, gx, gz, lowBeamY } = CRANE;
  const out: Box[] = [];
  const push = (x: number, y: number, z: number, half: Vec3) => {
    const c = add(base, rotateY(v3(x, 0, z), yaw));
    out.push({ center: v3(c.x, base.y + y, c.z), half, rotY: yaw });
  };
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) push(sx * gx, LH / 2, sz * gz, v3(0.55, LH / 2, 0.55));
  for (const sx of [-1, 1]) {
    push(sx * gx, lowBeamY, 0, v3(0.5, 0.5, gz));
    push(sx * gx, LH, 0, v3(0.6, 0.7, gz + 0.6));
  }
  for (const sz of [-1, 1]) push(0, LH, sz * gz, v3(gx + 0.5, 0.7, 0.55));
  return out;
}

/** The harbor crane behind each island (client: `crane(b, at(hw * 0.55, top, z0 + 9))` in islands.ts). */
export function harborCraneBoxes(islands: readonly IslandLayout[]): Box[] {
  // Many-cluster maps have no backdrop quays (they would stand in the water between clusters).
  if (islands.some((i) => i.cluster !== undefined)) return [];
  return islands.flatMap((isl) => {
    const { z0, hw, top } = harborBackdropFrame(isl, islands.length);
    const yaw = isl.bunker.facingYaw;
    const c = add(isl.center, rotateY(v3(hw * 0.55, 0, z0 + 9), yaw));
    return craneBoxes(v3(c.x, top, c.z), yaw);
  });
}
