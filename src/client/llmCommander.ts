import type { Match } from '../sim/match';
import type { Snapshot } from '../sim/types';
import { Bot } from '../sim/bots/bot';
import { MACRO_LABEL, MACROS, type CommandFacts, type Macro, type StrategicIntent } from '../sim/bots/intent';
import type { BrainDigest } from '../sim/bots/introspect';

/**
 * LLM commander (bot-cognition spec §5, phase P6), on the host's sim worker. OFF by default; opt-in per page load with
 * `?llm=shadow` or `?llm=live` (main.ts LLM_MODE → the worker's start message). PRO bots only. Every LLM_COMMANDER.everySec of sim time each PRO bot's own view (its
 * CommandFacts: no ground truth) goes to /api/commander as a compact brief; the reply is a macro + reason.
 * - shadow: the reply is logged and shown in the brain panel ("LLM: PUSH → @3 — reason"), never applied.
 * - live: the reply becomes a StrategicIntent (src 'llm') handed to `apply` at the next tick boundary; the worker
 *   applies it with Match.setIntent and records the replay op {k:'intent'}, so replays re-run it exactly.
 * The bot keeps its current intent until a reply lands. Offline, 204, 429, timeout, bad reply → no answer (the code
 * commander keeps playing); after LLM_COMMANDER.breakAfter failures in a row it stops for the rest of the match.
 */
export type LlmMode = 'off' | 'shadow' | 'live';

export const LLM_COMMANDER = {
  endpoint: '/api/commander',
  /** Sim seconds between asks for the same bot. */
  everySec: 10,
  /**
   * Wall-clock gap between any two asks from this host (spec §5.3: max 1 call / 8 s per host; the proxy allows one per
   * 8 s per IP after a burst of 3). Measured ~650 tokens/call on gpt-oss-20b → ~4.9K tokens/min, under the free 8K TPM.
   */
  gapMs: 8000,
  timeoutMs: 3000,
  /** How long an LLM intent drives (sim s) before the code commander takes back over. */
  holdSec: 12,
  conf: 0.6,
  breakAfter: 3,
};

/** Wire format: must match api/_lib/commander.ts CommanderBrief (validated strictly there). */
export type CommanderBrief = {
  v: 1; id: number; t: number; storm: boolean; sd: boolean;
  hp: number; sh: number; cash: number; gun: boolean; kit: number; trapped: boolean;
  intruder: number | null; target: number | null; banks: boolean; plan: Macro | null;
  rivals: { id: number; alive: boolean; out: boolean; respawn: number | null; sealed: boolean; trapped: boolean;
    reach: boolean; doors: number; busy: boolean; dist: number | null; hp: number | null; kills: number }[];
};
export type CommanderReply = { macro: Macro; target: number | null; why: string; ms?: number };

const r1 = (x: number) => Math.round(x * 10) / 10;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export function briefOf(id: number, f: CommandFacts, plan: Macro | null): CommanderBrief {
  return {
    v: 1, id, t: r1(clamp(f.now, 0, 7200)), storm: f.storm, sd: f.suddenDeath,
    hp: Math.round(clamp(f.hp, 0, 1000)), sh: Math.round(clamp(f.shield, 0, 1000)), cash: Math.round(clamp(f.cash, 0, 1e6)),
    gun: f.gun, kit: clamp(Math.round(f.kit), 0, 99), trapped: f.trapped, intruder: f.intruder, target: f.target, banks: f.banks, plan,
    rivals: f.rivals.slice(0, 7).map((r) => ({
      id: r.id, alive: r.alive, out: r.eliminated, respawn: r.respawnIn === null ? null : r1(clamp(r.respawnIn, 0, 600)),
      sealed: r.sealed, trapped: r.trapped, reach: r.reach, doors: clamp(r.openDoors, 0, 16), busy: r.busy,
      dist: r.dist === undefined ? null : Math.round(clamp(r.dist, 0, 5000)),
      hp: r.seenHp === undefined || r.seenHp === null ? null : Math.round(clamp(r.seenHp, 0, 1000)), kills: clamp(r.kills ?? 0, 0, 999),
    })),
  };
}

const TARGETED: readonly Macro[] = ['push', 'sealNow', 'flank', 'hunt', 'thirdParty'];

/** The reply as an intent for this bot, or why it is dropped (an illegal or stale macro never reaches the sim). */
export function intentOf(rep: CommanderReply, f: CommandFacts, now: number): StrategicIntent | string {
  if (!(MACROS as readonly string[]).includes(rep.macro)) return `unknown macro ${rep.macro}`;
  let target = rep.target;
  if (target !== null && !f.rivals.some((r) => r.id === target && !r.eliminated)) return `target @${target} is not a live rival`;
  if (target === null && TARGETED.includes(rep.macro)) target = f.target;
  if (target === null && TARGETED.includes(rep.macro)) return `${rep.macro} needs a target`;
  if (rep.macro === 'sealNow' && f.kit <= 0) return 'sealNow without a seal kit';
  const why = `LLM: ${rep.why}`.slice(0, 80);
  return { macro: rep.macro, target, risk: 0.5, until: now + LLM_COMMANDER.holdSec, why, src: 'llm', conf: LLM_COMMANDER.conf };
}

type Decision = { at: number; line: string; mode: 'shadow' | 'live'; ms: number; dropped?: string };

export class LlmCommander {
  private lastAsk = new Map<number, number>();
  private inFlight = false;
  private lastWall = -Infinity;
  private fails = 0;
  private broken = false;
  private ready: { id: number; intent: StrategicIntent }[] = [];
  private shown = new Map<number, Decision>();
  private match: Match | null = null;
  /** Answers / drops / failures, for the smoke-test decision log. */
  readonly stats = { asked: 0, answered: 0, noAnswer: 0, dropped: 0, applied: 0, ms: [] as number[] };

  constructor(readonly mode: LlmMode, private opts: { fetch?: typeof fetch; now?: () => number; endpoint?: string; gapMs?: number } = {}) {}

  /** Before a tick: hand ready LIVE intents to `apply` (worker: Match.setIntent + recordOp). */
  beforeTick(apply: (id: number, intent: StrategicIntent) => void): void {
    if (!this.ready.length) return;
    const r = this.ready;
    this.ready = [];
    for (const x of r) { apply(x.id, x.intent); this.stats.applied++; }
  }

  /** After a tick: maybe ask about the next due PRO bot. Never blocks; the reply lands later. */
  afterTick(match: Match, snap: Snapshot): void {
    if (this.mode === 'off' || this.broken) return;
    if (match !== this.match) { this.match = match; this.lastAsk.clear(); this.ready = []; this.shown.clear(); }
    if (snap.winner !== null || this.inFlight) return;
    const wall = (this.opts.now ?? (() => performance.now()))();
    if (wall - this.lastWall < (this.opts.gapMs ?? LLM_COMMANDER.gapMs)) return;
    let pick: { bot: Bot; f: CommandFacts } | null = null, oldest = Infinity;
    for (const p of snap.players) {
      if (!p.isBot || !p.alive || p.eliminated) continue;
      const b = match.botBrain(p.id);
      if (!(b instanceof Bot) || b.difficulty !== 'pro') continue;
      const last = this.lastAsk.get(p.id) ?? -Infinity;
      if (snap.time - last < LLM_COMMANDER.everySec || last >= oldest) continue;
      const f = b.commandFactsNow();
      if (!f) continue;
      pick = { bot: b, f }; oldest = last;
    }
    if (!pick) return;
    const { bot, f } = pick;
    this.lastAsk.set(bot.id, snap.time);
    this.lastWall = wall;
    this.inFlight = true;
    this.stats.asked++;
    void this.ask(match, bot.id, f, briefOf(bot.id, f, bot.strategicIntent?.macro ?? null)).finally(() => { this.inFlight = false; });
  }

  private async ask(match: Match, id: number, f: CommandFacts, brief: CommanderBrief): Promise<void> {
    const t0 = performance.now();
    const fetchFn = this.opts.fetch ?? fetch;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), LLM_COMMANDER.timeoutMs);
    let rep: CommanderReply | null = null, why = '';
    try {
      const res = await fetchFn(this.opts.endpoint ?? LLM_COMMANDER.endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(brief), signal: ctl.signal,
      });
      if (res.status === 200) rep = await res.json() as CommanderReply;
      else why = `HTTP ${res.status}${res.headers.get('x-commander') ? ` (${res.headers.get('x-commander')})` : ''}`;
    } catch (e) {
      why = ctl.signal.aborted ? 'timeout' : `offline: ${(e as Error)?.message ?? e}`;
    } finally {
      clearTimeout(timer);
    }
    const ms = performance.now() - t0;
    if (match !== this.match) return; // a new match started meanwhile
    if (!rep) {
      this.stats.noAnswer++;
      if (++this.fails >= LLM_COMMANDER.breakAfter && !this.broken) {
        this.broken = true;
        console.warn(`[llm] ${this.fails} failures in a row (last: ${why}): LLM commander off for this match; the code commander plays on`);
      } else console.info(`[llm] @${id} no answer: ${why} (${ms.toFixed(0)} ms)`);
      return;
    }
    this.fails = 0;
    this.stats.answered++;
    this.stats.ms.push(ms);
    const mode = this.mode === 'live' ? 'live' : 'shadow';
    const intent = intentOf(rep, f, f.now);
    const tgt = rep.target !== null ? ` → @${rep.target}` : '';
    const line = `${MACRO_LABEL[rep.macro] ?? rep.macro}${tgt} — ${String(rep.why).slice(0, 60)}`;
    if (typeof intent === 'string') {
      this.stats.dropped++;
      this.shown.set(id, { at: f.now, line, mode, ms, dropped: intent });
      console.info(`[llm] @${id} ${line} · dropped: ${intent} (${ms.toFixed(0)} ms)`);
      return;
    }
    this.shown.set(id, { at: f.now, line, mode, ms });
    console.info(`[llm] @${id} ${line} · code plan ${brief.plan ?? 'none'} (${ms.toFixed(0)} ms, ${mode})`);
    if (this.mode === 'live') this.ready.push({ id, intent });
  }

  /** Brain panel line for a watched bot (fresh for 3 asks). */
  digest(id: number, now: number): BrainDigest['llm'] | undefined {
    const d = this.shown.get(id);
    if (!d || now - d.at > 3 * LLM_COMMANDER.everySec) return undefined;
    return { line: d.line, mode: d.mode, ago: Math.max(0, now - d.at), ms: d.ms, ...(d.dropped ? { dropped: d.dropped } : {}) };
  }
}
