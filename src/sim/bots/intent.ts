import type { Difficulty } from '../types';

/**
 * Strategic intent (bot-cognition spec §1.2, phase P2): the macro plan a bot commits to for a few seconds, and the rule
 * commander that picks it. The goal/step brain (bot.ts pick) executes it as an additive goal bias while it is LIVE
 * (cognition.live per tier, live by default since P2b); in SHADOW mode (live 0) the commander only decides and shows its plan in the brain
 * panel, so play is bit-identical to the brain without it. An intent from outside the sim (later the LLM commander or
 * the planner) arrives as the recorded replay op {k:'intent'} and always drives until it expires or goes stale.
 *
 * Everything here is plain data and pure functions (no rng, no Math trig): deepClone, checkpoints and replays carry it.
 */
export const MACROS = ['push', 'sealNow', 'bankThenPush', 'disengageHeal', 'flank', 'rotate', 'regear', 'hold', 'hunt', 'thirdParty'] as const;
export type Macro = typeof MACROS[number];
export type IntentSrc = 'code' | 'mcts' | 'policy' | 'llm' | 'planner';
export const INTENT_SRCS: readonly IntentSrc[] = ['code', 'mcts', 'policy', 'llm', 'planner'];

export type StrategicIntent = {
  macro: Macro; target: number | null; island?: number;
  range?: 'close' | 'mid' | 'long';
  /** 0..1, how much risk the plan takes (P3+ scales the disengage line with it). */
  risk: number;
  /** Sim time it expires. */
  until: number;
  /** ≤ 80 chars, for the brain panel (player ids as @id). */
  why: string;
  src: IntentSrc; conf: number;
};

/** Goal names (bot.ts Goal; repeated here so this module has no import cycle with bot.ts). */
export type IntentGoal =
  | 'collect' | 'shop' | 'bank' | 'bridge' | 'attack' | 'seal' | 'defend' | 'guard' | 'cut' | 'loot' | 'raid'
  | 'fight' | 'disengage' | 'storm' | 'heal' | 'cover' | 'fortify' | 'contest' | 'trap' | 'assist' | 'regroup';

/**
 * cognition.* knobs (params.ts, in PARAM_RANGES):
 * - live: ≥ 0.5 = the commander's intent biases the goal pick and the rival choice; < 0.5 = shadow (plan shown only).
 * - commitSec: how long a code intent holds before the commander looks again (events re-decide earlier).
 * - bias.<macro>.<goal>: added to that goal's score while the intent is live.
 */
export type CognitionParams = {
  live: Record<Difficulty, number>;
  commitSec: Record<Difficulty, number>;
  bias: Record<Macro, Partial<Record<IntentGoal, number>>>;
  /** ≥ 0.5 = the learned macro policy (policy.ts, P4) picks the plan and it drives; < 0.5 = shadow (picked, shown only). */
  policy: Record<Difficulty, number>;
  /** How long a policy plan holds before the policy looks again (s). */
  policySec: Record<Difficulty, number>;
};

/** Goal bias of an intent (0 for goals the macro doesn't name). */
export function goalBias(i: StrategicIntent, g: IntentGoal, P: { cognition: CognitionParams }): number {
  return P.cognition.bias[i.macro][g] ?? 0;
}

export const MACRO_LABEL: Record<Macro, string> = {
  push: 'PUSH', sealNow: 'SEAL_NOW', bankThenPush: 'BANK_THEN_PUSH', disengageHeal: 'DISENGAGE_HEAL', flank: 'FLANK',
  rotate: 'ROTATE', regear: 'REGEAR', hold: 'HOLD', hunt: 'HUNT', thirdParty: 'THIRD_PARTY',
};

/** Brain panel line: "SEAL_NOW → @3 (their bunker is open, they're dead 6 s)". */
export function intentLine(i: StrategicIntent): string {
  const to = i.target !== null ? ` → @${i.target}` : i.island !== undefined ? ` → island ${i.island}` : '';
  return `${MACRO_LABEL[i.macro]}${to} (${i.why})`;
}

/** Is `v` a well-formed StrategicIntent? (It may come from outside the sim: worker message, replay file, later an LLM.) */
export function isStrategicIntent(v: unknown): v is StrategicIntent {
  const i = v as StrategicIntent | null;
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  return !!i && typeof i === 'object' && (MACROS as readonly string[]).includes(i.macro)
    && (i.target === null || Number.isInteger(i.target)) && (i.island === undefined || Number.isInteger(i.island))
    && (i.range === undefined || i.range === 'close' || i.range === 'mid' || i.range === 'long')
    && num(i.risk) && i.risk >= 0 && i.risk <= 1 && num(i.until) && num(i.conf) && i.conf >= 0 && i.conf <= 1
    && typeof i.why === 'string' && i.why.length <= 80 && INTENT_SRCS.includes(i.src);
}

/** A rival as the commander weighs it (built by bot.ts from its view and memory: nothing hidden). */
export type RivalBrief = {
  id: number; island: number; alive: boolean; eliminated: boolean;
  /** Seconds until they respawn (kill feed / scoreboard), null when alive or out. */
  respawnIn: number | null;
  sealed: boolean; trapped: boolean;
  /** A finished route there from where I am. */
  reach: boolean;
  /** Doorways of their bunker still open. */
  openDoors: number;
  /** Seen fighting someone else lately. */
  busy: boolean;
  onMyIsland: boolean;
  /** Extra facts the learned policy reads (policy.ts features; decide ignores them). */
  kills?: number; dist?: number; scaffolds?: number; seenHp?: number | null; away?: boolean;
};

/** What the rule commander decides from (plain data; bot.ts commandFacts builds it). */
export type CommandFacts = {
  now: number; diff: Difficulty;
  storm: boolean; suddenDeath: boolean;
  hp: number; shield: number; cash: number;
  gun: boolean; kit: number;
  /** My bunker sealed with me inside / breakout clock running, or my doorway plugged with me shut in. */
  trapped: boolean;
  /** An enemy seen on my island lately (id), else null. */
  intruder: number | null;
  /** Seconds since I was last hurt. */
  hurtAgo: number;
  /** Offence is on (gun, cash or the clock: bot.ts offensive). */
  offensive: boolean;
  /** The rival the brain is after (chooseTarget), and its respawn window if it's camping one. */
  target: number | null;
  window: { id: number; left: number } | null;
  /** A rifle user out-ranges me (beliefs): REGEAR wants a long gun. */
  outranged: boolean;
  /** Carried cash above which a bank trip comes first (discipline.bankTripAt), and whether this tier banks before a push at all (discipline.bankRisk). */
  bankAt: number; banks: boolean;
  /** Rich enough for the next vault level (bot.ts wantsVaultUpgrade): the brain's bank goal buys it. */
  vaultDue?: boolean;
  /** HP (+ shield) under which, hurt lately, it's time to break off and heal (heal.safeHp). */
  healAt: number;
  rivals: RivalBrief[];
  /** My own scoreboard line, for the learned policy (decide ignores it). */
  me?: { kills: number; deaths: number };
};

const HURT_FRESH_SEC = 3;

/**
 * The rule commander: one macro from the facts, in priority order. Mirrors what the goal brain already does (the
 * survival overrides, the respawn-window seal race, seal → kill → out, shopping for the push, the push itself), so
 * that in live mode it reinforces today's play instead of fighting it.
 */
export function decide(f: CommandFacts, commitSec: number): StrategicIntent {
  const mk = (macro: Macro, target: number | null, why: string, risk: number, extra: Partial<StrategicIntent> = {}): StrategicIntent =>
    ({ macro, target, risk, until: f.now + commitSec, why: why.slice(0, 80), src: 'code', conf: 1, ...extra });
  if (f.storm) return mk('rotate', null, 'the storm is closing: into the ring', 0.2);
  if (f.trapped) return mk('hold', null, 'shut in my bunker: break out first', 0.1);
  const hurt = f.hurtAgo < HURT_FRESH_SEC;
  if (hurt && f.hp + f.shield < f.healAt) return mk('disengageHeal', null, `${Math.round(f.hp + f.shield)} hp and taking hits: break off, heal`, 0.1);
  if (f.intruder !== null && !f.suddenDeath) return mk('hold', f.intruder, '@' + f.intruder + ' is on my island', 0.4);
  const live = f.rivals.filter((r) => !r.eliminated);
  // A dead rival with an open bunker I can get to, and the kit to plug it: seal it before they're back.
  if (!f.suddenDeath && f.kit > 0) {
    let best: RivalBrief | null = null;
    for (const r of live) {
      if (r.alive || r.respawnIn === null || r.sealed || !r.reach || r.openDoors === 0 || f.kit < r.openDoors) continue;
      const cur = f.window?.id === r.id;
      if (!best || cur || (f.window?.id !== best.id && r.respawnIn > best.respawnIn!)) best = r;
    }
    if (best) return mk('sealNow', best.id, `their bunker is open, they're dead ${Math.max(0, Math.round(best.respawnIn!))} s`, 0.7);
  }
  // Sealed out (or trapped in): finish them, seal → kill → out.
  const sealedOut = live.find((r) => (r.sealed || r.trapped) && (r.id === f.target || r.reach)) ?? null;
  if (sealedOut && f.gun) return mk('hunt', sealedOut.id, sealedOut.trapped ? 'trapped in their bunker: finish them' : 'their bunker is sealed: kill → out', 0.8);
  if (!f.gun) return mk('regear', null, 'no gun: shop first', 0.1, { range: f.outranged ? 'long' : 'mid' });
  if (!f.offensive) return mk('hold', null, `building up ($${Math.round(f.cash)})`, 0.2);
  const tgt = f.target === null ? null : live.find((r) => r.id === f.target) ?? null;
  // (A partial kit still goes: the brain plugs what it can and shops for the rest, drive.kitlessAttack.)
  // Bank (or buy the vault level) before shopping for the kit: shops pay from the vault, and a REGEAR's shop bias
  // otherwise pulled a rich bot away from its vault (botVault / botVaultHigh with the commander live).
  if (f.banks && f.cash >= f.bankAt) return mk('bankThenPush', f.target, `$${Math.round(f.cash)} carried: bank it, then push`, 0.3);
  if (f.kit === 0 && f.vaultDue) return mk('bankThenPush', f.target, 'rich enough for the next vault level: buy it, then shop', 0.3);
  if (f.kit === 0) return mk('regear', f.target, 'no seal kit: shop for one', 0.3, { range: f.outranged ? 'long' : 'mid' });
  const brawl = live.find((r) => r.alive && r.busy && r.reach && r.id !== f.target);
  if (brawl && (!tgt || !tgt.reach)) return mk('thirdParty', brawl.id, 'they are busy in another fight: join in', 0.6);
  if (tgt) return mk('push', tgt.id, tgt.reach ? 'kit in hand: go seal them' : 'kit in hand: bridge over and seal them', 0.5);
  return mk('hold', null, 'no rival to go after', 0.2);
}

/** What makes the commander look again before its intent expires (spec §1.1: events). */
export type CommandEvents = {
  deaths: number; alive: boolean; kills: number;
  /** Per-rival "alive/eliminated" and per-island "sealed" as strings (cheap compare). */
  others: string; sealed: string;
  cashBand: number; storm: boolean; suddenDeath: boolean;
};

/** The events as one 32-bit FNV-1a hash (a number: it rides in every bot's checkpoint, net/matchCheckpoint.ts budget). */
export function eventsKey(e: CommandEvents): number {
  const s = `${e.deaths}|${e.alive ? 1 : 0}|${e.kills}|${e.others}|${e.sealed}|${e.cashBand}|${e.storm ? 1 : 0}|${e.suddenDeath ? 1 : 0}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/**
 * An outside intent is still worth following: not expired, and its target (if any) still in the match. Late answers
 * are applied as they arrive and dropped here once stale (spec §1.3).
 */
export function stillValid(i: StrategicIntent, now: number, rivals: readonly { id: number; eliminated: boolean }[]): boolean {
  if (now >= i.until) return false;
  if (i.target === null) return true;
  const r = rivals.find((x) => x.id === i.target);
  return !!r && !r.eliminated;
}
