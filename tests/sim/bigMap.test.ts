import { createHash } from 'crypto';
import { describe, expect, it } from 'vitest';
import { buildMapDef, MAX_MAP_PLAYERS } from '../../src/sim/map';
import { Match } from '../../src/sim/match';
import { stateHash } from '../../src/sim/replay/hash';
import { loadMatch, saveMatch } from '../../src/net/matchCheckpoint';
import { ringStormCenter, stormCenterOf, stormFinalRadius, stormShrinkSec, stormStartRadius } from '../../src/sim/storm';
import { NO_INPUT, type PlayerInput } from '../../src/sim/types';

describe('big ring maps (more than 8 players)', () => {
  it('≤8 players: every map is byte-identical to the pre-100-player generator (origin/main 427dc3ad)', () => {
    const out: string[] = [];
    for (const t of ['harbor', 'yard'] as const) for (let n = 2; n <= 8; n++) for (const seed of [1, 7])
      out.push(`${t}${n}s${seed}:` + createHash('sha256').update(JSON.stringify(buildMapDef(n, t, seed))).digest('hex').slice(0, 16));
    expect(createHash('sha256').update(out.join('\n')).digest('hex')).toBe('eee3b41b872eb78b60e2f6cebf72f20969bc447904d857351c37ba647290cb92');
  });

  it('builds 9..100 players: one ring, neighbours 36 m (harbor) apart, a centre that grows gently', () => {
    expect(MAX_MAP_PLAYERS).toBe(100);
    for (const n of [9, 16, 32, 64, 100]) {
      const d = buildMapDef(n, 'harbor');
      expect(d.islands).toHaveLength(n);
      const [a, b] = d.islands;
      expect(Math.hypot(a.center.x - b.center.x, a.center.z - b.center.z) - a.radius - b.radius).toBeCloseTo(36, 5);
      expect(d.center.radius).toBeGreaterThanOrEqual(14);
      expect(d.center.radius).toBeLessThanOrEqual(42 + 1e-9);
    }
    expect(() => buildMapDef(101, 'harbor')).toThrow(/2\.\.100/);
  });

  it('the storm closes on a seeded ring island, never faster than a jog', () => {
    const d = buildMapDef(100, 'harbor', 3);
    const c = ringStormCenter(d.islands, 3);
    expect(d.islands.some((i) => i.center.x === c.x && i.center.z === c.z)).toBe(true);
    const r0 = stormStartRadius(d.islands, c), rf = stormFinalRadius(c);
    expect((r0 - rf) / stormShrinkSec({ r0, rf })).toBeLessThanOrEqual(3 + 1e-9);
    // ≤8: today's storm (180 s, centre island).
    const s8 = buildMapDef(8, 'harbor');
    const c8 = stormCenterOf(s8.center);
    expect(stormShrinkSec({ r0: stormStartRadius(s8.islands, c8), rf: stormFinalRadius(c8) })).toBe(180);
  });

  it('a 16-player match (far bots on the reduced think rate) checkpoints and ticks identically', async () => {
    const human = (t: number): PlayerInput => ({ ...NO_INPUT, moveZ: 1, yaw: t * 0.05, fire: t % 20 < 3 });
    const m = await Match.create({ players: [{ name: 'me', isBot: false }, ...Array.from({ length: 15 }, (_, i) => ({ name: `b${i}`, isBot: true, difficulty: (['easy', 'medium', 'hard', 'pro'] as const)[i % 4] }))], seed: 5 });
    for (let i = 0; i < 601; i++) m.tick(new Map([[1, human(i)]])); // odd count: the restore lands mid think-cycle
    const r = await loadMatch(saveMatch(m));
    for (let i = 0; i < 300; i++) {
      const inputs = new Map([[1, human(601 + i)]]);
      const a = m.tick(inputs), b = r.tick(inputs);
      expect(stateHash(b), `tick ${a.tick}`).toBe(stateHash(a));
    }
    m.dispose(); r.dispose();
  }, 120_000);
});
