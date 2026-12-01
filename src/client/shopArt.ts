/**
 * Shop item art: real renders of the game's item models, baked once into one PNG atlas
 * (tools/item-bake.html + scripts/bake-shop-atlas.mjs). At runtime an item is a CSS sprite of its cell,
 * sized purely in percentages so it scales to any box (64 px tile, 200 px card, 260 px hero).
 */

/** Atlas cells in row-major order (keys match ShopItem names; `vault` is for a future vault upgrade tile). */
export const SHOP_ART_KEYS = [
  'pistol', 'smg', 'shotgun', 'rifle', 'sniper', 'rocket',
  'ammo', 'sandbags', 'wood', 'metal', 'steel', 'scaffold',
  'ramp', 'container', 'grenade', 'smoke', 'flash', 'charge',
  'trap', 'grapple', 'medkit', 'genUpgrade', 'vault', 'shieldSmall',
  'shieldBig', 'healPotion', 'speedPotion', 'turret',
] as const;
export type ShopArtKey = (typeof SHOP_ART_KEYS)[number];

export const SHOP_ART_COLS = 6;
export const SHOP_ART_ROWS = Math.ceil(SHOP_ART_KEYS.length / SHOP_ART_COLS);
/** Pixel size of one baked cell. */
export const SHOP_ART_CELL = 256;
export const SHOP_ART_URL = `${import.meta.env.BASE_URL}assets/ui/shop-items.png`;

const INDEX = new Map<string, number>(SHOP_ART_KEYS.map((k, i) => [k, i]));

/** Grid cell of an item, or null when the atlas has no art for it. */
export function shopArtCell(item: string): { col: number; row: number } | null {
  const i = INDEX.get(item);
  return i === undefined ? null : { col: i % SHOP_ART_COLS, row: Math.floor(i / SHOP_ART_COLS) };
}

/** CSS sprite properties for an item's cell (percent-based: independent of the element's size), or null. */
export function shopArtStyle(item: string): { backgroundImage: string; backgroundSize: string; backgroundPosition: string } | null {
  const c = shopArtCell(item);
  if (!c) return null;
  // background-position % maps 0% → first cell, 100% → last cell along each axis
  const pct = (i: number, n: number) => (n <= 1 ? 0 : (i / (n - 1)) * 100);
  return {
    backgroundImage: `url('${SHOP_ART_URL}')`,
    backgroundSize: `${SHOP_ART_COLS * 100}% ${SHOP_ART_ROWS * 100}%`,
    backgroundPosition: `${pct(c.col, SHOP_ART_COLS)}% ${pct(c.row, SHOP_ART_ROWS)}%`,
  };
}

/**
 * A square span showing the item's render; null for items without art. It is sized by CSS (ui/shop.css .shop-art):
 * the biggest centred square that fits its box, so a non-square box never squishes or stretches the render.
 */
export function shopArt(item: string): HTMLElement | null {
  const s = shopArtStyle(item);
  if (!s) return null;
  const el = document.createElement('span');
  el.className = 'shop-art';
  el.dataset.item = item;
  el.setAttribute('aria-hidden', 'true');
  Object.assign(el.style, s, { display: 'block', backgroundRepeat: 'no-repeat' });
  return el;
}
