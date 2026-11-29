import { describe, expect, it, vi } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import type { CommandFacts } from '../../src/sim/bots/intent';
import { Match } from '../../src/sim/match';
import { decodeReplay } from '../../src/sim/replay/codec';
import { stateHash } from '../../src/sim/replay/hash';
import { Recorder } from '../../src/sim/replay/recorder';
import { ReplayRunner } from '../../src/sim/replay/runner';
import type { Difficulty } from '../../src/sim/types';
import { briefOf, intentOf, LlmCommander, type CommanderBrief, type LlmMode } from '../../src/client/llmCommander';
import { validateBrief } from '../../api/_lib/commander';

// No network: the commander's fetch is a fake /api/commander that answers from the brief it was sent.
const seat = (d: Difficulty, i: number) => ({ name: `b${i}`, isBot: true, difficulty: d });
const SETUP = { players: [{ name: 'You', isBot: false }, seat('pro', 1), seat('hard', 2), seat('pro', 3)], seed: 5 };

/** Fake proxy: HUNT/PUSH the first live rival in the brief (flank every third call, rotate when none). */
function fakeProxy(status = 200) {
  let n = 0;
  return vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
    if (status !== 200) return new Response(null, { status });
    const b = JSON.parse(String(init!.body)) as CommanderBrief;
    // Every brief the client builds must pass the server's strict validation.
    const v = validateBrief(b);
    if (typeof v === 'string') throw new Error(`client brief refused by the proxy: ${v}`);
    const r = b.rivals.find((x) => !x.out);
    n++;
    const rep = r ? { macro: n % 3 === 0 ? 'flank' : 'push', target: r.id, why: `go get ${r.id}` } : { macro: 'rotate', target: null, why: 'no one left' };
    return new Response(JSON.stringify({ ...rep, ms: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

const flush = () => new Promise<void>((r) => setImmediate(r));

async function record(mode: LlmMode | null, fetchFn = fakeProxy(), ticks = 30 * 75) {
  const m = await Match.create(SETUP);
  const rec = new Recorder(m, { setup: SETUP, kind: 'test', localId: 1, recordedAt: 0, id: 'llm' });
  const llm = mode ? new LlmCommander(mode, { fetch: fetchFn as unknown as typeof fetch, gapMs: 0, now: () => 0 }) : null;
  const hashes: number[] = [];
  const llmIntents: string[] = [];
  for (let t = 1; t <= ticks; t++) {
    // Exactly the worker's step(): ready intents go in before the tick and are recorded.
    llm?.beforeTick((id, intent) => { m.setIntent(id, intent); rec.op({ k: 'intent', id, intent }); });
    const snap = rec.tick(new Map());
    hashes.push(stateHash(snap));
    llm?.afterTick(m, snap);
    for (const id of [2, 4]) { const i = (m.botBrain(id) as Bot).strategicIntent; if (i?.src === 'llm') llmIntents.push(`${id}:${i.macro}`); }
    await flush();
  }
  const out = await rec.finish();
  m.dispose();
  return { ...out, hashes, llm, llmIntents, fetchFn };
}

describe('LLM commander client (P6)', { timeout: 300_000 }, () => {
  it('LIVE: replies enter as recorded intent ops and the replay re-sims every tick identically', async () => {
    const live = await record('live');
    expect(live.llm!.stats.applied).toBeGreaterThan(3);
    expect(live.llmIntents.length).toBeGreaterThan(0);
    const replay = await decodeReplay(live.bytes);
    const ops = replay.ops.filter((o) => o.op.k === 'intent');
    expect(ops.length).toBe(live.llm!.stats.applied);
    for (const o of ops) expect(o.op.k === 'intent' && o.op.intent.src).toBe('llm');
    const runner = await ReplayRunner.create(replay, { checkpointEvery: 0 });
    for (let i = 0; i < live.hashes.length; i++) {
      const s = runner.step()!;
      if (stateHash(s) !== live.hashes[i]) throw new Error(`replay diverged at tick ${s.tick}`);
    }
    expect(runner.divergedAt).toBeNull();
    runner.dispose();
  });

  it('SHADOW asks and shows but never changes the match; OFF never asks', async () => {
    const base = await record(null);
    const shadow = await record('shadow');
    expect(shadow.fetchFn).toHaveBeenCalled();
    expect(shadow.llm!.stats.answered).toBeGreaterThan(3);
    expect(shadow.llm!.stats.applied).toBe(0);
    expect(shadow.llmIntents).toEqual([]);
    expect(shadow.hashes).toEqual(base.hashes);
    expect(shadow.llm!.digest(2, 30) ?? shadow.llm!.digest(4, 75)).toBeDefined();
    const off = await record('off', fakeProxy(), 30 * 30);
    expect(off.fetchFn).not.toHaveBeenCalled();
    expect(off.hashes).toEqual(base.hashes.slice(0, 30 * 30));
  });

  it('proxy down (204 / offline): no intents, play identical to no commander, breaker stops asking after 3', async () => {
    const base = await record(null, undefined, 30 * 60);
    for (const f of [fakeProxy(204), vi.fn(async () => { throw new TypeError('Failed to fetch'); })]) {
      const r = await record('live', f as ReturnType<typeof fakeProxy>, 30 * 60);
      expect(r.llm!.stats.applied).toBe(0);
      expect(f).toHaveBeenCalledTimes(3);
      expect(r.hashes).toEqual(base.hashes);
    }
  });

  it('intentOf drops illegal replies and fills a missing target from the code commander', () => {
    const f = { now: 100, kit: 0, target: 3, rivals: [{ id: 3, eliminated: false }, { id: 5, eliminated: true }] } as unknown as CommandFacts;
    expect(intentOf({ macro: 'sealNow', target: 3, why: 'x' }, f, 100)).toBe('sealNow without a seal kit');
    expect(intentOf({ macro: 'hunt', target: 5, why: 'x' }, f, 100)).toMatch(/not a live rival/);
    expect(intentOf({ macro: 'nap' as never, target: null, why: 'x' }, f, 100)).toMatch(/unknown macro/);
    expect(intentOf({ macro: 'push', target: null, why: 'go' }, f, 100)).toMatchObject({ macro: 'push', target: 3, src: 'llm', until: 112, why: 'LLM: go' });
    expect(intentOf({ macro: 'push', target: null, why: 'go' }, { ...f, target: null }, 100)).toBe('push needs a target');
    expect(intentOf({ macro: 'rotate', target: null, why: 'ring' }, f, 100)).toMatchObject({ macro: 'rotate', target: null });
  });

  it('briefOf output always passes the proxy schema', async () => {
    const m = await Match.create(SETUP);
    let checked = 0;
    for (let t = 1; t <= 30 * 40; t++) {
      m.tick(new Map());
      if (t % 30) continue;
      for (const id of [2, 3, 4]) {
        const b = m.botBrain(id) as Bot;
        const f = b.commandFactsNow();
        if (!f) continue;
        const v = validateBrief(JSON.parse(JSON.stringify(briefOf(id, f, b.strategicIntent?.macro ?? null))));
        if (typeof v === 'string') throw new Error(`@${id} t=${t}: ${v}`);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50);
    m.dispose();
  });
});
