import { countOf, HOTBAR_SIZE } from '../sim/hotbar';
import type { HotbarItem, Loadout, PlayerState, VaultAction } from '../sim/types';
import { VAULT_LEVELS, VAULT_MAX_LEVEL } from '../sim/constants';
import { bankAboveLoadout, emptyLoadout, funds, isUnit as isUnitKind, itemUnits, LOADOUT_MAX_KEEP, loadoutMax, vaultLevel, vaultSpec, vaultUpgradePrice } from '../sim/vault';
import { iconGroup } from './icons';
import { shopArt } from './shopArt';
import { RARITY_LABEL, rarityOf, rarityOfPrice } from './shop/shopModel';
import { statRow } from './shop/shopView';
import { bumpLoadout, cellCount, keepCashAction, loadoutKinds, moveAction, moveCount, vaultCells, type MoveMods } from './vaultUi';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};
const setText = (e: HTMLElement, t: string) => { if (e.textContent !== t) e.textContent = t; };

/** Smallest vault grid (empty cells pad it so it reads as storage, and is a big drop target). */
const MIN_VAULT_CELLS = 10;
const DRAG_PX = 5;
/** Spinner step of the cash fields ($): 12 clicks to get to $12 was too slow (user, replay 7430d6). */
const CASH_STEP = 25;

type Side = 'carried' | 'stored';
type Drag = { kind: HotbarItem; from: Side; cell: HTMLElement; x0: number; y0: number; shift: boolean; one: boolean; moved: boolean; ghost: HTMLElement | null };

export const VAULT_HINT = 'Click to move · Shift-click: move 1';
/** Footer key hint (the same chip style as the shop's). */
const KEY_HINT = '<b>1</b>–<b>9</b> bank that slot · click move · <b>Shift</b> 1 · drag · hold <b>E</b> bank extras';
export const DEATH_HINT = 'What you carry drops when you die';

/**
 * The vault panel, in the shop's panel style (ui/shop.css: hazard edge, orange brackets, flat dark tiles with item
 * renders and a rarity edge, an upgrade card with real stats like the shop's detail panel). Built to read in a few seconds: one big cash control (bank / take) with the death rule, the two
 * grids ("On you" / "In vault": click a stack, Shift-click one, or drag), one level line with the upgrade, and the
 * respawn refill as a single toggle with its editor folded away. Exact amounts, keep-$ and quick-bank sit behind
 * "More". Renders into the HUD's panel element; every change goes out as a VaultAction (moves need you at your
 * vault; the loadout is accepted anywhere).
 */
export class VaultPanel {
  private carriedGrid = el('div', 'vault-grid carried');
  private storedGrid = el('div', 'vault-grid stored');
  private carriedTitle = el('div', 'vault-col-title');
  private storedTitle = el('div', 'vault-col-title');
  private bankBtn = el('button', 'btn primary vault-bank');
  private takeBtn = el('button', 'btn vault-take');
  private amount = el('input', 'cash-input vault-amount');
  private keep = el('input', 'cash-input');
  private info = el('div', 'shop-info', VAULT_HINT);
  private more = el('div', 'vault-more');
  private moreBtn = el('button', 'vault-link');
  private loadoutBox = el('div', 'vl-items');
  private loadoutTitle = el('div', 'vault-k');
  private loadoutBody = el('div', 'vl-body');
  private loadoutOn = el('input');
  private loadoutSum = el('span', 'vl-sum');
  private editBtn = el('button', 'vault-link');
  private loadoutKeep = el('input', 'cash-input');
  private loadoutBuy = el('input');
  private levelText = el('div', 'sh-name vault-level-text');
  private upgradeBtn = el('button', 'sh-buy vault-upgrade');
  private card = el('div', 'sh-detail vault-card');
  private cardKicker = el('div', 'sh-kicker');
  private cardStats = el('div', 'sh-stats');
  private cardDesc = el('div', 'sh-desc');
  private wrap: HTMLElement | null = null;
  private drag: Drag | null = null;
  private wheelAcc = 0;
  private sig = '';
  private me: PlayerState | null = null;
  /** Loadout as edited here (sent on every change; the sim's copy catches up a tick later). */
  private draft: Loadout = emptyLoadout();
  /** The refill switched off: what it held, so switching it back on restores it. */
  private saved: Loadout | null = null;

  constructor(private root: HTMLElement, private send: (a: VaultAction) => void) {
    // A drag must never outlive its pointer: capture lost (cell re-rendered or removed), focus lost, or the game
    // took the pointer back. Otherwise the ghost stays stuck on screen and the stale drag blocks every refresh.
    document.addEventListener('lostpointercapture', () => this.cancelDrag(), true);
    document.addEventListener('pointerlockchange', () => { if (document.pointerLockElement) this.cancelDrag(); });
    window.addEventListener('blur', () => this.cancelDrag());
  }

  /** Drop any drag in progress without moving anything (panel closing, pointer lost). */
  cancelDrag() {
    if (this.drag) this.endDrag();
  }

  /** Full build (panel opened). */
  render(header: HTMLElement, me: PlayerState) {
    this.me = me;
    this.draft = structuredClone(me.loadout ?? emptyLoadout());
    const btn = (t: string, tip: string, id: string, f: () => void, b = el('button', 'btn small', t)) => {
      b.type = 'button';
      b.dataset.testid = id;
      b.onclick = f;
      this.tip(b, tip);
      return b;
    };

    // ---- cash: the one big action, and the rule that makes it matter ----
    const money = el('div', 'vault-money');
    btn('', 'Put all carried cash in the vault', 'vault-deposit-all', () => {
      const m = this.me; if (m && m.inv.cash > 0) this.send({ deposit: { cash: Math.floor(m.inv.cash) } });
    }, this.bankBtn);
    btn('', 'Take all vault cash out (shops take vault cash anyway)', 'vault-withdraw-all', () => {
      const m = this.me; if (m && m.vault.cash >= 1) this.send({ withdraw: { cash: Math.floor(m.vault.cash) } });
    }, this.takeBtn);
    const safe = el('div', 'vault-safe');
    safe.dataset.testid = 'vault-death-hint';
    safe.append(el('b', '', 'Vault is safe from death'), el('span', '', DEATH_HINT));
    money.append(this.bankBtn, this.takeBtn, safe);

    // ---- the two grids ----
    const cols = el('div', 'vault-cols');
    const col = (title: HTMLElement, grid: HTMLElement, side: Side) => {
      const c = el('div', `vault-col ${side}`);
      grid.dataset.drop = side;
      grid.dataset.testid = `vault-grid-${side}`;
      c.append(title, grid);
      return c;
    };
    cols.append(col(this.carriedTitle, this.carriedGrid, 'carried'), col(this.storedTitle, this.storedGrid, 'stored'));

    // ---- level: the upgrade card (like the shop's detail panel) ----
    this.levelText.dataset.testid = 'vault-level';
    this.card.dataset.testid = 'vault-card';
    this.upgradeBtn.type = 'button';
    this.upgradeBtn.dataset.testid = 'vault-upgrade';
    this.upgradeBtn.onclick = () => { if (this.upgradeBtn.getAttribute('aria-disabled') !== 'true') this.send({ upgrade: true }); };
    for (const n of [this.upgradeBtn, this.levelText]) {
      n.addEventListener('mouseenter', () => { this.setInfo(n.title); this.info.classList.add('on'); });
      n.addEventListener('mouseleave', () => { this.setInfo(VAULT_HINT); this.info.classList.remove('on'); });
    }
    const hero = el('div', 'sh-hero');
    const art = shopArt('vault');
    if (art) hero.append(art);
    else console.error('[vault] no art for the vault card');
    const buyRow = el('div', 'sh-buyrow');
    buyRow.append(this.upgradeBtn);
    this.card.replaceChildren(this.cardKicker, this.levelText, hero, this.cardStats, this.cardDesc, buyRow);

    // ---- respawn refill: one switch; the editor is folded away ----
    const lo = el('div', 'vault-loadout');
    lo.dataset.testid = 'vault-loadout';
    const sw = el('label', 'ui-toggle');
    this.loadoutOn.type = 'checkbox'; this.loadoutOn.dataset.testid = 'loadout-on';
    this.loadoutOn.onchange = () => this.setRefill(this.loadoutOn.checked);
    sw.append(this.loadoutOn, el('span', 'knob'));
    const swLabel = el('label', 'vl-label', 'Auto-refill my hotbar on respawn');
    swLabel.onclick = (e) => { e.preventDefault(); this.loadoutOn.click(); };
    this.editBtn.type = 'button'; this.editBtn.dataset.testid = 'vault-loadout-edit';
    this.editBtn.onclick = () => this.showEdit(this.loadoutBody.hidden);
    const head = el('div', 'vl-head');
    head.append(sw, swLabel, this.loadoutSum, this.editBtn);
    this.tip(head, 'On respawn the vault tops your hotbar back up to these amounts');
    this.loadoutKeep.type = 'number'; this.loadoutKeep.min = '0'; this.loadoutKeep.max = String(LOADOUT_MAX_KEEP); this.loadoutKeep.placeholder = '$0';
    this.loadoutKeep.step = String(CASH_STEP); // the arrows move $25 a click (any amount can still be typed)
    this.loadoutKeep.dataset.testid = 'loadout-keep';
    this.loadoutKeep.onchange = () => this.editLoadout({ ...this.draft, keep: Math.max(0, Math.min(LOADOUT_MAX_KEEP, Math.floor(Number(this.loadoutKeep.value) || 0))) });
    this.tip(this.loadoutKeep, 'Carried cash the vault hands you on every respawn');
    this.loadoutBuy.type = 'checkbox'; this.loadoutBuy.dataset.testid = 'loadout-buy';
    this.loadoutBuy.onchange = () => this.editLoadout({ ...this.draft, buy: this.loadoutBuy.checked });
    const buyLabel = el('label', 'vl-buy');
    buyLabel.append(this.loadoutBuy, el('span', '', 'Buy what the vault lacks'));
    this.tip(buyLabel, 'On respawn, anything the vault is short of is bought at shop price from vault cash');
    const keepLabel = el('label', 'vl-keep');
    keepLabel.append(el('span', '', 'Start with'), this.loadoutKeep, el('span', '', 'on me'));
    const opts = el('div', 'vl-opts');
    opts.append(this.loadoutTitle, keepLabel, buyLabel);
    const stashNote = el('div', 'vault-tips', 'Stored items beyond these amounts stay in the vault (e.g. a breakout charge): take them by hand');
    stashNote.dataset.testid = 'vault-stash-note';
    this.loadoutBody.replaceChildren(this.loadoutBox, opts, stashNote);
    lo.append(head, this.loadoutBody);
    this.showEdit(false);

    // ---- More: exact amounts, keep $, quick-bank ----
    this.amount.type = 'number'; this.amount.min = '0'; this.amount.placeholder = 'All'; this.amount.dataset.testid = 'vault-move-amount';
    this.tip(this.amount, 'Move exactly this many per click or drag (blank = the whole stack) · scroll over a stack to set it');
    this.keep.type = 'number'; this.keep.min = '0'; this.keep.placeholder = '$'; this.keep.step = String(CASH_STEP); this.keep.dataset.testid = 'vault-keep-input';
    this.tip(this.keep, 'Carried cash to keep on you: banks the rest, or takes what is missing out of the vault');
    const exact = el('label', 'vault-field');
    exact.append(el('span', 'vault-k', 'Move'), this.amount);
    const keep = el('label', 'vault-field');
    keep.append(el('span', 'vault-k', 'Keep'), this.keep);
    this.more.replaceChildren(el('div', 'vault-tips', 'Drag works too: Shift-drag half, Ctrl/Alt-drag one · scroll a stack for an exact amount · hold E at the vault: bank all extras'), exact, keep,
      btn('Keep $', 'Keep this much carried cash on you; the rest goes in the vault', 'vault-keep', () => {
        const m = this.me; const v = Number(this.keep.value);
        if (!m || this.keep.value === '' || !Number.isFinite(v)) return;
        const a = keepCashAction(m.inv.cash, m.vault.cash, v);
        if (a) this.send(a);
      }),
      btn('Bank all extras', 'Bank everything above your auto-refill (same as holding E at the vault)', 'vault-quick-bank', () => this.quickBank()),
    );
    this.moreBtn.type = 'button'; this.moreBtn.dataset.testid = 'vault-more';
    this.moreBtn.onclick = () => this.showMore(this.more.hidden);
    this.showMore(false);

    const foot = el('div', 'sh-foot vault-foot');
    this.info.dataset.testid = 'vault-info';
    this.setInfo(VAULT_HINT);
    const hint = el('div', 'sh-hint');
    hint.innerHTML = KEY_HINT;
    foot.append(hint, this.info, this.moreBtn);
    const main = el('div', 'vault-main');
    main.append(money, cols, lo, this.more);
    const body = el('div', 'sh-body');
    body.append(main, this.card);
    const shHead = el('div', 'sh-head');
    shHead.append(header);
    const wrap = el('div', 'shop2 vault2');
    wrap.append(el('div', 'sh-brackets'), shHead, body, foot);
    this.wrap = wrap;
    this.root.replaceChildren(wrap);
    this.root.oncontextmenu = (e) => e.preventDefault(); // Ctrl-click on a Mac is a right click
    this.refresh(me, true);
  }

  private showEdit(open: boolean) {
    this.loadoutBody.hidden = !open;
    setText(this.editBtn, open ? 'Done ▴' : 'Edit ▾');
  }

  private showMore(open: boolean) {
    this.more.hidden = !open;
    setText(this.moreBtn, open ? 'Less ▴' : 'More ▾');
  }

  /**
   * The refill switch. Off: an empty loadout (remembered, so on restores it). On: the remembered one, else what
   * you carry now (up to your level's kinds); with nothing to copy it just opens the editor.
   */
  private setRefill(on: boolean) {
    const me = this.me;
    if (!me) return;
    if (!on) {
      if (refillOn(this.draft)) this.saved = this.draft;
      this.editLoadout(emptyLoadout());
      return;
    }
    let l = this.saved;
    if (!l || !refillOn(l)) {
      l = emptyLoadout();
      const maxKinds = vaultSpec(me).kinds;
      for (const k of me.hotbar) {
        if (!k || Object.keys(l.items).length >= maxKinds) continue;
        const n = Math.min(countOf(me.inv, k), loadoutMax(k));
        if (n > 0) l.items[k] = n;
      }
    }
    this.saved = null;
    if (refillOn(l)) this.editLoadout(l);
    else { this.loadoutOn.checked = false; this.setInfo('Nothing on you to refill: add items with +'); this.info.classList.add('on'); }
    this.showEdit(true);
  }

  /** Live update from the latest snapshot (cheap when nothing changed; deferred while dragging). */
  refresh(me: PlayerState, force = false) {
    this.me = me;
    if (this.drag) return;
    const sig = JSON.stringify([me.inv, me.vault, me.hotbar, me.loadout ?? null, me.vaultLevel ?? 1]);
    if (!force && sig === this.sig) return;
    this.sig = sig;
    const spec = vaultSpec(me), lv = vaultLevel(me);
    const carriedCash = Math.floor(me.inv.cash), banked = Math.floor(me.vault.cash);
    setText(this.carriedTitle, `On you · $${carriedCash}`);
    setText(this.storedTitle, `In vault · $${banked} · ${itemUnits(me.vault)}/${spec.storage}`);
    setText(this.bankBtn, `Bank $${carriedCash}`);
    this.bankBtn.disabled = carriedCash <= 0;
    setText(this.takeBtn, `Take $${banked}`);
    this.takeBtn.disabled = banked < 1;
    const perMin = Math.floor(Math.min(me.vault.cash, spec.base) * spec.rate);
    setText(this.levelText, `Vault Lv${lv}`);
    setText(this.cardDesc, perMin > 0 ? `Your banked cash earns +$${perMin}/min now. Safe from death; shops spend it too.` : `Banked cash earns ${Math.round(spec.rate * 100)}%/min. Safe from death; shops spend it too.`);
    const pill = (sel: string, t: string) => { const b = this.wrap?.querySelector(sel); if (b instanceof HTMLElement) setText(b, t); };
    pill('.sh-cash b', `$${carriedCash}`);
    pill('.sh-vault b', `$${banked}`);
    this.levelText.title = `Interest: ${Math.round(spec.rate * 100)}%/min on up to $${spec.base} banked · holds ${spec.storage} items · refills ${spec.kinds} kinds${spec.remote ? ' · H banks from anywhere on your island' : ''}`;
    const price = vaultUpgradePrice(lv);
    const rar = price === null ? 'legendary' : rarityOfPrice(price);
    if (this.card.dataset.rarity !== rar) this.card.dataset.rarity = rar;
    setText(this.cardKicker, price === null ? `${RARITY_LABEL[rar]} · Vault · Max level` : `${RARITY_LABEL[rar]} · Upgrade · Lv${lv} → Lv${lv + 1}`);
    this.renderStats(lv);
    this.upgradeBtn.classList.toggle('poor', price !== null && funds(me) < price);
    if (price === null) {
      setText(this.upgradeBtn, `Lv${VAULT_MAX_LEVEL} · max`);
      this.upgradeBtn.setAttribute('aria-disabled', 'true');
      this.upgradeBtn.title = 'Fully upgraded';
    } else {
      const next = VAULT_LEVELS[lv];
      setText(this.upgradeBtn, `Upgrade → Lv${lv + 1} · $${price}`);
      this.upgradeBtn.setAttribute('aria-disabled', String(funds(me) < price));
      this.upgradeBtn.title = `Lv${lv + 1}: ${Math.round(next.rate * 100)}%/min interest on up to $${next.base}, holds ${next.storage} items, refills ${next.kinds} kinds${next.remote ? ', H banks from anywhere on your island' : ''}${funds(me) < price ? ` · need $${price - funds(me)} more` : ''}`;
    }
    const carried: HTMLElement[] = [];
    for (let i = 0; i < HOTBAR_SIZE; i++) {
      const k = me.hotbar[i];
      carried.push(k && countOf(me.inv, k) > 0 ? this.cell(k, 'carried', me, `vault-hot-${i}`, i) : this.emptyCell());
    }
    this.carriedGrid.replaceChildren(...carried);
    const stored = vaultCells(me.vault).map((c) => this.cell(c.kind, 'stored', me, `vault-store-${c.kind}`));
    while (stored.length < MIN_VAULT_CELLS) stored.push(this.emptyCell());
    this.storedGrid.replaceChildren(...stored);
    if (document.activeElement !== this.loadoutKeep) this.loadoutKeep.value = this.draft.keep ? String(this.draft.keep) : '';
    this.loadoutBuy.checked = this.draft.buy;
    this.renderLoadout(me);
  }

  /** The upgrade card's stat bars: this level → the next (bars scaled against the top level). */
  private renderStats(lv: number) {
    const now = VAULT_LEVELS[lv - 1], next = VAULT_LEVELS[Math.min(VAULT_MAX_LEVEL, lv + 1) - 1], top = VAULT_LEVELS[VAULT_MAX_LEVEL - 1];
    const arrow = (a: string | number, b: string | number) => (a === b ? `${a}` : `${a} → ${b}`);
    const pct = (r: number) => `${Math.round(r * 100)}%`;
    const f = (v: number, max: number) => Math.max(0.04, Math.min(1, v / max));
    // Solid = this level, lighter = what the next level adds (scaled against the top level).
    const rows = [
      { label: 'Interest', k0: f(now.rate, top.rate), k: f(next.rate, top.rate), text: `${arrow(pct(now.rate), pct(next.rate))}/min` },
      { label: 'Earns on', k0: f(now.base, top.base), k: f(next.base, top.base), text: `$${arrow(now.base, next.base)}` },
      { label: 'Holds', k0: f(now.storage, top.storage), k: f(next.storage, top.storage), text: arrow(now.storage, next.storage) },
      { label: 'Refills', k0: f(now.kinds, top.kinds), k: f(next.kinds, top.kinds), text: `${arrow(now.kinds, next.kinds)} kinds` },
    ];
    const key = rows.map((r) => r.text).join('|');
    if (this.cardStats.dataset.key === key) return;
    this.cardStats.dataset.key = key;
    this.cardStats.replaceChildren(...rows.map(statRow));
  }

  /** Keys while the vault is open: 1–9 banks that hotbar slot's stack (Shift: just one), like clicking it. */
  key(e: KeyboardEvent): boolean {
    const me = this.me;
    if (!me || !this.wrap || e.repeat || e.target instanceof HTMLInputElement) return false;
    const digit = /^Digit([1-9])$/.exec(e.code) ?? /^Numpad([1-9])$/.exec(e.code);
    if (!digit) return false;
    e.preventDefault();
    const slot = Number(digit[1]) - 1;
    const kind = me.hotbar[slot];
    const cell = this.carriedGrid.children[slot] as HTMLElement | undefined;
    if (!kind || countOf(me.inv, kind) <= 0) { if (cell) flashDeny(cell); return true; }
    const d = { kind, from: 'carried' as const };
    const n = e.shiftKey ? this.count(d, { shift: false, one: true, drag: true }, true) : this.count(d, { shift: false, one: false, drag: false });
    this.sendMove(kind, n, 'carried');
    return true;
  }

  private emptyCell() {
    const c = el('div', 'vcell empty');
    return c;
  }

  private cell(kind: HotbarItem, side: Side, me: PlayerState, id: string, slot = -1): HTMLElement {
    const inv = side === 'carried' ? me.inv : me.vault;
    const c = el('div', 'vcell');
    c.dataset.kind = kind;
    c.dataset.side = side;
    c.dataset.testid = id;
    c.dataset.group = iconGroup(kind);
    c.dataset.rarity = rarityOf(kind);
    c.dataset.count = String(countOf(inv, kind));
    c.append(artOf(kind), el('span', 'vcount', cellCount(kind, inv)));
    if (slot >= 0) c.append(el('span', 'sh-key', String(slot + 1)));
    const name = ITEM_NAMES[kind] ?? kind;
    c.setAttribute('aria-label', `${name} ${cellCount(kind, inv)} (${side === 'carried' ? 'carried' : 'in vault'})`);
    this.tip(c, `${name} ${cellCount(kind, inv)} · click to ${side === 'carried' ? 'bank' : 'take'} · Shift-click: 1`);
    c.onpointerdown = (e) => this.down(e, c, kind, side);
    c.onpointermove = (e) => this.move(e);
    c.onpointerup = (e) => this.up(e);
    c.onpointercancel = () => this.endDrag();
    c.onwheel = (e) => this.wheel(e, Number(c.dataset.count));
    return c;
  }

  private mods(e: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }) {
    return { shift: e.shiftKey, one: e.ctrlKey || e.altKey || e.metaKey };
  }

  private down(e: PointerEvent, cell: HTMLElement, kind: HotbarItem, from: Side) {
    if (e.button !== 0) return;
    e.preventDefault();
    cell.setPointerCapture?.(e.pointerId);
    this.drag = { kind, from, cell, x0: e.clientX, y0: e.clientY, ...this.mods(e), moved: false, ghost: null };
  }

  private exact(): number {
    const v = Math.floor(Number(this.amount.value));
    return this.amount.value !== '' && Number.isFinite(v) && v > 0 ? v : 0;
  }

  private count(d: Pick<Drag, 'kind' | 'from'>, m: Pick<MoveMods, 'shift' | 'one' | 'drag'>, ignoreExact = false): number {
    const me = this.me;
    if (!me) return 0;
    const have = countOf(d.from === 'carried' ? me.inv : me.vault, d.kind);
    return moveCount(d.kind, have, { ...m, exact: ignoreExact ? 0 : this.exact() });
  }

  private move(e: PointerEvent) {
    const d = this.drag;
    if (!d) return;
    if (!d.moved && Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < DRAG_PX) return;
    if (!d.moved) {
      d.moved = true;
      d.ghost = el('div', 'vcell vghost');
      d.ghost.dataset.group = iconGroup(d.kind);
      d.ghost.dataset.rarity = rarityOf(d.kind);
      d.ghost.append(artOf(d.kind), el('span', 'vcount'));
      document.body.append(d.ghost);
      d.cell.classList.add('dragging');
    }
    const m = this.mods(e);
    const n = this.count(d, { shift: d.shift || m.shift, one: d.one || m.one, drag: true });
    setText(d.ghost!.querySelector('.vcount') as HTMLElement, `×${n}`);
    d.ghost!.style.transform = `translate(${e.clientX - 26}px, ${e.clientY - 26}px)`;
    const over = this.dropSide(e);
    this.carriedGrid.classList.toggle('drop-on', over === 'carried' && d.from !== 'carried');
    this.storedGrid.classList.toggle('drop-on', over === 'stored' && d.from !== 'stored');
  }

  private dropSide(e: PointerEvent): Side | null {
    const t = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-drop]');
    return (t?.dataset.drop as Side | undefined) ?? null;
  }

  private up(e: PointerEvent) {
    const d = this.drag;
    if (!d) return;
    const me = this.me;
    const m = this.mods(e);
    const shift = d.shift || m.shift, one = d.one || m.one;
    const target = d.moved ? this.dropSide(e) : null;
    this.endDrag();
    if (!me) return;
    const to: Side = d.from === 'carried' ? 'stored' : 'carried';
    let n = 0;
    // Click: the whole stack (or the exact amount under More); Shift / Ctrl / Alt-click: just one.
    if (!d.moved) n = shift || one ? this.count(d, { shift: false, one: true, drag: true }, true) : this.count(d, { shift: false, one: false, drag: false });
    else if (target === to) n = this.count(d, { shift, one, drag: true });
    this.sendMove(d.kind, n, d.from);
  }

  /** Move `n` of `kind` off side `from` (refused with a note when the vault is full). */
  private sendMove(kind: HotbarItem, n: number, from: Side) {
    const me = this.me;
    if (!me) return;
    const a = moveAction(kind, n, from, from === 'carried' ? me.inv : me.vault);
    if (a?.deposit && itemUnits(me.vault) + (isUnitKind(kind) ? 1 : n) > vaultSpec(me).storage) {
      this.setInfo(`Vault full: Lv${vaultLevel(me)} holds ${vaultSpec(me).storage} items (upgrade for more)`);
      this.info.classList.add('on');
      return;
    }
    if (a) this.send(a);
  }

  private endDrag() {
    const d = this.drag;
    this.drag = null;
    d?.ghost?.remove();
    d?.cell.classList.remove('dragging');
    this.carriedGrid.classList.remove('drop-on');
    this.storedGrid.classList.remove('drop-on');
    if (this.me) this.refresh(this.me);
  }

  /** Scroll over a stack: +1 / -1 on the amount box (trackpads send many small deltas). */
  private wheel(e: WheelEvent, max: number) {
    e.preventDefault();
    this.wheelAcc += e.deltaY;
    if (Math.abs(this.wheelAcc) < 30) return;
    const step = this.wheelAcc < 0 ? 1 : -1;
    this.wheelAcc = 0;
    const v = Math.max(0, Math.min(max, this.exact() + step));
    this.amount.value = v ? String(v) : '';
    this.showMore(true); // the amount box shows what a click will move now
    this.setInfo(v ? `Moves ${v} per click or drag (scroll to change, clear the box for the whole stack)` : VAULT_HINT);
    this.info.classList.toggle('on', true);
  }

  /** Everything above the refill loadout into the vault (also hold E at the vault). */
  quickBank() {
    const me = this.me;
    if (!me) return;
    const dep = bankAboveLoadout({ ...me, loadout: this.draft });
    if (dep) this.send({ deposit: dep });
  }

  private editLoadout(l: Loadout) {
    this.draft = l;
    this.send({ loadout: l });
    if (this.me) this.renderLoadout(this.me);
  }

  private renderLoadout(me: PlayerState) {
    const used = Object.values(this.draft.items).filter((n) => (n ?? 0) > 0).length;
    const maxKinds = vaultSpec(me).kinds;
    setText(this.loadoutTitle, `${used}/${maxKinds} kinds`);
    this.loadoutOn.checked = refillOn(this.draft);
    const sum = Object.entries(this.draft.items).filter(([, n]) => (n ?? 0) > 0)
      .map(([k, n]) => `${n} ${ITEM_NAMES[k as HotbarItem] ?? k}`);
    if (this.draft.keep > 0) sum.push(`$${this.draft.keep}`);
    setText(this.loadoutSum, sum.join(', '));
    this.loadoutSum.title = sum.join(', ');
    const rows: HTMLElement[] = [];
    for (const kind of loadoutKinds(me.inv, me.vault, this.draft)) {
      const n = this.draft.items[kind] ?? 0;
      const r = el('div', `vl-item${n > 0 ? ' on' : ''}`);
      r.dataset.group = iconGroup(kind);
      const icon = artOf(kind);
      const step = (t: string, d: number, id: string) => {
        const b = el('button', 'vl-step', t);
        b.type = 'button';
        b.dataset.testid = `loadout-${id}-${kind}`;
        b.onclick = (e) => {
          const next = bumpLoadout(this.draft, kind, d * (e.shiftKey ? 5 : 1), maxKinds);
          if (next) this.editLoadout(next);
          else if (d > 0 && n === 0) { this.setInfo(`Lv${vaultLevel(me)} refills ${maxKinds} kinds: remove one first (or upgrade the vault)`); this.info.classList.add('on'); }
        };
        return b;
      };
      const num = el('span', 'vl-n', String(n));
      num.dataset.testid = `loadout-n-${kind}`;
      r.append(icon, el('span', 'vl-name', ITEM_NAMES[kind] ?? kind), step('−', -1, 'minus'), num, step('+', 1, 'plus'));
      this.tip(r, `${ITEM_NAMES[kind] ?? kind}: refill to ${n} on respawn from the vault (${countOf(me.vault, kind)} stored) · Shift-click ±5`);
      rows.push(r);
    }
    if (!rows.length) rows.push(el('div', 'vault-empty', 'Buy or store gear to add it here'));
    this.loadoutBox.replaceChildren(...rows);
  }

  /** The footer tip line: truncated with "…" when long, so the full text is also its tooltip. */
  private setInfo(t: string) {
    setText(this.info, t);
    if (this.info.title !== t) this.info.title = t;
  }

  private tip(node: HTMLElement, text: string) {
    node.title = text;
    node.addEventListener('mouseenter', () => { this.setInfo(text); this.info.classList.add('on'); });
    node.addEventListener('mouseleave', () => { this.setInfo(VAULT_HINT); this.info.classList.remove('on'); });
  }
}

/** Short item names, the same on the hotbar, the vault and its tips. */
export const ITEM_NAMES: Record<HotbarItem, string> = {
  pistol: 'Pistol', smg: 'SMG', shotgun: 'Shotgun', rifle: 'Rifle', rocket: 'Rocket', sniper: 'Sniper',
  sandbags: 'Sandbags', wood: 'Wood', metal: 'Metal', steel: 'Steel', scaffold: 'Scaffold', ramp: 'Ramp', container: 'Container',
  grenade: 'Grenade', charge: 'Charge', medkit: 'Medkit', trap: 'Trap', turret: 'Turret', smoke: 'Smoke', flash: 'Flash',
  shieldSmall: 'Shield S', shieldBig: 'Shield L', healPotion: 'Heal', speedPotion: 'Speed', grapple: 'Hook',
};

/** An item's baked render (shopArt atlas) in the `.sicon` box the vault styles size. */
function artOf(kind: HotbarItem): HTMLElement {
  const box = el('span', 'sicon');
  const art = shopArt(kind);
  if (art) box.append(art);
  else console.error(`[vault] no art for ${kind}`);
  return box;
}

/** A refused key: shake the cell (the shop's deny shake, hud.ts HUD_FX). */
function flashDeny(node: HTMLElement) {
  node.animate([{ transform: 'none' }, { transform: 'translateX(-5px)' }, { transform: 'translateX(5px)' }, { transform: 'translateX(-3px)' }, { transform: 'translateX(2px)' }, { transform: 'none' }], { duration: 380, easing: 'ease-out' });
}

/** The refill does something on respawn: items to top up or cash to hand back. */
const refillOn = (l: Loadout) => l.keep > 0 || Object.values(l.items).some((n) => (n ?? 0) > 0);
