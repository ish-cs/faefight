/**
 * Offline evaluation of the macro search (bot-cognition P3): at seeded positions, does the search pick a macro that
 * leads to a better outcome than the rule commander's? Ground truth = full-sim rollouts of EVERY legal macro with a
 * longer horizon and several determinizations (search.ts rollout), the same h(s) value. "No intent" (the brain alone,
 * what main plays) is rolled out too, for reference.
 *
 *   npx tsx scripts/ci/searchEval.ts --setup duel|mixed --seeds 1,2,3 --at 90,180,300 --out eval.json
 *       [--search-sec 4] [--gt-sec 20] [--gt-samples 3] [--bots 2]
 *   npx tsx scripts/ci/searchEval.ts report eval-a.json eval-b.json ...   (summary over files)
 *
 * duel = PRO vs Hard (seat order flips with the seed), mixed = ffa8 P,H,M,E ×2. At each position the first `--bots`
 * alive Hard/PRO seats are evaluated (rotating with the seed).
 */
import fs from 'node:fs';

type Row = {
  setup: string; seed: number; t: number; id: number; diff: string;
  rule: string | null; search: string; searchMs: number; searchTicks: number;
  /** Ground truth per candidate macro: mean h over the samples, and its spread. */
  gt: Record<string, { mean: number; sd: number }>;
  none: number;
  /** The search's own short-horizon estimate per macro. */
  est: Record<string, number>;
  /** Picks by search horizon (s): the macro, and with "no intent" allowed as a choice ('none'). */
  by?: Record<string, { pick: string; pickN: string; noneEst: number }>;
};

const arg = (k: string, d?: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const nums = (s: string) => s.split(',').map(Number).filter((x) => Number.isFinite(x));

async function evaluate(): Promise<void> {
  const { Match } = await import('../../src/sim/match');
  const { searchNow, rollout, candidates } = await import('../../src/sim/bots/search');
  const setup = arg('setup', 'duel')!;
  const seeds = nums(arg('seeds', '1')!), at = nums(arg('at', '90,180,300')!);
  const horizons = nums(arg('search-sec', '4')!);
  const searchTicks = Math.round(horizons[0] * 30), gtTicks = Math.round(Number(arg('gt-sec', '20')) * 30);
  const samples = Number(arg('gt-samples', '3')), nBots = Number(arg('bots', '2'));
  const out = arg('out');
  if (!out) throw new Error('searchEval: --out required');
  if (setup !== 'duel' && setup !== 'mixed') throw new Error(`searchEval: --setup duel|mixed, got ${setup}`);
  const rows: Row[] = [];
  for (const seed of seeds) {
    const diffs = setup === 'duel' ? (seed % 2 ? ['pro', 'hard'] : ['hard', 'pro']) : ['pro', 'hard', 'medium', 'easy', 'pro', 'hard', 'medium', 'easy'];
    const m = await Match.create({ players: diffs.map((d) => ({ name: '', isBot: true, difficulty: d as 'pro' })), seed });
    let snap = m.tick(new Map());
    for (const sec of [...at].sort((a, b) => a - b)) {
      while (snap.time < sec && snap.winner === null) snap = m.tick(new Map());
      if (snap.winner !== null) break;
      const seats = diffs.map((d, i) => i).filter((i) => (diffs[i] === 'pro' || diffs[i] === 'hard') && snap.players[i].alive && !snap.players[i].eliminated);
      const pickN = seats.length ? Array.from({ length: Math.min(nBots, seats.length) }, (_, k) => seats[(seed + k) % seats.length]) : [];
      for (const i of [...new Set(pickN)]) {
        const id = snap.players[i].id;
        const brain = m.botBrain(id) as { strategicIntent?: { macro: string } | null; currentTarget?: number | null } | null;
        const t0 = performance.now();
        const r = searchNow(m, id, snap, { horizonTicks: searchTicks });
        const searchMs = performance.now() - t0;
        const by: NonNullable<Row['by']> = {};
        for (const h of horizons) {
          const rh = h === horizons[0] ? r : searchNow(m, id, snap, { horizonTicks: Math.round(h * 30) });
          const noneEst = rollout(m, id, snap, null, Math.round(h * 30), 0);
          const bestEst = Math.max(...rh.scores.map((x) => x.mean));
          by[h] = { pick: rh.intent.macro, pickN: noneEst > bestEst + 0.05 ? 'none' : rh.intent.macro, noneEst };
        }
        const cands = candidates(snap, id, brain as never);
        const gt: Row['gt'] = {};
        for (const c of cands) {
          const vs = Array.from({ length: samples }, (_, k) => rollout(m, id, snap, c, gtTicks, k));
          const mean = vs.reduce((a, b) => a + b, 0) / vs.length;
          gt[c.macro] = { mean, sd: Math.sqrt(vs.reduce((a, v) => a + (v - mean) ** 2, 0) / vs.length) };
        }
        const none = Array.from({ length: samples }, (_, k) => rollout(m, id, snap, null, gtTicks, k)).reduce((a, b) => a + b, 0) / samples;
        const row: Row = {
          setup, seed, t: Math.round(snap.time), id, diff: diffs[i], rule: r.rule, search: r.intent.macro, searchMs: Math.round(searchMs), searchTicks: r.forkTicks,
          gt, none, est: Object.fromEntries(r.scores.map((s) => [s.macro, s.mean])), by,
        };
        rows.push(row);
        console.log(`seed ${seed} t=${row.t} @${id} ${row.diff}: rule ${row.rule} search ${row.search} · gt ${Object.entries(gt).map(([k, v]) => `${k} ${v.mean.toFixed(2)}`).join(' ')} · none ${none.toFixed(2)} · ${searchMs.toFixed(0)} ms`);
      }
    }
    m.dispose();
  }
  fs.writeFileSync(out, JSON.stringify(rows));
}

/** Summary: how often each chooser's macro is the ground-truth best, beats the other, and its mean regret. */
export function report(rows: Row[], eps = 0.05): string {
  const lines: string[] = [];
  const by = (f: (r: Row) => boolean) => rows.filter(f);
  for (const [label, rs] of [['all', rows], ['duel', by((r) => r.setup === 'duel')], ['mixed', by((r) => r.setup === 'mixed')]] as const) {
    const usable = rs.filter((r) => r.rule !== null && r.gt[r.rule] && r.gt[r.search]);
    if (!usable.length) continue;
    let sWin = 0, rWin = 0, tie = 0, sBest = 0, rBest = 0, sReg = 0, rReg = 0, nReg = 0, flat = 0, diff = 0, dsum = 0;
    for (const r of usable) {
      const best = Math.max(...Object.values(r.gt).map((g) => g.mean));
      const worst = Math.min(...Object.values(r.gt).map((g) => g.mean));
      if (best - worst < eps) flat++;
      const gs = r.gt[r.search].mean, gr = r.gt[r.rule!].mean;
      if (gs > gr + eps) sWin++; else if (gr > gs + eps) rWin++; else tie++;
      if (best - gs < eps) sBest++;
      if (best - gr < eps) rBest++;
      sReg += best - gs; rReg += best - gr; nReg += best - r.none;
      if (r.search !== r.rule) { diff++; dsum += gs - gr; }
    }
    const n = usable.length, pc = (x: number) => `${Math.round(100 * x / n)}%`;
    const ms = usable.map((r) => r.searchMs).sort((a, b) => a - b);
    lines.push(`## ${label}: ${n} positions (${flat} flat: every macro within ${eps})`,
      `| | search | rule | brain alone |`, `|---|---|---|---|`,
      `| picks the ground-truth best (±${eps}) | ${pc(sBest)} | ${pc(rBest)} | — |`,
      `| mean regret (h) | ${(sReg / n).toFixed(3)} | ${(rReg / n).toFixed(3)} | ${(nReg / n).toFixed(3)} |`,
      `- search better than rule ${sWin} (${pc(sWin)}), worse ${rWin} (${pc(rWin)}), tie ${tie}; they differ on ${diff}, mean gain where they differ ${diff ? (dsum / diff).toFixed(3) : '—'}`,
      `- search wall time median ${ms[Math.floor(n / 2)]} ms, p90 ${ms[Math.floor(n * 0.9)]} ms; fork ticks median ${usable.map((r) => r.searchTicks).sort((a, b) => a - b)[Math.floor(n / 2)]}`,
      '');
    // Every chooser (rule, search per horizon, search with "no intent" allowed, the brain alone) against the ground truth.
    const hs = [...new Set(usable.flatMap((r) => Object.keys(r.by ?? {})))];
    if (hs.length) {
      const gtOf = (r: Row, k: string) => (k === 'none' ? r.none : r.gt[k]?.mean ?? NaN);
      const ch: [string, (r: Row) => string][] = [['rule', (r) => r.rule!], ['brain alone', () => 'none'],
        ...hs.flatMap((h) => [[`search ${h}s`, (r: Row) => r.by![h].pick], [`search ${h}s +none`, (r: Row) => r.by![h].pickN]] as [string, (r: Row) => string][])];
      lines.push(`| chooser (${label}) | best (±${eps}) | mean regret | vs rule better/worse |`, '|---|---|---|---|');
      for (const [name, f] of ch) {
        let b = 0, reg = 0, w = 0, l = 0;
        for (const r of usable) {
          const all = [...Object.values(r.gt).map((g) => g.mean), r.none], best = Math.max(...all), v = gtOf(r, f(r)), vr = gtOf(r, r.rule!);
          if (best - v < eps) b++;
          reg += best - v;
          if (v > vr + eps) w++; else if (vr > v + eps) l++;
        }
        lines.push(`| ${name} | ${pc(b)} | ${(reg / n).toFixed(3)} | ${w}/${l} |`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

if (process.argv[2] === 'report') {
  const rows = process.argv.slice(3).flatMap((f) => JSON.parse(fs.readFileSync(f, 'utf8')) as Row[]);
  console.log(report(rows));
} else {
  evaluate().catch((e) => { console.error(e); process.exit(1); });
}
