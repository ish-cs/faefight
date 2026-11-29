import { describe, expect, it } from 'vitest';
import { decide, type CommandFacts, type RivalBrief } from '../../src/sim/bots/intent';
import { decodeForest } from '../../src/sim/bots/models/forest';
import { MACRO_POLICY } from '../../src/sim/bots/models/macroPolicy';
import { POLICY_FEATURES, policyCandidates, policyFeatures, policyPick, policyReady } from '../../src/sim/bots/policy';

const rival = (id: number, o: Partial<RivalBrief> = {}): RivalBrief => ({
  id, island: id, alive: true, eliminated: false, respawnIn: null, sealed: false, trapped: false, reach: true, openDoors: 3,
  busy: false, onMyIsland: false, kills: 0, dist: 80, scaffolds: 0, seenHp: null, away: false, ...o,
});
const facts = (o: Partial<CommandFacts> = {}): CommandFacts => ({
  now: 120, diff: 'hard', storm: false, suddenDeath: false, hp: 100, shield: 50, cash: 60, gun: true, kit: 3, trapped: false,
  intruder: null, hurtAgo: Infinity, offensive: true, target: 2, window: null, outranged: false, bankAt: 500, banks: true,
  healAt: 70, rivals: [rival(2), rival(3, { alive: false, respawnIn: 6 }), rival(4, { busy: true })], me: { kills: 1, deaths: 0 }, ...o,
});

/** A one-stump-per-tree forest in the packed format (18-byte nodes). */
function pack(trees: { f: number; thr: number; lo: number; hi: number }[]) {
  const nodes: [number, number, number, number, number][] = [], roots: number[] = [];
  for (const t of trees) {
    const o = nodes.length;
    roots.push(o);
    nodes.push([t.f, o + 1, o + 2, t.thr, 0], [-1, 0, 0, 0, t.lo], [-1, 0, 0, 0, t.hi]);
  }
  const nb = new DataView(new ArrayBuffer(nodes.length * 18)), rb = new DataView(new ArrayBuffer(roots.length * 4));
  nodes.forEach(([f, l, r, thr, leaf], i) => {
    nb.setInt16(i * 18, f, true); nb.setInt32(i * 18 + 2, l, true); nb.setInt32(i * 18 + 6, r, true);
    nb.setFloat32(i * 18 + 10, thr, true); nb.setFloat32(i * 18 + 14, leaf, true);
  });
  roots.forEach((r, i) => rb.setInt32(i * 4, r, true));
  const b64 = (d: DataView) => Buffer.from(d.buffer).toString('base64');
  return decodeForest(POLICY_FEATURES.length, 0, b64(nb), b64(rb), 'test');
}

describe('learned macro policy (P4)', () => {
  it('candidates mask like the search: seal a dead open rival, third-party a busy one, rule macro included', () => {
    const f = facts();
    const rule = decide(f, 4);
    const c = policyCandidates(f, rule);
    const ms = c.map((x) => x.macro);
    expect(ms).toContain('sealNow');
    expect(c.find((x) => x.macro === 'sealNow')!.target).toBe(3);
    expect(ms).toContain('thirdParty');
    expect(ms).not.toContain('rotate');
    expect(ms).not.toContain('disengageHeal');
    expect(ms).toContain(rule.macro);
    expect(policyFeatures(f, rule, c).every((x) => x.length === POLICY_FEATURES.length && x.every(Number.isFinite))).toBe(true);
  });

  it('a forest decodes and picks the highest-scoring candidate, deterministically', () => {
    const iSeal = POLICY_FEATURES.indexOf('cand.sealNow'), iHold = POLICY_FEATURES.indexOf('cand.hold');
    const m = pack([{ f: iSeal, thr: 0.5, lo: 0, hi: 2 }, { f: iHold, thr: 0.5, lo: 0, hi: 1 }]);
    const p = policyPick(facts(), 4, 8, m)!;
    expect(p.intent.macro).toBe('sealNow');
    expect(p.intent.target).toBe(3);
    expect(p.intent.src).toBe('policy');
    expect(p.intent.until).toBe(128);
    expect(p.scores.find((s) => s.macro === 'hold')!.q).toBe(1);
    // Pure: same facts, same answer; the facts object is not touched.
    const f = facts(), before = JSON.stringify(f);
    expect(policyPick(f, 4, 8, m)).toEqual(policyPick(f, 4, 8, m));
    expect(JSON.stringify(f)).toBe(before);
  });

  it('no model: the policy is off (pick → null)', () => {
    expect(policyPick(facts(), 4, 8, null)).toBeNull();
  });

  it('the built-in model (if any) has the code\'s feature count and is fast', () => {
    if (!MACRO_POLICY) return;
    expect(MACRO_POLICY.features).toBe(POLICY_FEATURES.length);
    const f = facts();
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) policyPick(f, 4, 8);
    expect((performance.now() - t0) / 200).toBeLessThan(0.2);
  });
});

describe('built-in model parity', () => {
  it('TS inference = the fitter\'s packed inference (tests/fixtures/cognition-policy/parity.json, written with the model)', async () => {
    if (!MACRO_POLICY) return;
    const { readFileSync } = await import('node:fs');
    const { policyScore } = await import('../../src/sim/bots/policy');
    const p = JSON.parse(readFileSync('tests/fixtures/cognition-policy/parity.json', 'utf8')) as { X: number[][]; y: number[] };
    for (let i = 0; i < p.X.length; i++) expect(Math.abs(policyScore(MACRO_POLICY, p.X[i]) - p.y[i])).toBeLessThan(1e-12);
  });
});

describe('shadow policy cost gate (P4)', () => {
  /** 4 bots, 40 s: every bot's shadow pick and a digest of all players each tick. */
  async function run(opts: { watch: number[]; all: boolean }) {
    const { Bot } = await import('../../src/sim/bots/bot');
    const { Match } = await import('../../src/sim/match');
    const { POLICY_SHADOW } = await import('../../src/sim/bots/policy');
    const bots = new Map<number, InstanceType<typeof Bot>>();
    POLICY_SHADOW.all = opts.all;
    try {
      const m = await Match.create({ players: (['easy', 'medium', 'hard', 'pro'] as const).map((d) => ({ name: '', isBot: true, difficulty: d })), seed: 7 },
        { makeBot: (id, d, rng) => { const b = new Bot(id, d, rng); bots.set(id, b); return b; } });
      for (const id of opts.watch) bots.get(id)!.watch(true);
      const picked = new Set<number>();
      let digest = '';
      for (let i = 0; i < 40 * 30; i++) {
        const snap = m.tick(new Map());
        for (const [id, b] of bots) if (b.policyShadow) picked.add(id);
        if (i % 30 === 0) digest += snap.players.map((p) => `${p.id}:${p.pos.x.toFixed(4)},${p.pos.z.toFixed(4)},${p.hp},${p.alive}`).join(' ') + '\n';
        if (snap.winner !== null) break;
      }
      m.dispose();
      return { picked, digest };
    } finally { POLICY_SHADOW.all = false; }
  }

  it('unwatched bots skip shadow inference; watched ones (or POLICY_SHADOW.all) run it; play is identical', async () => {
    if (!policyReady()) return;
    const none = await run({ watch: [], all: false });
    const one = await run({ watch: [3], all: false });
    const all = await run({ watch: [], all: true });
    expect([...none.picked]).toEqual([]);
    expect([...one.picked]).toEqual([3]);
    expect([...all.picked].sort()).toEqual([1, 2, 3, 4]);
    expect(one.digest).toBe(none.digest);
    expect(all.digest).toBe(none.digest);
  }, 120_000);
});
