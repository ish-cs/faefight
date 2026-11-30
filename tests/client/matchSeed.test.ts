import { describe, expect, it } from 'vitest';
import { matchSeed, randomSeed, SEED_LIMIT } from '../../src/client/matchSeed';
import { Match } from '../../src/sim/match';
import type { MatchSetup } from '../../src/sim/matchApi';
import { decodeReplay } from '../../src/sim/replay/codec';
import { stateHash } from '../../src/sim/replay/hash';
import { recordHeadlessMatch } from '../../src/sim/replay/headless';
import { ReplayRunner } from '../../src/sim/replay/runner';

/** The vs-bot setup main.ts playSolo builds (placeholder bot names the sim replaces with nicknames). */
const solo = (bots: number): MatchSetup => ({
  players: [{ name: 'You', isBot: false }, ...Array.from({ length: bots }, (_, i) => ({ name: `Bot (hard)${i ? ` ${i + 1}` : ''}`, isBot: true, difficulty: 'hard' as const }))],
});

async function botNames(setup: MatchSetup): Promise<string[]> {
  const m = await Match.create(setup);
  try { return m.tick(new Map()).players.filter((p) => p.isBot).map((p) => p.name); } finally { m.dispose(); }
}

describe('match seed (interactive matches)', () => {
  it('a fresh random seed each match, in range', () => {
    const seeds = Array.from({ length: 200 }, () => matchSeed('', undefined));
    for (const s of seeds) expect(s >= 1 && s < SEED_LIMIT && Number.isInteger(s), String(s)).toBe(true);
    expect(new Set(seeds).size).toBeGreaterThan(195);
  });

  it('?seed=N and the e2e pin (VITE_MATCH_SEED) give that seed; the URL wins; junk fails loudly', () => {
    expect(matchSeed('?debug=1&seed=42', undefined)).toBe(42);
    expect(matchSeed('', '1')).toBe(1);
    expect(matchSeed('?seed=7', '1')).toBe(7);
    expect(matchSeed('', '', () => 99)).toBe(99);
    expect(() => matchSeed('?seed=abc', undefined)).toThrow(/\?seed/);
    expect(() => matchSeed('', '-3')).toThrow(/VITE_MATCH_SEED/);
  });

  it('two consecutive 1v1 solo setups get different seeds and different bot names', async () => {
    const a = matchSeed('', undefined, () => 123457), b = matchSeed('', undefined, () => 1888001);
    const [na, nb] = [await botNames({ ...solo(1), seed: a }), await botNames({ ...solo(1), seed: b })];
    expect(na).toHaveLength(1);
    expect(na[0]).not.toBe(nb[0]);
    // Real random seeds: the 1v1 opponent's name varies across matches (it used to be Doc_Sprout every time, seed 1).
    const names = new Set<string>();
    for (let i = 0; i < 6; i++) names.add((await botNames({ ...solo(1), seed: randomSeed() }))[0]);
    expect(names.size).toBeGreaterThan(2);
  });

  it('7 bots never share a name within a match', async () => {
    for (const seed of [randomSeed(), randomSeed(), 1]) {
      const names = await botNames({ ...solo(7), seed });
      expect(new Set(names.map((n) => n.toLowerCase())).size, names.join(',')).toBe(7);
    }
  });

  it('a match on a random seed records it and its replay re-runs bit-exact', { timeout: 120_000 }, async () => {
    const seed = randomSeed();
    const seen: number[] = [];
    const r = await recordHeadlessMatch(solo(3), seed, 600, { onSnapshot: (s) => seen.push(stateHash(s)) });
    const replay = await decodeReplay(r.bytes);
    expect(replay.header.setup.seed).toBe(seed);
    const runner = await ReplayRunner.create(replay, { checkpointEvery: 0 });
    for (let i = 0; i < seen.length; i++) {
      const s = runner.step()!;
      if (stateHash(s) !== seen[i]) throw new Error(`seed ${seed}: diverged at tick ${s.tick}`);
    }
    expect(runner.divergedAt).toBeNull();
    runner.dispose();
  });
});
