/**
 * The one wind everything cosmetic shares: the ambience wind bed (audio/engine.ts), flags and the windsock
 * (world/cloth.ts) and the grass (world/grass.ts blows along the same heading). Client-only; the sim has no wind.
 *
 * Direction is fixed for the match (it is baked into the flags' resting pose); only the strength moves: the
 * harbor breeze, rising to a gale when the sudden-death storm rolls in.
 */

/** Heading the wind blows toward, in the world XZ plane: (cos, sin) = normalize(1, 0.45), as grass.ts. */
export const WIND_DIR = Math.atan2(0.45, 1);
export const WIND_X = Math.cos(WIND_DIR);
export const WIND_Z = Math.sin(WIND_DIR);

/** Unitless strength: 1 = the default breeze, STORM_WIND under the sudden-death storm. */
export const STORM_WIND = 3;
export const windStrength = (storm: boolean) => (storm ? STORM_WIND : 1);
