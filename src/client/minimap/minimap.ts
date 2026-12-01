import type { MapDef } from '../../sim/map';
import type { MatchEvent, PlayerState, Snapshot, StormSnap } from '../../sim/types';
import { ISLAND_COLORS } from '../colors';
import { MinimapFog, mapBounds, mapCenters, type FogInput } from './model';

/**
 * The minimap: a corner map around you (north-up or turning with your view) and a big whole-map view (toggle key).
 * Two 2D canvases. The map itself (islands, bunkers, stations, piers) is drawn once per match into an offscreen
 * canvas; each redraw (MINI_HZ, not every frame) blits it under the moving layers (pieces, storm, players, pings).
 */
import type { MinimapSize } from '../settings/store';
export type { MinimapSize };
export const MINIMAP_PX: Record<MinimapSize, number> = { small: 150, medium: 190, large: 240 };
export type MinimapOpts = { on: boolean; size: MinimapSize; rotate: boolean };

/** Redraw rates (Hz): corner and big map. */
const MINI_HZ = 12, BIG_HZ = 10;
/** Corner map radius (m of world from you to the rim). */
export const CORNER_RADIUS_M = 75;

const C = {
  water: 'rgba(5, 15, 22, 0.78)', land: '#3c5a55', landEdge: 'rgba(245, 239, 228, 0.35)', centre: '#4f6b5c',
  home: '#1fc9b6', enemy: '#ff4436', ally: '#1fc9b6', ping: '#ff6a1f', gen: '#ffc62e', vault: '#1fc9b6', shop: '#ff6a1f',
  potion: '#b98cff', well: '#7fd3ff', supply: '#f5efe4', dock: '#8a6a48', piece: 'rgba(245, 239, 228, 0.6)',
  storm: 'rgba(130, 60, 200, 0.32)', stormEdge: '#b98cff', next: 'rgba(245, 239, 228, 0.85)', me: '#f5efe4', rim: 'rgba(150, 210, 228, 0.35)',
};

export type MinimapFrame = Omit<FogInput, 'now' | 'players' | 'hidden'> & {
  snap: Snapshot;
  /** Map centre (m) for the corner view: you, the player you follow, or the free camera. */
  cx: number; cz: number;
  /** Your own position for the "you" arrow on the big map (null: no arrow). */
  meX: number | null; meZ: number | null;
  opts: MinimapOpts;
};

export class Minimap {
  readonly root = document.createElement('div');
  readonly big = document.createElement('div');
  private canvas = document.createElement('canvas');
  private bigCanvas = document.createElement('canvas');
  private ctx = this.canvas.getContext('2d')!;
  private bigCtx = this.bigCanvas.getContext('2d')!;
  private layer: HTMLCanvasElement | null = null;
  private layerK = 1;
  private bounds = { minX: -50, maxX: 50, minZ: -50, maxZ: 50 };
  private home: number | null = null;
  readonly fog = new MinimapFog();
  private last = -1e9;
  private lastBig = -1e9;
  private px = 0;
  private dpr = 1;
  bigOpen = false;
  /** Perf: redraws, ms spent drawing, frames seen. */
  readonly stats = { draws: 0, ms: 0, frames: 0 };

  constructor(corner: HTMLElement, bigParent: HTMLElement) {
    this.root.className = 'minimap';
    this.root.dataset.testid = 'minimap';
    this.root.append(this.canvas);
    this.big.className = 'minimap-big ui-panel';
    this.big.dataset.testid = 'minimap-big';
    this.big.hidden = true;
    const title = document.createElement('div');
    title.className = 'minimap-big-title';
    this.big.append(title, this.bigCanvas);
    corner.append(this.root);
    bigParent.append(this.big);
  }

  setTitle(text: string) { this.big.firstElementChild!.textContent = text; }

  /** New match map (once per match): bake the static layer. `home`: your island index (outlined), if any. */
  setMap(def: MapDef, home: number | null) {
    this.fog.reset();
    this.home = home;
    this.bounds = mapBounds(def);
    const b = this.bounds, w = b.maxX - b.minX, h = b.maxZ - b.minZ;
    // ≤ 2048 px a side, ≤ 4 px/m: sharp in the corner, small enough for a 1 km+ 100-player ring.
    this.layerK = Math.min(4, 2048 / Math.max(w, h));
    const L = document.createElement('canvas');
    L.width = Math.ceil(w * this.layerK); L.height = Math.ceil(h * this.layerK);
    const g = L.getContext('2d')!;
    g.setTransform(this.layerK, 0, 0, this.layerK, -b.minX * this.layerK, -b.minZ * this.layerK);
    drawStatic(g, def, home);
    this.layer = L;
    this.last = this.lastBig = -1e9;
  }

  setHome(home: number | null) { this.home = home; }

  toggleBig(on = !this.bigOpen) {
    this.bigOpen = on;
    this.big.hidden = !on;
    this.lastBig = -1e9;
  }

  onEvents(events: readonly MatchEvent[], now: number, viewer: PlayerState | undefined, players: readonly PlayerState[]) {
    this.fog.onEvents(events, now, viewer, players);
  }

  /** Cheap per-frame check: is a redraw of either view due? */
  due(nowMs: number): boolean {
    this.stats.frames++;
    return nowMs - this.last >= 1000 / MINI_HZ || (this.bigOpen && nowMs - this.lastBig >= 1000 / BIG_HZ);
  }

  frame(nowMs: number, f: MinimapFrame) {
    const t0 = performance.now();
    const s = f.snap;
    this.fog.update({ ...f, now: s.time, players: s.players, hidden: s.hidden });
    const cornerOn = f.opts.on;
    if (this.root.hidden === cornerOn) this.root.hidden = !cornerOn; // only on a change: no style invalidation per redraw
    if (cornerOn && nowMs - this.last >= 1000 / MINI_HZ) {
      this.last = nowMs;
      this.sizeCorner(MINIMAP_PX[f.opts.size]);
      this.drawCorner(f);
    }
    if (this.bigOpen && nowMs - this.lastBig >= 1000 / BIG_HZ) {
      this.lastBig = nowMs;
      this.drawBig(f);
    }
    this.stats.draws++;
    this.stats.ms += performance.now() - t0;
  }

  private sizeCorner(px: number) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (px === this.px && dpr === this.dpr) return;
    this.px = px; this.dpr = dpr;
    this.canvas.width = this.canvas.height = Math.round(px * dpr);
    this.root.style.width = this.root.style.height = `${px}px`;
  }

  private drawCorner(f: MinimapFrame) {
    const g = this.ctx, W = this.canvas.width, R = W / 2;
    const k = R / CORNER_RADIUS_M; // px per m
    const head = Math.atan2(f.fwdZ, f.fwdX); // screen angle of your view with +x right, +z down
    const rot = f.opts.rotate ? -Math.PI / 2 - head : 0;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, W, W);
    g.save();
    g.beginPath(); g.arc(R, R, R - 1, 0, Math.PI * 2); g.clip();
    g.fillStyle = C.water; g.fillRect(0, 0, W, W);
    g.translate(R, R); g.rotate(rot); g.scale(k, k); g.translate(-f.cx, -f.cz);
    this.drawWorld(g, f, k, CORNER_RADIUS_M * 1.5, f.cx, f.cz);
    g.restore();
    // You: an arrow at the centre (pointing up when the map turns with you).
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (f.meX !== null) arrow(g, R, R, f.opts.rotate ? -Math.PI / 2 : head, 7 * this.dpr);
    // North tick on the rim.
    const na = rot - Math.PI / 2;
    g.fillStyle = C.supply; g.font = `800 ${10 * this.dpr}px Barlow Condensed, system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('N', R + Math.cos(na) * (R - 9 * this.dpr), R + Math.sin(na) * (R - 9 * this.dpr));
    g.strokeStyle = C.rim; g.lineWidth = 1.5 * this.dpr;
    g.beginPath(); g.arc(R, R, R - 1, 0, Math.PI * 2); g.stroke();
  }

  private drawBig(f: MinimapFrame) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const box = this.bigCanvas.getBoundingClientRect();
    const Wc = Math.max(64, Math.round(box.width * dpr)), Hc = Math.max(64, Math.round(box.height * dpr));
    if (this.bigCanvas.width !== Wc || this.bigCanvas.height !== Hc) { this.bigCanvas.width = Wc; this.bigCanvas.height = Hc; }
    const g = this.bigCtx, b = this.bounds;
    const k = Math.min(Wc / (b.maxX - b.minX), Hc / (b.maxZ - b.minZ));
    const mx = (b.minX + b.maxX) / 2, mz = (b.minZ + b.maxZ) / 2;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, Wc, Hc);
    g.save();
    g.translate(Wc / 2, Hc / 2); g.scale(k, k); g.translate(-mx, -mz);
    this.drawWorld(g, f, k, Infinity, mx, mz);
    g.restore();
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (f.meX !== null && f.meZ !== null) arrow(g, Wc / 2 + (f.meX - mx) * k, Hc / 2 + (f.meZ - mz) * k, Math.atan2(f.fwdZ, f.fwdX), 9 * dpr);
  }

  /** Everything in world units (the context already maps m → px at `k` px/m). `reach`: skip pieces farther than this from (ox, oz). */
  private drawWorld(g: CanvasRenderingContext2D, f: MinimapFrame, k: number, reach: number, ox: number, oz: number) {
    k /= Math.min(2, window.devicePixelRatio || 1); // sizes below are CSS px: sharp, same size on any screen
    const b = this.bounds, s = f.snap;
    if (this.layer) g.drawImage(this.layer, b.minX, b.minZ, this.layer.width / this.layerK, this.layer.height / this.layerK);
    // Placed pieces (bridges, walls, ramps): coarse squares.
    g.fillStyle = C.piece;
    const pw = Math.max(1.2, 1.6 / k);
    for (const p of s.pieces) {
      if (Math.abs(p.pos.x - ox) > reach || Math.abs(p.pos.z - oz) > reach) continue;
      g.fillRect(p.pos.x - pw, p.pos.z - pw, pw * 2, pw * 2);
    }
    if (s.storm) drawStorm(g, s.storm as StormSnap & { zones?: { x: number; z: number; r: number }[] }, k);
    // Pings: an expanding ring where a shot was heard.
    const now = s.time;
    g.lineWidth = 1.6 / k;
    for (const p of this.fog.pings) {
      const a = this.fog.pingAlpha(p, now);
      if (a <= 0) continue;
      g.globalAlpha = a; g.strokeStyle = C.ping;
      g.beginPath(); g.arc(p.x, p.z, (4 + (1 - a) * 6) / k + 2, 0, Math.PI * 2); g.stroke();
    }
    // Players (fogged).
    const r = 4.2 / k;
    for (let i = 0; i < this.fog.count; i++) {
      const m = this.fog.markers[i];
      g.globalAlpha = m.a;
      g.fillStyle = m.ally ? C.ally : C.enemy;
      g.beginPath(); g.arc(m.x, m.z, r, 0, Math.PI * 2); g.fill();
      g.lineWidth = (m.live ? 1.6 : 1) / k; g.strokeStyle = m.live ? '#ffffff' : 'rgba(0,0,0,0.7)'; g.stroke();
    }
    g.globalAlpha = 1;
  }

  destroy() { this.root.remove(); this.big.remove(); }
}

function drawStorm(g: CanvasRenderingContext2D, st: StormSnap & { zones?: { x: number; z: number; r: number }[] }, k: number) {
  const zones = st.zones && st.zones.length ? st.zones : null;
  // Outside the safe circle(s): tinted (even-odd: a huge rect minus each circle).
  g.beginPath();
  g.rect(st.x - 1e5, st.z - 1e5, 2e5, 2e5);
  if (zones) for (const z of zones) { g.moveTo(z.x + z.r, z.z); g.arc(z.x, z.z, z.r, 0, Math.PI * 2, true); }
  else { g.moveTo(st.x + st.r, st.z); g.arc(st.x, st.z, st.r, 0, Math.PI * 2, true); }
  g.fillStyle = C.storm; g.fill('evenodd');
  g.lineWidth = 2 / k; g.strokeStyle = C.stormEdge; g.stroke();
  // The final circle it closes to (dashed).
  if (st.rf > 0 && st.rf < st.r - 0.5) {
    g.setLineDash([5 / k, 4 / k]);
    g.lineWidth = 1.4 / k; g.strokeStyle = C.next;
    g.beginPath(); g.arc(st.x, st.z, st.rf, 0, Math.PI * 2); g.stroke();
    g.setLineDash([]);
  }
}

function arrow(g: CanvasRenderingContext2D, x: number, y: number, ang: number, s: number) {
  g.save();
  g.translate(x, y); g.rotate(ang + Math.PI / 2);
  g.beginPath(); g.moveTo(0, -s); g.lineTo(s * 0.7, s * 0.75); g.lineTo(0, s * 0.35); g.lineTo(-s * 0.7, s * 0.75); g.closePath();
  g.fillStyle = C.me; g.fill();
  g.lineWidth = Math.max(1, s / 6); g.strokeStyle = 'rgba(0,0,0,0.75)'; g.stroke();
  g.restore();
}

/** The map (once per match): islands, centres and their stations, bunkers, piers. World units. */
function drawStatic(g: CanvasRenderingContext2D, def: MapDef, home: number | null) {
  for (const d of def.docks ?? []) {
    g.save(); g.translate(d.center.x, d.center.z); g.rotate(-d.rotY);
    g.fillStyle = C.dock; g.fillRect(-d.half.x, -d.half.z, d.half.x * 2, d.half.z * 2);
    g.restore();
  }
  for (const c of mapCenters(def)) {
    g.fillStyle = C.centre; g.beginPath(); g.arc(c.center.x, c.center.z, c.radius, 0, Math.PI * 2); g.fill();
    g.lineWidth = 0.8; g.strokeStyle = C.landEdge; g.stroke();
    g.lineWidth = 1; g.strokeStyle = C.well; g.beginPath(); g.arc(c.shieldWell.x, c.shieldWell.z, 2.4, 0, Math.PI * 2); g.stroke();
    dot(g, c.goldGen.x, c.goldGen.z, 2.2, C.gen);
    square(g, c.supplyGen.x, c.supplyGen.z, 1.8, C.supply);
    dot(g, c.potionShop.x, c.potionShop.z, 1.8, C.potion);
  }
  for (const isl of def.islands) {
    const col = ISLAND_COLORS[(def.colors?.[isl.index] ?? isl.index) % ISLAND_COLORS.length]; // palette index → colour
    g.fillStyle = C.land; g.beginPath(); g.arc(isl.center.x, isl.center.z, isl.radius, 0, Math.PI * 2); g.fill();
    const mine = isl.index === home;
    g.lineWidth = mine ? 2.2 : 0.8; g.strokeStyle = mine ? C.home : C.landEdge; g.stroke();
    // Bunker: a square in the island's colour, turned to its facing.
    g.save(); g.translate(isl.bunker.center.x, isl.bunker.center.z); g.rotate(-isl.bunker.facingYaw);
    g.fillStyle = `#${col.toString(16).padStart(6, '0')}`;
    g.fillRect(-3.2, -3.2, 6.4, 6.4);
    g.lineWidth = 0.8; g.strokeStyle = 'rgba(0,0,0,0.6)'; g.strokeRect(-3.2, -3.2, 6.4, 6.4);
    g.restore();
    dot(g, isl.generator.x, isl.generator.z, 1.7, C.gen);
    diamond(g, isl.vault.x, isl.vault.z, 1.9, C.vault);
    square(g, isl.shop.x, isl.shop.z, 1.5, C.shop);
  }
}

function dot(g: CanvasRenderingContext2D, x: number, z: number, r: number, c: string) {
  g.fillStyle = c; g.beginPath(); g.arc(x, z, r, 0, Math.PI * 2); g.fill();
}
function square(g: CanvasRenderingContext2D, x: number, z: number, h: number, c: string) {
  g.fillStyle = c; g.fillRect(x - h, z - h, h * 2, h * 2);
}
function diamond(g: CanvasRenderingContext2D, x: number, z: number, h: number, c: string) {
  g.fillStyle = c; g.beginPath(); g.moveTo(x, z - h); g.lineTo(x + h, z); g.lineTo(x, z + h); g.lineTo(x - h, z); g.closePath(); g.fill();
}
