import type { Match } from '../sim/match';
import type { Snapshot } from '../sim/types';
import type { BrainDigest } from '../sim/bots/introspect';
import { intentLine } from '../sim/bots/intent';
import { MacroSearch, type SearchResult } from '../sim/bots/search';

/**
 * The macro search (bot-cognition P3) in SHADOW mode on the host's sim worker: only for bots whose brain panel is open,
 * one search at a time, sliced over ticks under a wall-clock budget per tick (display only: nothing here reaches the sim,
 * so wall-clock is allowed; headless/CI runs count fork ticks instead). The pick is logged and shown next to the rule
 * commander's plan. Measured costs: docs/superpowers/specs/2026-11-27-bot-cognition.md §3.5.
 */
export const SHADOW_SEARCH = {
  /** Wall-clock ms of search per live tick (the tick itself is ~0.4 ms in a duel, ~2 ms with 8 players, of 33 ms). */
  budgetMs: 4,
  /** Rollout length (ticks): 4 s. */
  horizonTicks: 120,
  /** How long a pick is shown and considered fresh. */
  commitSec: 6,
};

export class ShadowSearch {
  private cur: { s: MacroSearch; ms: number } | null = null;
  private turn = 0;
  private done = new Map<number, { r: SearchResult; at: number; ms: number }>();
  private match: Match | null = null;

  /** After each live tick: advance the current search, or start one for the next watched bot. */
  step(match: Match, snap: Snapshot, watch: readonly number[]): void {
    if (match !== this.match) { this.reset(); this.match = match; }
    if (!watch.length || snap.winner !== null) { this.cur?.s.abort(); this.cur = null; return; }
    const t0 = performance.now();
    if (this.cur && !watch.includes(this.cur.s.id)) { this.cur.s.abort(); this.cur = null; }
    if (!this.cur) {
      const id = this.nextBot(match, snap, watch);
      if (id === null) return;
      this.cur = { s: new MacroSearch(match, id, snap, { horizonTicks: SHADOW_SEARCH.horizonTicks }), ms: 0 };
    }
    const c = this.cur;
    let fin = false;
    while (!fin && performance.now() - t0 < SHADOW_SEARCH.budgetMs) fin = c.s.step(1);
    c.ms += performance.now() - t0;
    if (!fin) return;
    const r = c.s.result(SHADOW_SEARCH.commitSec);
    this.done.set(c.s.id, { r, at: snap.time, ms: c.ms });
    console.info(`[search] @${c.s.id} ${intentLine(r.intent)} · rule ${r.rule ?? 'none'} · ${r.scores.map((x) => `${x.macro} ${x.mean.toFixed(2)}`).join(', ')} · ${r.forkTicks} fork ticks, ${c.ms.toFixed(0)} ms`);
    this.cur = null;
  }

  private nextBot(match: Match, snap: Snapshot, watch: readonly number[]): number | null {
    for (let k = 0; k < watch.length; k++) {
      const id = watch[(this.turn + k) % watch.length];
      const p = snap.players.find((x) => x.id === id);
      if (p?.isBot && p.alive && !p.eliminated && match.botBrain(id)) { this.turn = (this.turn + k + 1) % watch.length; return id; }
    }
    return null;
  }

  digest(id: number, now: number): BrainDigest['search'] | undefined {
    const d = this.done.get(id);
    if (!d || now - d.at > 3 * SHADOW_SEARCH.commitSec) return undefined;
    return { line: intentLine(d.r.intent).slice(0, 120), rule: d.r.rule, agree: d.r.rule === d.r.intent.macro, ago: now - d.at, ms: d.ms };
  }

  reset(): void {
    this.cur?.s.abort();
    this.cur = null;
    this.done.clear();
    this.match = null;
  }
}
