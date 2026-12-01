/**
 * Shop v2 model (pure, no DOM): the four tabs, the order of their tiles (slot 1 = the featured big card, number key
 * N buys slot N), what each tile does right now (buy / lock / locked / blocked), its cosmetic rarity and the detail
 * panel's stat bars, all read from the item params in sim/constants. shopView.ts draws it; tests/client/shopModel.test.ts.
 *
 * Bots never go through here (sim/bots shop by item name), so nothing in this file changes what a bot buys.
 */
import { CHARGE, FLASH, GENERATOR_MAX_LEVEL, GRAPPLE, GRENADE, MEDKIT, PIECES, SMOKE, TRAP, WEAPONS } from '../../sim/constants';
import { ammoPerBox, ammoTarget, generatorSpec, genUpgradePrice, isHomeOnly, lockItem, lockPrice } from '../../sim/economy';
import { canAdd, countOf, isGunItem, isHotbarItem } from '../../sim/hotbar';
import type { GunKind, PieceKind, PlayerState, ShopItem } from '../../sim/types';
import { utilCount, utilMax } from '../../sim/utility';
import { funds } from '../../sim/vault';

export type ShopTab = 'weapons' | 'building' | 'gear' | 'support';
export const SHOP_TABS: readonly ShopTab[] = ['weapons', 'building', 'gear', 'support'];
export const TAB_LABEL: Record<ShopTab, string> = { weapons: 'Weapons', building: 'Building', gear: 'Gear', support: 'Support' };

export const GUN_ITEMS: readonly GunKind[] = ['pistol', 'smg', 'shotgun', 'rifle', 'sniper', 'rocket'];
const PIECE_ITEMS: readonly PieceKind[] = ['sandbags', 'wood', 'metal', 'steel', 'scaffold', 'ramp', 'container'];
const GEAR_ITEMS: readonly ShopItem[] = ['grenade', 'smoke', 'flash', 'charge', 'trap', 'grapple'];
/** SUPPORT also takes a vault upgrade when the vault branch adds one to ShopItem (any item named `vaultUpgrade`). */
const SUPPORT_ITEMS: readonly ShopItem[] = ['medkit', 'genUpgrade'];

/** Cheapest buys, one click from any tab (the footer quick strip): never more inputs than the one-page shop. */
export const QUICK_ITEMS: readonly ShopItem[] = ['ammo', 'wood', 'medkit'];

/** Note under the SUPPORT tiles: these are sold elsewhere. */
export const SUPPORT_NOTE = 'Potions and shields are sold at the centre shop.';

export type Rarity = 'common' | 'rare' | 'epic' | 'legendary';
export const RARITY_LABEL: Record<Rarity, string> = { common: 'Common', rare: 'Rare', epic: 'Epic', legendary: 'Legendary' };

/** Base price used for ordering and rarity (ammo and the generator upgrade vary; their typical price is used). */
export function basePrice(item: ShopItem, genLevel = 1): number {
  if (isGunItem(item as never) && item in WEAPONS) return WEAPONS[item as GunKind].price;
  if (item in PIECES) return PIECES[item as PieceKind].price;
  switch (item) {
    case 'ammo': return 20;
    case 'grenade': return GRENADE.price;
    case 'smoke': return SMOKE.price;
    case 'flash': return FLASH.price;
    case 'charge': return CHARGE.price;
    case 'trap': return TRAP.price;
    case 'grapple': return GRAPPLE.price;
    case 'medkit': return MEDKIT.price;
    case 'genUpgrade': return genUpgradePrice(Math.min(GENERATOR_MAX_LEVEL - 1, genLevel)) ?? 0;
    default: return 0;
  }
}

/** Cosmetic only: colour tier by price (role follows price in this game: the dear items are the big plays). */
export function rarityOf(item: ShopItem, genLevel = 1): Rarity {
  const p = basePrice(item, genLevel);
  return p >= 600 ? 'legendary' : p >= 250 ? 'epic' : p >= 100 ? 'rare' : 'common';
}

/** What the tile is, beside its name: shown in the detail panel's kicker ("EPIC · WEAPON · …"). */
export function roleOf(item: ShopItem): string {
  if ((GUN_ITEMS as readonly string[]).includes(item)) return 'Weapon';
  if (item === 'ammo') return 'Ammo';
  if (item in PIECES) return 'Building';
  if (item === 'grenade' || item === 'smoke' || item === 'flash') return 'Throwable';
  if (item === 'charge' || item === 'trap' || item === 'grapple') return 'Tool';
  if (item === 'medkit') return 'Healing';
  return 'Upgrade';
}

/**
 * Tiles of a tab, slot order: the featured big card first (the tab's priciest item), the rest in the game's usual
 * order. `extra` lets a branch add items (the vault upgrade under SUPPORT, a turret under GEAR).
 */
export function tabItems(tab: ShopTab, extra: readonly ShopItem[] = [], genLevel = 1): ShopItem[] {
  const base = tab === 'weapons' ? [...GUN_ITEMS, 'ammo' as const] : tab === 'building' ? [...PIECE_ITEMS] : tab === 'gear' ? [...GEAR_ITEMS] : [...SUPPORT_ITEMS];
  const items = [...base, ...extra.filter((x) => tabOf(x) === tab && !base.includes(x as never))] as ShopItem[];
  if (tab === 'support') return items; // medkit first: the common buy keeps key 1
  let top = 0;
  items.forEach((it, i) => { if (basePrice(it, genLevel) > basePrice(items[top], genLevel)) top = i; });
  return [items[top], ...items.filter((_, i) => i !== top)];
}

/** Which tab sells an item (locks live on their gun's tile, under WEAPONS). */
export function tabOf(item: ShopItem): ShopTab {
  if ((GUN_ITEMS as readonly string[]).includes(item) || item === 'ammo' || item.startsWith('lock')) return 'weapons';
  if (item in PIECES) return 'building';
  if (item === 'medkit' || item === 'genUpgrade' || item.startsWith('vault')) return 'support';
  return 'gear';
}

export type TileView = {
  /** The item shown on the tile (art, name). */
  item: ShopItem;
  /** What a click / hotkey buys right now: the item, or (an owned gun) its lock. null = nothing (disabled). */
  action: ShopItem | null;
  price: number;
  /** Footer line: "$150", "LOCK $100", "LOCKED", "OWNED", "MAX". */
  priceText: string;
  /** Weapon tile cycle (BUY → LOCK → LOCKED) for guns; 'buy' for everything else. */
  mode: 'buy' | 'lock' | 'locked';
  /** Why it can't be bought ('' = it can): shown as a chip and in the detail panel. */
  status: '' | 'Locked' | 'Max' | 'Home shop' | 'Hotbar full' | 'Equip a gun' | 'Max stock';
  /** Can't afford (and nothing else in the way). */
  poor: boolean;
  /** Small corner chip: "×2" you carry, "+24" rounds, "Lv3". */
  badge: string;
  disabled: boolean;
};

export type TileCtx = { genLevel: number; atHome: boolean; practice: boolean; price: (item: ShopItem) => number };

/** Carry limits beyond the hotbar (the host's own rule, sim/economy buy): `Max stock` when reached. */
function atMaxStock(item: ShopItem, me: PlayerState): boolean {
  return (item === 'smoke' || item === 'flash') && utilCount(me.inv, item) >= utilMax(item);
}

/** Everything a tile needs to draw itself, from the player's state. */
export function tileView(item: ShopItem, me: PlayerState, ctx: TileCtx): TileView {
  const isGun = (GUN_ITEMS as readonly string[]).includes(item);
  const gun = item as GunKind;
  let mode: TileView['mode'] = 'buy';
  let action: ShopItem | null = item;
  if (isGun && me.locked.includes(gun)) { mode = 'locked'; action = null; }
  else if (isGun && me.inv.weapons[gun]) { mode = 'lock'; action = lockItem(gun); }
  const price = action ? ctx.price(action) : isGun ? lockPrice(gun) : ctx.price(item);
  let status: TileView['status'] = '';
  let badge = '';
  if (mode === 'locked') status = 'Locked';
  else if (item === 'genUpgrade') {
    if (ctx.genLevel >= GENERATOR_MAX_LEVEL) status = 'Max';
    else badge = `Lv${ctx.genLevel + 1}`;
  } else if (item === 'ammo') {
    const g = ammoTarget(me);
    if (!g) status = 'Equip a gun';
    else badge = `+${ammoPerBox(g)}`;
  } else if (mode === 'buy' && isHotbarItem(item) && countOf(me.inv, item) === 0 && !canAdd(me.hotbar, item)) status = 'Hotbar full';
  else if (atMaxStock(item, me)) status = 'Max stock';
  if (!status && !isGun && isHotbarItem(item)) {
    const n = countOf(me.inv, item);
    if (n > 0) badge = `×${n}`;
  }
  if (!status && action && !ctx.atHome && isHomeOnly(action)) status = 'Home shop';
  const poor = !ctx.practice && !status && !!action && funds(me) < price;
  const priceText = ctx.practice && mode !== 'locked' ? (mode === 'lock' ? 'LOCK · FREE' : 'FREE')
    : mode === 'locked' ? 'LOCKED' : status === 'Max' ? 'MAX' : mode === 'lock' ? `LOCK $${price}` : `$${price}`;
  return { item, action, price, priceText, mode, status, poor, badge, disabled: !action || !!status || poor };
}

export type Stat = { label: string; k: number; text: string };
const k = (v: number, max: number) => Math.max(0.04, Math.min(1, v / max));

/** The detail panel's stat bars, from the real item params (bars scaled against the best in the category). */
export function statsOf(item: ShopItem, me: PlayerState, genLevel: number, hookRange: number = GRAPPLE.range): Stat[] {
  if ((GUN_ITEMS as readonly string[]).includes(item)) {
    const w = WEAPONS[item as GunKind];
    const shot = w.dmg * w.pellets;
    const reach = w.falloff && Number.isFinite(w.falloff.end) && w.falloff.end > 0 ? Math.min(w.range, w.falloff.end) : w.range;
    return [
      { label: 'Damage', k: k(shot, 110), text: w.pellets > 1 ? `${w.dmg}×${w.pellets}` : `${w.dmg}` },
      { label: 'Range', k: k(reach, 180), text: `${Math.round(reach)} m` },
      { label: 'Fire rate', k: k(w.rps, 11), text: `${w.rps}/s` },
      { label: 'Magazine', k: k(w.mag, 30), text: `${w.mag}` },
    ];
  }
  if (item in PIECES) {
    const p = PIECES[item as PieceKind];
    return [
      { label: 'Health', k: k(Math.sqrt(p.hp), Math.sqrt(2000)), text: `${p.hp} HP` },
      { label: 'Build time', k: k(p.placeSec, 1), text: `${p.placeSec}s` },
      { label: 'Size', k: k(p.w * Math.max(p.h, p.d), 15.6), text: `${p.w}×${p.h} m` },
    ];
  }
  switch (item) {
    case 'ammo': {
      const g = ammoTarget(me);
      return g ? [{ label: 'Rounds', k: k(ammoPerBox(g), 60), text: `+${ammoPerBox(g)}` }] : [];
    }
    case 'grenade': return [{ label: 'Damage', k: k(GRENADE.dmg, 100), text: `${GRENADE.dmg}` }, { label: 'Blast', k: k(GRENADE.radius, 6.5), text: `${GRENADE.radius} m` }];
    case 'smoke': return [{ label: 'Radius', k: k(SMOKE.radius, 6.5), text: `${SMOKE.radius} m` }, { label: 'Lasts', k: k(SMOKE.lifeSec, 15), text: `${SMOKE.lifeSec}s` }, { label: 'Carry', k: k(SMOKE.maxCarry, 3), text: `${SMOKE.maxCarry}` }];
    case 'flash': return [{ label: 'Range', k: k(FLASH.range, 15), text: `${FLASH.range} m` }, { label: 'Blind', k: k(FLASH.holdSec + FLASH.fadeSec, 4), text: `${FLASH.holdSec}s` }, { label: 'Carry', k: k(FLASH.maxCarry, 3), text: `${FLASH.maxCarry}` }];
    case 'charge': return [{ label: 'Wall dmg', k: k(CHARGE.pieceDmg, 1500), text: `${CHARGE.pieceDmg}` }, { label: 'Blast', k: k(CHARGE.radius, 6.5), text: `${CHARGE.radius} m` }, { label: 'Fuse', k: k(CHARGE.fuseSec, 3), text: `${CHARGE.fuseSec}s` }];
    case 'trap': return [{ label: 'Damage', k: k(TRAP.dmg, 100), text: `${TRAP.dmg}` }, { label: 'Health', k: k(TRAP.hp, 200), text: `${TRAP.hp}` }, { label: 'Max out', k: k(TRAP.maxPerPlayer, 3), text: `${TRAP.maxPerPlayer}` }];
    case 'grapple': return [{ label: 'Uses', k: k(GRAPPLE.uses, 3), text: `${GRAPPLE.uses}` }, { label: 'Reach', k: k(hookRange, GRAPPLE.range), text: `${Math.round(hookRange)} m` }];
    case 'medkit': return [{ label: 'Heal', k: k(MEDKIT.heal, 100), text: `${MEDKIT.heal} HP` }, { label: 'Use time', k: k(MEDKIT.useSec, 3), text: `${MEDKIT.useSec}s` }];
    case 'genUpgrade': {
      const now = generatorSpec(genLevel), next = generatorSpec(Math.min(GENERATOR_MAX_LEVEL, genLevel + 1)), top = generatorSpec(GENERATOR_MAX_LEVEL);
      return [
        { label: 'Income', k: k(next.rate, top.rate), text: genLevel >= GENERATOR_MAX_LEVEL ? `$${now.rate}/s` : `$${now.rate} → ${next.rate}/s` },
        { label: 'Holds', k: k(next.cap, top.cap), text: `$${next.cap}` },
        { label: 'Level', k: k(Math.min(GENERATOR_MAX_LEVEL, genLevel + 1), GENERATOR_MAX_LEVEL), text: `${genLevel} / ${GENERATOR_MAX_LEVEL}` },
      ];
    }
    default: return [];
  }
}

/** One-line description for the detail panel (what it does / how to use it). */
export function blurbOf(item: ShopItem, mode: TileView['mode']): string {
  const lock = ' Lock it (at your home shop) to respawn with it after dying.';
  switch (item) {
    case 'pistol': return `Light sidearm: cheap, accurate, quick to swap to.${mode !== 'buy' ? lock : ''}`;
    case 'smg': return `Sprays fast up close; loses punch with range.${mode !== 'buy' ? lock : ''}`;
    case 'shotgun': return `Ten pellets a shell: deletes anyone at arm's length, useless far away.${mode !== 'buy' ? lock : ''}`;
    case 'rifle': return `All-rounder: steady damage out to mid range.${mode !== 'buy' ? lock : ''}`;
    case 'sniper': return `Bolt-action with a scope: one-shot headshots at range, slow to fire, the glint gives you away.${mode !== 'buy' ? lock : ''}`;
    case 'rocket': return `Splash damage that also wrecks walls; slow rockets, dear ammo.${mode !== 'buy' ? lock : ''}`;
    case 'ammo': return 'Refills the gun in your hand (or your best gun).';
    case 'sandbags': return 'Low cover you can shoot over. Cheap and quick to drop.';
    case 'wood': return 'The standard wall: cheap, fast, breaks fast.';
    case 'metal': return 'Twice the wood wall\'s health for a little more.';
    case 'steel': return 'Heavy plate: shrugs off rifle fire, slow to place.';
    case 'scaffold': return 'A floor / bridge span: walk across gaps and water.';
    case 'ramp': return 'Climb up a level, or bridge up onto a ledge.';
    case 'container': return 'A whole shipping container: a fort in one piece.';
    case 'grenade': return 'Cook and throw: big blast damage around where it lands.';
    case 'smoke': return 'A cloud nobody can see through: cross open ground or revive a push.';
    case 'flash': return 'Blinds whoever faces it (never you). Throw it round a corner first.';
    case 'charge': return 'Stick it to a wall or a sealed door and stand back: cracks it open.';
    case 'trap': return 'Set on a floor or wall; spikes anyone but you who steps in.';
    case 'grapple': return 'Hook a wall to swing to it, a player to yank them to you. Space lets go.';
    case 'medkit': return 'Heals over a couple of seconds; you can\'t shoot while using it.';
    case 'genUpgrade': return 'Your island generator makes more cash per second and holds more. Home shop only.';
    default: return '';
  }
}

/**
 * Re-buy the last loadout: the items of the last shop visit that bought anything, in order, with how many times each.
 * Skips what the player can't take now (owned/locked guns, maxed generator); the host refuses anything unaffordable.
 */
export type Loadout = { item: ShopItem; n: number }[];
export function addToLoadout(l: Loadout, item: ShopItem, n = 1): Loadout {
  const at = l.findIndex((x) => x.item === item);
  if (at >= 0) return l.map((x, i) => (i === at ? { item, n: x.n + n } : x));
  return [...l, { item, n }];
}
export const loadoutPrice = (l: Loadout, price: (item: ShopItem) => number) => l.reduce((a, x) => a + price(x.item) * x.n, 0);
