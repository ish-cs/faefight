import { describe, expect, it } from 'vitest';
import { priceOf } from '../../src/client/hud';
import { QUICK_ITEMS, SHOP_TABS, addToLoadout, loadoutPrice, rarityOf, statsOf, tabItems, tabOf, tileView, type TileCtx } from '../../src/client/shop/shopModel';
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
    expect(all).toEqual(expect.arrayContaining(['pistol', 'ammo', 'wood', 'grenade', 'charge', 'trap', 'grapple', 'medkit', 'genUpgrade']));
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
});
