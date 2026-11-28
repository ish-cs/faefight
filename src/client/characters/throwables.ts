import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { HotbarItem, UtilityKind } from '../../sim/types';
import { gunMaterial, metalMat, tinted, type Part } from './weapons';

/**
 * Hand-held items that are not guns: the three grenades (frag, flashbang, smoke) and the grappling hook launcher.
 * Procedural low-poly like the guns (weapons.ts): two meshes each (painted body + bare metal), module-level materials
 * and cached geometry. Grenades are built centred on the body (where the hand closes), Y up; the launcher in the
 * gun grip frame (origin at the hand, barrel along -Z) with userData.muzzle at the claw.
 * Used by the first-person viewmodel, the third-person avatars and the grenades in flight (gunFx), so all three match.
 */

export type ThrowKind = 'grenade' | UtilityKind;
/** Held items with a model of their own (a gun's slot shows the gun; anything else is empty hands). */
export type HeldKind = ThrowKind | 'grapple';
export const heldKind = (item: HotbarItem | null | undefined): HeldKind | null =>
  item === 'grenade' || item === 'smoke' || item === 'flash' || item === 'grapple' ? item : null;

const STEEL = 0x6c6f72, RING = 0x9a9c9e, DARK = 0x111214;
const BODY: Record<HeldKind, number> = { grenade: 0x48532f, flash: 0x3a3e44, smoke: 0x59614d, grapple: 0x3a3631 };
/** Body radius (m) each grenade is held by (the hand wraps this). */
export const GRIP_R: Record<ThrowKind, number> = { grenade: 0.031, flash: 0.022, smoke: 0.026 };

const cyl = (r: number, h: number, y: number, seg = 14, col?: number, r1 = r, x = 0, z = 0): Part => {
  const g = new THREE.CylinderGeometry(r, r1, h, seg);
  g.translate(x, y, z);
  return { geo: g, col };
};
const box = (w: number, h: number, d: number, x: number, y: number, z: number, rz = 0, rx = 0, col?: number): Part => {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rx) g.rotateX(rx);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  return { geo: g, col };
};

/** Frag body: an egg with the pineapple's cast segments (8 columns × 5 rows of blocks cut by grooves). */
function fragBody(): THREE.BufferGeometry {
  const g = new THREE.SphereGeometry(0.03, 32, 20);
  const p = g.getAttribute('position');
  const groove = (u: number) => Math.max(0, 1 - Math.abs(u - Math.round(u)) / 0.14);
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const r = Math.hypot(x, y, z) || 1;
    const phi = Math.acos(Math.max(-1, Math.min(1, y / r))) / Math.PI; // 0 top .. 1 bottom
    const col = ((Math.atan2(z, x) / (Math.PI * 2)) + 1) * 8;
    const polar = phi < 0.12 || phi > 0.9 ? 0 : 1; // smooth caps (the fuze sits on top)
    const row = phi * 6;
    const gr = polar * Math.max(groove(col), row > 0.6 && row < 5.4 ? groove(row) : 0);
    const k = 1 - 0.11 * gr;
    p.setXYZ(i, x * k, y * k * 1.14, z * k);
  }
  g.computeVertexNormals();
  return g;
}

/** Fuze on top, the spoon down the right side, the pin's pull ring on the left; `top` = body top (m). */
const fuze = (top: number, side: number): Part[] => [
  cyl(0.0105, 0.018, top + 0.006, 12),
  cyl(0.007, 0.008, top + 0.018, 10),
  // spoon: a lever from the fuze over to the right edge, then down the body
  box(side, 0.004, 0.011, side / 2, top + 0.02, 0),
  box(0.004, 0.05, 0.011, side + 0.002, top - 0.006, 0, 0.12),
  // pin through the fuze, ring hanging off the left
  { geo: new THREE.CylinderGeometry(0.0012, 0.0012, 0.026, 5).rotateZ(Math.PI / 2).translate(-0.006, top + 0.012, 0), col: RING },
  { geo: new THREE.TorusGeometry(0.0085, 0.0016, 6, 16).translate(-0.026, top + 0.008, 0), col: RING },
];

type Spec = { body: () => Part[]; metal: () => Part[] };
const SPECS: Record<HeldKind, Spec> = {
  grenade: {
    body: () => [{ geo: fragBody() }],
    metal: () => fuze(0.031, 0.03),
  },
  // M84-style: a steel tube with dark bands, a pale stripe, and blast ports between the bands.
  flash: {
    body: () => {
      const parts: Part[] = [
        cyl(0.021, 0.1, 0, 16),
        cyl(0.0225, 0.008, 0.042, 16, 0x1b1d20), cyl(0.0225, 0.008, -0.042, 16, 0x1b1d20), cyl(0.0225, 0.006, 0, 16, 0x1b1d20),
        cyl(0.0222, 0.01, 0.026, 16, 0xd2bb52),
      ];
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        for (const y of [-0.021, 0.013]) {
          const port = new THREE.BoxGeometry(0.008, 0.012, 0.004).rotateY(Math.PI / 2 - a).translate(Math.cos(a) * 0.0205, y, Math.sin(a) * 0.0205);
          parts.push({ geo: port, col: DARK });
        }
      }
      return parts;
    },
    metal: () => fuze(0.05, 0.022),
  },
  // M18-style: a wider can with a coloured band (the smoke colour) and four vents round the fuze on top.
  smoke: {
    body: () => {
      const parts: Part[] = [
        cyl(0.026, 0.112, 0, 18), cyl(0.0268, 0.016, 0.038, 18, 0xe2e1d8), cyl(0.0262, 0.004, -0.056, 18, 0x2e322a),
      ];
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
        parts.push(cyl(0.0042, 0.003, 0.0565, 8, DARK, 0.0042, Math.cos(a) * 0.017, Math.sin(a) * 0.017));
      }
      return parts;
    },
    metal: () => fuze(0.056, 0.026),
  },
  // Hook launcher, grip frame: pistol grip, a short barrel with the claw nosed in it, the cable drum under it.
  grapple: {
    body: () => [
      box(0.03, 0.09, 0.04, 0, -0.04, 0.012, 0, -0.25),
      box(0.034, 0.04, 0.17, 0, 0.03, -0.045),
      { geo: new THREE.CylinderGeometry(0.03, 0.03, 0.036, 16).rotateZ(Math.PI / 2).translate(0, -0.012, -0.075), col: 0x24221f },
      box(0.012, 0.02, 0.04, 0, -0.006, -0.02, 0, 0, 0x24221f), // trigger guard
    ],
    metal: () => {
      const parts: Part[] = [
        { geo: new THREE.CylinderGeometry(0.016, 0.018, 0.06, 12).rotateX(Math.PI / 2).translate(0, 0.03, -0.16) },
        { geo: new THREE.CylinderGeometry(0.006, 0.006, 0.07, 8).rotateX(Math.PI / 2).translate(0, 0.03, -0.215), col: STEEL },
        { geo: new THREE.ConeGeometry(0.009, 0.022, 8).rotateX(-Math.PI / 2).translate(0, 0.03, -0.26), col: STEEL },
      ];
      // three prongs bent back from the tip
      for (let k = 0; k < 3; k++) {
        const a = (k / 3) * Math.PI * 2 + Math.PI / 2;
        const prong = new THREE.BoxGeometry(0.006, 0.006, 0.05).rotateX(0.75).translate(0, 0.016, 0.018);
        prong.rotateZ(a).translate(0, 0.03, -0.25);
        parts.push({ geo: prong, col: STEEL });
      }
      return parts;
    },
  },
};

const bodyMat = gunMaterial(0.66, 0.12);
const geoCache = new Map<HeldKind, { body: THREE.BufferGeometry; metal: THREE.BufferGeometry }>();

function geometriesFor(kind: HeldKind) {
  let g = geoCache.get(kind);
  if (!g) {
    const merge = (parts: Part[], base: number) => {
      const m = mergeGeometries(parts.map((p) => tinted(p, base)), false);
      if (!m) throw new Error(`[throwables] could not merge ${kind} geometry`);
      return m;
    };
    g = { body: merge(SPECS[kind].body(), BODY[kind]), metal: merge(SPECS[kind].metal(), STEEL) };
    geoCache.set(kind, g);
  }
  return g;
}

/** A held / thrown item model (two meshes, shared materials). userData.muzzle on the launcher: the claw tip. */
export function buildHeld(kind: HeldKind): THREE.Group {
  const g = geometriesFor(kind);
  const group = new THREE.Group();
  group.name = `held:${kind}`;
  for (const [geo, mat] of [[g.body, bodyMat], [g.metal, metalMat]] as const) {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = true;
    group.add(m);
  }
  if (kind === 'grapple') group.userData.muzzle = new THREE.Vector3(0, 0.03, -0.27);
  return group;
}

/** Every material a held item uses (loading warm-up). */
export const heldMaterials = (): THREE.Material[] => [bodyMat, metalMat];
