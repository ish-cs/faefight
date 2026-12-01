/**
 * Shop v2 panel, for every counter (a ShopCatalog): the home shop has four tabs (WEAPONS · BUILDING · GEAR · SUPPORT) in the game's panel style, a big
 * featured card + tiles with real item renders (shopArt atlas), a detail panel with the item's real stats, and the
 * fast paths: opens on the last tab, Tab / ←→ switch tab, 1–9 buy that slot, Enter buys the selection, R re-buys the
 * last loadout, and a quick strip (ammo · wood · medkit) one click from any tab. The potion seller is the same panel on one
 * page (no tabs, no quick strip, its own R loadout). Model: shopModel.ts. Styles: ui/shop.css.
 */
import { LOCK_ICON } from '../icons';
import { loadPrefs, savePrefs } from '../qol/prefs';
import { shopArt } from '../shopArt';
import { lockedGunOf } from '../../sim/economy';
import { isPieceItem } from '../../sim/hotbar';
import { utilCount, utilMax } from '../../sim/utility';
import type { PlayerState, ShopItem } from '../../sim/types';
import { funds } from '../../sim/vault';
import {
  HOME_CATALOG, RARITY_LABEL, SUPPORT_NOTE, TAB_LABEL, addToLoadout, blurbOf, loadoutPrice, rarityOf, roleOf, statsOf, tabItems, tabOf, tileView,
  type Loadout, type ShopCatalog, type ShopTab, type Stat, type TileCtx, type TileView,
} from './shopModel';

/** Pieces bought by BUY ×N / Shift+click (main.ts BULK_PIECES). */
export const BULK_N = 5;

export type ShopViewDeps = {
  buy(item: ShopItem, n: number): void;
  close(): void;
  /** A refused click: shake the tile; `poor` also flashes the cash readout. */
  deny(tile: HTMLElement, poor: boolean): void;
  /** Hover changed (for friends spectating you). */
  hover(item: ShopItem | null): void;
  name(item: ShopItem): string;
  details(item: ShopItem, price: number): string;
  price(item: ShopItem): number;
};

export type ShopCtx = TileCtx & { genMult: number; hookRange: number; mirror: boolean; extra?: readonly ShopItem[] };

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const setText = (e: Element | null, t: string) => { if (e && e.textContent !== t) e.textContent = t; };
const toggle = (e: Element, cls: string, on: boolean) => { if (e.classList.contains(cls) !== on) e.classList.toggle(cls, on); };
const setAttr = (e: Element, k: string, v: string) => { if (e.getAttribute(k) !== v) e.setAttribute(k, v); };

/** One detail-panel stat row (label, bar, value); an upgrade's bar shows now (solid) + the next level's gain (light). */
export function statRow(s: Stat): HTMLElement {
  const row = el('div', 'sh-stat');
  const bar = el('div', 'sh-bar');
  const fill = el('i');
  const now = s.k0 ?? s.k;
  fill.style.transform = `scaleX(${now.toFixed(3)})`;
  if (s.k0 !== undefined && s.k > s.k0) {
    const gain = el('span', 'sh-gain');
    gain.style.transform = `scaleX(${s.k.toFixed(3)})`;
    bar.append(gain);
  }
  bar.append(fill);
  row.dataset.now = now.toFixed(3);
  row.dataset.next = s.k.toFixed(3);
  row.append(el('span', 'sh-sl', s.label), bar, el('em', '', s.text));
  return row;
}

/** Remembered across opens and matches (prefs): the home shop's last tab and each counter's last loadout. */
let lastTab: ShopTab | null = null;
const loadouts: Record<ShopCatalog['loadout'], Loadout> = { lastLoadout: [], potionLoadout: [] };
const remembered = () => {
  if (lastTab === null) {
    const p = loadPrefs();
    lastTab = p.shopTab ?? 'weapons';
    loadouts.lastLoadout = p.lastLoadout ?? [];
    loadouts.potionLoadout = p.potionLoadout ?? [];
  }
};

export class ShopView {
  private root: HTMLElement | null = null;
  private tab: ShopTab = 'weapons';
  private selected: ShopItem | null = null;
  private hovered: ShopItem | null = null;
  /** Buys made since the panel opened: becomes the "last loadout" when it closes. */
  private session: Loadout = [];
  private views = new Map<ShopItem, TileView>();
  private me: PlayerState | null = null;
  private ctx: ShopCtx | null = null;

  constructor(private deps: ShopViewDeps, readonly catalog: ShopCatalog = HOME_CATALOG) {}

  private get tabbed() { return this.catalog.tabs.length > 1; }

  get currentTab() { return this.tab; }

  /** Build the panel's content into `panel` (opening the shop). */
  open(panel: HTMLElement, head: HTMLElement) {
    remembered();
    this.tab = this.tabbed ? lastTab! : this.catalog.tabs[0];
    this.session = [];
    this.selected = null;
    this.hovered = null;
    const root = el('div', 'shop2');
    root.dataset.catalog = this.catalog.kind;
    const top = el('div', 'sh-head');
    top.append(head);
    const tabs = el('div', 'sh-tabs');
    tabs.setAttribute('role', 'tablist');
    for (const t of this.catalog.tabs) {
      const b = el('button', 'sh-tab', TAB_LABEL[t]);
      b.type = 'button';
      b.dataset.tab = t;
      b.dataset.testid = `shop-tab-${t}`;
      b.setAttribute('role', 'tab');
      b.tabIndex = -1;
      b.onclick = () => this.setTab(t);
      tabs.append(b);
    }
    tabs.append(el('div', 'sh-tabhint', 'Tab / ← → switch'));
    const body = el('div', 'sh-body');
    const grid = el('div', 'shop-grid sh-grid');
    const detail = el('div', 'sh-detail');
    detail.dataset.testid = 'shop-detail';
    detail.append(
      el('div', 'sh-kicker'), el('div', 'sh-name'), el('div', 'sh-hero'), el('div', 'sh-stats'), el('div', 'sh-desc'),
      Object.assign(el('div', 'shop-info on'), { 'data-testid': 'shop-info' }),
    );
    (detail.querySelector('.shop-info') as HTMLElement).dataset.testid = 'shop-info';
    const buyRow = el('div', 'sh-buyrow');
    const buy = el('button', 'sh-buy');
    buy.type = 'button';
    buy.dataset.testid = 'shop-buy';
    buy.onclick = () => this.buySelected(1);
    const buyN = el('button', 'sh-buyn');
    buyN.type = 'button';
    buyN.dataset.testid = 'shop-buy-n';
    buyN.onclick = () => this.buySelected(Number(buyN.dataset.n) || 1);
    buyRow.append(buy, buyN);
    detail.append(buyRow);
    body.append(grid, detail);
    const foot = el('div', 'sh-foot');
    const hint = el('div', 'sh-hint');
    const n = Math.min(9, this.items().length);
    hint.innerHTML = this.tabbed ? '<b>1</b>–<b>9</b> buy · click buy · <b>Tab</b> / <b>←</b><b>→</b> category · <b>B</b> last item · opens on last tab'
      : `<b>1</b>–<b>${n}</b> buy · click buy · <b>Enter</b> buy selected · <b>B</b> last item`;
    const quick = el('div', 'sh-quick');
    if (this.catalog.quick.length) quick.append(el('span', 'sh-quick-label', 'Quick'));
    for (const item of this.catalog.quick) {
      const q = el('button', 'sh-qbtn');
      q.type = 'button';
      q.dataset.item = item;
      q.dataset.testid = `quick-${item}`;
      const art = shopArt(item);
      if (art) q.append(art);
      q.append(el('span', 'sh-qname', this.deps.name(item).replace(/ (box|barricade)$/i, '')), el('span', 'sh-qprice'));
      q.onclick = (e) => this.tryBuy(item, e.shiftKey && isPieceItem(item) ? BULK_N : 1, q);
      quick.append(q);
    }
    const rebuy = el('button', 'sh-rebuy');
    rebuy.type = 'button';
    rebuy.dataset.testid = 'shop-rebuy';
    rebuy.onclick = () => this.rebuy();
    foot.append(hint, quick, rebuy);
    root.append(el('div', 'sh-brackets'), top, ...(this.tabbed ? [tabs] : []), body, foot);
    panel.append(root);
    this.root = root;
    this.renderTab();
  }

  /** The panel closed: this visit's buys become the last loadout (R). */
  close() {
    if (this.session.length) {
      loadouts[this.catalog.loadout] = this.session;
      try { savePrefs({ [this.catalog.loadout]: this.session }); } catch (err) { console.warn('[shop] could not save the loadout', err); }
    }
    this.session = [];
    this.root = null;
  }

  setTab(t: ShopTab) {
    if (this.tab === t && this.root?.querySelector('.sh-grid .shop-item')) return;
    this.tab = t;
    if (this.tabbed) {
      lastTab = t;
      if (!this.ctx?.mirror) savePrefs({ shopTab: t });
    }
    this.selected = null;
    this.hovered = null;
    const hadFocus = !!this.root && this.root.contains(document.activeElement);
    this.renderTab();
    if (this.me && this.ctx) this.refresh(this.me, this.ctx);
    // The focused tile was just replaced: keep the keyboard on the panel (its keydown handler) instead of <body>.
    const panel = this.root?.parentElement;
    if (panel && !this.ctx?.mirror && (hadFocus || document.activeElement === document.body || !document.activeElement)) panel.focus({ preventScroll: true });
  }

  /** A friend spectating: show the item they point at (switching to its tab). */
  mirrorHover(item: ShopItem | null) {
    if (item) {
      const tile = lockedGunOf(item) ?? item;
      if (tabOf(tile, this.catalog) !== this.tab) this.setTab(tabOf(tile, this.catalog));
      this.hovered = tile;
    } else this.hovered = null;
    for (const b of this.tiles()) toggle(b, 'hover', b.dataset.item === this.hovered);
    if (this.me && this.ctx) this.refresh(this.me, this.ctx);
  }

  private tiles(): HTMLButtonElement[] {
    return this.root ? Array.from(this.root.querySelectorAll<HTMLButtonElement>('.sh-grid .shop-item')) : [];
  }

  private items(): ShopItem[] {
    return tabItems(this.tab, this.ctx?.extra ?? [], this.ctx?.genLevel ?? 1);
  }

  private renderTab() {
    const root = this.root;
    if (!root) return;
    for (const b of Array.from(root.querySelectorAll<HTMLElement>('.sh-tab'))) {
      const on = b.dataset.tab === this.tab;
      toggle(b, 'on', on);
      setAttr(b, 'aria-selected', String(on));
    }
    const grid = root.querySelector('.sh-grid') as HTMLElement;
    grid.dataset.tab = this.tab;
    const tiles: HTMLElement[] = [];
    this.items().forEach((item, i) => {
      const b = el('button', `shop-item sh-tile${i === 0 ? ' big' : ''}`);
      b.type = 'button';
      b.dataset.item = item;
      b.dataset.testid = `buy-${item}`;
      b.dataset.slot = String(i + 1);
      const art = el('span', 'sh-art');
      const img = shopArt(item);
      if (img) art.append(img);
      else console.error(`[shop] no art for ${item}`);
      const lock = el('span', 'ilock');
      lock.innerHTML = LOCK_ICON;
      b.append(
        el('span', 'sh-glow'), art, lock, el('span', 'sh-rar'), el('span', 'sh-key', i < 9 ? String(i + 1) : ''), el('span', 'ibadge'), el('span', 'istatus'),
        Object.assign(el('span', 'sh-foot2'), {}),
      );
      const foot = b.querySelector('.sh-foot2') as HTMLElement;
      foot.append(el('span', 'iname', this.deps.name(item)), el('span', 'iprice'));
      b.onclick = (e) => this.clickTile(item, b, e.shiftKey);
      const show = () => { this.hovered = item; this.selected = item; this.deps.hover(this.views.get(item)?.action ?? item); this.paintDetail(); };
      const hide = () => { if (this.hovered === item) { this.hovered = null; this.deps.hover(null); } };
      b.onmouseenter = show; b.onfocus = show; b.onmouseleave = hide; b.onblur = hide;
      tiles.push(b);
    });
    if (this.tab === 'support') {
      const note = el('div', 'sh-note', SUPPORT_NOTE);
      note.dataset.testid = 'shop-support-note';
      tiles.push(note);
    }
    grid.replaceChildren(...tiles);
  }

  /** Refresh every tile and the detail panel from the player's state (runs on each snapshot while open). */
  refresh(me: PlayerState, ctx: ShopCtx) {
    this.me = me;
    this.ctx = ctx;
    const root = this.root;
    if (!root) return;
    const cash = root.querySelector('.sh-cash b'), vault = root.querySelector('.sh-vault b');
    setText(cash, ctx.practice ? '∞' : `$${me.inv.cash}`);
    setText(vault, `$${Math.floor(me.vault.cash)}`);
    for (const b of this.tiles()) {
      const item = b.dataset.item as ShopItem;
      const v = tileView(item, me, ctx);
      this.views.set(item, v);
      const rar = rarityOf(item, ctx.genLevel);
      if (b.dataset.rarity !== rar) b.dataset.rarity = rar;
      setText(b.querySelector('.sh-rar'), RARITY_LABEL[rar]);
      setText(b.querySelector('.iprice'), ctx.practice && v.mode === 'buy' ? 'Free' : v.priceText);
      setText(b.querySelector('.istatus'), v.mode === 'locked' ? '' : v.status === 'Max' ? '' : v.status);
      const badge = b.querySelector('.ibadge') as HTMLElement;
      const chip = v.mode === 'lock' ? 'lock' : v.mode === 'locked' ? 'locked' : '';
      if (badge.dataset.chip !== chip || (!chip && badge.textContent !== v.badge)) {
        badge.dataset.chip = chip;
        if (chip) {
          // Padlock + LOCK / LOCKED ✓ (an SVG, no emoji).
          badge.innerHTML = LOCK_ICON;
          badge.append(chip === 'lock' ? 'Lock' : 'Locked ✓');
        } else badge.textContent = v.badge;
      }
      if (b.dataset.mode !== v.mode) b.dataset.mode = v.mode;
      if (b.dataset.st !== v.status) b.dataset.st = v.status;
      toggle(b, 'poor', v.poor);
      toggle(b, 'blocked', !!v.status);
      toggle(b, 'show-lock', v.mode !== 'buy');
      setAttr(b, 'aria-disabled', String(v.disabled));
      const what = v.mode === 'lock' ? `Lock ${this.deps.name(item)}` : this.deps.name(item);
      setAttr(b, 'aria-label', `${what}, $${v.price}${v.status ? `, ${v.status}` : v.poor ? ', not enough cash' : ''}${v.badge && v.mode === 'buy' ? `, ${v.badge}` : ''}`);
    }
    for (const q of Array.from(root.querySelectorAll<HTMLButtonElement>('.sh-qbtn'))) {
      const item = q.dataset.item as ShopItem;
      const v = tileView(item, me, ctx);
      setText(q.querySelector('.sh-qprice'), ctx.practice ? 'Free' : `$${v.price}`);
      setAttr(q, 'aria-disabled', String(v.disabled));
      setAttr(q, 'aria-label', `Quick buy ${this.deps.name(item)}, $${v.price}${v.status ? `, ${v.status}` : v.poor ? ', not enough cash' : ''}`);
      toggle(q, 'poor', v.poor);
      toggle(q, 'blocked', !!v.status);
    }
    const rb = root.querySelector('.sh-rebuy') as HTMLButtonElement;
    const l = loadouts[this.catalog.loadout];
    const total = loadoutPrice(l, this.deps.price);
    setText(rb, l.length ? `R · Re-buy last ($${total})` : 'R · Re-buy last (none yet)');
    setAttr(rb, 'aria-disabled', String(!l.length));
    rb.title = l.length ? l.map((x) => `${x.n > 1 ? `${x.n}× ` : ''}${this.deps.name(lockedGunOf(x.item) ?? x.item)}${lockedGunOf(x.item) ? ' lock' : ''}`).join(', ') : 'Buy something: next time R buys the same again';
    this.paintDetail();
  }

  /** The detail panel: the hovered item, else the last one pointed at, else the featured card. */
  private paintDetail() {
    const root = this.root, me = this.me, ctx = this.ctx;
    if (!root || !me || !ctx) return;
    const items = this.items();
    const item = this.hovered ?? (this.selected && items.includes(this.selected) ? this.selected : items[0]);
    for (const b of this.tiles()) toggle(b, 'sel', b.dataset.item === item);
    const v = this.views.get(item) ?? tileView(item, me, ctx);
    const d = root.querySelector('.sh-detail') as HTMLElement;
    const rar = rarityOf(item, ctx.genLevel);
    if (d.dataset.rarity !== rar) d.dataset.rarity = rar;
    if (d.dataset.item !== item) {
      d.dataset.item = item;
      const hero = d.querySelector('.sh-hero') as HTMLElement;
      const art = shopArt(item);
      hero.replaceChildren(...(art ? [art] : []));
    }
    toggle(d, 'locked', v.mode === 'locked');
    const where = v.mode === 'lock' ? ' · Lock' : item === 'genUpgrade' ? ' · Home shop' : '';
    setText(d.querySelector('.sh-kicker'), `${RARITY_LABEL[rar]} · ${roleOf(item)}${where}`);
    setText(d.querySelector('.sh-name'), v.mode === 'lock' ? `Lock ${this.deps.name(item)}` : this.deps.name(item));
    const stats = statsOf(item, me, ctx.genLevel, ctx.hookRange);
    const box = d.querySelector('.sh-stats') as HTMLElement;
    const key = stats.map((s) => `${s.label}${s.text}${s.k}${s.k0}`).join('|');
    if (box.dataset.key !== key) {
      box.dataset.key = key;
      box.replaceChildren(...stats.map(statRow));
    }
    setText(d.querySelector('.sh-desc'), blurbOf(item, v.mode));
    const why = v.status === 'Home shop' ? ' · only at your home shop' : v.status && v.status !== 'Max' && v.status !== 'Locked' ? ` · ${v.status}` : v.poor ? ` · need $${v.price - funds(me)} more` : '';
    const info = d.querySelector('.shop-info') as HTMLElement;
    const infoText = this.deps.details(v.action ?? item, v.price) + why;
    setText(info, infoText);
    if (info.title !== infoText) info.title = infoText; // the line ends in "…" when long
    const buy = d.querySelector('.sh-buy') as HTMLButtonElement;
    const label = v.mode === 'locked' ? 'Locked ✓' : v.status === 'Max' ? 'Max level' : v.status ? v.status : v.mode === 'lock' ? `Lock · $${v.price}` : ctx.practice ? 'Buy · Free' : `Buy · $${v.price}`;
    setText(buy, label);
    setAttr(buy, 'aria-disabled', String(v.disabled));
    toggle(buy, 'poor', v.poor);
    const n = v.mode === 'buy' && !v.status ? (isPieceItem(item) ? BULK_N : item === 'smoke' || item === 'flash' ? utilMax(item) - utilCount(me.inv, item) : 0) : 0;
    const buyN = d.querySelector('.sh-buyn') as HTMLButtonElement;
    buyN.hidden = n < 2;
    if (n >= 2) {
      buyN.dataset.n = String(n);
      setText(buyN, `Buy ×${n}`);
      const can = ctx.practice || funds(me) >= v.price * n;
      setAttr(buyN, 'aria-disabled', String(!can));
    }
  }

  private clickTile(item: ShopItem, b: HTMLElement, shift: boolean) {
    this.selected = item;
    const v = this.views.get(item);
    if (!v) return;
    this.tryBuy(item, shift && isPieceItem(item) && v.mode === 'buy' ? BULK_N : 1, b);
  }

  /** Buy what the tile for `item` does right now (the item, or its gun's lock), `n` times. */
  private tryBuy(item: ShopItem, n: number, from: HTMLElement): boolean {
    if (this.ctx?.mirror || !this.me || !this.ctx) return false;
    const v = tileView(item, this.me, this.ctx);
    if (v.disabled || !v.action) { this.deps.deny(from, v.poor); return false; }
    this.deps.buy(v.action, n);
    this.session = addToLoadout(this.session, v.action, n);
    return true;
  }

  private buySelected(n: number) {
    const items = this.items();
    const item = this.hovered ?? (this.selected && items.includes(this.selected) ? this.selected : items[0]);
    const tile = this.tiles().find((b) => b.dataset.item === item) ?? (this.root?.querySelector('.sh-buy') as HTMLElement);
    this.tryBuy(item, n, tile);
  }

  /** R: buy the last loadout again (skipping what you already have or can't take now, and what you can't afford). */
  rebuy(): number {
    const me = this.me, ctx = this.ctx;
    if (!me || !ctx || ctx.mirror) return 0;
    const l = loadouts[this.catalog.loadout];
    const rb = this.root?.querySelector('.sh-rebuy') as HTMLElement | null;
    if (!l.length) { if (rb) this.deps.deny(rb, false); return 0; }
    let left = ctx.practice ? Infinity : funds(me), bought = 0;
    for (const { item: action, n } of l) {
      const tile = lockedGunOf(action) ?? action;
      const v = tileView(tile, me, ctx);
      if (v.action !== action || v.status) continue;
      const k = Math.min(n, Math.floor(left / Math.max(1, v.price)));
      if (k <= 0) continue;
      this.deps.buy(action, k);
      this.session = addToLoadout(this.session, action, k);
      left -= k * v.price;
      bought += k;
    }
    if (!bought && rb) this.deps.deny(rb, true);
    return bought;
  }

  /** Keys while the shop has focus. Returns true when handled. */
  key(e: KeyboardEvent): boolean {
    if (!this.root || e.target instanceof HTMLInputElement) return false;
    const tabs = this.catalog.tabs;
    const at = tabs.indexOf(this.tab);
    const step = (d: number) => this.setTab(tabs[(at + d + tabs.length) % tabs.length]);
    if (this.tabbed && e.key === 'Tab') { e.preventDefault(); step(e.shiftKey ? -1 : 1); return true; }
    if (this.tabbed && e.key === 'ArrowRight') { e.preventDefault(); step(1); return true; }
    if (this.tabbed && e.key === 'ArrowLeft') { e.preventDefault(); step(-1); return true; }
    if (e.repeat) return false;
    const digit = /^Digit([1-9])$/.exec(e.code) ?? /^Numpad([1-9])$/.exec(e.code);
    if (digit) {
      e.preventDefault();
      const i = Number(digit[1]) - 1;
      const item = this.items()[i];
      const b = this.tiles()[i];
      if (item && b) { this.selected = item; this.hovered = null; this.paintDetail(); this.clickTile(item, b, e.shiftKey); }
      return true;
    }
    if (e.code === 'KeyR') { e.preventDefault(); this.rebuy(); return true; }
    if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); this.buySelected(1); return true; }
    return false;
  }
}
