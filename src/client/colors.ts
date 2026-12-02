/** Island team colours/names (no three.js, so menu/lobby code can use them without the renderer chunk). */
export const ISLAND_COLORS = [0xe0533d, 0x3d84e0, 0x3dbb6a, 0xe0b23d, 0xa65de0, 0x3dd0d0, 0xe07a3d, 0xd6d6d6];
export const ISLAND_NAMES = ['Red', 'Blue', 'Green', 'Gold', 'Purple', 'Teal', 'Orange', 'White'];

/** Palette index per island for the running match (MapDef.colors: players pick their colour in the lobby). */
let palette: readonly number[] = [];
/** The match's colours (call when its map arrives); undefined = island k plays colour k (old default). */
export function setIslandPalette(colors: readonly number[] | undefined) { palette = colors ? [...colors] : []; }
const paletteIndex = (island: number) => palette[island] ?? island;

/**
 * Colours past the 8 lobby ones (big bot matches): golden-angle hues, three lightness/saturation bands so neighbours
 * differ in more than hue. Index k ≥ 8 always gives the same colour.
 */
const HUE_NAMES: [number, string][] = [[15, 'Scarlet'], [40, 'Amber'], [65, 'Lemon'], [100, 'Lime'], [150, 'Jade'], [185, 'Aqua'], [215, 'Azure'],
  [250, 'Indigo'], [285, 'Violet'], [320, 'Magenta'], [345, 'Rose'], [361, 'Scarlet']];
const BANDS = [{ s: 0.72, l: 0.56, n: '' }, { s: 0.55, l: 0.40, n: 'Deep ' }, { s: 0.80, l: 0.70, n: 'Pale ' }];
const genHue = (k: number) => ((k - ISLAND_COLORS.length) * 137.508 + 20) % 360;
function hsl(h: number, s: number, l: number): number {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => { const x = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(x - 3, 9 - x, 1)))); };
  return (f(0) << 16) | (f(8) << 8) | f(4);
}
export function paletteColor(k: number): number {
  if (k < ISLAND_COLORS.length) return ISLAND_COLORS[Math.max(0, k)];
  const b = BANDS[(k - ISLAND_COLORS.length) % BANDS.length];
  return hsl(genHue(k), b.s, b.l);
}
export function paletteName(k: number): string {
  if (k < ISLAND_COLORS.length) return ISLAND_NAMES[Math.max(0, k)];
  const h = genHue(k), b = BANDS[(k - ISLAND_COLORS.length) % BANDS.length];
  return `${b.n}${HUE_NAMES.find(([upto]) => h < upto)![1]} ${k + 1}`;
}
/** Colour (0xRRGGBB) of an island's team in the running match. */
export const islandColor = (island: number) => paletteColor(paletteIndex(island));
/** Name of an island's team colour ("Red", "Blue"…) in the running match. */
export const islandName = (island: number) => paletteName(paletteIndex(island));

/** Black or white text on a 0xRRGGBB fill: dark on light fills (gold, green, teal, white), white on the rest. */
export function tagTextColor(fill: number): '#10151c' | '#ffffff' {
  const lin = (c: number) => { const x = c / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
  const L = 0.2126 * lin((fill >> 16) & 255) + 0.7152 * lin((fill >> 8) & 255) + 0.0722 * lin(fill & 255);
  return L > 0.33 ? '#10151c' : '#ffffff';
}
