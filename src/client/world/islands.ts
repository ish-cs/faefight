import * as THREE from 'three/webgpu';
import { runSteps } from './steps';
import { overDock } from '../../sim/docks';
import { float, luminance, max, mix, normalMap, positionWorld, smoothstep, texture, uv, vec2, vec3 } from 'three/tsl';
import { bunkerSlitBoxes, bunkerWallBoxes, centerOfCode, clusterOf, harborBackdropFrame, type IslandLayout, mapCenters, type MapDef, type StaticBox } from '../../sim/map';
import { ClusterLod, type Disc } from './clusterLod';
import { PROP_HALF } from '../../sim/physics';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { registerDistanceCull, SHADOW_ONLY_FIRST_LAYER, SHADOW_ONLY_LAYER, TINY_CASTER_LAYER } from './lod';
import { buildCenter, centerDefs, paintedTopMaterial } from './center';
import { boxUV, mat, StaticBatch } from './geo';
import { barrierProp, containerCover, containerLite, reefer, rtg } from './mapProps';
import { CONTAINER_COLORS, mats } from './materials';
import { bollard, container, containerStack, crane, drums, generatorProp, lightMast, pallet, palm, shopProp, vaultProp, warehouse } from './props';
import { ISLAND_DECOR } from './decor';
import { dressFlags } from './cloth';
import { buildBeach, dressHarbor, dressIslandDetail, scatterHarbor, scatterIsland } from './detail';
import { dressBackdrop, dressIsland } from './dressing';
import type { Scatter } from './scatter';
import { centerPlacements, islandPlacements, quayClusters, quayFrame } from './clusters';
import type { PropLayer } from './propLayer';
import { pbrAlbedo, pbrSample, worldNoise, worldNoise2 } from './pbr';
import { applyWet } from './wetness';
import { type Footprint, islandSurface, makeRng, yardTopTex } from './textures';
import { raycastProxies } from './raycastProxy';
import { bendQuayModule, structureGeo } from './structureModel';

const UNLIT_BOOST = 2.6;
const QUAY_DEPTH = 14; // how far the quay walls go below y=0 (never visible past the water)
const TYRE = new THREE.TorusGeometry(0.34, 0.13, 8, 14);

function labelSprite(text: string, bg: string): THREE.Sprite {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 64;
  const g = c.getContext('2d');
  if (!g) throw new Error('[world/islands] 2D canvas context unavailable');
  g.fillStyle = bg;
  g.beginPath(); g.roundRect(8, 8, 240, 48, 24); g.fill();
  g.fillStyle = '#fff';
  g.font = '600 28px "Helvetica Neue", Helvetica, Arial, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, 128, 33);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const m = new THREE.SpriteNodeMaterial({ map: tex, transparent: true, depthWrite: false });
  m.color.setScalar(UNLIT_BOOST);
  const s = new THREE.Sprite(m);
  s.scale.set(1.5, 0.375, 1);
  // a 1.5 m label is a few unreadable pixels past ~90 m: one draw (own texture) saved per far label
  s.userData.lod = registerDistanceCull(s, 90, { center: s.position, radius: 1 });
  return s;
}

/**
 * Island slab: a trowelled-concrete scan (Poly Haven Brushed Concrete, repainted from its luminance) in world space
 * with three scales of macro variation, blended with gravel / sand / grass-ground sets by the decor mask (edges broken
 * up by noise + the scan's own relief, sand spilling into the slab's low spots), glossy puddles, then the painted
 * overlay (markings worn through where the slab is pitted, joints, stains, drains, litter) and a damp, darker band
 * toward the quay edge.
 */
function islandTopMaterial(R: number) {
  // Texture budget: a WebGPU fragment stage may bind 16 textures; ultra is at 15 (env probe, 4 shadow cascades,
  // wetness, apron/gravel albedo + normal, sand + grass albedo, masks, overlay, noise): over 16 the pipeline fails and
  // the slab vanishes (shoot ultra after touching this). GPU: the slab covers most of the screen, keep fetches lean.
  const surf = islandSurface(R, ISLAND_DECOR);
  const m = new THREE.MeshStandardNodeMaterial();
  m.name = 'islandTop';
  const w = positionWorld.xz;
  // no texture bombing on the apron (GPU budget: −3 fetches over most of the screen); the three macro noises below
  // and the decor already hide its 2.6 m repeat
  const con = pbrSample('apron', w.div(2.6), false, true);
  const grv = pbrSample('gravel', w.div(1.6), true, true);
  const snd = pbrSample('sand', w.div(2.2), true, true);
  const grass = pbrAlbedo('grass', w.div(2.6));
  const mk = texture(surf.masks, uv()); // r sand, g grass, b standing water, a gravel
  const halo = texture(surf.masks, uv()).level(float(3)); // ~0.7 m/texel: a wide soft halo around the beds
  // the scan's relief (luminance ≈ 1 on average): trowel ridges / pits drive edge breakup, paint wear, roughness
  const conL = luminance(con.albedo).div(0.13);
  // GPU budget: the slab covers most of the screen; noises share fetches (r + g of one sample) and the overlay is
  // sampled once (each worldNoise / texture() call is its own fetch)
  const n08 = worldNoise2(0.8), n03 = worldNoise2(0.03), n16 = worldNoise2(0.16), ovS = ov(surf);
  const edgeN = n08.r.sub(0.5);
  const gk = smoothstep(0.3, 0.6, mk.a.add(edgeN.mul(0.5)));
  const ks = smoothstep(0.3, 0.6, mk.r.add(edgeN.mul(0.45)).add(luminance(snd.albedo).div(0.181).sub(1).mul(0.12)));
  const kg = smoothstep(0.3, 0.6, mk.g.add(edgeN.mul(0.5)));
  // macro: ~33 m warm/cool drift and brightness, ~6 m brightness (no visible repeat of the 2.6 m tile)
  const m1 = n03.r, m2 = n16.g, m3 = n03.g;
  // a little of the scan's own hue (brown aggregate, rust spots) over a neutral warm grey
  const hue = con.albedo.div(luminance(con.albedo).max(1e-3)).pow(vec3(0.35, 0.35, 0.35));
  let alb: THREE.Node<'vec3'> = vec3(0.3, 0.3, 0.295).mul(hue).mul(conL.pow(0.9)).mul(mix(float(0.84), float(1.1), m1)).mul(mix(float(0.86), float(1.07), m2));
  alb = alb.mul(mix(vec3(1.03, 1.0, 0.95), vec3(0.97, 0.98, 1.0), m3));
  // traffic grime: soft dark-brown patches a few metres across, darkest in the slab's pits
  const grime = smoothstep(0.5, 0.78, n16.r).mul(smoothstep(1.25, 0.7, conL).mul(0.5).add(0.5));
  alb = mix(alb, alb.mul(vec3(0.66, 0.6, 0.52)), grime.mul(0.42));
  // sand blown into the slab's low spots near the beds
  const spill = smoothstep(0.04, 0.35, halo.r).mul(smoothstep(1.05, 0.8, conL)).mul(float(1).sub(ks));
  alb = mix(alb, snd.albedo.mul(1.9), spill.mul(0.7));
  alb = mix(alb, grv.albedo.mul(vec3(0.9, 0.88, 0.84)), gk);
  alb = mix(alb, snd.albedo.mul(2.1), ks);
  alb = mix(alb, grass.mul(1.25), kg);
  const wet = mk.b;
  alb = alb.mul(mix(float(1), float(0.45), wet));
  // overlay paint / stains: thinner where the slab is pitted (worn markings), shaded by the slab's relief
  const ovA = ovS.a.mul(conL.mul(1.6).sub(0.45).clamp(0.3, 1)).mul(float(1).sub(gk.mul(0.6)));
  alb = mix(alb, ovS.rgb.mul(conL.pow(0.5)), ovA);
  // spray zone: the last ~1.5 m toward the quay edge stays damp (darker, glossier, patchy)
  const r = uv().sub(0.5).length().mul(2 * R);
  const damp = smoothstep(R - 1.6, R - 0.1, r).mul(n08.g.mul(0.6).add(0.4)).add(smoothstep(0.06, 0.4, halo.b).mul(0.35)).clamp(0, 1).mul(float(1).sub(wet));
  alb = alb.mul(mix(float(1), float(0.74), damp));
  m.colorNode = alb;
  let nrm = mix(con.normal, grv.normal, gk);
  // sand: the gravel's grain, flattened (no sand normal map: one fetch + one binding less)
  nrm = mix(nrm, mix(grv.normal, vec3(0.5, 0.5, 1), 0.55), ks);
  nrm = mix(nrm, vec3(0.5, 0.5, 1), kg.mul(0.5));
  nrm = mix(nrm, vec3(0.5, 0.5, 1), wet.mul(0.9));
  m.normalNode = normalMap(nrm, vec2(1.2, 1.2));
  // concrete: trowel-polished ridges smoother than the pits, sealed / traffic-worn areas vs. dusty open slab
  let rough: THREE.Node<'float'> = float(0.9).sub(conL.sub(1).mul(0.18)).add(m2.sub(0.5).mul(0.16)).sub(grime.mul(0.12));
  rough = mix(rough, float(0.95), max(gk, max(ks, spill)));
  rough = mix(rough, float(0.92), kg);
  rough = mix(rough, float(0.5), damp);
  rough = mix(rough, float(0.04), smoothstep(0.35, 0.8, wet));
  m.roughnessNode = mix(rough, float(0.7), ovA.mul(0.6)).clamp(0.03, 1);
  m.metalnessNode = float(0);
  m.aoNode = mix(float(1), float(0.8), max(gk.mul(0.6), kg)).mul(mix(float(0.82), float(1), smoothstep(0.55, 1, conL)));
  return applyWet(m, { puddles: true });
}
const ov = (surf: ReturnType<typeof islandSurface>) => texture(surf.overlay, uv());


export type IslandsOut = { collidables: THREE.Object3D[]; root: THREE.Group; clusterLod?: ClusterLod };

/** Island-local XZ footprints of island 0's built-in cover (identical on every island). */
function coverBays(isl: IslandLayout, statics: StaticBox[]): Footprint[] {
  const yaw = isl.bunker.facingYaw, c = Math.cos(yaw), s = Math.sin(yaw);
  return statics.filter((b) => b.island === isl.index).map((b) => {
    const dx = b.center.x - isl.center.x, dz = b.center.z - isl.center.z;
    // inverse of rotation.y = yaw
    return { x: dx * c - dz * s, z: dx * s + dz * c, hx: b.half.x, hz: b.half.z };
  });
}

/** The island surface mask (R sand, G grass, B puddles) on the CPU, for scattering grass where the ground shows it. */
export function islandMask(isl: IslandLayout) {
  const s = islandSurface(isl.radius, ISLAND_DECOR);
  return { data: s.maskData, size: s.maskSize, R: isl.radius };
}

/** Build in one go (labs, tests). The game uses buildIslandsSteps through World.setMapAsync. */
export function buildIslands(def: MapDef, teamColors: number[], scatter?: Scatter, dock?: PropLayer): IslandsOut {
  return runSteps(buildIslandsSteps(def, teamColors, scatter, dock));
}

/** buildIslands in steps: yields after each island and between the big merges, so loading can paint in between. */
/**
 * Big ring maps (more than 8 islands): the islands that get full decoration (scatter, dock clutter, grass, pebbles):
 * the focus island (the local player's) and DETAIL_REACH neighbours either side round the ring. The rest keep
 * their slab, quay, bunker, stations and cover (everything gameplay needs), bare. null = every island (≤8: today).
 */
export const DETAIL_REACH = 5;
export function detailIslandSet(n: number, focus: number, islands?: readonly IslandLayout[]): Set<number> | null {
  if (n <= 8) return null;
  // Many-cluster maps: the focus island's cluster and the clusters next to it (centres within 1.25 × the closest pair).
  const near = islands?.length && islands[0].cluster !== undefined ? nearClusters(islands, islands[Math.min(focus, islands.length - 1)].cluster ?? 0) : null;
  if (near) return new Set(islands!.filter((i) => near.has(i.cluster ?? 0)).map((i) => i.index));
  const out = new Set<number>();
  for (let d = -DETAIL_REACH; d <= DETAIL_REACH; d++) out.add((((focus + d) % n) + n) % n);
  return out;
}

/** Clusters whose middle is within 1.25 × the closest cluster spacing of cluster `k`'s (incl. k). */
export function nearClusters(islands: readonly IslandLayout[], k: number): Set<number> {
  const mid = new Map<number, { x: number; z: number; n: number }>();
  for (const i of islands) {
    const m = mid.get(i.cluster ?? 0) ?? { x: 0, z: 0, n: 0 };
    m.x += i.center.x; m.z += i.center.z; m.n++;
    mid.set(i.cluster ?? 0, m);
  }
  const pts = [...mid].map(([c, m]) => ({ c, x: m.x / m.n, z: m.z / m.n }));
  let gap = Infinity;
  for (const a of pts) for (const b of pts) if (a !== b) gap = Math.min(gap, Math.hypot(a.x - b.x, a.z - b.z));
  const me = pts.find((p) => p.c === k) ?? pts[0];
  return new Set(pts.filter((p) => Math.hypot(p.x - me.x, p.z - me.z) <= gap * 1.25).map((p) => p.c));
}

export function* buildIslandsSteps(def: MapDef, teamColors: number[], scatter?: Scatter, dock?: PropLayer, detail: Set<number> | null = null): Generator<void, IslandsOut> {
  const map = def.islands;
  const yard = def.template === 'yard';
  const clustered = !!def.centers;
  const root = new THREE.Group();
  root.name = 'islands';
  const collidables: THREE.Object3D[] = [];
  const dress = new StaticBatch({ stress: true }); // non-colliding decoration
  const solid = new StaticBatch(); // bunker walls + barriers: match sim colliders exactly
  // baked bunkers + quay rim (draw only) and, when baked, the bunker boxes again as invisible camera/aim ray targets:
  // the baked meshes are ~3× the triangles, and rays never need the bevels or the rim beam
  const baked = new StaticBatch(), rayOnly = new StaticBatch();
  const rimRays: THREE.BufferGeometry[] = [];
  const M = mats();
  const n = map.length;
  const R = map[0].radius;
  const groundY = map[0].groundY;

  // harbor: main's PBR slab with sand/grass/puddle decor; yard: painted asphalt (lanes + container bays) on asphalt PBR
  const topMat = yard ? paintedTopMaterial('islandTop', yardTopTex(R, coverBays(map[0], def.statics)), 'asphalt', R) : islandTopMaterial(R);
  const wallMat = M.seawall;
  // baked structures (structureModel.ts): bunker visual mesh + the rim's capping beam / wall face as 16 bent modules
  // per island down to 0.6 m below the waterline; the old cylinder only continues below them. null = old visuals.
  const bunkerGeo = structureGeo('bunker');
  const quayFlat = structureGeo('quay');
  const quayMod = quayFlat ? bendQuayModule(quayFlat, R, groundY) : null;
  quayMod?.computeBoundingBox();
  const wallTop = quayMod ? quayMod.boundingBox!.min.y : groundY;
  const QUAY_MODS = 16; // 8 of the rim's 128 segments each
  const wallGeo = new THREE.CylinderGeometry(R, R, wallTop + QUAY_DEPTH, 128, 1, true);
  {
    const uvA = wallGeo.getAttribute('uv');
    const rep = Math.round((2 * Math.PI * R) / 6);
    for (let i = 0; i < uvA.count; i++) uvA.setX(i, uvA.getX(i) * rep);
  }
  const topGeo = new THREE.CircleGeometry(R, 128).rotateX(-Math.PI / 2);

  // Many-cluster maps: each cluster's static content goes into its own group + batches, so ClusterLod can swap a
  // far cluster for a cheap stand-in. One cluster: the root and the map-wide batches above (today's scene exactly).
  // Slabs and quay walls stay map-wide (2 draws, light): the stand-in covers the rim band the baked quay modules fill.
  const per = Array.from({ length: clustered ? mapCenters(def).length : 1 }, (_, k) => {
    if (!clustered) return { group: root, dress, solid, baked };
    const group = new THREE.Group();
    group.name = `cluster${k}`;
    root.add(group);
    return { group, dress: new StaticBatch({ stress: true }), solid: new StaticBatch(), baked: new StaticBatch() };
  });
  const tops: THREE.BufferGeometry[] = [], walls: THREE.BufferGeometry[] = [];
  yield;
  for (const isl of map) {
    const { group, dress, solid, baked } = per[clusterOf(isl)];
    const yaw = isl.bunker.facingYaw;
    const L = new THREE.Matrix4().compose(new THREE.Vector3(isl.center.x, 0, isl.center.z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1));
    const rng = makeRng(101 + isl.index * 977);

    // --- playable disc: exactly the sim's flat cylinder (radius R, top at groundY)
    // every island's slab and quay wall merge into one mesh each (built after the loop): 2 draws instead of 2 × n
    tops.push(topGeo.clone().applyMatrix4(new THREE.Matrix4().compose(new THREE.Vector3(isl.center.x, groundY, isl.center.z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1))));
    walls.push(wallGeo.clone().translate(isl.center.x, (wallTop - QUAY_DEPTH) / 2, isl.center.z));
    if (quayMod) {
      // module k spans rim angles [k, k + 1] · 2π / 16, the same vertices as the slab's 128-gon edge (CircleGeometry)
      const Q = new THREE.Matrix4().compose(new THREE.Vector3(isl.center.x, 0, isl.center.z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1));
      // casts like the bunkers so both share one mesh (one draw per pass; its shadow falls on the open water)
      for (let k = 0; k < QUAY_MODS; k++) baked.add(M.structure, quayMod, Q.clone().multiply(mat(0, 0, 0, 0, ((k + 0.5) * 2 * Math.PI) / QUAY_MODS, 0)));
      rimRays.push(new THREE.CylinderGeometry(R, R, groundY + QUAY_DEPTH, 128, 1, true).translate(isl.center.x, (groundY - QUAY_DEPTH) / 2, isl.center.z));
    }

    // fenders hang on the outside of the wall (outside the disc): rubber blocks (harbor) or tyres (yard).
    // The mooring bollards on the coping are breakable cosmetics now (cosmetics.ts).
    const fenders = Math.round((2 * Math.PI * R) / 6);
    for (let k = 0; k < fenders; k++) {
      const a = (k / fenders) * Math.PI * 2;
      const m = L.clone().multiply(mat(Math.sin(a) * (R + 0.12), groundY - 0.85, Math.cos(a) * (R + 0.12), 0, a, 0));
      // none where the pier meets the wall (its piles and stringers are there)
      if ((def.docks ?? []).some((d) => d.island === isl.index && overDock(d, { x: m.elements[12], z: m.elements[14] }, 0.5))) continue;
      if (yard) dress.add(M.rubber, TYRE, m.multiply(mat(0, 0, 0.06)), 0xffffff, true);
      else dress.add(M.rubber, new THREE.BoxGeometry(0.4, 1.3, 0.26), m, 0xffffff, true);
    }

    // --- bunker: concrete boxes identical to bunkerWallBoxes
    const b = isl.bunker;
    const BL = new THREE.Matrix4().compose(new THREE.Vector3(b.center.x, groundY, b.center.z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1));
    if (bunkerGeo) baked.add(M.structure, bunkerGeo, BL); // baked: the exact union of the same boxes + interior floor
    for (const bx of bunkerWallBoxes(b)) {
      const m = mat(bx.center.x, bx.center.y, bx.center.z, 0, bx.rotY, 0);
      (bunkerGeo ? rayOnly : solid).add(M.concrete, boxUV(bx.half.x * 2, bx.half.y * 2, bx.half.z * 2, 3), m, 0xd8d2c4);
    }
    // firing slits: dark steel reveal liners + a thin protruding frame on both faces (decor only, opening untouched)
    for (const sl of bunkerSlitBoxes(b)) {
      const thinX = sl.half.x < sl.half.z; // wall thickness axis in the box frame
      const w = (thinX ? sl.half.z : sl.half.x) * 2, h = sl.half.y * 2, t = (thinX ? sl.half.x : sl.half.z) * 2;
      // slit frame: X = along the slit, Z = through the wall
      const S = mat(sl.center.x, sl.center.y, sl.center.z, 0, sl.rotY + (thinX ? Math.PI / 2 : 0), 0);
      const add = (geo: THREE.BufferGeometry, x: number, y: number, z: number) => dress.add(M.steel, geo, S.clone().multiply(mat(x, y, z)), 0x4a5056, false);
      for (const sy of [-1, 1]) add(new THREE.BoxGeometry(w, 0.004, t), 0, sy * (h / 2 + 0.002), 0); // sill + head liners
      for (const sx of [-1, 1]) add(new THREE.BoxGeometry(0.004, h, t), sx * (w / 2 + 0.002), 0, 0); // jamb liners
      const f = 0.05, lip = 0.025;
      for (const sz of [-1, 1]) {
        const z = sz * (t / 2 + lip / 2);
        for (const sy of [-1, 1]) add(new THREE.BoxGeometry(w + 2 * f, f, lip), 0, sy * (h / 2 + f / 2), z);
        for (const sx of [-1, 1]) add(new THREE.BoxGeometry(f, h, lip), sx * (w / 2 + f / 2), 0, z);
      }
    }
    dress.add(M.slab, boxUV(9, 0.04, 9, 3), BL.clone().multiply(mat(0, 0.02, 0)), 0xe6e0d2, false);
    if (!bunkerGeo) dress.add(M.matte, new THREE.PlaneGeometry(4, 4).rotateX(-Math.PI / 2), BL.clone().multiply(mat(0, 0.045, 0)), 0x8f8a7f, false);
    // team stripe painted on the walls
    const team = teamColors[isl.index % teamColors.length];
    for (const d of [0, Math.PI / 2, -Math.PI / 2, Math.PI]) {
      const DF = BL.clone().multiply(mat(0, 0, 0, 0, d, 0));
      for (const sx of [-1, 1]) dress.add(M.paint, new THREE.PlaneGeometry(1.3, 0.22).rotateY(Math.PI), DF.clone().multiply(mat(sx * 1.6, 1.95, -2.305)), team, false);
    }
    // team plate: into the shared paint bin with the team colour as vertex tint (was its own material + draw)
    const fwd = new THREE.Vector3(-Math.sin(yaw), 0, -Math.cos(yaw));
    const pp = new THREE.Vector3(b.center.x, groundY + 2.4, b.center.z).addScaledVector(fwd, 2.33);
    dress.add(M.paint, new THREE.BoxGeometry(1.2, 0.3, 0.05), new THREE.Matrix4().compose(pp, new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw), new THREE.Vector3(1, 1, 1)), team, false);

    // --- gameplay props: detailed visuals + invisible exact-size collision proxies
    const props = [
      { key: 'generator' as const, build: generatorProp, label: 'GENERATOR', bg: '#b07d00' },
      { key: 'vault' as const, build: vaultProp, label: 'VAULT', bg: '#2a3440' },
      { key: 'shop' as const, build: shopProp, label: 'SHOP', bg: '#0f8478' },
    ];
    for (const p of props) {
      const h = PROP_HALF[p.key], pos = isl[p.key];
      // The vault's door (+Z) faces the bunker centre (it sits against the back wall inside); the others face as before.
      const rot = p.key === 'vault' ? Math.atan2(b.center.x - pos.x, b.center.z - pos.z) : yaw;
      const PB = new THREE.Matrix4().compose(new THREE.Vector3(pos.x, pos.y, pos.z), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rot), new THREE.Vector3(1, 1, 1));
      p.build(dress, PB, new THREE.Vector3(h.x, h.y, h.z));
      const proxy = new THREE.Mesh(new THREE.BoxGeometry(h.x * 2, h.y * 2, h.z * 2), M.matte);
      proxy.position.set(pos.x, pos.y + h.y, pos.z);
      proxy.rotation.y = yaw;
      proxy.visible = false; // raycasts still hit it (Raycaster ignores .visible)
      proxy.name = `proxy:${p.key}`;
      root.add(proxy);
      collidables.push(proxy);
      const s = labelSprite(p.label, p.bg);
      s.position.set(pos.x, pos.y + h.y * 2 + (p.key === 'shop' ? 1.35 : p.key === 'vault' ? 0.35 : 0.55), pos.z);
      group.add(s);
    }

    yield;
    const full = !detail || detail.has(isl.index);
    if (scatter && full) scatterIsland(scatter, isl);
    if (dock && full) {
      // dense dock clusters (clusters.ts): low clutter on the playable disc, full clusters on the backdrop quay
      const G = L.clone().multiply(mat(0, groundY, 0));
      for (const p of islandPlacements(def, isl)) dock.place(p, G, dress);
      if (!clustered) {
        const qf = quayFrame(def, isl);
        const Q = L.clone().multiply(mat(0, qf.top, 0));
        for (const p of quayClusters(qf, 31 + isl.index * 7919)) dock.place(p, Q, dress);
      }
    }
    yield;
    if (full) dressIslandDetail(dress, L, isl);
    yield;
    // Many-cluster maps: no backdrop quays (they would stand in the water between clusters; the sim has no cranes).
    if (yard) {
      if (!clustered) buildYardBackdrop(dress, L, rng, isl, n);
    } else {
      if (!clustered) buildBackdrop(dress, L, rng, isl, n, full ? scatter : undefined);
      if (full) dressIsland(dress, L, isl); // sand/grass-bed pebbles + harbor clutter: harbor only (the yard is bare asphalt)
    }
    yield;
  }

  // built-in cover: container stacks on the player islands, concrete barriers on the center island.
  // Visual hulls fill the sim's boxes exactly; containers get an invisible exact proxy for the camera.
  def.statics.forEach((st, i) => {
    const { dress, solid } = per[st.island >= 0 ? clusterOf(map[st.island]) : centerOfCode(st.island)] ?? per[0];
    const c = new THREE.Vector3(st.center.x, st.center.y, st.center.z), h = new THREE.Vector3(st.half.x, st.half.y, st.half.z);
    if (st.look === 'barrier') {
      barrierProp(solid, dress, new THREE.Matrix4().compose(c, new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), st.rotY), new THREE.Vector3(1, 1, 1)), h);
      return;
    }
    containerCover(dress, c, h, st.rotY, i);
    const proxy = new THREE.Mesh(new THREE.BoxGeometry(h.x * 2, h.y * 2, h.z * 2), M.matte);
    proxy.position.copy(c);
    proxy.rotation.y = st.rotY;
    proxy.visible = false;
    proxy.name = `proxy:cover${i}`;
    root.add(proxy);
    collidables.push(proxy);
  });

  yield;
  // every centre island; dock clutter only on the detailed clusters' centres
  const nearC = clustered && detail ? new Set(map.filter((i) => detail.has(i.index)).map((i) => i.cluster ?? 0)) : null;
  centerDefs(def).forEach((cd, k) => {
    const P = per[k] ?? per[0];
    buildCenter(cd, P.group, P.dress, collidables, wallMat, QUAY_DEPTH, labelSprite);
    if (dock && (!nearC || nearC.has(k))) {
      const C = mat(cd.center.center.x, cd.center.groundY, cd.center.center.z);
      for (const p of centerPlacements(cd)) dock.place(p, C, P.dress);
    }
  });
  if (yard && !clustered) gapCranes(dress, map, groundY, def.center);
  distantIslands(dress, map, clustered ? Math.max(...map.map((i) => Math.hypot(i.center.x, i.center.z))) : undefined);

  const slabs: THREE.Mesh[] = [];
  {
    const top = new THREE.Mesh(mergeGeometries(tops, false)!, topMat);
    top.name = 'islandTops';
    top.receiveShadow = true;
    const wall = new THREE.Mesh(mergeGeometries(walls, false)!, wallMat);
    wall.name = 'quayWalls';
    wall.receiveShadow = true;
    root.add(top, wall);
    // baked rim: rays test the full-height cylinder in rimRays instead of this shortened visual wall (same cost as before)
    slabs.push(...(rimRays.length ? [top] : [top, wall]));
  }
  yield;
  const bunkers: THREE.Mesh[] = [];
  for (const P of per) {
    bunkers.push(...P.solid.build(P.group, 'bunkers', { chunked: true }));
    P.baked.build(P.group, 'structures', { chunked: true });
  }
  const rays = rayOnly.build(root, 'bunkerRays');
  if (rimRays.length) rays.push(new THREE.Mesh(mergeGeometries(rimRays, false)!, wallMat));
  for (const m of rays) { m.visible = false; m.castShadow = false; if (!m.parent) root.add(m); }
  // camera/aim rays test raycast-only per-cell splits, not the map-wide merged draws (raycastProxy.ts): the merged
  // island tops/walls (8 × 384 tris) and bunker walls (3.5k) were tested whole by 2–3 rays every frame
  for (const m of [...slabs, ...bunkers, ...rays]) {
    for (const p of raycastProxies(m, 24)) { if (p !== m) root.add(p); collidables.push(p); }
  }
  yield;
  // static dressing (~50 materials, map-wide merged meshes) + island meshes as one WebGPU render bundle: recorded once per pass,
  // replayed after that (no per-object projection, sort, pipeline lookup or draw encoding). Distance-culled chunks
  // toggle .visible, which a bundle can't follow, so they stay outside it. ?nobundle = A/B (built without).
  // The recorded bundle keeps the GPU objects it drew with (shadow map, bind groups): bundleSubmit.ts records it again
  // whenever one is replaced (live shadow resize, preset change, resolution change) — prod's black world when it didn't.
  const bundle = typeof location !== 'undefined' && location.search.includes('nobundle') ? null : new THREE.BundleGroup();
  if (clustered) {
    // light dressing materials stay one map-wide draw each (per cluster they'd cost a draw per near cluster for little)
    const pooled = StaticBatch.poolLight(per.map((P) => P.dress), dress, CLUSTER_DRESS_MIN_TRIS);
    console.info(`[islands] ${per.length} clusters: ${pooled} light dressing materials pooled map-wide`);
  }
  for (const P of per) P.dress.build(P.group, 'dressing', { chunked: true });
  if (clustered) dress.build(root, 'dressing', { chunked: true }); // pooled light bins + the distant hills
  const clusterLod = clustered ? clusterStandIns(def, per.map((P) => P.group), root, wallTop) : undefined;
  if (bundle) {
    bundle.name = 'staticBundle';
    // dressing + the other static island meshes (tops, walls, bunkers, structures, backdrop): visible, never toggled,
    // opaque, and map-wide (bounding radius ≥ BUNDLE_MIN_R): frustum culling never drops those anyway, while the
    // smaller ones (rock chunks, signs) are often off screen and are cheaper culled than drawn
    for (const o of [...root.children]) {
      const g = (o as THREE.Mesh).geometry;
      // transparent ones (decals, puddles, glow) must draw after the opaque scene, and bundles draw first
      if (!(o as THREE.Mesh).isMesh || !o.visible || o.userData.lod || ((o as THREE.Mesh).material as THREE.Material).transparent) continue;
      if (!g.boundingSphere) g.computeBoundingSphere();
      if (g.boundingSphere!.radius * o.scale.x >= BUNDLE_MIN_R) bundle.add(o);
    }
    // a bundle draws every object it holds in every pass (no culling): the camera can afford that for these map-wide
    // meshes, the shadow cascades can't. So bundled meshes don't cast; a plain twin (same geometry + material) on a
    // shadow-only layer casts instead, culled per cascade as before.
    for (const o of [...bundle.children]) {
      const m = o as THREE.Mesh;
      const L = m.layers.mask;
      const layer = L === 1 ? SHADOW_ONLY_LAYER : L === 1 << TINY_CASTER_LAYER ? SHADOW_ONLY_FIRST_LAYER : -1;
      if (layer < 0) { root.add(m); continue; } // other layer setups (near-cascade-only casters): not bundled
      if (!m.castShadow) continue;
      const twin = new THREE.Mesh(m.geometry, m.material);
      twin.name = `${m.name}#shadow`;
      twin.castShadow = true; twin.receiveShadow = false;
      twin.layers.set(layer);
      twin.position.copy(m.position); twin.quaternion.copy(m.quaternion); twin.scale.copy(m.scale);
      root.add(twin);
      m.castShadow = false;
    }
    root.add(bundle);
  }
  return { collidables, root, clusterLod };
}

/**
 * Per cluster, a cheap stand-in shown instead of its detailed group when the whole cluster is far (clusterLod.ts):
 * each island's rim band (the hidden baked quay modules; slab + wall are map-wide and stay), the centre island as a
 * 24-sided cylinder and the bunkers' exact wall boxes, one merged concrete mesh (the bunkers' material: no new
 * pipeline), casting no shadow.
 */
function clusterStandIns(def: MapDef, groups: THREE.Group[], root: THREE.Group, wallTop: number): ClusterLod {
  const M = mats();
  const cs = mapCenters(def);
  return new ClusterLod(groups.map((detail, k) => {
    const far = new StaticBatch(), discs: Disc[] = [];
    for (const isl of def.islands) {
      if (clusterOf(isl) !== k) continue;
      const { x, z } = isl.center, r = isl.radius, g = isl.groundY;
      discs.push({ x, z, r });
      // the map-wide slab + wall stay; the rim band above wallTop (the baked quay modules, hidden) as an open band
      if (g > wallTop) far.add(M.concrete, new THREE.CylinderGeometry(r, r, g - wallTop, 48, 1, true), mat(x, (g + wallTop) / 2, z), 0xcfc6ae, false);
      for (const bx of bunkerWallBoxes(isl.bunker)) far.add(M.concrete, new THREE.BoxGeometry(bx.half.x * 2, bx.half.y * 2, bx.half.z * 2), mat(bx.center.x, bx.center.y, bx.center.z, 0, bx.rotY, 0), 0xd8d2c4, false);
    }
    // the centre island's own top + wall live in the cluster group: a closed 24-sided stand-in
    const c = cs[k], cg = c.groundY;
    far.add(M.concrete, new THREE.CylinderGeometry(c.radius, c.radius, cg + QUAY_DEPTH, 24), mat(c.center.x, (cg - QUAY_DEPTH) / 2, c.center.z), 0xcfc6ae, false);
    discs.push({ x: c.center.x, z: c.center.z, r: c.radius });
    const g = new THREE.Group();
    g.name = `cluster${k}:far`;
    far.build(g, 'standIn');
    root.add(g);
    return { detail, far: g, discs };
  }));
}

/** Many-cluster maps: a dressing material lighter than this per cluster (average) stays one map-wide draw. */
const CLUSTER_DRESS_MIN_TRIS = 20_000;

/** static island meshes at least this big (bounding radius, m) are drawn from the render bundle (see buildIslandsSteps) */
const BUNDLE_MIN_R = 120;

type Rng = ReturnType<typeof makeRng>;
type At = (x: number, y: number, z: number, ry?: number) => THREE.Matrix4;
type Frame = { at: At; z0: number; z1: number; depth: number; hw: number; top: number };

/** Backdrop quay behind an island (local +Z): front edge z0, half-width hw, deck at `top`. The sim needs it too: the harbor crane there is solid. */
export const backdropFrame = harborBackdropFrame;

/** backdropFrame plus the island-frame transform and depth, for the builders below. */
function frameOf(L: THREE.Matrix4, isl: IslandLayout, n: number): Frame {
  const { z0, hw, top } = backdropFrame(isl, n);
  const depth = 80;
  return { at: (x, y, z, ry = 0) => L.clone().multiply(mat(x, y, z, 0, ry, 0)), z0, z1: z0 + depth, depth, hw, top };
}

/** Quay slab (deck tinted by `deck`) + seawall faces (front + sides) + coping, bollards and fenders. */
function backdropQuay(b: StaticBatch, { at, z0, depth, hw, top }: Frame, deck: number, tyres: boolean) {
  const M = mats();
  {
    const slab = new THREE.PlaneGeometry(2 * hw, depth).rotateX(-Math.PI / 2);
    const u = slab.getAttribute('uv');
    for (let i = 0; i < u.count; i++) u.setXY(i, (u.getX(i) * 2 * hw) / 3, (u.getY(i) * depth) / 3);
    b.add(M.asphalt, slab, at(0, top, z0 + depth / 2), deck, false);
  }
  const face = (w: number) => {
    const g = new THREE.PlaneGeometry(w, top + QUAY_DEPTH);
    const u = g.getAttribute('uv');
    for (let i = 0; i < u.count; i++) u.setXY(i, (u.getX(i) * w) / 6, u.getY(i) * ((top + QUAY_DEPTH) / 16) + (1 - (top + QUAY_DEPTH) / 16));
    return g;
  };
  const wallY = (top - QUAY_DEPTH) / 2;
  b.add(M.seawall, face(2 * hw).rotateY(Math.PI), at(0, wallY, z0), 0xffffff, false);
  b.add(M.seawall, face(depth).rotateY(Math.PI / 2), at(hw, wallY, z0 + depth / 2), 0xffffff, false);
  b.add(M.seawall, face(depth).rotateY(-Math.PI / 2), at(-hw, wallY, z0 + depth / 2), 0xffffff, false);
  // edge: yellow line, bollards, fenders
  b.add(M.paint, new THREE.PlaneGeometry(2 * hw - 1, 0.18).rotateX(-Math.PI / 2), at(0, top + 0.065, z0 + 0.9), 0xe8b81c, false);
  b.add(M.slab, boxUV(2 * hw, 0.08, 1.4, 3), at(0, top + 0.02, z0 + 0.7), 0xffffff, false);
  for (let x = -hw + 3; x < hw - 1; x += 7) bollard(b, at(x, top, z0 + 0.6));
  for (let x = -hw + 2; x < hw; x += 4.5) {
    if (tyres) b.add(M.rubber, TYRE, at(x, top - 0.9, z0 - 0.2));
    else b.add(M.rubber, new THREE.BoxGeometry(0.5, 1.2, 0.25), at(x, top - 0.9, z0 - 0.12));
  }
}

/**
 * Harbor scenery behind each island (local +Z), separated from the playable disc by open water so nothing
 * here can be mistaken for walkable ground or cover.
 */
function buildBackdrop(b: StaticBatch, L: THREE.Matrix4, rng: Rng, isl: IslandLayout, n: number, scatter?: Scatter) {
  const F = frameOf(L, isl, n);
  const { at, z0, hw, top } = F;
  backdropQuay(b, F, 0xffffff, false);

  // crane over the channel, warehouse, containers, masts, palms, clutter
  crane(b, at(hw * 0.55, top, z0 + 9, 0), 22);
  warehouse(b, at(-hw * 0.38, top, z0 + 24), `PALMERA FREIGHT  ·  PIER ${isl.index + 3}`);
  containerStack(b, at(hw * 0.08, top, z0 + 8, Math.PI / 2), [2, 3, 1], rng);
  containerStack(b, at(hw * 0.2, top, z0 + 18, 0), [3, 2, 4, 3], rng);
  containerStack(b, at(hw * 0.85, top, z0 + 30, Math.PI / 2 + 0.02), [2, 3, 2], rng);
  containerStack(b, at(-hw * 0.88, top, z0 + 10, 0), [2, 1, 2], rng);
  container(b, at(-hw * 0.05, top, z0 + 3.5, 0.08), 0x2a7f86);
  lightMast(b, at(-hw * 0.7, top, z0 + 4));
  lightMast(b, at(hw * 0.25, top, z0 + 4));
  for (const [x, z] of [[-hw * 0.95, 3], [-hw * 0.6, 2.2], [hw * 0.98, 3.5], [-hw * 0.15, 2]]) palm(b, at(x, top, z0 + z, rng.rr(0, 6)), rng, rng.rr(8, 11), rng.rr(1.2, 2.4));
  drums(b, at(hw * 0.38, top, z0 + 3), 4, rng);
  drums(b, at(-hw * 0.3, top, z0 + 5), 3, rng);
  for (const [x, z] of [[-hw * 0.45, 4], [-hw * 0.42, 5.4], [hw * 0.02, 13]]) pallet(b, at(x, top, z0 + z));
  dressBackdrop(b, at, hw, z0, top, rng);
  dressHarbor(b, at, { hw, z0, top }, rng);
  dressFlags(b, at, hw, z0, top, isl.index);
  if (scatter) {
    scatterHarbor(scatter, (x, y, z) => new THREE.Vector3(x, y, z).applyMatrix4(L), isl.bunker.facingYaw, { hw, z0, top }, rng);
    buildBeach(b, scatter, at, { hw, z0, top }, rng);
  }
  jungleHill(b, F, rng, isl, 260, 14);
}

/** Jungle hill behind the quay: displaced terrain, `blobs` canopy blobs, `palms` palms. */
function jungleHill(b: StaticBatch, { at, z1, hw, top }: Frame, rng: Rng, isl: IslandLayout, count: number, palms: number) {
  const M = mats();
  const W = 2 * hw + 90, D = 110, SX = 60, SZ = 32;
  const g = new THREE.PlaneGeometry(W, D, SX, SZ).rotateX(-Math.PI / 2);
  const pos = g.getAttribute('position');
  const cols: number[] = [];
  const phase = isl.index * 1.7;
  const hAt = (x: number, zz: number) => {
    const k = Math.min(1, Math.max(0, (zz + D / 2 - 6) / 45));
    return Math.pow(k, 1.3) * 26 * (0.6 + 0.4 * Math.sin(x * 0.045 + phase)) + Math.sin(x * 0.11) * Math.cos(zz * 0.13) * 1.6;
  };
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), zz = pos.getZ(i);
    const ix = i % (SX + 1), iz = Math.floor(i / (SX + 1));
    const edge = ix === 0 || ix === SX || iz === SZ;
    const h = edge ? -6 : Math.max(0, hAt(x, zz) + rng.rr(-0.3, 0.3));
    pos.setY(i, h);
    const k = Math.min(1, h / 5);
    cols.push(0.62 - 0.45 * k, 0.58 - 0.22 * k, 0.42 - 0.3 * k);
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  g.computeVertexNormals();
  const hillZ = z1 - 4 + D / 2;
  b.add(M.terrain, g, at(0, top - 0.25, hillZ), 0xffffff, false);
  // detail 1 (80 tris): backdrop canopy seen from 60 m+; detail 2 was 356k tris map-wide for no visible gain
  const blob = new THREE.IcosahedronGeometry(1, 1);
  {
    const bp = blob.getAttribute('position');
    for (let i = 0; i < bp.count; i++) {
      const x = bp.getX(i), y = bp.getY(i), z = bp.getZ(i);
      const k = 1 + 0.18 * Math.sin(x * 7.1 + y * 3.3) * Math.cos(z * 6.7 - y * 2.1);
      bp.setXYZ(i, x * k, y * k, z * k);
    }
    blob.computeVertexNormals();
  }
  const leafCols = [0x2a4f1f, 0x34602a, 0x22441b, 0x406d2c];
  // canopy self-shadowing baked per colour: dark, cool undersides → sunlit tops
  const blobs = leafCols.map((c) => {
    const g = blob.clone(), p = g.getAttribute('position'), col = new THREE.Color(c), out: number[] = [];
    for (let i = 0; i < p.count; i++) {
      const k = Math.min(1, Math.max(0, (p.getY(i) + 1) / 2));
      const v = 0.38 + 0.62 * k * k * (3 - 2 * k);
      out.push(col.r * v * (0.9 + 0.1 * k), col.g * v, col.b * v * (1.1 - 0.1 * k));
    }
    g.setAttribute('color', new THREE.Float32BufferAttribute(out, 3));
    return g;
  });
  for (let i = 0; i < count; i++) {
    const x = rng.rr(-W / 2 + 8, W / 2 - 8), zz = rng.rr(-D / 2 + 10, D / 2 - 6);
    const h = hAt(x, zz);
    if (h < 1.2) continue;
    const s = rng.rr(2.4, 5);
    b.add(M.leaf, blobs[i % 4], at(x, top - 0.25 + h + s * 0.35, hillZ + zz).multiply(mat(0, 0, 0, 0, rng.rr(0, 6), 0, s * rng.rr(1, 1.4), s * rng.rr(0.8, 1.1), s * rng.rr(1, 1.4))), leafCols[i % 4], false, false);
  }
  for (let i = 0; i < palms; i++) {
    const x = rng.rr(-W / 2 + 10, W / 2 - 10), zz = rng.rr(-D / 2 + 4, -D / 2 + 40);
    palm(b, at(x, top - 0.25 + Math.max(0, hAt(x, zz)) - 0.3, hillZ + zz, rng.rr(0, 6)), rng, rng.rr(9, 14), rng.rr(1, 3));
  }
}

/**
 * Container Yard scenery behind each island: a terminal apron with RTG-served container blocks, a reefer
 * row, light masts, a ship-to-shore crane over the channel and the warehouse; the hill is thinner.
 */
function buildYardBackdrop(b: StaticBatch, L: THREE.Matrix4, rng: Rng, isl: IslandLayout, n: number) {
  const F = frameOf(L, isl, n);
  const { at, z0, hw, top } = F;
  const M = mats();
  backdropQuay(b, F, 0xd6d2ca, true);
  const pick = () => CONTAINER_COLORS[Math.floor(rng.rnd() * CONTAINER_COLORS.length)];
  // painted apron: lane lines along the quay
  for (const z of [5.5, 11.5, 30]) b.add(M.paint, new THREE.PlaneGeometry(2 * hw - 4, 0.15).rotateX(-Math.PI / 2), at(0, top + 0.01, z0 + z), z === 5.5 ? 0xe8b81c : 0xe6e3da, false);
  /** A block of `bays` × `rows` stacks (long axis X), first row at z, heights 1..maxH. */
  const block = (cx: number, z: number, bays: number, rows: number, maxH: number) => {
    for (let bay = 0; bay < bays; bay++) for (let row = 0; row < rows; row++) {
      const hgt = 1 + Math.floor(rng.rnd() * maxH);
      for (let k = 0; k < hgt; k++) {
        const x = cx + (bay - (bays - 1) / 2) * 6.4;
        containerLite(b, at(x + rng.rr(-0.05, 0.05), top + k * 2.59, z + row * 2.6, rng.rr(-0.01, 0.01)), pick());
      }
    }
  };
  const bx = hw * 0.45;
  for (const sx of [-1, 1]) {
    block(sx * bx, z0 + 15, 2, 4, 3);
    rtg(b, at(sx * bx, top, z0 + 15 + 3.9), 19, 14, 17);
    block(sx * bx, z0 + 34, 3, 5, 4);
  }
  block(0, z0 + 50, 4, 4, 2);
  // reefer row on the apron (plugged into a power rack) + a few loose boxes
  for (let k = 0; k < 3; k++) reefer(b, at(-hw * 0.1, top, z0 + 7 + k * 2.6, Math.PI));
  b.add(M.galv, new THREE.BoxGeometry(0.3, 3, 8), at(-hw * 0.1 - 4.2, top + 1.5, z0 + 9.6));
  container(b, at(hw * 0.12, top, z0 + 4, 0.06), pick());
  container(b, at(hw * 0.12, top, z0 + 7.5, -0.03), pick());
  container(b, at(hw * 0.12, top + 2.59, z0 + 5.8, 0.02), pick());
  // ship-to-shore crane over the channel, warehouse at the back, light masts
  crane(b, at(-hw * 0.62, top, z0 + 9, 0), 22);
  warehouse(b, at(hw * 0.05, top, z0 + 66), `PALMERA CONTAINER TERMINAL  ·  BERTH ${isl.index + 1}`);
  for (const [x, z] of [[-hw * 0.82, 4], [hw * 0.82, 4], [-hw * 0.2, 26], [hw * 0.7, 26]]) lightMast(b, at(x, top, z0 + z));
  drums(b, at(hw * 0.3, top, z0 + 3), 4, rng);
  for (const [x, z] of [[hw * 0.36, 5.2], [hw * 0.4, 6.6]]) pallet(b, at(x, top, z0 + z));
  dressFlags(b, at, hw, z0, top, isl.index);
  jungleHill(b, F, rng, isl, 120, 8);
}

/** Yard only: a ship-to-shore crane standing in the water over each gap between islands, boom toward the middle. */
function gapCranes(b: StaticBatch, map: IslandLayout[], groundY: number, center: MapDef['center']) {
  const M = mats();
  const n = map.length;
  const ring = Math.hypot(map[0].center.x, map[0].center.z);
  const R = map[0].radius;
  for (let i = 0; i < n; i++) {
    const a = Math.PI + (2 * Math.PI * (i + 0.5)) / n;
    const d = ring + R * 0.75;
    // with 2 players the center island sits on a gap bisector: no crane (legs or boom) over it or its approach
    if (Math.hypot(Math.cos(a) * d - center.center.x, Math.sin(a) * d - center.center.z) < center.radius + 36) continue;
    const yaw = Math.atan2(Math.cos(a), Math.sin(a)); // local -Z points at the middle
    const B = mat(Math.cos(a) * d, groundY - 1.2, Math.sin(a) * d, 0, yaw, 0);
    crane(b, B, 24);
    // pile caps under the four legs (below deck level, never reachable)
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      b.add(M.concrete, boxUV(3, QUAY_DEPTH, 3, 3), B.clone().multiply(mat(sx * 8, -QUAY_DEPTH / 2 + 0.3, sz * 8)), 0xc9c2b4, false);
    }
  }
}

function distantIslands(b: StaticBatch, map: IslandLayout[], extent?: number) {
  const M = mats();
  const rng = makeRng(4242);
  const ring = extent ?? Math.hypot(map[0].center.x, map[0].center.z);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + rng.rr(-0.25, 0.25);
    const d = ring + rng.rr(380, 650), s = rng.rr(55, 120), peak = s * rng.rr(0.22, 0.4);
    const seg = 18, ang = 40, pos: number[] = [], col: number[] = [], idx: number[] = [];
    const ph = rng.rr(0, 6), ph2 = rng.rr(0, 6);
    for (let r = 0; r <= seg; r++) for (let k = 0; k <= ang; k++) {
      const t = r / seg, th = (k / ang) * Math.PI * 2;
      const wob = 1 + 0.18 * Math.sin(th * 3 + ph) + 0.08 * Math.sin(th * 7 + ph2);
      const x = Math.cos(th) * t * wob, z = Math.sin(th) * t * wob * 0.6;
      const hump = Math.pow(Math.max(0, 1 - t * t), 1.4) * (0.75 + 0.25 * Math.sin(th * 2 + ph2) * t + 0.15 * Math.sin(th * 5 + ph) * t);
      const y = r === seg ? -0.04 : hump;
      pos.push(x * s * 1.6, y * peak, z * s * 1.6);
      const beach = t > 0.88 ? 1 : 0;
      const c = beach ? [0.78, 0.72, 0.56] : [0.2 + 0.08 * rng.rnd(), 0.36 + 0.08 * rng.rnd(), 0.17];
      col.push(...c);
    }
    for (let r = 0; r < seg; r++) for (let k = 0; k < ang; k++) {
      const p0 = r * (ang + 1) + k, p1 = p0 + 1, p2 = p0 + ang + 1, p3 = p2 + 1;
      idx.push(p0, p1, p2, p1, p3, p2);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    b.add(M.terrain, geo, mat(Math.cos(a) * d, -1, Math.sin(a) * d, 0, rng.rr(0, 6), 0), 0xffffff, false, false);
  }
}
