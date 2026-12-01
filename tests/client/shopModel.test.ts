import { describe, expect, it } from 'vitest';
import { priceOf } from '../../src/client/hud';
import { blurbOf, HOME_CATALOG, POTION_CATALOG, POTION_ITEMS, QUICK_ITEMS, SHOP_TABS, rarityOfPrice, roleOf, addToLoadout, loadoutPrice, rarityOf, statsOf, tabItems, tabOf, tileView, type TileCtx } from '../../src/client/shop/shopModel';
import { SHOP_ART_KEYS } from '../../src/client/shopArt';
import { WEAPONS } from '../../src/sim/constants';
import type { PlayerState, ShopItem } from '../../src/sim/types';

/** Just the fields the shop model reads. */
function player(over: { cash?: number; weapons?: Record<string, { mag: number; spare: number }>; locked?: string[]; hotbar?: (string | null)[]; smokes?: number } = {}): PlayerState {
  return {
    id: 1, island: 0, alive: true, locked: over.locked ?? [],
    hotbar: over.hotbar ?? ['pistol', null, null, null, null, null, null, null, null], sel: 0,
    inv: { cash: over.cash ?? 1000, weapons: { fists: { mag: Infinity, spare: 0 }, pistol: { mag: 12, spare: 24 }, ...(over.weapons ?? {}) }, pieces: {}, grenades: 0, charges: 0, medkits: 0, traps: 0, potions: {}, smokes: over.smokes ?? 0, flashes: 0 },
    vault: { cash: 0, level: 1, items: {} },
  } as unknown as PlayerState;
}
const ctx = (me: PlayerState, over: Partial<TileCtx> = {}): TileCtx => ({ genLevel: 1, atHome: true, practice: false, price: (i) => priceOf(i, 1, me), ...over });

describe('shop v2 model', () => {
  it('four tabs; every shop item on exactly one tab; ≤ 9 tiles each (keys 1–9); featured card first', () => {
    expect(SHOP_TABS).toEqual(['weapons', 'building', 'gear', 'support']);
    const all = SHOP_TABS.flatMap((t) => tabItems(t));
    expect(new Set(all).size).toBe(all.length);
    for (const t of SHOP_TABS) {
      const items = tabItems(t);
      expect(items.length).toBeLessThanOrEqual(9);
      for (const it of items) expect(tabOf(it)).toBe(t);
    }
    expect(tabItems('weapons')[0]).toBe('sniper'); // the priciest gun is the featured card
    expect(tabItems('building')[0]).toBe('container');
    expect(tabItems('support')).toEqual(['medkit', 'genUpgrade']);
    // GEAR: the sentry turret ($300, the priciest) is the featured card; one row of 7 (no orphan tile).
    expect(tabItems('gear')).toEqual(['turret', 'grenade', 'smoke', 'flash', 'charge', 'trap', 'grapple']);
    expect(statsOf('turret', player({}), 1).map((x) => x.text)).toEqual(['10×2/s', '25 m', '200', '~10 min']);
    expect([roleOf('turret'), rarityOf('turret'), blurbOf('turret', 'buy') !== '']).toEqual(['Tool', 'epic', true]);
    expect(all).toEqual(expect.arrayContaining(['pistol', 'ammo', 'wood', 'grenade', 'charge', 'trap', 'turret', 'grapple', 'medkit', 'genUpgrade']));
    expect(all.some((i) => i.startsWith('lock'))).toBe(false); // no separate lock tiles
  });

  it('every tile and quick-strip item has baked art', () => {
    for (const it of [...SHOP_TABS.flatMap((t) => tabItems(t)), ...QUICK_ITEMS]) expect(SHOP_ART_KEYS as readonly string[]).toContain(it);
  });

  it('a branch can add items to a tab (vault upgrade under SUPPORT)', () => {
    expect(tabItems('support', ['vaultUpgrade' as ShopItem])).toEqual(['medkit', 'genUpgrade', 'vaultUpgrade']);
    expect(tabItems('weapons', ['vaultUpgrade' as ShopItem])).not.toContain('vaultUpgrade');
  });

  it('weapon tile cycles BUY → LOCK $x → LOCKED ✓', () => {
    let me = player();
    let v = tileView('rifle', me, ctx(me));
    expect(v).toMatchObject({ mode: 'buy', action: 'rifle', price: WEAPONS.rifle.price, priceText: `$${WEAPONS.rifle.price}`, disabled: false });
    me = player({ cash: 5000, weapons: { rifle: { mag: 25, spare: 50 } } });
    v = tileView('rifle', me, ctx(me));
    expect(v.mode).toBe('lock');
    expect(v.action).toBe('lock:rifle');
    expect(v.priceText).toBe(`LOCK $${priceOf('lock:rifle' as ShopItem, 1, me)}`);
    expect(v.disabled).toBe(false);
    me = player({ weapons: { rifle: { mag: 25, spare: 50 } }, locked: ['rifle'] });
    v = tileView('rifle', me, ctx(me));
    expect(v).toMatchObject({ mode: 'locked', action: null, priceText: 'LOCKED', status: 'Locked', disabled: true });
  });

  it("locks only at your home shop; can't afford; hotbar full; max stock", () => {
    let me = player({ weapons: { smg: { mag: 30, spare: 60 } } });
    expect(tileView('smg', me, ctx(me, { atHome: false })).status).toBe('Home shop');
    me = player({ cash: 10 });
    expect(tileView('sniper', me, ctx(me))).toMatchObject({ poor: true, disabled: true, status: '' });
    me = player({ hotbar: ['pistol', 'wood', 'metal', 'steel', 'ramp', 'scaffold', 'sandbags', 'container', 'grenade'] });
    expect(tileView('medkit', me, ctx(me)).status).toBe('Hotbar full');
    me = player({ smokes: 3, hotbar: ['pistol', 'smoke', null, null, null, null, null, null, null] });
    expect(tileView('smoke', me, ctx(me))).toMatchObject({ status: 'Max stock', disabled: true });
    me = player();
    expect(tileView('genUpgrade', me, ctx(me, { genLevel: 4 })).status).toBe('Max');
  });

  it('rarity is cosmetic, by price', () => {
    expect(rarityOf('pistol')).toBe('common');
    expect(rarityOf('smg')).toBe('rare');
    expect(rarityOf('rifle')).toBe('epic');
    expect(rarityOf('sniper')).toBe('legendary');
  });

  it('stats come from the real params', () => {
    const me = player();
    const s = statsOf('shotgun', me, 1);
    expect(s.find((x) => x.label === 'Damage')!.text).toBe(`${WEAPONS.shotgun.dmg}×${WEAPONS.shotgun.pellets}`);
    expect(s.find((x) => x.label === 'Fire rate')!.text).toBe(`${WEAPONS.shotgun.rps}/s`);
    for (const t of SHOP_TABS) for (const it of tabItems(t)) {
      if (it === 'ammo') continue; // needs a gun in hand
      const st = statsOf(it, player({ weapons: { rifle: { mag: 25, spare: 50 } } }), 1);
      expect(st.length, it).toBeGreaterThan(0);
      for (const x of st) { expect(x.k).toBeGreaterThan(0); expect(x.k).toBeLessThanOrEqual(1); }
    }
  });

  it('loadout: repeats add up, price totals', () => {
    let l = addToLoadout([], 'wood', 5);
    l = addToLoadout(l, 'medkit');
    l = addToLoadout(l, 'wood', 2);
    expect(l).toEqual([{ item: 'wood', n: 7 }, { item: 'medkit', n: 1 }]);
    expect(loadoutPrice(l, (i) => (i === 'wood' ? 25 : 75))).toBe(7 * 25 + 75);
  });

  it('potion seller: one page (no tabs), the big shield featured, every potion with art, real stats and a role', () => {
    expect(POTION_CATALOG.tabs).toEqual(['potions']);
    expect(POTION_CATALOG.quick).toEqual([]);
    expect(POTION_CATALOG.loadout).not.toBe(HOME_CATALOG.loadout);
    const items = tabItems('potions');
    expect(items).toEqual([...POTION_ITEMS]);
    expect(items[0]).toBe('shieldBig');
    expect(items.length).toBeLessThanOrEqual(9);
    // the home tabs never sell potions; the hook is on both counters
    for (const t of SHOP_TABS) for (const it of tabItems(t)) expect(it).not.toMatch(/^(shield|heal|speed)/);
    for (const it of items) {
      expect(tabOf(it, POTION_CATALOG)).toBe('potions');
      expect(SHOP_ART_KEYS as readonly string[]).toContain(it);
      expect(statsOf(it, player(), 1).length).toBeGreaterThanOrEqual(2);
      expect(roleOf(it)).not.toBe('Upgrade');
    }
    expect(tabOf('grapple')).toBe('gear'); // the home shop still files it under GEAR
    expect(statsOf('shieldSmall', player(), 1).map((s) => s.text)).toEqual(['+25', '50', '1s']);
    expect(statsOf('shieldBig', player(), 1).map((s) => s.text)).toEqual(['+50', '100', '2s']);
    expect(rarityOf('shieldSmall')).toBe('common');
    expect(rarityOf('shieldBig')).toBe('rare');
  });

  it('potion tiles: can\'t afford, hotbar full, owned count', () => {
    const poor = player({ cash: 20 });
    const v = tileView('shieldBig', poor, ctx(poor));
    expect(v).toMatchObject({ poor: true, disabled: true, status: '', priceText: '$100' });
    const full = player({ hotbar: ['pistol', 'wood', 'metal', 'steel', 'ramp', 'grenade', 'medkit', 'trap', 'charge'] });
    expect(tileView('healPotion', full, ctx(full)).status).toBe('Hotbar full');
    const has = player({ hotbar: ['pistol', 'shieldSmall', null, null, null, null, null, null, null] });
    (has.inv.potions as Record<string, number>).shieldSmall = 2;
    expect(tileView('shieldSmall', has, ctx(has))).toMatchObject({ badge: '×2', disabled: false });
  });

  it('rarity by price for the vault upgrade card', () => {
    expect([0, 99, 100, 250, 600].map(rarityOfPrice)).toEqual(['common', 'common', 'rare', 'epic', 'legendary']);
  });
});
