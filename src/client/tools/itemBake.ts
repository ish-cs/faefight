/**
 * Dev-only shop art bake (tools/item-bake.html, run by scripts/bake-shop-atlas.mjs; never part of `vite build`).
 * Renders each shop item from the game's own model builders into one square cell of an atlas canvas: neutral
 * studio light (key + rim + fill, RoomEnvironment reflections), transparent background, auto-framed from the
 * model's vertices at a 3/4 angle. Result: window.__bake = { done, dataUrl, cells, error? }.
 */
import * as THREE from 'three/webgpu';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { buildWeapon, gunMaterial, metalMat } from '../characters/weapons';
import { buildHeld } from '../characters/throwables';
import { PieceLayer } from '../world/pieces';
import { trapModel } from '../world/traps';
import { turretModel } from '../world/turrets';
import { generatorProp, vaultProp } from '../world/props';
import { StaticBatch, mat, merge, part } from '../world/geo';
import { preloadPbr } from '../world/pbr';
import { SHOP_ART_CELL, SHOP_ART_COLS, SHOP_ART_KEYS, SHOP_ART_ROWS, type ShopArtKey } from '../shopArt';
import type { GunKind, PieceKind } from '../../sim/types';

type Bake = { done: boolean; dataUrl?: string; cells?: Record<string, { x: number; y: number; w: number; h: number }>; error?: string };
const W = window as unknown as { __bake: Bake };
W.__bake = { done: false };

const SS = 2; // supersampling: render at 2× the cell and downscale
const FILL = 0.86; // the model's larger screen extent covers this share of its cell
const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

// ---------------------------------------------------------------- items without a game model (same low-poly style)

const paintMat = gunMaterial(0.55, 0.05); // vertex-coloured polymer/paint, the gun furniture shader
const brassMat = gunMaterial(0.3, 0.85);
const box = (w: number, h: number, d: number) => new THREE.BoxGeometry(w, h, d);
const cyl = (r: number, h: number, s = 12) => new THREE.CylinderGeometry(r, r, h, s);

function meshOf(parts: THREE.BufferGeometry[], m: THREE.Material) {
  return new THREE.Mesh(merge(parts), m);
}

/** Red first-aid case with white crosses, a carry handle and steel latches. */
function medkitModel(): THREE.Group {
  const L = 0.42, H = 0.28, D = 0.14, RED = 0xb8261f, DARK = 0x5a1410, WHITE = 0xf1efe8;
  const paint = [
    part(box(L, H, D), null, RED),
    part(box(L + 0.006, 0.012, D + 0.006), mat(0, H * 0.12, 0), DARK), // lid seam
    // rounded-looking corner bumpers
    ...[-1, 1].flatMap((sx) => [-1, 1].map((sz) => part(cyl(0.018, H + 0.004, 8), mat(sx * (L / 2 - 0.012), 0, sz * (D / 2 - 0.012)), 0x8f1d17))),
    // crosses on front, back and top
    ...[1, -1].flatMap((sz) => [part(box(0.15, 0.045, 0.006), mat(0, -0.01, sz * (D / 2 + 0.002)), WHITE), part(box(0.045, 0.15, 0.006), mat(0, -0.01, sz * (D / 2 + 0.002)), WHITE)]),
    part(box(0.1, 0.006, 0.03), mat(0, H / 2 + 0.002, 0), WHITE), part(box(0.03, 0.006, 0.1), mat(0, H / 2 + 0.002, 0), WHITE),
    // handle grip
    part(box(0.13, 0.024, 0.032), mat(0, H / 2 + 0.05, 0), 0x2a2a2a),
  ];
  const metal = [
    ...[-1, 1].map((sx) => part(box(0.014, 0.06, 0.02), mat(sx * 0.075, H / 2 + 0.024, 0), 0x9aa0a6)), // handle posts
    ...[-1, 1].flatMap((sx) => [part(box(0.04, 0.05, 0.012), mat(sx * 0.14, H * 0.12, D / 2 + 0.004), 0xb8bcc0)]), // latches
  ];
  const g = new THREE.Group();
  g.add(meshOf(paint, paintMat), meshOf(metal, metalMat));
  g.position.y = -H / 2;
  return g;
}

/** Olive-drab ammo can with a stencilled band, a latch and a fold-down handle, a few brass rounds standing by. */
function ammoModel(): THREE.Group {
  const L = 0.3, H = 0.18, D = 0.14, OD = 0x55603a;
  const paint = [
    part(box(L, H, D), mat(0, H / 2, 0), OD),
    part(box(L + 0.012, 0.035, D + 0.012), mat(0, H + 0.0175, 0), 0x4c5634), // lid
    part(box(0.2, 0.03, 0.004), mat(-0.02, H * 0.55, D / 2 + 0.002), 0xd8b23c), // yellow band
    part(box(0.2, 0.012, 0.004), mat(-0.02, H * 0.33, D / 2 + 0.002), 0xd8b23c),
    part(box(0.13, 0.016, 0.03), mat(0, H + 0.06, 0), 0x2f3424), // handle grip
  ];
  const metal = [
    ...[-1, 1].map((sx) => part(box(0.012, 0.045, 0.016), mat(sx * 0.06, H + 0.045, 0), 0x8a8e88)), // handle posts
    part(box(0.03, 0.07, D * 0.6), mat(L / 2 + 0.012, H * 0.8, 0), 0x7c8078), // end latch
  ];
  const brass: THREE.BufferGeometry[] = [];
  const rounds: [number, number][] = [[0.2, 0.06], [0.235, 0.02], [0.205, -0.02], [0.245, 0.065], [0.27, 0.025]];
  for (const [x, z] of rounds) {
    brass.push(part(cyl(0.011, 0.058, 10), mat(x, 0.029, z), 0xc9a043));
    brass.push(part(cyl(0.012, 0.004, 10), mat(x, 0.002, z), 0xb08a34)); // rim
    brass.push(part(new THREE.ConeGeometry(0.0085, 0.03, 10), mat(x, 0.073, z), 0xb8733a)); // copper bullet
  }
  const g = new THREE.Group();
  g.add(meshOf(paint, paintMat), meshOf(metal, metalMat), meshOf(brass, brassMat));
  return g;
}

/** Breach charge exactly as thrown/planted (gunFx.ts): dark box + red LED. */
function chargeModel(): THREE.Group {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.12, 0.16), new THREE.MeshStandardNodeMaterial({ color: 0x2b2d30, roughness: 0.6 }));
  const led = new THREE.Mesh(new THREE.SphereGeometry(0.02, 6, 4), new THREE.MeshBasicNodeMaterial({ color: new THREE.Color(0xff2020).multiplyScalar(4) }));
  led.position.set(0.05, 0.07, 0);
  g.add(body, led);
  return g;
}

type Potion = 'shieldSmall' | 'shieldBig' | 'healPotion' | 'speedPotion';
const LIQUID: Record<Potion, number> = { shieldSmall: 0x1f86e8, shieldBig: 0x1a62d8, healPotion: 0xe01f40, speedPotion: 0x9ee01a };

/** Glass potion bottles (no game model exists): glowing tinted liquid, glass neck, cork; a shape per kind. */
function potionModel(kind: Potion): THREE.Group {
  const col = new THREE.Color(LIQUID[kind]);
  const liquid = new THREE.MeshStandardNodeMaterial({ color: col, roughness: 0.12, metalness: 0.05 });
  liquid.emissive = col.clone().multiplyScalar(0.18);
  const glass = new THREE.MeshStandardNodeMaterial({ color: 0xcfe2ea, roughness: 0.08, metalness: 0.1 });
  const cork = gunMaterial(0.8, 0, true);
  const trim = gunMaterial(0.3, 0.9), GOLD = 0xd9a93a;
  const g = new THREE.Group();
  const add = (geo: THREE.BufferGeometry, m: THREE.Material, x = 0, y = 0, z = 0) => {
    const mesh = new THREE.Mesh(geo, m);
    mesh.position.set(x, y, z);
    g.add(mesh);
    return mesh;
  };
  const corkGeo = (r: number, h: number) => merge([part(new THREE.CylinderGeometry(r, r * 0.85, h, 12), null, 0x9a6a3c)]);
  if (kind === 'shieldSmall') { // small round flask
    add(new THREE.SphereGeometry(0.06, 24, 16), liquid, 0, 0.06, 0);
    add(cyl(0.02, 0.05, 16), glass, 0, 0.135, 0);
    add(new THREE.TorusGeometry(0.021, 0.005, 6, 16).rotateX(Math.PI / 2), glass, 0, 0.158, 0);
    add(corkGeo(0.017, 0.03), cork, 0, 0.17, 0);
  } else if (kind === 'shieldBig') { // big jug with a shield-shaped gold badge
    add(cyl(0.075, 0.13, 24), liquid, 0, 0.065, 0);
    add(new THREE.SphereGeometry(0.075, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), liquid, 0, 0.13, 0);
    add(cyl(0.026, 0.05, 16), glass, 0, 0.225, 0);
    add(corkGeo(0.022, 0.035), cork, 0, 0.26, 0);
    add(part(new THREE.TorusGeometry(0.075, 0.006, 6, 32).rotateX(Math.PI / 2), null, GOLD), trim, 0, 0.01, 0);
    const badge = new THREE.Shape();
    badge.moveTo(-0.032, 0.03); badge.lineTo(0.032, 0.03); badge.lineTo(0.032, 0); badge.quadraticCurveTo(0.03, -0.03, 0, -0.045); badge.quadraticCurveTo(-0.03, -0.03, -0.032, 0); badge.closePath();
    add(part(new THREE.ExtrudeGeometry(badge, { depth: 0.008, bevelEnabled: false }), null, GOLD), trim, 0, 0.075, 0.072);
  } else if (kind === 'healPotion') { // round flask with a white cross
    add(new THREE.SphereGeometry(0.075, 24, 16), liquid, 0, 0.075, 0);
    add(cyl(0.022, 0.06, 16), glass, 0, 0.17, 0);
    add(corkGeo(0.02, 0.035), cork, 0, 0.205, 0);
    const white = new THREE.MeshStandardNodeMaterial({ color: 0xf4f1ea, roughness: 0.5 });
    add(box(0.06, 0.02, 0.01), white, 0, 0.075, 0.074);
    add(box(0.02, 0.06, 0.01), white, 0, 0.075, 0.074);
  } else { // speed: tall slim bottle with a lightning bolt
    add(new THREE.CylinderGeometry(0.035, 0.05, 0.17, 20), liquid, 0, 0.085, 0);
    add(new THREE.CylinderGeometry(0.016, 0.035, 0.04, 20), glass, 0, 0.19, 0);
    add(cyl(0.016, 0.03, 16), glass, 0, 0.225, 0);
    add(corkGeo(0.015, 0.03), cork, 0, 0.25, 0);
    const bolt = new THREE.Shape();
    bolt.moveTo(0.008, 0.04); bolt.lineTo(-0.018, -0.002); bolt.lineTo(0.0, -0.002); bolt.lineTo(-0.01, -0.04); bolt.lineTo(0.02, 0.008); bolt.lineTo(0.002, 0.008); bolt.closePath();
    add(new THREE.ExtrudeGeometry(bolt, { depth: 0.006, bevelEnabled: false }), new THREE.MeshStandardNodeMaterial({ color: 0xfff2a8, roughness: 0.4, emissive: 0x806010 }), 0, 0.085, 0.043);
  }
  return g;
}

// ---------------------------------------------------------------- game models

function staticProp(build: (b: StaticBatch, B: THREE.Matrix4, h: THREE.Vector3) => void, h: THREE.Vector3): THREE.Group {
  const g = new THREE.Group();
  const b = new StaticBatch();
  build(b, new THREE.Matrix4(), h);
  b.build(g, 'bake');
  return g;
}

let pieces: PieceLayer | null = null;
/** One piece as it looks in the world (PieceLayer instanced visuals, full hp). Container id 3 → orange livery. */
function pieceModel(kind: PieceKind): THREE.Object3D {
  pieces ??= new PieceLayer();
  pieces.sync([{ id: kind === 'container' ? 3 : 5, kind, owner: 0, pos: { x: 0, y: 0, z: 0 }, rotY: 0, hp: 1e9 }]);
  return pieces.root;
}

const GUNS: GunKind[] = ['pistol', 'smg', 'shotgun', 'rifle', 'sniper', 'rocket'];

/** Direction from the model toward the camera (guns: side-on from slightly above, muzzle to the right). */
type Spec = { build: () => THREE.Object3D; view: THREE.Vector3; fill?: number };
const GUN_VIEW = V(1, 0.32, 0.12);
/** Muzzle raised ~20°: a long gun then uses more of its square cell (still side-on). */
function tilted(o: THREE.Object3D): THREE.Object3D {
  const g = new THREE.Group();
  o.rotation.x = 0.36;
  g.add(o);
  return g;
}
const PROP_VIEW = V(0.9, 0.62, 1.15);
const PIECE_VIEW = V(0.85, 0.5, 1.2);

function spec(key: ShopArtKey): Spec {
  if ((GUNS as string[]).includes(key)) return { build: () => tilted(buildWeapon(key as GunKind)!), view: GUN_VIEW };
  switch (key) {
    case 'ammo': return { build: ammoModel, view: PROP_VIEW };
    case 'sandbags': case 'wood': case 'metal': case 'steel': case 'container': return { build: () => pieceModel(key), view: PIECE_VIEW };
    case 'scaffold': return { build: () => pieceModel(key), view: V(1.1, 0.9, 0.8) };
    case 'ramp': return { build: () => pieceModel(key), view: V(1.2, 0.6, -1) };
    case 'grenade': case 'smoke': case 'flash': return { build: () => buildHeld(key), view: V(1, 0.5, 0.9) };
    case 'grapple': return { build: () => tilted(buildHeld('grapple')), view: GUN_VIEW };
    case 'charge': return { build: chargeModel, view: PROP_VIEW };
    case 'trap': return { build: () => trapModel(1), view: V(0.9, 0.9, 1.1) };
    // Barrel along -Z: seen from the front-left, slightly above, so the barrel and the sensor pod both read.
    case 'turret': return { build: turretModel, view: V(-0.9, 0.45, -1.1) };
    case 'medkit': return { build: medkitModel, view: V(0.7, 0.45, 1.2) };
    case 'genUpgrade': return { build: () => staticProp(generatorProp, V(0.6, 0.7, 0.6)), view: PROP_VIEW };
    case 'vault': return { build: () => staticProp(vaultProp, V(0.6, 1.0, 0.5)), view: V(0.7, 0.35, 1.2) };
    case 'shieldSmall': case 'shieldBig': case 'healPotion': case 'speedPotion': return { build: () => potionModel(key), view: V(0.35, 0.3, 1) };
  }
  throw new Error(`[itemBake] no model for ${key}`);
}

// ---------------------------------------------------------------- framing

const _v = new THREE.Vector3(), _im = new THREE.Matrix4();
/** World-space vertices of every visible mesh (instanced meshes: their first instance). */
function pointsOf(root: THREE.Object3D): THREE.Vector3[] {
  root.updateMatrixWorld(true);
  const pts: THREE.Vector3[] = [];
  root.traverse((o) => {
    if (!(o as THREE.Mesh).isMesh || !o.visible) return;
    const m = o as THREE.Mesh;
    const inst = (m as THREE.InstancedMesh).isInstancedMesh ? (m as THREE.InstancedMesh) : null;
    if (inst && inst.count === 0) return;
    const pos = m.geometry.getAttribute('position');
    const M = m.matrixWorld.clone();
    if (inst) { inst.getMatrixAt(0, _im); M.multiply(_im); }
    const step = Math.max(1, Math.floor(pos.count / 4000));
    for (let i = 0; i < pos.count; i += step) pts.push(_v.fromBufferAttribute(pos, i).applyMatrix4(M).clone());
  });
  if (!pts.length) throw new Error('[itemBake] model has no visible vertices');
  return pts;
}

/** Aim `cam` along `view` so the projected points are centred and their larger extent fills `fill` of the frame. */
function frame(cam: THREE.PerspectiveCamera, pts: THREE.Vector3[], view: THREE.Vector3, fill: number) {
  const box3 = new THREE.Box3().setFromPoints(pts);
  const target = box3.getCenter(new THREE.Vector3());
  const dir = view.clone().normalize();
  let dist = box3.getSize(new THREE.Vector3()).length() * 2.5;
  const t = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
  const right = new THREE.Vector3(), up = new THREE.Vector3(), p = new THREE.Vector3();
  for (let it = 0; it < 8; it++) {
    cam.position.copy(target).addScaledVector(dir, dist);
    cam.lookAt(target);
    cam.updateMatrixWorld(true);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const q of pts) {
      p.copy(q).project(cam);
      x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
    }
    right.setFromMatrixColumn(cam.matrixWorld, 0);
    up.setFromMatrixColumn(cam.matrixWorld, 1);
    target.addScaledVector(right, ((x0 + x1) / 2) * t * dist).addScaledVector(up, ((y0 + y1) / 2) * t * dist);
    dist *= Math.max(x1 - x0, y1 - y0) / 2 / fill;
  }
  cam.near = dist / 20; cam.far = dist * 20;
  cam.updateProjectionMatrix();
}

// ---------------------------------------------------------------- bake

async function bake() {
  const status = document.getElementById('status')!;
  const glCanvas = document.getElementById('gl') as HTMLCanvasElement;
  const px = SHOP_ART_CELL * SS;
  glCanvas.width = glCanvas.height = px;
  const renderer = new THREE.WebGPURenderer({ canvas: glCanvas, antialias: true, alpha: true });
  renderer.setPixelRatio(1);
  renderer.setSize(px, px, false);
  await renderer.init();
  renderer.setClearColor(0x000000, 0);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  await preloadPbr(renderer, 'high'); // piece textures resident before the first render

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.55;
  const cam = new THREE.PerspectiveCamera(24, 1, 0.01, 100);
  scene.add(cam);
  // studio rig fixed to the camera so every item is lit the same way whatever its view
  const key = new THREE.DirectionalLight(0xfff1e0, 2.6); key.position.set(-2, 3, 2.5);
  const rim = new THREE.DirectionalLight(0xcfe4ff, 2.2); rim.position.set(2.5, 1.5, -3);
  const fill = new THREE.DirectionalLight(0xffffff, 0.7); fill.position.set(3, -0.5, 1.5);
  for (const l of [key, rim, fill]) { cam.add(l); cam.add(l.target); l.target.position.set(0, 0, -5); }
  scene.add(new THREE.HemisphereLight(0xeef4ff, 0x3a3630, 0.5));

  const atlas = document.getElementById('atlas') as HTMLCanvasElement;
  atlas.width = SHOP_ART_COLS * SHOP_ART_CELL;
  atlas.height = SHOP_ART_ROWS * SHOP_ART_CELL;
  const ctx = atlas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  const cells: NonNullable<Bake['cells']> = {};

  for (let i = 0; i < SHOP_ART_KEYS.length; i++) {
    const k = SHOP_ART_KEYS[i];
    status.textContent = `baking ${k} (${i + 1}/${SHOP_ART_KEYS.length})`;
    const s = spec(k);
    const model = s.build();
    scene.add(model);
    frame(cam, pointsOf(model), s.view, s.fill ?? FILL);
    await renderer.compileAsync(scene, cam);
    renderer.render(scene, cam); // warm-up (texture uploads)
    await new Promise((r) => requestAnimationFrame(r));
    renderer.render(scene, cam);
    const x = (i % SHOP_ART_COLS) * SHOP_ART_CELL, y = Math.floor(i / SHOP_ART_COLS) * SHOP_ART_CELL;
    ctx.drawImage(glCanvas, 0, 0, px, px, x, y, SHOP_ART_CELL, SHOP_ART_CELL); // same task as the render: canvas still holds the frame
    cells[k] = { x, y, w: SHOP_ART_CELL, h: SHOP_ART_CELL };
    scene.remove(model);
  }
  // 6 bits per colour channel (visually identical) and clean zero pixels where fully transparent: ~25 % smaller PNG
  const img = ctx.getImageData(0, 0, atlas.width, atlas.height), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) { d[i] = d[i + 1] = d[i + 2] = 0; continue; }
    for (let c = 0; c < 3; c++) d[i + c] = Math.min(255, Math.round(d[i + c] / 4) * 4);
  }
  ctx.putImageData(img, 0, 0);
  status.textContent = 'done';
  W.__bake = { done: true, dataUrl: atlas.toDataURL('image/png'), cells };
}

bake().catch((e: unknown) => {
  console.error('[itemBake] failed', e);
  W.__bake = { done: true, error: String((e as Error)?.stack ?? e) };
});
