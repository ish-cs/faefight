/**
 * Policy dataset (bot-cognition P4): turn measure shard files with `dump` rows (params file search.dump) into one CSV
 * of feature rows for scripts/ci/policyTrain.py. One row per (decision, candidate):
 *   group, scenario, seed, diff, players, macro, isRule, v, adv, f0..fN
 * `v` is the candidate's 12 s rollout value (search.ts h(s)), `adv` = v − mean of the decision's candidates.
 * Features come from src/sim/bots/policy.ts policyFeatures (the exact code the bot runs), so a feature change only
 * needs this script re-run, not new games.
 *
 *   tsx scripts/ci/policyData.ts <out.csv> <shard dir or json>...
 */
import fs from 'node:fs';
import path from 'node:path';
import { decide, type CommandFacts, type Macro } from '../../src/sim/bots/intent';
import { POLICY_FEATURES, policyFeatures, type PolicyCand } from '../../src/sim/bots/policy';

type Row = { t: number; id: number; diff: string; facts: CommandFacts; cands: [Macro, number | null][]; v: (number | null)[] };
type Game = { scenario: string; seed: number; dump?: Row[] };

function files(p: string): string[] {
  const st = fs.statSync(p);
  if (st.isFile()) return p.endsWith('.json') ? [p] : [];
  return fs.readdirSync(p).flatMap((f) => files(path.join(p, f)));
}

// JSON turns ±Infinity into null: hurtAgo is Infinity before the first hit (now − −Infinity).
function revive(f: CommandFacts): CommandFacts {
  return { ...f, hurtAgo: f.hurtAgo === null ? Infinity : f.hurtAgo };
}

const [out, ...inputs] = process.argv.slice(2);
if (!out || !inputs.length) throw new Error('usage: policyData.ts <out.csv> <shard dir or json>...');
const lines: string[] = [['group', 'scenario', 'seed', 'diff', 'players', 'macro', 'isRule', 'v', 'adv', ...POLICY_FEATURES.map((_, i) => 'f' + i)].join(',')];
let decisions = 0, skipped = 0, group = 0;
const seen = new Set<string>();
for (const file of inputs.flatMap(files)) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { games?: Game[] } & Game;
  for (const g of j.games ?? (j.scenario ? [j] : [])) {
    const key = `${g.scenario}:${g.seed}`;
    if (seen.has(key)) continue; // the same game in two downloads
    seen.add(key);
    for (const r of g.dump ?? []) {
      group++;
      const v = r.v;
      if (r.cands.length < 2 || v.some((x) => x === null)) { skipped++; continue; }
      const facts = revive(r.facts);
      const rule = decide(facts, 6);
      const cands: PolicyCand[] = r.cands.map(([macro, target]) => ({ macro, target }));
      const X = policyFeatures(facts, rule, cands);
      const mean = (v as number[]).reduce((a, b) => a + b, 0) / v.length;
      cands.forEach((c, i) => {
        lines.push([group, g.scenario, g.seed, r.diff, facts.rivals.length + 1, c.macro, c.macro === rule.macro ? 1 : 0,
          v[i], +((v[i] as number) - mean).toFixed(5), ...X[i].map((x) => (Number.isFinite(x) ? +x.toFixed(6) : x > 0 ? 1e9 : -1e9))].join(','));
      });
      decisions++;
    }
  }
}
fs.writeFileSync(out, lines.join('\n') + '\n');
console.log(`policyData: ${decisions} decisions (${skipped} skipped), ${lines.length - 1} rows, ${seen.size} games → ${out}`);
