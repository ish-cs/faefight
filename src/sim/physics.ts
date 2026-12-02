import * as dm from './dmath';
import RAPIER from '@dimforge/rapier3d-compat';
import { HEAD, PIECES, PLAYER, rampHull, TICK_HZ } from './constants';
import { generatorZone, islandNoBuildZones, potionZone, type NoBuildZone } from './building';
import { bunkerSlitBoxes, bunkerWallBoxes, harborCraneBoxes, VAULT_HALF, type IslandLayout, type MapDef } from './map';
import { defaultPotionShops } from './potions';
import { propColliderDesc, type PropSpawn } from './props';
import type { PieceState, Vec3 } from './types';
import { stepWorld } from './rapierStep';
import { v3 } from './vec';

/** `prop`: a tier A gameplay prop (props.ts): solid for players and shots, never ground for building or support. */
export type HitTarget = { type: 'player'; id: number } | { type: 'piece'; id: number } | { type: 'prop'; id: number } | { type: 'world' };
/** A player walked into a prop this tick (Physics.movePlayer records these for PropSim). */
export type PropPush = { prop: number; player: number; dir: Vec3; speed: number; feetY: number };
/** `part`: for player hits, whether the ray went through the head sphere (HEAD) or just the body. */
export type RayHit = { dist: number; point: Vec3; hit: HitTarget; part?: 'head' | 'body' };
/** Physics.save(): collider handles by entity, and the Rapier world snapshot. */
export type PhysicsSave = {
  world: Uint8Array;
  entities: [number, HitTarget][];
  pieces: [number, number][];
  pieceKinds: [number, PieceState['kind']][];
  players: [number, number][];
  slits: number[];
  /** Standing pier sections: dock id → collider handle. */
  docks?: [number, number][];
  /** Piece base heights, crane anchors and no-build zones (clone() copies them too; a restore without them builds differently). */
  pieceBaseY?: [number, number][];
  anchors?: number[];
  /** Sudden-death doorway barriers' collider handles. */
  barriers?: number[];
  zones?: [string, NoBuildZone[]][];
  dirty: boolean;
  /** gameplay props' query colliders (props.ts), push recording */
  props?: [number, number, PropSpawn][];
  recordPushes?: boolean;
  pushes?: PropPush[];
};

/** Distance along a unit ray to a sphere, or null if it misses. */
export function raySphere(o: Vec3, d: Vec3, c: Vec3, r: number): number | null {
  const ox = o.x - c.x, oy = o.y - c.y, oz = o.z - c.z;
  const b = ox * d.x + oy * d.y + oz * d.z;
  const q = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - q;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  return t >= 0 ? t : q <= 0 ? 0 : null;
}

let initPromise: Promise<void> | null = null;
const ensureInit = () => (initPromise ??= RAPIER.init());

const ISLAND_DEPTH = 12;
/** Sim ticks per second: movePlayer's `desired` is one tick of motion. */
const PUSH_HZ = TICK_HZ;
const CAPSULE_HALF = (PLAYER.height - 2 * PLAYER.radius) / 2;
const quatY = (r: number) => ({ x: 0, y: dm.sin(r / 2), z: 0, w: dm.cos(r / 2) });

/** Station props (generator, vault, shop NPC) as solid boxes: half extents. */
export const PROP_HALF = { generator: v3(0.6, 0.7, 0.6), vault: v3(VAULT_HALF.x, VAULT_HALF.y, VAULT_HALF.z), shop: v3(0.3, 0.9, 0.3) };
/** Center island stations as solid boxes (the shield well is a flat pad: no collider). */
export const CENTER_PROP_HALF = { goldGen: v3(0.6, 0.7, 0.6), supplyGen: v3(0.7, 0.6, 0.7), potionShop: v3(0.3, 0.9, 0.3) };

/** Center stations face the island middle. */
export const centerPropYaw = (p: { x: number; z: number }, c: { x: number; z: number }) => dm.atan2(p.x - c.x, p.z - c.z);

export class Physics {
  private world: RAPIER.World;
  private cc: RAPIER.KinematicCharacterController;
  private entities = new Map<number, HitTarget>();
  private pieces = new Map<number, RAPIER.Collider>();
  /** Collider handles of bunker firing-slit plugs (see raycast `throughSlits`). */
  private readonly slits = new Set<number>();
  private pieceKinds = new Map<number, PieceState['kind']>();
  private pieceBaseY = new Map<number, number>();
  /** Collider handles of static structures that anchor pieces built against them (cranes). */
  private readonly anchors = new Set<number>();
  private players = new Map<number, RAPIER.Collider>();
  /** Tier A props: fixed mirror colliders posed from the sim's prop world (or the snapshot, on clients). */
  private props = new Map<number, { c: RAPIER.Collider; spawn: PropSpawn }>();
  /** The sim turns this on (PropSim): movePlayer then records pushes into props. */
  recordPushes = false;
  private pushes: PropPush[] = [];
  /** Standing pier sections (MapDef.docks) by dock id; a broken one is removed. */
  private docks = new Map<number, RAPIER.Collider>();
  /** Sudden-death doorway barriers (barriers.ts): `world` colliders, but never copied into PropSim's world. */
  private readonly barriers = new Set<number>();
  private dirty = true;
  /** No-build zones by group ('islands', 'potion'), see building.ts. */
  private zones = new Map<string, NoBuildZone[]>();

  private constructor(world?: RAPIER.World) {
    this.world = world ?? new RAPIER.World({ x: 0, y: 0, z: 0 });
    this.cc = this.world.createCharacterController(0.02);
    this.cc.enableAutostep(0.35, 0.2, false);
    this.cc.enableSnapToGround(0.3);
    this.cc.setMaxSlopeClimbAngle((50 * Math.PI) / 180);
  }

  /** Independent copy of the collision world (replay seeking: Match.fork). Same handles, same state. */
  clone(): Physics {
    const snap = this.world.takeSnapshot();
    const world = RAPIER.World.restoreSnapshot(snap);
    if (!world) throw new Error('Physics.clone: Rapier could not restore the world snapshot');
    const ph = new Physics(world);
    const same = (c: RAPIER.Collider) => {
      const copy = world.getCollider(c.handle);
      if (!copy) throw new Error(`Physics.clone: collider ${c.handle} missing from the snapshot`);
      return copy;
    };
    for (const [h, t] of this.entities) ph.entities.set(h, { ...t });
    for (const [id, c] of this.pieces) ph.pieces.set(id, same(c));
    for (const [id, k] of this.pieceKinds) ph.pieceKinds.set(id, k);
    for (const [id, c] of this.players) ph.players.set(id, same(c));
    for (const [id, c] of this.docks) ph.docks.set(id, same(c));
    for (const h of this.slits) ph.slits.add(h);
    for (const [id, y] of this.pieceBaseY) ph.pieceBaseY.set(id, y);
    for (const h of this.anchors) ph.anchors.add(h);
    for (const h of this.barriers) ph.barriers.add(h);
    for (const [g, z] of this.zones) ph.zones.set(g, z.map((x) => ({ ...x, center: { ...x.center }, half: { ...x.half } })));
    for (const [id, x] of this.props) ph.props.set(id, { c: same(x.c), spawn: x.spawn });
    ph.recordPushes = this.recordPushes;
    ph.pushes = this.pushes.map((p) => ({ ...p, dir: { ...p.dir } }));
    ph.dirty = this.dirty;
    return ph;
  }

  /** The collision world as plain data + Rapier's own snapshot bytes (host migration checkpoints: net/checkpoint.ts). */
  save(): PhysicsSave {
    return {
      world: this.world.takeSnapshot(),
      entities: [...this.entities].map(([h, t]) => [h, { ...t }]),
      pieces: [...this.pieces].map(([id, c]) => [id, c.handle]),
      pieceKinds: [...this.pieceKinds],
      players: [...this.players].map(([id, c]) => [id, c.handle]),
      slits: [...this.slits],
      docks: [...this.docks].map(([id, c]) => [id, c.handle]),
      pieceBaseY: [...this.pieceBaseY],
      anchors: [...this.anchors],
      barriers: [...this.barriers],
      zones: [...this.zones].map(([g, z]) => [g, z.map((x) => ({ ...x, center: { ...x.center }, half: { ...x.half } }))]),
      dirty: this.dirty,
      props: [...this.props].map(([id, x]) => [id, x.c.handle, x.spawn]),
      recordPushes: this.recordPushes,
      pushes: this.pushes.map((x) => ({ ...x, dir: { ...x.dir } })),
    };
  }

  /** Inverse of save(): same handles, same state, so the restored world steps exactly like the saved one. */
  static async load(s: PhysicsSave): Promise<Physics> {
    await ensureInit();
    const world = RAPIER.World.restoreSnapshot(s.world);
    if (!world) throw new Error('Physics.load: Rapier could not restore the world snapshot');
    const ph = new Physics(world);
    const col = (h: number) => {
      const c = world.getCollider(h);
      if (!c) throw new Error(`Physics.load: collider ${h} missing from the snapshot`);
      return c;
    };
    for (const [h, t] of s.entities) ph.entities.set(h, { ...t });
    for (const [id, h] of s.pieces) ph.pieces.set(id, col(h));
    for (const [id, k] of s.pieceKinds) ph.pieceKinds.set(id, k);
    for (const [id, h] of s.players) ph.players.set(id, col(h));
    for (const h of s.slits) ph.slits.add(h);
    for (const [id, h, spawn] of s.props ?? []) ph.props.set(id, { c: col(h), spawn });
    ph.recordPushes = s.recordPushes ?? false;
    ph.pushes = (s.pushes ?? []).map((x) => ({ ...x, dir: { ...x.dir } }));
    for (const [id, h] of s.docks ?? []) ph.docks.set(id, col(h));
    for (const [id, y] of s.pieceBaseY ?? []) ph.pieceBaseY.set(id, y);
    for (const h of s.anchors ?? []) ph.anchors.add(h);
    for (const h of s.barriers ?? []) ph.barriers.add(h);
    for (const [g, z] of s.zones ?? []) ph.zones.set(g, z.map((x) => ({ ...x, center: { ...x.center }, half: { ...x.half } })));
    ph.dirty = s.dirty;
    return ph;
  }

  /** Free the WASM-side world (it is never garbage collected). The instance is unusable afterwards. */
  dispose(): void {
    this.world.free();
  }


  /** A full map, or (tests) bare player islands with no center island or cover. */
  static async create(mapOrIslands: MapDef | IslandLayout[]): Promise<Physics> {
    await ensureInit();
    const def: Pick<MapDef, 'islands' | 'statics' | 'centers'> & { center: MapDef['center'] | null } = Array.isArray(mapOrIslands)
      ? { islands: mapOrIslands, statics: [], center: null }
      : mapOrIslands;
    const centers = def.center ? def.centers ?? [def.center] : [];
    const ph = new Physics();
    ph.setNoBuildZones('islands', [
      ...def.islands.flatMap(islandNoBuildZones),
      ...centers.flatMap((c) => [generatorZone(c.goldGen, centerPropYaw(c.goldGen, c.center)),
        generatorZone(c.supplyGen, centerPropYaw(c.supplyGen, c.center))]),
    ]);
    ph.setPotionShops(centers.length ? centers.map((c) => c.potionShop) : defaultPotionShops().map((s) => s.pos));
    const disc = (center: Vec3, radius: number, groundY: number) => {
      const desc = RAPIER.ColliderDesc.cylinder(ISLAND_DEPTH / 2, radius)
        .setTranslation(center.x, groundY - ISLAND_DEPTH / 2, center.z);
      ph.track(ph.world.createCollider(desc), { type: 'world' });
    };
    for (const c of centers) {
      disc(c.center, c.radius, c.groundY);
      for (const key of ['goldGen', 'supplyGen', 'potionShop'] as const) {
        const p = c[key], h = CENTER_PROP_HALF[key];
        ph.addStaticBox(v3(p.x, p.y + h.y, p.z), h, centerPropYaw(p, c.center));
      }
    }
    // Built-in cover: solid and indestructible (a `world` hit, like the islands and bunkers).
    for (const b of def.statics) ph.addStaticBox(b.center, b.half, b.rotY);
    for (const isl of def.islands) {
      disc(isl.center, isl.radius, isl.groundY);
      for (const b of bunkerWallBoxes(isl.bunker)) ph.addStaticBox(b.center, b.half, b.rotY);
      // Firing slits: plugged for players, grenades and rockets; bullets and sight rays pass (raycast throughSlits).
      for (const b of bunkerSlitBoxes(isl.bunker)) ph.slits.add(ph.addStaticBox(b.center, b.half, b.rotY).handle);
      for (const key of ['generator', 'vault', 'shop'] as const) {
        const p = isl[key], h = PROP_HALF[key];
        ph.addStaticBox(v3(p.x, p.y + h.y, p.z), h, isl.bunker.facingYaw);
      }
    }
    // Wooden pier sections: ground like the island (support, bridges) until an explosion breaks one (removeDock).
    if (!Array.isArray(mapOrIslands)) for (const d of mapOrIslands.docks ?? []) ph.docks.set(d.id, ph.addStaticBox(d.center, d.half, d.rotY));
    // Harbor cranes: solid, and anchors (a piece touching one is supported, like one on the ground).
    if (Array.isArray(mapOrIslands) || mapOrIslands.template === 'harbor')
      for (const b of harborCraneBoxes(def.islands)) ph.anchors.add(ph.addStaticBox(b.center, b.half, b.rotY).handle);
    for (const s of (Array.isArray(mapOrIslands) ? [] : mapOrIslands.props ?? [])) ph.addProp(s);
    return ph;
  }

  /** A prop's mirror collider at its spawn pose. */
  addProp(s: PropSpawn): void {
    const desc = propColliderDesc(s.kind).setTranslation(s.pos.x, s.pos.y, s.pos.z)
      .setRotation({ x: s.rot[0], y: s.rot[1], z: s.rot[2], w: s.rot[3] });
    this.props.set(s.id, { c: this.track(this.world.createCollider(desc), { type: 'prop', id: s.id }), spawn: s });
  }

  /** Move prop `id`'s mirror collider (sim: after each prop step; client: from snapshots). */
  setPropPose(id: number, pos: Vec3, rot: { x: number; y: number; z: number; w: number }): void {
    const p = this.props.get(id);
    if (!p) return;
    const t = p.c.translation(), r = p.c.rotation();
    if (t.x === pos.x && t.y === pos.y && t.z === pos.z && r.x === rot.x && r.y === rot.y && r.z === rot.z && r.w === rot.w) return;
    p.c.setTranslation(pos);
    p.c.setRotation(rot);
    this.dirty = true;
  }

  /** Client: pose every prop from a snapshot's `props` (displaced ones); the rest go back to their spawn. */
  setPropPoses(poses: { id: number; p: [number, number, number]; q: [number, number, number, number] }[] | undefined): void {
    const moved = new Set<number>();
    for (const x of poses ?? []) { moved.add(x.id); this.setPropPose(x.id, v3(x.p[0], x.p[1], x.p[2]), { x: x.q[0], y: x.q[1], z: x.q[2], w: x.q[3] }); }
    for (const [id, p] of this.props) if (!moved.has(id)) {
      const s = p.spawn;
      this.setPropPose(id, s.pos, { x: s.rot[0], y: s.rot[1], z: s.rot[2], w: s.rot[3] });
    }
  }

  /** Pushes recorded since the last call (PropSim drains these every tick). */
  /** Whether the query world must step before the next query (checkpoint restore puts it back after PropSim replays). */
  get syncPending(): boolean { return this.dirty; }
  set syncPending(d: boolean) { this.dirty = d; }

  takePushes(): PropPush[] {
    const out = this.pushes;
    this.pushes = [];
    return out;
  }

  /** Every static world collider (islands, bunkers, slit plugs, cover, stations): PropSim copies them. */
  forEachStaticCollider(f: (shape: RAPIER.Shape, pos: Vec3, rot: RAPIER.Rotation) => void): void {
    this.world.forEachCollider((c) => {
      // Barriers drop mid-match: PropSim's world never has them (its rebuilds must match the original's); props
      // never get near them anyway (anything in a bunker area is ejected).
      if (this.entities.get(c.handle)?.type !== 'world' || this.barriers.has(c.handle)) return;
      const t = c.translation();
      f(c.shape, v3(t.x, t.y, t.z), c.rotation());
    });
  }

  /** A placed piece's collider (PropSim mirrors pieces into its own world). */
  pieceCollider(id: number): RAPIER.Collider | undefined {
    return this.pieces.get(id);
  }

  private track(c: RAPIER.Collider, t: HitTarget) {
    this.entities.set(c.handle, t);
    this.dirty = true;
    return c;
  }

  private sync() {
    if (!this.dirty) return;
    stepWorld(this.world);
    this.dirty = false;
  }

  setNoBuildZones(group: string, zones: NoBuildZone[]): void {
    this.zones.set(group, zones);
  }

  /** Potion sellers move with the map (and tests/e2e): keep their no-build zones in step. */
  setPotionShops(positions: Vec3[]): void {
    this.setNoBuildZones('potion', positions.map((p) => potionZone(p)));
  }

  noBuildZones(): NoBuildZone[] {
    return [...this.zones.values()].flat();
  }

  addStaticBox(center: Vec3, half: Vec3, rotY: number): RAPIER.Collider {
    const desc = RAPIER.ColliderDesc.cuboid(half.x, half.y, half.z)
      .setTranslation(center.x, center.y, center.z)
      .setRotation(quatY(rotY));
    return this.track(this.world.createCollider(desc), { type: 'world' });
  }

  /** Sudden-death barriers in (barriers.ts). Idempotent: false (nothing added) when they are already up. */
  addBarriers(boxes: { center: Vec3; half: Vec3; rotY: number }[]): boolean {
    if (this.barriers.size) return false;
    for (const b of boxes) this.barriers.add(this.addStaticBox(b.center, b.half, b.rotY).handle);
    return true;
  }

  get barrierCount(): number { return this.barriers.size; }
  /** Pier sections still standing (they are the only static colliders that go away mid-match). */
  get dockCount(): number { return this.docks.size; }

  /** A pier section broke: open water there from now on. Unknown / already gone ids are ignored (idempotent). */
  removeDock(id: number): void {
    const c = this.docks.get(id);
    if (!c) return;
    this.entities.delete(c.handle);
    this.world.removeCollider(c, false);
    this.docks.delete(id);
    this.dirty = true;
  }

  /** Does this oriented box touch a structural anchor (crane leg or beam)? */
  touchesAnchor(center: Vec3, half: Vec3, rotY: number): boolean {
    this.sync();
    let hit = false;
    this.world.intersectionsWithShape(center, quatY(rotY), new RAPIER.Cuboid(half.x, half.y, half.z), (c) => {
      hit = this.anchors.has(c.handle);
      return !hit;
    });
    return hit;
  }

  addPiece(p: PieceState): void {
    const s = PIECES[p.kind];
    let desc: RAPIER.ColliderDesc;
    if (p.kind === 'ramp') {
      const hull = RAPIER.ColliderDesc.convexHull(rampHull());
      if (!hull) throw new Error('Physics.addPiece: ramp convex hull failed');
      desc = hull.setTranslation(p.pos.x, p.pos.y, p.pos.z);
    } else {
      desc = RAPIER.ColliderDesc.cuboid(s.w / 2, s.h / 2, s.d / 2).setTranslation(p.pos.x, p.pos.y + s.h / 2, p.pos.z);
    }
    desc.setRotation(quatY(p.rotY));
    this.pieces.set(p.id, this.track(this.world.createCollider(desc), { type: 'piece', id: p.id }));
    this.pieceKinds.set(p.id, p.kind);
    this.pieceBaseY.set(p.id, p.pos.y);
  }

  removePiece(id: number): void {
    const c = this.pieces.get(id);
    if (!c) return;
    this.entities.delete(c.handle);
    this.world.removeCollider(c, false);
    this.pieces.delete(id);
    this.pieceKinds.delete(id);
    this.pieceBaseY.delete(id);
    this.dirty = true;
  }

  pieceKind(id: number): PieceState['kind'] | undefined {
    return this.pieceKinds.get(id);
  }

  /** Height of a piece's top (its base + kind height), or undefined if it's gone. */
  pieceTop(id: number): number | undefined {
    const y = this.pieceBaseY.get(id), k = this.pieceKinds.get(id);
    return y === undefined || !k ? undefined : y + PIECES[k].h;
  }

  addPlayer(id: number, pos: Vec3): void {
    const desc = RAPIER.ColliderDesc.capsule(CAPSULE_HALF, PLAYER.radius)
      .setTranslation(pos.x, pos.y + PLAYER.height / 2, pos.z);
    this.players.set(id, this.track(this.world.createCollider(desc), { type: 'player', id }));
  }

  removePlayer(id: number): void {
    const c = this.players.get(id);
    if (!c) return;
    this.entities.delete(c.handle);
    this.world.removeCollider(c, false);
    this.players.delete(id);
    this.dirty = true;
  }

  /** Teleport a player (feet position). */
  setPlayerPos(id: number, pos: Vec3): void {
    const c = this.mustPlayer(id);
    c.setTranslation({ x: pos.x, y: pos.y + PLAYER.height / 2, z: pos.z });
    this.dirty = true;
  }

  /** Move a player by `desired` (already includes gravity), sliding along obstacles. Returns feet position. */
  movePlayer(id: number, desired: Vec3): { pos: Vec3; grounded: boolean } {
    this.sync();
    const c = this.mustPlayer(id);
    this.cc.computeColliderMovement(c, desired);
    const m = this.cc.computedMovement();
    const t = c.translation();
    if (this.recordPushes && this.props.size) this.notePushes(id, t, desired);
    const next = { x: t.x + m.x, y: t.y + m.y, z: t.z + m.z };
    c.setTranslation(next);
    this.dirty = true;
    return { pos: v3(next.x, next.y - PLAYER.height / 2, next.z), grounded: this.cc.computedGrounded() };
  }

  private notePushes(id: number, t: Vec3, desired: Vec3) {
    const h = Math.hypot(desired.x, desired.z);
    if (h < 1e-3) return;
    const dir = v3(desired.x / h, 0, desired.z / h);
    for (let i = 0; i < this.cc.numComputedCollisions(); i++) {
      const col = this.cc.computedCollision(i);
      const hit = col?.collider ? this.entities.get(col.collider.handle) : undefined;
      if (hit?.type !== 'prop' || this.pushes.some((p) => p.prop === hit.id && p.player === id)) continue;
      const pc = col!.collider!.translation();
      const tx = pc.x - t.x, tz = pc.z - t.z, tl = Math.hypot(tx, tz) || 1;
      if ((tx * dir.x + tz * dir.z) / tl < 0.2) continue;
      // desired is per tick; speed in m/s at the sim's fixed step
      this.pushes.push({ prop: hit.id, player: id, dir, speed: h * PUSH_HZ, feetY: t.y - PLAYER.height / 2 });
    }
  }

  /** Like movePlayer, but leaves the collider where it was (client render-time extrapolation). */
  peekMovePlayer(id: number, desired: Vec3): { pos: Vec3; grounded: boolean } {
    this.sync();
    const c = this.mustPlayer(id);
    this.cc.computeColliderMovement(c, desired);
    const m = this.cc.computedMovement();
    const t = c.translation();
    return { pos: v3(t.x + m.x, t.y + m.y - PLAYER.height / 2, t.z + m.z), grounded: this.cc.computedGrounded() };
  }

  hasPlayer(id: number): boolean {
    return this.players.has(id);
  }

  /** `throughSlits`: bullets and line of sight pass bunker firing slits; everything else (explosives) is stopped. */
  raycast(origin: Vec3, dir: Vec3, maxDist: number, ignorePlayer?: number, throughSlits = false): RayHit | null {
    this.sync();
    const ray = new RAPIER.Ray(origin, dir);
    const exclude = ignorePlayer !== undefined ? this.players.get(ignorePlayer) : undefined;
    const h = this.world.castRay(ray, maxDist, true, undefined, undefined, exclude, undefined,
      throughSlits ? (c) => !this.slits.has(c.handle) : undefined);
    if (!h) return null;
    const t = h.timeOfImpact;
    const hit = this.entities.get(h.collider.handle) ?? { type: 'world' as const };
    const out: RayHit = { dist: t, point: v3(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t), hit };
    if (hit.type === 'player') {
      // The head sphere sits inside the capsule's top: the capsule is always hit first, so it's a headshot
      // when the same ray also passes through the head just behind that entry point.
      const c = h.collider.translation();
      const head = raySphere(origin, dir, v3(c.x, c.y - PLAYER.height / 2 + HEAD.y, c.z), HEAD.r);
      out.part = head !== null && head - t < HEAD.r * 2 ? 'head' : 'body';
    }
    return out;
  }

  /** Like raycast, but players are ignored (only the world and pieces): lag compensation tests them itself. */
  /** Shots against everything but players (lag-compensated hits test players separately); passes firing slits. */
  raycastStatic(origin: Vec3, dir: Vec3, maxDist: number, throughSlits = true): RayHit | null {
    this.sync();
    const h = this.world.castRay(new RAPIER.Ray(origin, dir), maxDist, true, undefined, undefined, undefined, undefined,
      (c) => this.entities.get(c.handle)?.type !== 'player' && !(throughSlits && this.slits.has(c.handle)));
    if (!h) return null;
    const t = h.timeOfImpact;
    return { dist: t, point: v3(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t), hit: this.entities.get(h.collider.handle) ?? { type: 'world' } };
  }

  /** Top surface y under (x, z) ignoring players, or null over open water. */
  isGroundAt(x: number, z: number): number | null {
    return this.surfaceBelow(x, 60, z, 120);
  }

  /** First non-player surface hit going straight down from (x, yFrom, z) within maxDrop, or null. */
  surfaceBelow(x: number, yFrom: number, z: number, maxDrop: number): number | null {
    return this.probeDown(x, yFrom, z, maxDrop)?.y ?? null;
  }

  /**
   * Like surfaceBelow, but also reports what was hit. `solid`: a start point inside a collider hits it
   * at once (y = yFrom) instead of passing through to its far face.
   */
  probeDown(x: number, yFrom: number, z: number, maxDrop: number, ignorePiece?: number, solid = false): { y: number; hit: HitTarget } | null {
    this.sync();
    const ray = new RAPIER.Ray({ x, y: yFrom, z }, { x: 0, y: -1, z: 0 });
    const own = ignorePiece !== undefined ? this.pieces.get(ignorePiece) : undefined;
    const h = this.world.castRay(ray, maxDrop, solid, undefined, undefined, own, undefined,
      (c) => { const t = this.entities.get(c.handle)?.type; return t !== 'player' && t !== 'prop'; }); // props are never ground
    if (!h) return null;
    return { y: yFrom - h.timeOfImpact, hit: this.entities.get(h.collider.handle) ?? { type: 'world' } };
  }

  /** Everything overlapping an oriented box. */
  overlapsBox(center: Vec3, half: Vec3, rotY: number): HitTarget[] {
    this.sync();
    const out: HitTarget[] = [];
    this.world.intersectionsWithShape(center, quatY(rotY), new RAPIER.Cuboid(half.x, half.y, half.z), (c) => {
      out.push(this.entities.get(c.handle) ?? { type: 'world' });
      return true;
    });
    return out;
  }

  private mustPlayer(id: number) {
    const c = this.players.get(id);
    if (!c) throw new Error(`Physics: no player ${id}`);
    return c;
  }
}
