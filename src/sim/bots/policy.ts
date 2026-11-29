import { decide, MACRO_LABEL, MACROS, type CommandFacts, type Macro, type RivalBrief, type StrategicIntent } from './intent';
import { MACRO_POLICY } from './models/macroPolicy';
import type { PolicyModel } from './models/forest';

/**
 * Learned macro policy (bot-cognition P4): the 12 s full-sim macro search of P3 distilled into a small model that runs
 * inside the sim. For each legal macro (with its target) it scores the plan from the bot's own command facts (what the
 * rule commander reads: its view and memory, nothing hidden) and picks the best. The model is a forest of regression
 * trees (scripts/ci/policyTrain.py) fit to the search's per-macro rollout values, as an advantage over the position's
 * mean, so its scores are "h(s) units better than average here".
 *
 * Determinism: features are + − × ÷ and comparisons on sim numbers; each split compares Math.fround(x) (the fitter
 * compares float32) against a float32 threshold; leaves add in a fixed order in float64. Same bits on every engine,
 * so a replay re-sims exactly (no Math transcendental, no wall clock, no rng).
 */

const DIFFS = ['easy', 'medium', 'hard', 'pro'] as const;

/** One candidate plan: a macro and the rival it is about (null = none). */
export type PolicyCand = { macro: Macro; target: number | null };

/**
 * The legal macros now, each with its target, from command facts: the same mask as search.ts candidates (which reads
 * a snapshot), so the dataset's candidates and the live ones are the same. The rule commander's macro is always one.
 */
export function policyCandidates(f: CommandFacts, rule: StrategicIntent): PolicyCand[] {
  const rivals = f.rivals.filter((r) => !r.eliminated);
  const live = rivals.filter((r) => r.alive);
  const tgtOf = (t: number | null | undefined) => (t != null && rivals.some((r) => r.id === t) ? t : null);
  const target = tgtOf(rule.target) ?? tgtOf(f.target) ?? live[0]?.id ?? rivals[0]?.id ?? null;
  const dead = rivals.filter((r) => !r.alive && r.respawnIn !== null && !r.sealed)
    .sort((x, y) => (y.respawnIn! - x.respawnIn!) || (x.id - y.id));
  const sealedOut = rivals.filter((r) => r.sealed || r.trapped);
  const out: PolicyCand[] = [];
  const add = (macro: Macro, t: number | null) => out.push({ macro, target: t });
  if (rivals.length && f.gun) add('push', target);
  if (dead.length && f.kit > 0) add('sealNow', dead[0].id);
  if (f.cash >= 150) add('bankThenPush', target);
  if (f.hp + f.shield < 150) add('disengageHeal', null);
  if (rivals.length && f.gun) add('flank', target);
  if (f.storm) add('rotate', null);
  if (!f.gun || f.kit === 0) add('regear', target);
  add('hold', null);
  if (sealedOut.length && f.gun) add('hunt', sealedOut[0].id);
  const busy = live.find((r) => r.id !== target);
  if (busy && live.length >= 2 && f.gun) add('thirdParty', busy.id);
  if (!out.some((c) => c.macro === rule.macro)) add(rule.macro, tgtOf(rule.target));
  return out;
}

const b = (x: boolean | undefined) => (x ? 1 : 0);

/** Feature names, in vector order (the fitter and the exported model index into this). Append only. */
export const POLICY_FEATURES: readonly string[] = [
  'hp', 'shield', 'hpVsHeal', 'cash', 'gun', 'kit', 'trapped', 'intruder', 'hurtAgo', 'offensive', 'storm', 'suddenDeath',
  'outranged', 'banks', 'cashVsBank', 'min', 'rivals', 'liveRivals', 'deadOpen', 'sealedOut', 'reach', 'busy', 'window',
  'myKills', 'myDeaths', 'tier', 'players', 'leaderKills', 'nearest',
  ...MACROS.map((m) => 'rule.' + m),
  ...MACROS.map((m) => 'cand.' + m),
  'isRule', 'hasTarget', 'tIsBrain', 'tIsRule', 'tAlive', 'tRespawnIn', 'tSealed', 'tTrapped', 'tReach', 'tDoors', 'tBusy',
  'tOnMyIsland', 'tKills', 'tDist', 'tScaffolds', 'tSeenHp', 'tAway', 'cands',
];

/** State part of the vector (shared by every candidate of one decision). */
function stateFeatures(f: CommandFacts, rule: StrategicIntent): number[] {
  const rivals = f.rivals.filter((r) => !r.eliminated);
  const live = rivals.filter((r) => r.alive);
  let nearest = 3, leader = 0;
  for (const r of rivals) {
    if (r.alive && r.dist !== undefined && r.dist / 100 < nearest) nearest = r.dist / 100;
    if ((r.kills ?? 0) > leader) leader = r.kills ?? 0;
  }
  const x = [
    f.hp / 100, f.shield / 100, (f.hp + f.shield) / Math.max(1, f.healAt), f.cash / 500, b(f.gun), f.kit, b(f.trapped),
    b(f.intruder !== null), Math.min(30, f.hurtAgo) / 30, b(f.offensive), b(f.storm), b(f.suddenDeath), b(f.outranged),
    b(f.banks), f.cash / Math.max(1, f.bankAt), f.now / 60, rivals.length, live.length,
    rivals.filter((r) => !r.alive && r.respawnIn !== null && !r.sealed).length,
    rivals.filter((r) => r.sealed || r.trapped).length, rivals.filter((r) => r.reach).length,
    rivals.filter((r) => r.busy).length, f.window ? f.window.left : -1, f.me?.kills ?? 0, f.me?.deaths ?? 0,
    DIFFS.indexOf(f.diff as typeof DIFFS[number]), f.rivals.length + 1, leader, nearest,
  ];
  for (const m of MACROS) x.push(b(rule.macro === m));
  return x;
}

function candFeatures(f: CommandFacts, rule: StrategicIntent, c: PolicyCand, n: number): number[] {
  const x: number[] = [];
  for (const m of MACROS) x.push(b(c.macro === m));
  const t: RivalBrief | undefined = c.target === null ? undefined : f.rivals.find((r) => r.id === c.target);
  x.push(b(c.macro === rule.macro), b(!!t), b(!!t && t.id === f.target), b(!!t && t.id === rule.target));
  if (t) {
    x.push(b(t.alive), t.respawnIn ?? -1, b(t.sealed), b(t.trapped), b(t.reach), t.openDoors, b(t.busy), b(t.onMyIsland),
      t.kills ?? 0, (t.dist ?? 300) / 100, t.scaffolds ?? 0, t.seenHp == null ? -1 : t.seenHp / 100, b(t.away));
  } else {
    x.push(0, -1, 0, 0, 0, 0, 0, 0, 0, -1, 0, -1, 0);
  }
  x.push(n);
  return x;
}

/** The feature vector of every candidate (rows in candidate order). */
export function policyFeatures(f: CommandFacts, rule: StrategicIntent, cands: readonly PolicyCand[]): number[][] {
  const s = stateFeatures(f, rule);
  return cands.map((c) => s.concat(candFeatures(f, rule, c, cands.length)));
}

/**
 * Packed forest: per node `feat` (−1 = leaf), `thr` (float32 value), `left`/`right` (absolute node index), `leaf`.
 * Trees are rooted at `roots`. Score = base + Σ tree leaves (fixed order).
 */
export function policyScore(M: PolicyModel, x: readonly number[]): number {
  let s = M.base;
  const { feat, thr, left, right, leaf, roots } = M;
  for (let t = 0; t < roots.length; t++) {
    let i = roots[t];
    while (feat[i] >= 0) i = Math.fround(x[feat[i]]) <= thr[i] ? left[i] : right[i];
    s += leaf[i];
  }
  return s;
}

export type PolicyPick = { intent: StrategicIntent; rule: Macro; scores: { macro: Macro; target: number | null; q: number }[] };

/**
 * The policy's plan from command facts: score each legal candidate, take the best (ties keep candidate order, which
 * puts the rule's macro after the masked ones only when it was not legal by the mask). Null when no model is loaded.
 */
export function policyPick(f: CommandFacts, commitSec: number, holdSec: number, model: PolicyModel | null = MACRO_POLICY): PolicyPick | null {
  if (!model || !model.roots.length) return null;
  if (model.features !== POLICY_FEATURES.length) throw new Error(`policy: model wants ${model.features} features, code has ${POLICY_FEATURES.length}`);
  const rule = decide(f, commitSec);
  const cands = policyCandidates(f, rule);
  const X = policyFeatures(f, rule, cands);
  let best = 0, ruleQ = NaN;
  const scores = cands.map((c, i) => ({ macro: c.macro, target: c.target, q: policyScore(model, X[i]) }));
  for (let i = 0; i < scores.length; i++) {
    if (scores[i].q > scores[best].q) best = i;
    if (scores[i].macro === rule.macro) ruleQ = scores[i].q;
  }
  const c = scores[best];
  const gap = Number.isFinite(ruleQ) ? c.q - ruleQ : 0;
  const why = `policy: ${MACRO_LABEL[c.macro]} ${gap > 0 ? `+${gap.toFixed(2)} over ${MACRO_LABEL[rule.macro]}` : '= rule'}`.slice(0, 80);
  return {
    intent: { macro: c.macro, target: c.target, risk: 0.5, until: f.now + holdSec, why, src: 'policy', conf: Math.max(0, Math.min(1, 0.5 + gap / 4)) },
    rule: rule.macro, scores,
  };
}

/** Is a fitted model built in (else the policy is off on every tier, whatever cognition.policy says)? */
export function policyReady(): boolean { return !!MACRO_POLICY && MACRO_POLICY.roots.length > 0; }

/**
 * Shadow inference (policy off for the tier: picked, never followed) costs ~5–7 % of sim time per tick, so it runs only
 * for bots someone watches (brain panel → Bot.watch) unless a debug/measure tool sets `all` (every bot, every re-decide).
 * Display only: the pick is pure (policyPick), so on or off leaves every bot decision bit-identical.
 */
export const POLICY_SHADOW = { all: false };
