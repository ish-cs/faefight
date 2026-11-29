import { describe, expect, it } from 'vitest';
import { isStrategicIntent } from '../../src/sim/bots/intent';
import { MacroSearch, VALUE_W, candidates, searchNow, value } from '../../src/sim/bots/search';
import { Match } from '../../src/sim/match';
import { stateHash } from '../../src/sim/replay/hash';
import type { Snapshot } from '../../src/sim/types';

const duel = () => Match.create({ players: [{ name: '', isBot: true, difficulty: 'pro' }, { name: '', isBot: true, difficulty: 'hard' }], seed: 5 });
const run = (m: Match, ticks: number) => { let s = m.tick(new Map()); for (let i = 1; i < ticks; i++) s = m.tick(new Map()); return s; };
const clone = (s: Snapshot): Snapshot => JSON.parse(JSON.stringify(s));

describe('macro search (bots/search.ts, P3 shadow)', () => {
  it('h(s) scores my elimination, a rival sealed or out, kills/deaths and hp as differences', async () => {
    const m = await duel();
    const a = run(m, 30);
    m.dispose();
    expect(value(a, a, 1)).toBe(0);
    const b = clone(a);
    b.players[1].eliminated = true;
    expect(value(a, b, 1)).toBeCloseTo(VALUE_W.rivalOut);
    const c = clone(a);
    c.sealed[c.players[1].island] = true;
    c.players[0].kills++;
    expect(value(a, c, 1)).toBeCloseTo(VALUE_W.rivalSealed + VALUE_W.kill);
    const d = clone(a);
    d.players[0].eliminated = true; d.players[0].alive = false; d.players[0].deaths++;
    expect(value(a, d, 1)).toBeLessThan(VALUE_W.meOut);
    const e = clone(a);
    e.players[0].hp -= 50;
    expect(value(a, e, 1)).toBeCloseTo(-0.5 * VALUE_W.hpPer100);
    expect(() => value(a, a, 9)).toThrow(/no player 9/);
  });

  it('candidates mask what cannot happen and always keep the rule commander’s macro', async () => {
    const m = await duel();
    const s = run(m, 60);
    m.dispose();
    const ms = (snap: Snapshot, rule: null | { macro: 'hunt'; target: number }) =>
      candidates(snap, 1, rule ? { strategicIntent: { ...rule, risk: 0.5, until: 9, why: '', src: 'code', conf: 1 } } : null).map((c) => c.macro);
    const base = ms(s, null);
    expect(base).toContain('hold');
    expect(base).not.toContain('rotate'); // no storm yet
    expect(base).not.toContain('sealNow'); // nobody dead
    expect(base).not.toContain('hunt');
    expect(ms(s, { macro: 'hunt', target: 2 })).toContain('hunt');
    const dead = clone(s);
    dead.players[1].alive = false; dead.players[1].respawnAt = dead.time + 8;
    dead.players[0].inv.pieces = { ...dead.players[0].inv.pieces, metal: 3 };
    const c = candidates(dead, 1, null).find((x) => x.macro === 'sealNow');
    expect(c?.target).toBe(2);
    for (const x of candidates(s, 1, null)) expect(isStrategicIntent({ ...x, until: 99 })).toBe(true);
  });

  it('never touches the live match: snapshots are bit-identical with and without a search, sliced or whole', async () => {
    const [a, b] = await Promise.all([duel(), duel()]);
    let sa = run(a, 900), sb = run(b, 900);
    expect(stateHash(sa)).toBe(stateHash(sb));
    const r1 = searchNow(b, 1, sb, { horizonTicks: 60 });
    // A sliced search interleaved with live ticks.
    const sl = new MacroSearch(b, 2, sb, { horizonTicks: 60 });
    for (let i = 0; i < 300; i++) {
      sa = a.tick(new Map());
      sl.step(7);
      sb = b.tick(new Map());
      expect(stateHash(sb)).toBe(stateHash(sa));
    }
    expect(sl.done).toBe(true);
    expect(r1.intent.src).toBe('mcts');
    expect(isStrategicIntent(r1.intent)).toBe(true);
    expect(r1.forkTicks).toBe(60 * r1.scores.length);
    a.dispose(); b.dispose();
  });

  it('is deterministic: the same position gives the same scores, sliced or whole, and repeated visits reseed', async () => {
    const [a, b] = await Promise.all([duel(), duel()]);
    const sa = run(a, 900), sb = run(b, 900);
    const whole = searchNow(a, 1, sa, { horizonTicks: 45 });
    const s = new MacroSearch(b, 1, sb, { horizonTicks: 45 });
    while (!s.step(13));
    const sliced = s.result(6);
    expect(sliced.scores).toEqual(whole.scores);
    expect(sliced.intent).toEqual(whole.intent);
    // More iterations than macros: PUCT revisits; every visit counted, the total is the budget.
    const k = whole.scores.length;
    const more = searchNow(a, 1, sa, { horizonTicks: 30, iters: 2 * k });
    expect(more.scores.reduce((t, x) => t + x.n, 0)).toBe(2 * k);
    expect(more.forks).toBe(2 * k + 1);
    a.dispose(); b.dispose();
  });
});
