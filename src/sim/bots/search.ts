import type { Match } from '../match';
import type { Difficulty, PlayerState, Snapshot } from '../types';
import { MACRO_LABEL, type Macro, type StrategicIntent } from './intent';
import { ownsGun, sealKit } from './plans';

/**
 * Macro search (bot-cognition P3, SHADOW): which of the 10 macros should this bot follow for the next few seconds?
 * Each candidate is tried for real on a fork of the match (Match.fork: state, every bot's mind, rng and collision world):
 * the searching bot gets the macro as an outside intent (it drives), everyone else plays their own brain. After a short
 * horizon a hand-written value of the game state (my life, seals, eliminations, fights, hp, money) scores the rollout.
 *
 * The root is a PUCT bandit over the legal macros (AlphaZero-lite without the learned net: the prior is the rule
 * commander's pick, the value is h(s) below). Each iteration is one full-sim rollout; iterations after the first visit
 * of a macro draw a new determinization (every rng in the fork reseeded), so repeated visits measure the spread of the
 * outcome. Budgets are counts (iterations × horizon ticks), never wall-clock, so a search run inside the sim (headless
 * measure, later the worker) is deterministic per seed.
 *
 * The live match is never touched: forks are independent copies (tests/sim/botSearch.test.ts checks the live match's
 * snapshots are bit-identical with and without a search). Nothing here is sim state; the result only becomes play when
 * a caller hands it to Match.setIntent (the recorded replay op {k:'intent'}), which SHADOW mode never does.
 */

export type SearchConfig = {
  /** Rollout length in ticks (30 Hz). */
  horizonTicks: number;
  /** Rollouts per search (≥ the number of legal macros to try each once). */
  iters: number;
  /** PUCT exploration constant (values are in h(s) units, roughly −10..+10). */
  cPuct: number;
  /** Prior mass on the rule commander's macro (the rest is shared evenly). */
  priorRule: number;
  /** Macros to consider (default: all legal ones). */
  macros?: readonly Macro[];
  /** Candidates to try instead of `candidates()` (the policy dataset passes policy.ts policyCandidates). */
  cands?: readonly StrategicIntent[];
  /** Difficulty a human seat plays as inside the fork (a human gives no inputs there). */
  humanAs: Exclude<Difficulty, 'userproxy'>;
};

export const SEARCH_DEFAULT: SearchConfig = { horizonTicks: 150, iters: 0, cPuct: 1.5, priorRule: 0.4, humanAs: 'hard' };

export type MacroScore = { macro: Macro; target: number | null; prior: number; n: number; mean: number };
export type SearchResult = {
  intent: StrategicIntent;
  /** The rule commander's macro at the root (null if it had no plan yet). */
  rule: Macro | null;
  scores: MacroScore[];
  /** Cost: rollouts forked and fork ticks run. */
  forks: number; forkTicks: number;
};

/** Value weights of h(s) (documented in the spec, §3.5). */
export const VALUE_W = {
  meOut: -10, meSealed: -3, meTrapped: -2, rivalOut: 2, rivalSealed: 1.5, kill: 1, death: -1.5,
  hpPer100: 0.6, cashPer500: 0.2, kitPiece: 0.15, gun: 0.4,
} as const;

const alive = (p: PlayerState) => p.alive && !p.eliminated;

/**
 * h(s): how much better the game is for player `id` at `end` than at `start` (a difference, so the parts that don't
 * change cancel). Pure function of two snapshots.
 */
export function value(start: Snapshot, end: Snapshot, id: number): number {
  const a = start.players.find((p) => p.id === id), b = end.players.find((p) => p.id === id);
  if (!a || !b) throw new Error(`search.value: no player ${id} in the snapshots`);
  const W = VALUE_W;
  let v = 0;
  if (b.eliminated && !a.eliminated) v += W.meOut;
  if (end.sealed[b.island] && !start.sealed[a.island]) v += W.meSealed;
  if (b.breakoutUntil !== null && a.breakoutUntil === null) v += W.meTrapped;
  for (const q of end.players) {
    if (q.id === id) continue;
    const q0 = start.players.find((p) => p.id === q.id);
    if (!q0) continue;
    if (q.eliminated && !q0.eliminated) v += W.rivalOut;
    if (end.sealed[q.island] && !start.sealed[q0.island]) v += W.rivalSealed;
  }
  v += W.kill * (b.kills - a.kills) + W.death * (b.deaths - a.deaths);
  const hp = (p: PlayerState) => (alive(p) ? p.hp + p.shield : 0);
  // A death is counted above; hp only for a life that went on (alive at both ends, or respawned).
  if (alive(b) && b.deaths === a.deaths) v += W.hpPer100 * (hp(b) - hp(a)) / 100;
  v += W.cashPer500 * (b.inv.cash + b.vault.cash - a.inv.cash - a.vault.cash) / 500;
  v += W.kitPiece * (sealKit(b.inv) - sealKit(a.inv));
  v += W.gun * ((ownsGun(b.inv) ? 1 : 0) - (ownsGun(a.inv) ? 1 : 0));
  return v;
}

/** The searching bot's brain as this module reads it (public surface of bots/bot.ts Bot). */
type Brain = { strategicIntent?: StrategicIntent | null; currentTarget?: number | null };

/**
 * The legal macros at this moment, each with its target (one candidate per macro). Masks what can't happen: SEAL_NOW
 * needs a dead rival with an unsealed bunker and a seal kit, HUNT a sealed/trapped rival, ROTATE a storm, REGEAR a
 * missing gun or kit, BANK_THEN_PUSH cash to bank, DISENGAGE_HEAL lost hp, THIRD_PARTY two other rivals alive.
 */
export function candidates(snap: Snapshot, id: number, brain: Brain | null, cfg: Pick<SearchConfig, 'macros'> = {}): StrategicIntent[] {
  const me = snap.players.find((p) => p.id === id);
  if (!me) throw new Error(`search.candidates: no player ${id}`);
  const rule = brain?.strategicIntent ?? null;
  const rivals = snap.players.filter((p) => p.id !== id && !p.eliminated && p.island !== me.island);
  const liveRivals = rivals.filter((p) => p.alive);
  const tgtOf = (pref: number | null | undefined) => (pref != null && rivals.some((r) => r.id === pref) ? pref : null);
  const target = tgtOf(rule?.target) ?? tgtOf(brain?.currentTarget) ?? liveRivals[0]?.id ?? rivals[0]?.id ?? null;
  const kit = sealKit(me.inv), gun = ownsGun(me.inv);
  const dead = rivals.filter((r) => !r.alive && r.respawnAt !== null && !snap.sealed[r.island])
    .sort((x, y) => (y.respawnAt! - x.respawnAt!) || (x.id - y.id));
  const sealedOut = rivals.filter((r) => snap.sealed[r.island] || r.breakoutUntil !== null);
  const legal: [Macro, number | null][] = [];
  if (rivals.length && gun) legal.push(['push', target]);
  if (dead.length && kit > 0) legal.push(['sealNow', dead[0].id]);
  if (me.inv.cash >= 150) legal.push(['bankThenPush', target]);
  if (me.hp + me.shield < 150) legal.push(['disengageHeal', null]);
  if (rivals.length && gun) legal.push(['flank', target]);
  if (snap.storm) legal.push(['rotate', null]);
  if (!gun || kit === 0) legal.push(['regear', target]);
  legal.push(['hold', null]);
  if (sealedOut.length && gun) legal.push(['hunt', sealedOut[0].id]);
  const busy = liveRivals.find((r) => r.id !== target);
  if (busy && liveRivals.length >= 2 && gun) legal.push(['thirdParty', busy.id]);
  // The rule commander's plan is always a candidate (it may see what this mask doesn't, e.g. its own facts' timing).
  if (rule && !legal.some(([m]) => m === rule.macro)) legal.push([rule.macro, tgtOf(rule.target)]);
  const allow = cfg.macros ? new Set(cfg.macros) : null;
  return legal.filter(([m]) => !allow || allow.has(m)).map(([macro, t]) => ({
    macro, target: t, risk: 0.5, until: snap.time, why: '', src: 'mcts', conf: 0,
  }));
}

/** Reseed every rng in a fork (the match's and each bot's): a new determinization of the chance in a rollout. */
function reseed(f: Match, salt: number, ids: readonly number[]): void {
  const mix = (a: number) => (Math.imul(a ^ salt, 0x9e3779b1) ^ (salt >>> 7)) >>> 0;
  const st = (r: unknown) => (r as { state?: { a: number } } | undefined)?.state;
  const ms = st((f as unknown as { rng: unknown }).rng);
  if (ms) ms.a = mix(ms.a);
  for (const p of ids) {
    const bs = st((f.botBrain(p) as unknown as { rng?: unknown } | null)?.rng);
    if (bs) bs.a = mix(bs.a);
  }
}

/**
 * One search, run in slices (step) so a caller can spread it over ticks. The fork is taken when the search is made:
 * its answer is for that moment (a late answer is applied as-is and expires on its `until`, spec §1.3).
 */
export class MacroSearch {
  readonly cands: StrategicIntent[];
  readonly prior: number[];
  private n: number[];
  private sum: number[];
  private iter = 0;
  private cur: { i: number; f: Match; left: number; last: Snapshot } | null = null;
  forks = 0;
  forkTicks = 0;
  readonly cfg: SearchConfig;
  readonly rule: Macro | null;

  constructor(private readonly m: Match, readonly id: number, private readonly start: Snapshot, cfg: Partial<SearchConfig> = {}) {
    this.cfg = { ...SEARCH_DEFAULT, ...cfg };
    const brain = m.botBrain(id) as Brain | null;
    this.rule = brain?.strategicIntent?.macro ?? null;
    this.cands = this.cfg.cands ? [...this.cfg.cands] : candidates(start, id, brain, this.cfg);
    if (!this.cands.length) throw new Error(`MacroSearch: no legal macro for player ${id}`);
    const k = this.cands.length, ri = this.cands.findIndex((c) => c.macro === this.rule);
    this.prior = this.cands.map((_, i) => (ri < 0 ? 1 / k : i === ri ? this.cfg.priorRule + (1 - this.cfg.priorRule) / k : (1 - this.cfg.priorRule) / k));
    this.n = this.cands.map(() => 0);
    this.sum = this.cands.map(() => 0);
    if (this.cfg.iters <= 0) this.cfg.iters = k; // default: each legal macro once
    // Rollouts fork from the moment the search was made, so take that copy now (the live match moves on).
    this.root = m.fork();
    for (const p of this.root.humanIds()) this.root.setBot(p, this.cfg.humanAs);
    this.forks++;
  }
  private root: Match;

  get done(): boolean { return this.iter >= this.cfg.iters && !this.cur; }

  /** PUCT pick: unvisited macros first (by prior), then mean + c·P·√N/(1+n). */
  private select(): number {
    let best = -1, bs = -Infinity;
    for (let i = 0; i < this.cands.length; i++) if (this.n[i] === 0 && this.prior[i] > bs) { bs = this.prior[i]; best = i; }
    if (best >= 0) return best;
    const N = this.iter;
    for (let i = 0; i < this.cands.length; i++) {
      const u = this.sum[i] / this.n[i] + this.cfg.cPuct * this.prior[i] * Math.sqrt(N) / (1 + this.n[i]);
      if (u > bs) { bs = u; best = i; }
    }
    return best;
  }

  /** Run up to `maxTicks` fork ticks. Returns true when the search is done. */
  step(maxTicks: number): boolean {
    let budget = maxTicks;
    while (budget > 0 && !this.done) {
      if (!this.cur) {
        const i = this.select();
        const f = this.root.fork();
        this.forks++;
        if (this.n[i] > 0) reseed(f, (this.iter + 1) * 0x45d9f3b, this.start.players.map((p) => p.id));
        const c = this.cands[i];
        f.setIntent(this.id, { ...c, until: this.start.time + (this.cfg.horizonTicks + 1) / 30 + 1, why: `search: ${MACRO_LABEL[c.macro]}` });
        this.cur = { i, f, left: this.cfg.horizonTicks, last: this.start };
        this.iter++;
      }
      const c = this.cur;
      while (c.left > 0 && budget > 0) {
        c.last = c.f.tick(new Map());
        c.left--; budget--; this.forkTicks++;
        if (c.last.winner !== null) c.left = 0;
      }
      if (c.left === 0) {
        const v = value(this.start, c.last, this.id);
        this.n[c.i]++; this.sum[c.i] += v;
        c.f.dispose();
        this.cur = null;
      }
    }
    if (this.done) this.freeRoot();
    return this.done;
  }

  /** Free the forks early (a search abandoned before it finished). */
  abort(): void {
    this.cur?.f.dispose();
    this.cur = null;
    this.iter = this.cfg.iters;
    this.freeRoot();
  }

  private freed = false;
  private freeRoot(): void {
    if (this.freed) return;
    this.freed = true;
    this.root.dispose();
  }

  result(commitSec: number): SearchResult {
    if (!this.done) throw new Error('MacroSearch.result: search not finished');
    let best = 0;
    for (let i = 1; i < this.cands.length; i++) {
      const mi = this.n[i] ? this.sum[i] / this.n[i] : -Infinity, mb = this.n[best] ? this.sum[best] / this.n[best] : -Infinity;
      if (mi > mb || (mi === mb && this.prior[i] > this.prior[best])) best = i;
    }
    const scores = this.cands.map((c, i) => ({ macro: c.macro, target: c.target, prior: this.prior[i], n: this.n[i], mean: this.n[i] ? this.sum[i] / this.n[i] : NaN }));
    const c = this.cands[best], mean = scores[best].mean;
    const second = Math.max(-Infinity, ...scores.filter((_, i) => i !== best && scores[i].n).map((s) => s.mean));
    const gap = Number.isFinite(second) ? mean - second : 0;
    const why = `search ${this.forks - 1} rollouts: h=${mean.toFixed(2)}${Number.isFinite(second) ? `, +${gap.toFixed(2)} over next` : ''}`.slice(0, 80);
    return {
      intent: { ...c, until: this.start.time + commitSec, why, src: 'mcts', conf: Math.max(0, Math.min(1, 0.5 + gap / 4)) },
      rule: this.rule, scores, forks: this.forks, forkTicks: this.forkTicks,
    };
  }
}

/**
 * One whole rollout of `cand` (null = no intent: the brain alone) from `m` as of `start`, `sample` 0 = the match's own
 * chance, k > 0 = reseeded. The offline evaluation's ground truth (scripts/ci/searchEval.ts) uses it with a longer
 * horizon and several samples.
 */
export function rollout(m: Match, id: number, start: Snapshot, cand: StrategicIntent | null, horizonTicks: number, sample: number, humanAs: SearchConfig['humanAs'] = 'hard'): number {
  const f = m.fork();
  try {
    for (const p of f.humanIds()) f.setBot(p, humanAs);
    if (sample > 0) reseed(f, sample * 0x2c1b3c6d + 1, start.players.map((p) => p.id));
    if (cand) f.setIntent(id, { ...cand, until: start.time + horizonTicks / 30 + 1, why: `rollout: ${MACRO_LABEL[cand.macro]}` });
    let last = start;
    for (let t = 0; t < horizonTicks && last.winner === null; t++) last = f.tick(new Map());
    return value(start, last, id);
  } finally {
    f.dispose();
  }
}

/** A whole search at once (headless measure, the offline evaluation). */
export function searchNow(m: Match, id: number, snap: Snapshot, cfg: Partial<SearchConfig> = {}, commitSec = 6): SearchResult {
  const s = new MacroSearch(m, id, snap, cfg);
  while (!s.step(1 << 20));
  return s.result(commitSec);
}
