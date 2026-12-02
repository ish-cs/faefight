import { WEAPONS } from '../../sim/constants';
import { isGunItem } from '../../sim/hotbar';
import { clusterOf, type IslandLayout } from '../../sim/map';
import { localStorm } from '../../sim/storm';
import type { PlayerState, PlayerStats, ShopItem, Snapshot } from '../../sim/types';
import { islandColor } from '../colors';
import { ICONS, type IconKind } from '../icons';
import { ammoWarning, slotAmmoState } from './combatQol';
import { barX, headingDeg, relAngle, yawToward } from './compassMath';
import { LinkHealth, pingLabel, type HostTick } from './netQuality';
import { AlertHud } from './alertHud';
import { turretSource } from '../world/turretLook';
import type { Cue } from '../audio/events';
import { RecapTracker, SOURCE_LABEL, type Recap } from './recap';
import { awards, fmtLife, summaryOrder } from './summaryData';
import './qol.css';

/**
 * Extra HUD pieces (QoL) layered onto the existing HUD with a couple of hooks from main:
 * compass bar, death recap card, low-ammo warning + hotbar ammo tints, connection indicator,
 * quick re-buy in the shop, and the match summary on the end screen.
 */

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const setText = (e: HTMLElement, t: string) => { if (e.textContent !== t) e.textContent = t; };
const hex = (n: number) => `#${n.toString(16).padStart(6, '0')}`;
const show = (e: HTMLElement, on: boolean) => { const d = on ? '' : 'none'; if (e.style.display !== d) e.style.display = d; };

/** Online connection state, written by the session (host) or by 'net' messages (guests). */
export const netStatus: { rtt: (number | null)[]; host: HostTick; online: boolean; isHost: boolean } = { rtt: [], host: 'ok', online: false, isHost: false };

const SPAN = (100 * Math.PI) / 180; // ±100° visible
const HALF_W = 230; // px (bar is 460 wide; narrower when the top-centre column is, see Compass.halfW)
const DANGER_SEC = 3;
/** Sudden-death reveal: at most this many rival markers on the compass (the nearest). */
const SD_RIVALS = 8;

/** `x` undefined = never placed yet (so the first place() always writes). */
/** `v`: the value the label was last built from (teammate distance), so an unchanged label allocates nothing. */
type Marker = { node: HTMLElement; label?: HTMLElement; x?: number | null; v?: number; op?: string };

class Compass {
  readonly root = el('div', 'qol-compass glass');
  private strip = el('div', 'qc-strip');
  private heading = el('div', 'qc-heading');
  private ticks: { node: HTMLElement; deg: number; x?: number | null }[] = [];
  private markers = new Map<string, Marker>();
  private danger: { from: { x: number; z: number }; at: number }[] = [];
  /** Half the bar's width: the full ±100° always fits, even when a narrow window narrows the bar (ui/hud.css .tstack). */
  private halfW = HALF_W;

  constructor() {
    this.root.dataset.testid = 'compass';
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { const w = this.root.clientWidth; if (w > 0) this.halfW = w / 2; }).observe(this.root);
    for (let deg = 0; deg < 360; deg += 15) {
      const card = ({ 0: 'N', 90: 'E', 180: 'S', 270: 'W' } as Record<number, string>)[deg];
      const node = el('div', `qc-tick${card ? ' card' : deg % 45 === 0 ? ' mid' : ''}`, card ?? (deg % 45 === 0 ? String(deg) : ''));
      this.strip.append(node);
      this.ticks.push({ node, deg });
    }
    this.root.append(this.strip, this.heading, el('div', 'qc-caret'));
  }

  private marker(key: string, cls: string, label?: string): Marker {
    let m = this.markers.get(key);
    if (!m) {
      const node = el('div', `qc-marker ${cls}`);
      node.dataset.key = key;
      const lab = label !== undefined ? el('span', 'qc-label', label) : undefined;
      if (lab) node.append(lab);
      this.strip.append(node);
      m = { node, label: lab };
      this.markers.set(key, m);
    }
    return m;
  }

  private place(m: { node: HTMLElement; x?: number | null }, x: number | null) {
    const rx = x === null ? null : Math.round(x);
    if (rx === m.x) return;
    m.x = rx;
    if (rx === null) { m.node.style.display = 'none'; return; }
    m.node.style.display = '';
    m.node.style.transform = `translateX(${rx}px)`;
  }

  hurtFrom(pos: { x: number; z: number }, nowMs: number) {
    this.danger.push({ from: { x: pos.x, z: pos.z }, at: nowMs });
    if (this.danger.length > 4) this.danger.shift();
  }

  frame(yaw: number, me: { x: number; z: number } | null, snap: Snapshot | null, map: IslandLayout[], myIsland: number, nowMs: number, homeThreat = false) {
    setText(this.heading, String(headingDeg(yaw)).padStart(3, '0'));
    for (const t of this.ticks) {
      this.place(t, barX(relAngle((-t.deg * Math.PI) / 180, yaw), SPAN, this.halfW));
      const under = t.x != null && Math.abs(t.x) < 14 && t.deg % 90 !== 0; // the caret covers a number; letters stay
      if (t.node.classList.contains('atcaret') !== under) t.node.classList.toggle('atcaret', under);
    }
    if (!me || !snap) return;
    const labelled: { m: Marker; d: number }[] = [];
    const at = (key: string, p: { x: number; z: number }) => {
      const m = this.markers.get(key)!;
      const d = Math.hypot(p.x - me.x, p.z - me.z);
      this.place(m, d < 4 ? null : barX(relAngle(yawToward(me, p), yaw), SPAN, this.halfW));
      if (m.x != null && m.label) labelled.push({ m, d });
    };
    // Cluster maps (past 10 islands): only the islands of the cluster you're in (the nearest island's) get a marker,
    // so the bar stays readable; owners looked up once, not per island.
    const owners = new Map<number, Snapshot['players'][number]>();
    for (const p of snap.players) if (!owners.has(p.island)) owners.set(p.island, p);
    let near: IslandLayout | null = null;
    if (map.length > 10) for (const isl of map) if (!near || Math.hypot(isl.center.x - me.x, isl.center.z - me.z) < Math.hypot(near.center.x - me.x, near.center.z - me.z)) near = isl;
    for (const isl of map) {
      if (near && clusterOf(isl) !== clusterOf(near) && isl.index !== myIsland) { const old = this.markers.get(`isl${isl.index}`); if (old) this.place(old, null); continue; }
      if (isl.index === myIsland) {
        const home = this.marker('home', 'home', 'Home');
        // Doorways being blocked: the home marker pulses red until they're clear.
        if (home.node.classList.contains('threat') !== homeThreat) home.node.classList.toggle('threat', homeThreat);
        at('home', isl.bunker.center);
        continue;
      }
      const owner = owners.get(isl.index);
      if (!owner) continue; // centre island (no owner): marked below
      const key = `isl${isl.index}`;
      const m = this.marker(key, 'island', '');
      m.node.style.setProperty('--c', hex(islandColor(isl.index)));
      const out = owner.eliminated, sealed = !!snap.sealed[isl.index];
      m.node.classList.toggle('out', out);
      m.node.classList.toggle('sealed', sealed && !out);
      setText(m.label!, `${owner.name}${out ? ' · OUT' : sealed ? ' · SEALED' : ''}`);
      at(key, isl.center);
    }
    // Teams: every living teammate gets a marker (shared team info: through walls, any distance).
    const mine = snap.players.find((p) => p.island === myIsland);
    for (const p of snap.players) {
      const key = `ally${p.id}`;
      if (mine?.team === undefined || p.id === mine.id || p.team !== mine.team || !p.alive) {
        const old = this.markers.get(key);
        if (old) this.place(old, null);
        continue;
      }
      const m = this.marker(key, 'ally', '');
      m.node.style.setProperty('--c', hex(islandColor(p.island)));
      const d = Math.round(Math.hypot(p.pos.x - me.x, p.pos.z - me.z));
      if (m.v !== d) { m.v = d; setText(m.label!, `${p.name} · ${d} m`); }
      at(key, p.pos);
    }
    // Sudden-death reveal: the nearest living rivals get a marker too (everyone is outlined through walls), so
    // one off-screen still shows. Capped at SD_RIVALS (big maps: the bar stays readable).
    const rivals = snap.suddenDeath
      ? snap.players.filter((p) => p.alive && p.id !== mine?.id && (mine?.team === undefined || p.team !== mine.team))
        .map((p) => ({ p, d: Math.hypot(p.pos.x - me.x, p.pos.z - me.z) })).sort((a, b) => a.d - b.d).slice(0, SD_RIVALS)
      : [];
    for (let i = 0; i < SD_RIVALS; i++) {
      const key = `sd${i}`, r = rivals[i];
      if (!r) { const old = this.markers.get(key); if (old) this.place(old, null); continue; }
      const m = this.marker(key, 'ally rival', '');
      m.node.style.setProperty('--c', hex(islandColor(r.p.island)));
      const d = Math.round(r.d), v = r.p.id * 100000 + d;
      if (m.v !== v) { m.v = v; setText(m.label!, `${r.p.name} · ${d} m`); }
      at(key, r.p.pos);
    }
    // Centre island, when the map has one (an island with no owner), and the potion seller(s).
    const owned = new Set(snap.players.map((p) => p.island));
    for (const isl of map) if (!owned.has(isl.index) && isl.index !== myIsland) { this.marker(`mid${isl.index}`, 'island center', 'Center'); at(`mid${isl.index}`, isl.center); }
    (snap.potionShops ?? []).forEach((sh, i) => { this.marker(`pot${i}`, 'potion', 'Potions'); at(`pot${i}`, sh.pos); });
    // Sudden-death storm: a marker toward the ring's centre with the distance to its edge (to safety when outside).
    const st = snap.storm && localStorm(snap.storm, me.x, me.z);
    if (st) {
      const m = this.marker('storm', 'storm', '');
      const edge = Math.hypot(me.x - st.x, me.z - st.z) - st.r;
      m.node.classList.toggle('outside', edge > 0);
      setText(m.label!, edge > 0 ? `Safe · ${Math.ceil(edge)} m` : `Ring · ${Math.floor(-edge)} m`);
      at('storm', { x: st.x, z: st.z });
    } else if (this.markers.has('storm')) this.place(this.markers.get('storm')!, null);
    // Markers in the same direction: only the nearest keeps its label (no overlapping text).
    // Islands (players) win over the potion seller; then the nearer one.
    const rank = (m: Marker) => (m.node.classList.contains('potion') ? 1 : 0);
    labelled.sort((p, q) => rank(p.m) - rank(q.m) || p.d - q.d);
    const taken: number[] = [];
    for (const { m } of labelled) {
      // Labels run right of their dot and are capped at 84px (CSS), so 100px apart never overlaps.
      const clash = taken.some((x) => Math.abs(x - m.x!) < 100);
      if (!clash) taken.push(m.x!);
      if (m.node.classList.contains('nolabel') !== clash) m.node.classList.toggle('nolabel', clash);
    }
    this.danger = this.danger.filter((d) => nowMs - d.at < DANGER_SEC * 1000);
    for (let i = 0; i < 4; i++) {
      const m = this.marker(`danger${i}`, 'danger');
      const d = this.danger[i];
      if (!d) { this.place(m, null); continue; }
      // 5 % fade steps, written only when they change: a write per frame per marker restyled the HUD every frame.
      const op = String(Math.round((1 - (nowMs - d.at) / (DANGER_SEC * 1000)) * 20) / 20);
      if (m.op !== op) { m.op = op; m.node.style.opacity = op; }
      this.place(m, barX(relAngle(yawToward(me, d.from), yaw), SPAN, this.halfW) ?? (relAngle(yawToward(me, d.from), yaw) > 0 ? this.halfW : -this.halfW));
    }
  }
}

function recapCard(r: Recap): HTMLElement {
  const card = el('div', 'qol-recap glass');
  card.dataset.testid = 'death-recap';
  const head = el('div', 'qr-head');
  const icon = el('span', 'qr-icon');
  if (r.weapon && Object.hasOwn(ICONS, r.weapon)) icon.innerHTML = ICONS[r.weapon as IconKind];
  else icon.textContent = r.weapon === 'water' ? '≈' : r.weapon === 'fall' ? '↓' : r.weapon === 'lightning' ? 'ϟ' : r.weapon === 'storm' ? '◎' : r.weapon === 'fire' ? '✹' : '✕';
  const title = el('div', 'qr-title', r.title);
  head.append(icon, title);
  if (r.killer) {
    const dot = el('span', 'dot');
    dot.style.background = hex(islandColor(r.killer.island));
    title.prepend(dot);
  }
  card.append(head);
  const facts: string[] = [];
  if (r.weapon && r.killer) facts.push(WEAPON_NAME[r.weapon] ?? r.weapon);
  if (r.distance !== null) facts.push(`${r.distance} m`);
  if (r.headshot) facts.push('Headshot');
  if (facts.length) card.append(el('div', 'qr-facts', facts.join(' · ')));
  if (r.killerHp !== null) {
    const left = el('div', 'qr-left');
    left.dataset.testid = 'recap-killer-hp';
    left.append(el('span', 'qr-k', 'They had'), el('span', 'qr-hp', `${r.killerHp} HP`));
    if (r.killerShield) left.append(el('span', 'qr-sh', `+${r.killerShield} shield`));
    card.append(left);
  }
  if (r.bySource.length) {
    const list = el('div', 'qr-sources');
    list.append(el('div', 'qr-k', 'Damage taken · last 10 s'));
    const max = Math.max(...r.bySource.map((s) => s.amount));
    for (const s of r.bySource) {
      const row = el('div', `qr-src ${s.source}`);
      const bar = el('span', 'qr-bar');
      bar.style.width = `${Math.round((60 * s.amount) / max)}px`;
      row.append(el('span', 'qr-sname', SOURCE_LABEL[s.source]), bar, el('span', 'qr-amt', String(s.amount)));
      list.append(row);
    }
    card.append(list);
  }
  return card;
}

const WEAPON_NAME: Record<string, string> = {
  fists: 'Fists', pistol: 'Pistol', smg: 'SMG', shotgun: 'Shotgun', rifle: 'Rifle', sniper: 'Sniper', rocket: 'Rocket', grenade: 'Grenade', charge: 'Breach charge',
  barrel: 'Fuel barrel', propane: 'Propane tank', trap: 'Spike trap', turret: 'Sentry turret',
};
const ITEM_NAME: Record<string, string> = {
  ...WEAPON_NAME, sandbags: 'Sandbags', wood: 'Wood', metal: 'Metal', steel: 'Steel', scaffold: 'Scaffold', ramp: 'Ramp', container: 'Container',
  ammo: 'Ammo', medkit: 'Medkit', smoke: 'Smoke', flash: 'Flashbang', shieldSmall: 'Shield S', shieldBig: 'Shield L', healPotion: 'Heal', speedPotion: 'Speed', genUpgrade: 'Generator ↑',
};

/** Eliminations, with assists after a plus (older hosts send neither: 0). */
const elimsCell = (s: PlayerStats) => `${s.elims ?? 0}${s.assists ? ` +${s.assists}` : ''}`;

function summaryNode(stats: PlayerStats[], snap: Snapshot, humanId: number): HTMLElement {
  const root = el('div', 'qol-summary glass');
  root.dataset.testid = 'match-summary';
  const nameOf = (id: number) => snap.players.find((p) => p.id === id);
  const aw = awards(stats);
  if (aw.length) {
    const row = el('div', 'qs-awards');
    for (const a of aw) {
      const p = nameOf(a.id);
      const chip = el('div', `qs-award ${a.key}`);
      chip.dataset.testid = `award-${a.key}`;
      chip.append(el('div', 'qs-atitle', a.title), el('div', 'qs-aname', p ? (p.id === humanId ? 'You' : p.name) : `#${a.id}`), el('div', 'qs-adetail', a.detail));
      row.append(chip);
    }
    root.append(row);
  }
  const table = el('table');
  const head = el('tr');
  for (const h of ['', 'Player', 'Kills', 'Elims', 'Deaths', 'Damage', 'Seals', 'Built', 'Cash', 'Spoils', 'Longest life']) head.append(el('th', '', h));
  table.append(el('thead'));
  table.tHead!.append(head);
  const body = el('tbody');
  for (const s of summaryOrder(stats)) {
    const p = nameOf(s.id);
    const tr = el('tr', s.id === humanId ? 'you' : '');
    tr.dataset.testid = `summary-${s.id}`;
    const dot = el('span', 'dot');
    dot.style.background = hex(islandColor(p?.island ?? 0));
    const dc = el('td');
    dc.append(dot);
    const name = el('td', 'qs-name', p?.name ?? `#${s.id}`);
    if (s.id === humanId) name.append(el('span', 'tagpill you', 'you'));
    tr.append(dc, name, ...[s.kills, elimsCell(s), s.deaths, s.damage, s.seals, s.built, `$${s.cash}`, `$${s.spoils ?? 0}`, fmtLife(s.longestLife)].map((v) => el('td', 'num', String(v))));
    body.append(tr);
  }
  table.append(body);
  root.append(table);
  return root;
}

export type QolActions = { quickBuy(item: ShopItem): void; play(cue: Cue): void };

export class QolHud {
  private compass = new Compass();
  private recap = new RecapTracker();
  private recapNode: HTMLElement | null = null;
  /** Whose death the recap card is about (the local player, or the one being spectated). */
  private recapFor = 0;
  private endEl: HTMLElement | null = null;
  private ammo = el('div', 'qol-ammo');
  private net = el('div', 'qol-net glass');
  private health = new LinkHealth();
  private alerts: AlertHud;
  private summaryKey = '';
  private map: IslandLayout[] = [];
  private humanId = 0;
  /** The local player (humanId follows the viewed player while spectating). */
  private ownId = 0;
  private myIsland = 0;
  lastBuy: ShopItem | null = null;

  constructor(private hudRoot: HTMLElement, private act: QolActions, private opts: { online: boolean; isHost: boolean }) {
    this.ammo.dataset.testid = 'ammo-warning';
    this.net.dataset.testid = 'net-indicator';
    show(this.ammo, false);
    show(this.net, false);
    const tc = hudRoot.querySelector('.tc');
    if (tc) tc.prepend(this.compass.root); else { console.warn('[qol] HUD top-centre not found; compass on its own'); hudRoot.append(this.compass.root); }
    hudRoot.append(this.ammo);
    (hudRoot.querySelector('.tr') ?? hudRoot).append(this.net); // the top-right column (hud.ts), never over the fps / minimap
    this.alerts = new AlertHud(hudRoot, (c) => act.play(c));
    netStatus.online = opts.online;
    netStatus.isHost = opts.isHost;
  }

  setMap(map: IslandLayout[], humanId: number, island: number) {
    this.map = map;
    this.humanId = humanId;
    this.ownId = humanId;
    this.myIsland = island;
    this.alerts.setMap(map, humanId);
  }

  /** Spectating: compass, alerts, hit arcs and death recap follow the viewed player (viewed.ts). */
  setViewed(id: number, island: number) {
    if (id === this.humanId) return;
    this.humanId = id;
    if (island >= 0) this.myIsland = island;
    this.alerts.setViewed(id);
  }

  /** Every applied snapshot (after the HUD's own update). Returns the death recap on the snapshot you died. */
  onSnapshot(s: Snapshot, selected: number): Recap | null {
    const now = performance.now();
    const me = s.players.find((p) => p.id === this.humanId);
    for (const e of s.events) {
      if (e.type !== 'hit' || e.data.target !== this.humanId || typeof e.data.by !== 'number' || e.data.by === this.humanId) continue;
      // A sentry turret's hit: the compass points at the turret, not its owner.
      const tu = e.data.weapon === 'turret' ? turretSource(s.turrets, e.data.turret) : null;
      if (tu) { this.compass.hurtFrom(tu, now); continue; }
      const by = s.players.find((p) => p.id === e.data.by);
      if (by && !s.hidden?.includes(by.id)) this.compass.hurtFrom(by.pos, now);
    }
    const r = this.recap.onSnapshot(s, this.humanId);
    if (r) this.showRecap(r);
    if (me?.alive && this.recapNode) { this.recapNode.remove(); this.recapNode = null; }
    if (me) this.updateAmmo(me, selected);
    this.alerts.onSnapshot(s);
    this.updateSummary(s);
    return r;
  }

  /** Remote snapshot arrival (before buffering): drives the "bad connection" indicator. */
  onNetSnapshot() {
    this.health.onSnapshot(performance.now());
  }

  /** Every frame: compass + connection pill + shop quick-buy button. */
  frame(yaw: number, me: { x: number; z: number } | null, snap: Snapshot | null) {
    const now = performance.now();
    this.compass.frame(yaw, me, snap, this.map, this.myIsland, now, this.alerts.threat > 0);
    this.alerts.frame(yaw, me, this.myIsland);
    this.updateNet(now);
    this.updateQuickBuy();
    this.placeRecap();
  }

  /**
   * Your own recap joins the end screen once you're out (between the subtitle and the summary / buttons,
   * in the screen's flow, so nothing overlaps) and hides with it when you pick Spectate. During the killcam
   * it stays on the HUD, moved aside by .killcam-on.
   */
  private placeRecap() {
    const n = this.recapNode;
    if (!n) return;
    this.endEl ??= this.hudRoot.querySelector<HTMLElement>('.end-screen');
    const end = this.endEl;
    const inEnd = !!end?.dataset.key && this.recapFor === this.ownId && !this.hudRoot.classList.contains('killcam-on');
    // A spectated player's recap never sits over the end screen.
    const hide = !inEnd && end?.style.display === 'flex' ? 'none' : '';
    if (n.style.display !== hide) n.style.display = hide;
    const parent = inEnd ? end! : this.hudRoot;
    if (n.parentElement === parent) return;
    n.classList.toggle('in-end', inEnd);
    if (inEnd) parent.insertBefore(n, parent.querySelector('.qol-summary') ?? parent.querySelector('.end-buttons'));
    else parent.append(n);
  }

  private showRecap(r: Recap) {
    this.recapNode?.remove();
    this.recapNode = recapCard(r);
    this.recapFor = this.humanId;
    this.hudRoot.append(this.recapNode);
    this.placeRecap();
  }

  private updateAmmo(me: PlayerState, selected: number) {
    const held = me.hotbar[selected] ?? null;
    const a = isGunItem(held) ? me.inv.weapons[held] : undefined;
    const w = me.alive && a && isGunItem(held) ? ammoWarning(a.mag, a.spare, WEAPONS[held].mag, me.reloadUntil > 0) : null;
    show(this.ammo, !!w);
    if (w) { setText(this.ammo, w.text); this.ammo.dataset.kind = w.kind; }
    const slots = this.hudRoot.querySelectorAll<HTMLElement>('.hotbar .hb-slot');
    slots.forEach((node, i) => {
      const k = me.hotbar[i] ?? null;
      const ammo = isGunItem(k) ? me.inv.weapons[k] : undefined;
      const st = ammo ? slotAmmoState(ammo.mag, ammo.spare) : null;
      if ((node.dataset.ammo ?? '') !== (st ?? '')) node.dataset.ammo = st ?? '';
    });
  }

  private updateNet(now: number) {
    if (!this.opts.online) return;
    const myRtt = this.opts.isHost ? null : netStatus.rtt[this.humanId - 1] ?? null;
    const bad = !this.opts.isHost && this.health.bad(now, myRtt);
    const strained = netStatus.host === 'strained';
    const text = bad ? `Connection unstable${myRtt !== null ? ` · ${Math.round(myRtt)} ms` : ''}` : strained ? 'Host tick strained' : '';
    show(this.net, !!text);
    if (text) { setText(this.net, text); this.net.dataset.kind = bad ? 'bad' : 'strained'; }
  }

  private updateQuickBuy() {
    const head = this.hudRoot.querySelector<HTMLElement>('.panel.open[data-kind="shop"] .panel-head, .panel.open[data-kind="potions"] .panel-head');
    if (!head) return;
    let b = head.querySelector<HTMLButtonElement>('.qol-rebuy');
    const item = this.lastBuy;
    const potions = head.closest<HTMLElement>('.panel')?.dataset.kind === 'potions';
    const fits = !!item && (potions ? item.startsWith('shield') || item.endsWith('Potion') : !(item.startsWith('shield') || item.endsWith('Potion')));
    if (!fits) { b?.remove(); return; }
    if (!b) {
      b = el('button', 'btn small qol-rebuy');
      b.dataset.testid = 'quick-buy';
      b.onclick = () => { if (this.lastBuy) this.act.quickBuy(this.lastBuy); };
      head.insertBefore(b, head.lastElementChild);
    }
    // Only offer what can be bought again: hidden when owned/locked/hotbar full, disabled when unaffordable.
    const card = head.closest('.panel')?.querySelector<HTMLElement>(`.shop-item[data-item="${item}"]`);
    const blocked = !card || card.hidden || card.classList.contains('blocked');
    if (b.hidden !== blocked) b.hidden = blocked;
    const poor = !!card?.classList.contains('poor');
    if (b.disabled !== poor) b.disabled = poor;
    const price = card?.querySelector('.iprice')?.textContent ?? '';
    setText(b, `↻ ${ITEM_NAME[item!] ?? item} ${price}  (B)`);
  }

  private updateSummary(s: Snapshot) {
    const end = this.hudRoot.querySelector<HTMLElement>('.end-screen');
    if (!end || !s.stats || end.style.display !== 'flex') return;
    const key = `${end.dataset.key}`;
    if (key === this.summaryKey && end.querySelector('.qol-summary')) return;
    this.summaryKey = key;
    end.querySelector('.qol-summary')?.remove();
    const node = summaryNode(s.stats, s, this.humanId);
    const buttons = end.querySelector('.end-buttons');
    if (buttons) end.insertBefore(node, buttons); else end.append(node);
  }

  /** Ping column text for the scoreboard. */
  pingFor = (id: number, hostId: number | null): string => pingLabel(netStatus.rtt[id - 1], id === hostId);
}
