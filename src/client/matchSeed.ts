/**
 * The seed of an interactive match (vs bots, watch bots, hosted lobby): fresh per match, so bot nicknames,
 * personalities, banter, prop layout and hazards differ every time. The recorder stores it in the replay
 * header, so a replay still re-runs exactly. Tests and the bot harness pass explicit seeds to the sim instead.
 */

/** Exclusive upper bound: the sim multiplies the seed by ~2^31.3 constants (match.ts name/banter streams); below 2^21 those products stay exact. */
export const SEED_LIMIT = 1 << 21;

/** A random seed in [1, SEED_LIMIT). */
export function randomSeed(): number {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return 1 + (a[0] % (SEED_LIMIT - 1));
}

function parseSeed(raw: string, from: string): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(n)) throw new Error(`match seed: ${from} must be a non-negative integer, got "${raw}"`);
  return n;
}

/**
 * `?seed=N` in the page URL (reproduce a match), else `pinned` (the dev server's VITE_MATCH_SEED: e2e pins 1 so
 * specs see the same match every run), else a fresh random seed.
 */
export function matchSeed(search: string, pinned: string | undefined, random: () => number = randomSeed): number {
  const q = new URLSearchParams(search).get('seed');
  if (q !== null) return parseSeed(q, '?seed');
  if (pinned !== undefined && pinned !== '') return parseSeed(pinned, 'VITE_MATCH_SEED');
  return random();
}
