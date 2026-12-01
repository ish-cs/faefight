import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { SHOP_ART_COLS, SHOP_ART_KEYS, SHOP_ART_ROWS, SHOP_ART_URL, shopArt, shopArtCell, shopArtStyle } from '../../src/client/shopArt';
import type { ShopItem } from '../../src/sim/types';

// every buyable item that should have art (lock:<gun> uses its gun's art; `vault` is extra, for a future tile)
const ITEMS: (ShopItem | 'vault')[] = [
  'pistol', 'smg', 'shotgun', 'rifle', 'sniper', 'rocket', 'ammo', 'sandbags', 'wood', 'metal', 'steel', 'scaffold', 'ramp',
  'container', 'grenade', 'smoke', 'flash', 'charge', 'trap', 'grapple', 'medkit', 'genUpgrade', 'vault', 'shieldSmall',
  'shieldBig', 'healPotion', 'speedPotion', 'turret',
];

type FakeEl = { className: string; dataset: Record<string, string>; style: Record<string, string>; attrs: Record<string, string>; setAttribute(k: string, v: string): void };
const g = globalThis as { document?: unknown };
afterEach(() => { delete g.document; });
function fakeDocument() {
  g.document = {
    createElement: (tag: string): FakeEl & { tag: string } => ({
      tag, className: '', dataset: {}, style: {}, attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
    }),
  };
}

describe('shopArt atlas map', () => {
  it('has every shop item exactly once, in a grid that fits them', () => {
    expect([...SHOP_ART_KEYS].sort()).toEqual([...ITEMS].sort());
    expect(new Set(SHOP_ART_KEYS).size).toBe(SHOP_ART_KEYS.length);
    expect(SHOP_ART_COLS * SHOP_ART_ROWS).toBeGreaterThanOrEqual(SHOP_ART_KEYS.length);
    expect(SHOP_ART_COLS * (SHOP_ART_ROWS - 1)).toBeLessThan(SHOP_ART_KEYS.length);
  });

  it('maps keys to row-major cells', () => {
    expect(shopArtCell('pistol')).toEqual({ col: 0, row: 0 });
    expect(shopArtCell('rocket')).toEqual({ col: 5, row: 0 });
    expect(shopArtCell('ammo')).toEqual({ col: 0, row: 1 });
    expect(shopArtCell('speedPotion')).toEqual({ col: 2, row: 4 });
    SHOP_ART_KEYS.forEach((k, i) => expect(shopArtCell(k)).toEqual({ col: i % SHOP_ART_COLS, row: Math.floor(i / SHOP_ART_COLS) }));
  });

  it('sprite style uses percentages so it scales to any box', () => {
    expect(shopArtStyle('pistol')).toEqual({
      backgroundImage: `url('${SHOP_ART_URL}')`, backgroundSize: '600% 500%', backgroundPosition: '0% 0%',
    });
    expect(shopArtStyle('rocket')!.backgroundPosition).toBe('100% 0%');
    expect(shopArtStyle('speedPotion')!.backgroundPosition).toBe('40% 100%');
    expect(shopArtStyle('container')!.backgroundPosition).toBe('20% 50%'); // index 13: col 1, row 2
    expect(SHOP_ART_URL).toMatch(/assets\/ui\/shop-items\.png$/);
  });

  it('unknown items have no art', () => {
    fakeDocument();
    expect(shopArtCell('fists')).toBeNull();
    expect(shopArtStyle('lock:rifle')).toBeNull();
    expect(shopArt('nope')).toBeNull();
  });

  it('builds a square sprite span', () => {
    fakeDocument();
    const el = shopArt('medkit') as unknown as FakeEl & { tag: string };
    expect(el.tag).toBe('span');
    expect(el.dataset.item).toBe('medkit');
    expect(el.className).toBe('shop-art');
    expect(el.style).toMatchObject({ ...shopArtStyle('medkit'), display: 'block', backgroundRepeat: 'no-repeat' });
    // No inline size: an inline width:100% / aspect-ratio overrode the box CSS and squished or stretched the render.
    for (const k of ['width', 'height', 'aspectRatio']) expect(el.style[k]).toBeUndefined();
  });

  it('CSS sizes it to the largest centred square of its box (never stretched)', () => {
    const css = readFileSync(new URL('../../src/client/ui/shop.css', import.meta.url), 'utf8');
    // every art box is a size container…
    expect(css).toMatch(/\.sh-art, \.sh-hero, \.sicon:has\(> \.shop-art\) \{ container-type: size; \}/);
    // …and the render is min(width, height) on both axes, centred by auto margins (the hero: a little inset).
    expect(css).toMatch(/\.sh-art > \.shop-art, \.sicon > \.shop-art \{ width: min\(100cqw, 100cqh\); height: min\(100cqw, 100cqh\); flex: none; margin: auto; \}/);
    expect(css).toMatch(/\.sh-hero > \.shop-art \{ width: min\(90cqw, 88cqh\); height: min\(90cqw, 88cqh\);/);
  });
});
