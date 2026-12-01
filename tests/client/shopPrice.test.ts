import { describe, expect, test } from 'vitest';
import { priceOf as shownPrice } from '../../src/client/hud';
import { priceOf as simPrice } from '../../src/sim/economy';
import { GRAPPLE, TURRET } from '../../src/sim/constants';
import { newPlayer } from '../../src/sim/player';
import type { ShopItem } from '../../src/sim/types';

// Every shop item (genUpgrade is priced by generator level on both sides, checked apart). `satisfies` makes tsc
// fail here when a new ShopItem is added, so a new item can't skip this check.
const ITEMS = {
  sandbags: 1, wood: 1, metal: 1, steel: 1, scaffold: 1, ramp: 1, container: 1,
  pistol: 1, smg: 1, shotgun: 1, rifle: 1, rocket: 1, sniper: 1,
  'lock:pistol': 1, 'lock:smg': 1, 'lock:shotgun': 1, 'lock:rifle': 1, 'lock:rocket': 1, 'lock:sniper': 1,
  shieldSmall: 1, shieldBig: 1, healPotion: 1, speedPotion: 1,
  ammo: 1, grenade: 1, charge: 1, medkit: 1, trap: 1, grapple: 1, smoke: 1, flash: 1, turret: 1, genUpgrade: 1,
} satisfies Record<ShopItem, 1>;

describe('shop price shown = price charged', () => {
  for (const item of Object.keys(ITEMS) as ShopItem[]) {
    if (item === 'genUpgrade') continue;
    test(item, () => {
      expect(shownPrice(item)).toBe(simPrice(item));
    });
  }
  test('ammo for the gun in hand', () => {
    const p = newPlayer(1, 'x', false, 0, { x: 0, y: 0, z: 0 });
    expect(shownPrice('ammo', 1, p)).toBe(simPrice('ammo', p));
  });
  test(`the sentry turret shows $${TURRET.price}`, () => {
    expect(shownPrice('turret')).toBe(TURRET.price);
    expect(TURRET.price).toBe(300);
  });
  test(`the grappling hook shows $${GRAPPLE.price} (it used to fall through to the charge's price)`, () => {
    expect(shownPrice('grapple')).toBe(GRAPPLE.price);
    expect(GRAPPLE.price).toBe(90);
  });
});
