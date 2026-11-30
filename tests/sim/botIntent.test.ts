import { afterEach, describe, expect, it } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { decide, intentLine, isStrategicIntent, stillValid, type CommandFacts, type RivalBrief, type StrategicIntent } from '../../src/sim/bots/intent';
import { DEFAULT_BOT_PARAMS, withParams } from '../../src/sim/bots/params';
import { Match } from '../../src/sim/match';
import { decodeReplay } from '../../src/sim/replay/codec';
import { stateHash } from '../../src/sim/replay/hash';
import { Recorder } from '../../src/sim/replay/recorder';
import { ReplayRunner } from '../../src/sim/replay/runner';
import type { Difficulty } from '../../src/sim/types';

const rival = (o: Partial<RivalBrief> = {}): RivalBrief => ({
  id: 2, island: 1, alive: true, eliminated: false, respawnIn: null, sealed: false, trapped: false, reach: true, openDoors: 3,
  busy: false, onMyIsland: false, ...o,
});
const facts = (o: Partial<CommandFacts> = {}): CommandFacts => ({
  now: 100, diff: 'hard', storm: false, suddenDeath: false, hp: 100, shield: 50, cash: 200, gun: true, kit: 3,
  trapped: false, intruder: null, hurtAgo: 30, offensive: true, target: 2, window: null, outranged: false,
  bankAt: 500, banks: true, healAt: 65, rivals: [rival()], ...o,
});

describe('rule commander (intent.ts decide)', () => {
  it('SEAL_NOW on a dead rival with an open bunker when it holds the kit, with the brain-panel line', () => {
    const i = decide(facts({ rivals: [rival({ alive: false, respawnIn: 6.2 })] }), 4);
    expect(i).toMatchObject({ macro: 'sealNow', target: 2, until: 104, src: 'code' });
    expect(intentLine(i)).toBe("SEAL_NOW → @2 (their bunker is open, they're dead 6 s)");
    expect(isStrategicIntent(i)).toBe(true);
  });

  it('no SEAL_NOW without the kit for their open doors, nor on a bunker already sealed or out of reach', () => {
    const dead = rival({ alive: false, respawnIn: 6 });
    expect(decide(facts({ kit: 2, rivals: [dead] }), 4).macro).not.toBe('sealNow');
    expect(decide(facts({ rivals: [{ ...dead, sealed: true }] }), 4).macro).not.toBe('sealNow');
    expect(decide(facts({ rivals: [{ ...dead, reach: false }] }), 4).macro).not.toBe('sealNow');
    expect(decide(facts({ kit: 1, rivals: [{ ...dead, openDoors: 1 }] }), 4).macro).toBe('sealNow');
  });

  it('survival and endgame first: storm → ROTATE, shut in → HOLD, hurt and low → DISENGAGE_HEAL; sealed rival → HUNT', () => {
    expect(decide(facts({ storm: true, rivals: [rival({ alive: false, respawnIn: 5 })] }), 4).macro).toBe('rotate');
    expect(decide(facts({ trapped: true }), 4).macro).toBe('hold');
    expect(decide(facts({ hp: 30, shield: 0, hurtAgo: 1 }), 4).macro).toBe('disengageHeal');
    expect(decide(facts({ hp: 30, shield: 0, hurtAgo: 10 }), 4).macro).toBe('push');
    expect(decide(facts({ rivals: [rival({ sealed: true })] }), 4)).toMatchObject({ macro: 'hunt', target: 2 });
  });

  it('shopping and banking for the push, then PUSH; off offence it builds up (HOLD)', () => {
    expect(decide(facts({ gun: false }), 4).macro).toBe('regear');
    expect(decide(facts({ kit: 0, outranged: true }), 4)).toMatchObject({ macro: 'regear', range: 'long' });
    expect(decide(facts({ cash: 800 }), 4).macro).toBe('bankThenPush');
    expect(decide(facts({ cash: 800, banks: false }), 4).macro).toBe('push');
    expect(decide(facts({ kit: 1 }), 4).macro).toBe('push'); // a partial kit still pushes
    expect(decide(facts(), 4)).toMatchObject({ macro: 'push', target: 2 });
    expect(decide(facts({ offensive: false }), 4).macro).toBe('hold');
  });

  it('an outside intent is checked before it is used: malformed throws, expired or a gone target is stale', () => {
    const i: StrategicIntent = { macro: 'hunt', target: 2, risk: 0.5, until: 50, why: 'x', src: 'llm', conf: 0.8 };
    expect(isStrategicIntent(i)).toBe(true);
    expect(isStrategicIntent({ ...i, macro: 'dance' })).toBe(false);
    expect(isStrategicIntent({ ...i, why: 'x'.repeat(81) })).toBe(false);
    expect(isStrategicIntent({ ...i, risk: 2 })).toBe(false);
    expect(stillValid(i, 49, [{ id: 2, eliminated: false }])).toBe(true);
    expect(stillValid(i, 50, [{ id: 2, eliminated: false }])).toBe(false);
    expect(stillValid(i, 10, [{ id: 2, eliminated: true }])).toBe(false);
  });
});

type BotInside = { intent: StrategicIntent | null; cmdKey: number; cmdAt: number; mem: { lastHurtAt: number }; command(c: unknown): void };
const inside = (b: Bot) => b as unknown as BotInside;
const seat = (d: Difficulty, i: number) => ({ name: `b${i}`, isBot: true, difficulty: d });
const MIXED: Difficulty[] = ['pro', 'hard', 'medium', 'easy', 'pro', 'hard'];

async function run(seed: number, ticks: number, params?: typeof DEFAULT_BOT_PARAMS, each?: (bots: Bot[], tick: number) => void) {
  const bots: Bot[] = [];
  const m = await Match.create({ players: MIXED.map(seat), seed }, { makeBot: (id, d, rng) => { const b = new Bot(id, d, rng, undefined, params); bots.push(b); return b; } });
  const hashes: number[] = [];
  for (let t = 1; t <= ticks; t++) {
    const s = m.tick(new Map());
    if (t % 30 === 0) hashes.push(stateHash(s));
    each?.(bots, t);
  }
  m.dispose();
  return hashes;
}

describe('intent layer in the bot', { timeout: 600_000 }, () => {
  const realCommand = (Bot.prototype as unknown as BotInside).command;
  afterEach(() => { (Bot.prototype as unknown as BotInside).command = realCommand; });

  it('shadow mode (the default) leaves the match bit-identical to a bot without a commander', async () => {
    let plans = 0;
    const shadow = await run(7, 30 * 150, undefined, (bots) => { for (const b of bots) if (b.strategicIntent) plans++; });
    expect(plans).toBeGreaterThan(1000); // the commander did run
    (Bot.prototype as unknown as BotInside).command = function () { /* no commander */ };
    const none = await run(7, 30 * 150);
    expect(shadow).toEqual(none);
  });

  it('intent persistence: a plan changes only when it expires or an event fires (no flip-flop inside the window)', async () => {
    const was = new Map<number, { i: StrategicIntent; key: number; at: number }>();
    let changes = 0, holds = 0;
    await run(11, 30 * 180, undefined, (bots) => {
      for (const b of bots) {
        const I = inside(b), i = I.intent;
        if (!i) continue;
        const prev = was.get(b.id);
        if (prev && prev.i !== i) {
          const sameMind = prev.i.macro === i.macro && prev.i.target === i.target;
          if (!sameMind) {
            changes++;
            const expired = I.cmdAt >= prev.i.until - 1e-9;
            const event = I.cmdKey !== prev.key || I.mem.lastHurtAt > prev.at; // (a hit since the last decision)
            expect(expired || event, `bot ${b.id} switched ${prev.i.macro} → ${i.macro} at ${I.cmdAt} mid-window without an event`).toBe(true);
          }
        } else if (prev) holds++;
        was.set(b.id, { i, key: I.cmdKey, at: I.cmdAt });
      }
    });
    expect(changes).toBeGreaterThan(5);
    expect(holds).toBeGreaterThan(changes * 20);
  });

  it('live mode: the plan drives the goal pick (the match plays differently)', async () => {
    const live = withParams({ 'cognition.live.easy': 1, 'cognition.live.medium': 1, 'cognition.live.hard': 1, 'cognition.live.pro': 1 });
    const a = await run(7, 30 * 90, live), b = await run(7, 30 * 90);
    expect(a).not.toEqual(b);
  });
});

describe('replay op {k:intent}', { timeout: 300_000 }, () => {
  it('an injected intent round-trips: the re-run matches every hash, and the intent drove the bot', async () => {
    const setup = { players: [{ name: 'You', isBot: false }, seat('hard', 1), seat('pro', 2)], seed: 5 };
    const intent: StrategicIntent = { macro: 'hunt', target: 1, risk: 0.9, until: 70, why: 'planner: go get @1', src: 'planner', conf: 0.7 };
    const record = async (inject: boolean) => {
      const m = await Match.create(setup);
      const rec = new Recorder(m, { setup, kind: 'test', localId: 1, recordedAt: 0, id: 'intent' });
      const hashes: number[] = [];
      for (let t = 1; t <= 30 * 60; t++) {
        if (inject && t === 30 * 20) { m.setIntent(3, intent); rec.op({ k: 'intent', id: 3, intent }); }
        hashes.push(stateHash(rec.tick(new Map())));
      }
      const b = m.botBrain(3) as Bot;
      const got = b.strategicIntent;
      const out = await rec.finish();
      m.dispose();
      return { ...out, hashes, got };
    };
    const withOp = await record(true), without = await record(false);
    expect(withOp.got).toMatchObject({ macro: 'hunt', target: 1, src: 'planner' });
    expect(withOp.hashes).not.toEqual(without.hashes);
    const replay = await decodeReplay(withOp.bytes);
    expect(replay.header.format).toBe(4); // 3 added the intent op; 4 the suddenDeath op (/endgame)
    expect(replay.ops.filter((o) => o.op.k === 'intent')).toEqual([{ tick: 30 * 20 - 1, op: { k: 'intent', id: 3, intent } }]);
    const runner = await ReplayRunner.create(replay, { checkpointEvery: 0 });
    for (let i = 0; i < withOp.hashes.length; i++) {
      const s = runner.step()!;
      if (stateHash(s) !== withOp.hashes[i]) throw new Error(`diverged at tick ${s.tick}`);
    }
    expect(runner.divergedAt).toBeNull();
    runner.dispose();
  });

  it('a malformed intent is refused loudly', async () => {
    const m = await Match.create({ players: [seat('hard', 0), seat('pro', 1)], seed: 1 });
    expect(() => m.setIntent(1, { macro: 'nap' } as unknown as StrategicIntent)).toThrow(/malformed/);
    m.dispose();
  });
});
