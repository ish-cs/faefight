import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { buildMapDef, clusterSizes, mapCenters, MAX_MAP_PLAYERS } from '../../src/sim/map';
import { STORM } from '../../src/sim/constants';
import { Match } from '../../src/sim/match';
import { stateHash } from '../../src/sim/replay/hash';
import { loadMatch, saveMatch } from '../../src/net/matchCheckpoint';
import { newStorm, stormCenterOf, stormCircles, stormFinalRadius, stormRadius, stormShrinkSec, stormStartRadius } from '../../src/sim/storm';
import { NO_INPUT, type PlayerInput } from '../../src/sim/types';

describe('big maps (more than 10 players: many centres, many circles)', () => {
  it('≤8 players: every map is byte-identical to the pre-100-player generator (origin/main 427dc3ad)', () => {
    const out: string[] = [];
    for (const t of ['harbor', 'yard'] as const) for (let n = 2; n <= 8; n++) for (const seed of [1, 7])
      out.push(`${t}${n}s${seed}:` + createHash('sha256').update(JSON.stringify(buildMapDef(n, t, seed))).digest('hex').slice(0, 16));
    // (Re-pinned when the vault moved inside the bunker: every other field of every map is unchanged.)
    expect(createHash('sha256').update(out.join('\n')).digest('hex')).toBe('9b9e0e0f837ad51cf31d792ff3e72d31b08253bf4f940a119f7924e89464beda');
  });

  it('builds 11..100 players as clusters of 8-10 round their own centre, neighbouring clusters an island gap apart', () => {
    expect(MAX_MAP_PLAYERS).toBe(100);
    expect(clusterSizes(10)).toEqual([10]);
    expect(clusterSizes(16)).toEqual([8, 8]);
    expect(clusterSizes(32)).toEqual([8, 8, 8, 8]);
    expect(clusterSizes(100)).toEqual(Array(10).fill(10));
    for (const n of [16, 32, 64, 100]) {
      const d = buildMapDef(n, 'harbor');
      const cs = mapCenters(d);
      expect(d.islands).toHaveLength(n);
      expect(cs).toHaveLength(clusterSizes(n).length);
      expect(d.centers![0]).toBe(d.center);
      let intra = Infinity, inter = Infinity;
      for (const a of d.islands) for (const b of d.islands) if (a !== b) {
        const g = Math.hypot(a.center.x - b.center.x, a.center.z - b.center.z) - a.radius - b.radius;
        if (a.cluster === b.cluster) intra = Math.min(intra, g); else inter = Math.min(inter, g);
      }
      expect(intra).toBeCloseTo(36, 5);
      expect(inter).toBeCloseTo(36, 3);
      for (const c of cs) expect(c.radius).toBe(14);
      // every cluster's islands ring its own centre at today's spacing
      for (const i of d.islands) expect(Math.hypot(i.center.x - cs[i.cluster!].center.x, i.center.z - cs[i.cluster!].center.z)).toBeLessThan(130);
    }
    expect(() => buildMapDef(101, 'harbor')).toThrow(/2\.\.100/);
  });

  it('the storm closes round each cluster first, then one ring onto the middle centre, never faster than a walk', () => {
    const d = buildMapDef(100, 'harbor', 3);
    const cs = mapCenters(d);
    const c = { ...stormCenterOf(d.center), zones: cs.map((k) => ({ x: k.center.x, z: k.center.z })), zoneR: 151.4, zoneIn: 129.4 };
    const st = newStorm(d.islands, c, 900, 3);
    expect(stormCircles(st, 900)).toHaveLength(10);
    // The cluster phase ends with every island centre still inside its cluster's circle (a nudge, not a wipe).
    const end = stormCircles(st, 900 + STORM.shrinkSec - 0.01);
    for (const i of d.islands) expect(Math.hypot(i.center.x - end[i.cluster!].x, i.center.z - end[i.cluster!].z)).toBeLessThan(end[i.cluster!].r);
    expect(stormCircles(st, 900 + STORM.shrinkSec + 1)).toHaveLength(1);
    expect((st.r0 - st.rf) / stormShrinkSec(st)).toBeLessThanOrEqual(STORM.clusterSpeed + 1e-9);
    expect(stormRadius(st, 1e6)).toBe(stormFinalRadius(c));
    // ≤8: today's storm (180 s, centre island).
    const s8 = buildMapDef(8, 'harbor');
    const c8 = stormCenterOf(s8.center);
    expect(stormShrinkSec({ r0: stormStartRadius(s8.islands, c8), rf: stormFinalRadius(c8) })).toBe(180);
  });

  it('a 16-player match (far bots on the reduced think rate) checkpoints and ticks identically', async () => {
    const human = (t: number): PlayerInput => ({ ...NO_INPUT, moveZ: 1, yaw: t * 0.05, fire: t % 20 < 3 });
    const m = await Match.create({ players: [{ name: 'me', isBot: false }, ...Array.from({ length: 15 }, (_, i) => ({ name: `b${i}`, isBot: true, difficulty: (['easy', 'medium', 'hard', 'pro'] as const)[i % 4] }))], seed: 5 });
    for (let i = 0; i < 601; i++) m.tick(new Map([[1, human(i)]])); // odd count: the restore lands mid think-cycle
    // Cluster maps: the storm starts first, sudden death once the merge ring is mostly closed (both well inside 18 min).
    const sd = m.def.settings!.suddenDeathSec;
    expect(sd).toBeGreaterThan(STORM.clusterStormAt + STORM.shrinkSec);
    expect(sd).toBeLessThan(1000);
    const r = await loadMatch(saveMatch(m));
    for (let i = 0; i < 300; i++) {
      const inputs = new Map([[1, human(601 + i)]]);
      const a = m.tick(inputs), b = r.tick(inputs);
      expect(stateHash(b), `tick ${a.tick}`).toBe(stateHash(a));
    }
    m.dispose(); r.dispose();
  }, 120_000);
});
