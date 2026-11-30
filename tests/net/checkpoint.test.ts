import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Match } from '../../src/sim/match';
import { stateHash } from '../../src/sim/replay/hash';
import { gunzip, gzip, newCheckpointKey, openCheckpoint, sealCheckpoint, type SessionMeta } from '../../src/net/checkpoint';
import { loadMatch, saveMatch } from '../../src/net/matchCheckpoint';
import { decodeReplay } from '../../src/sim/replay/codec';
import { Recorder } from '../../src/sim/replay/recorder';
import { ReplayRunner } from '../../src/sim/replay/runner';
import type { PlayerInput } from '../../src/sim/types';
import { NO_INPUT } from '../../src/sim/types';

const bots = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `b${i}`, isBot: true, difficulty: 'pro' as const }));

/** A human who runs in a circle and keeps shooting: exercises movement, combat and lag compensation. */
const humanInput = (t: number): PlayerInput => ({ ...NO_INPUT, moveZ: 1, yaw: t * 0.05, fire: t % 20 < 3, viewT: undefined });

describe('match checkpoint', () => {
  it('a restored match equals the original and ticks identically (bots, rng, physics, pieces)', async () => {
    const m = await Match.create({ players: [{ name: 'me', isBot: false }, ...bots(5)], seed: 7 });
    for (let i = 0; i < 1500; i++) m.tick(new Map([[1, humanInput(i)]])); // 50 s: bots have bought, built, fought
    const raw = saveMatch(m);
    const packed = await gzip(raw);
    console.info(`[checkpoint] 6 players after 50 s: ${raw.byteLength} B raw, ${packed.byteLength} B gzip`);
    const r = await loadMatch(await gunzip(packed));
    for (let i = 0; i < 900; i++) {
      const inputs = new Map([[1, humanInput(1500 + i)]]);
      const a = m.tick(inputs), b = r.tick(inputs);
      if (i === 0 || i % 30 === 0 || i === 899) expect(stateHash(b), `tick ${a.tick}`).toBe(stateHash(a));
    }
    expect(m.tick(new Map()).pieces.length).toBeGreaterThan(0);
    m.dispose(); r.dispose();
  }, 120_000);

  it('a match with a spectated bot (brain probe on) checkpoints and ticks identically', async () => {
    const m = await Match.create({ players: bots(3), seed: 9 });
    const b = m.botBrain(2) as unknown as { debugBrain(): { id: number } };
    for (let i = 0; i < 300; i++) { m.tick(new Map()); if (i % 8 === 0) b.debugBrain(); }
    const r = await loadMatch(saveMatch(m));
    for (let i = 0; i < 300; i++) {
      const x = m.tick(new Map()), y = r.tick(new Map());
      if (i % 30 === 0) expect(stateHash(y), `tick ${x.tick}`).toBe(stateHash(x));
    }
    expect((r.botBrain(2) as unknown as { debugBrain(): { id: number } }).debugBrain().id).toBe(2);
    m.dispose(); r.dispose();
  }, 60_000);

  it('a restored match is independent of the original', async () => {
    const m = await Match.create({ players: bots(2), seed: 3 });
    for (let i = 0; i < 300; i++) m.tick(new Map());
    const r = await loadMatch(saveMatch(m));
    const ref = await Match.create({ players: bots(2), seed: 3 });
    for (let i = 0; i < 300; i++) ref.tick(new Map());
    for (let i = 0; i < 600; i++) r.tick(new Map());
    for (let i = 0; i < 60; i++) expect(stateHash(m.tick(new Map()))).toBe(stateHash(ref.tick(new Map())));
    m.dispose(); r.dispose(); ref.dispose();
  }, 60_000);

  it('a restored seat can be handed to a bot and back (setBot / setHuman after restore)', async () => {
    const m = await Match.create({ players: [{ name: 'me', isBot: false }, { name: 'you', isBot: false }, ...bots(1)], seed: 5 });
    for (let i = 0; i < 200; i++) m.tick(new Map());
    const r = await loadMatch(saveMatch(m));
    r.setBot(1, 'medium');
    for (let i = 0; i < 120; i++) r.tick(new Map());
    expect(r.humanIds()).toEqual([2]);
    r.setHuman(1);
    expect(r.humanIds()).toEqual([1, 2]);
    m.dispose(); r.dispose();
  }, 60_000);

  it('stays within the bandwidth budget: 8 players, 3 minutes in, under 120 KB gzipped', async () => {
    const m = await Match.create({ players: bots(8), seed: 21 });
    for (let i = 0; i < 30 * 180; i++) m.tick(new Map());
    const t0 = performance.now();
    const raw = saveMatch(m);
    const t1 = performance.now();
    const packed = await gzip(raw);
    const t2 = performance.now();
    const jsonLen = new DataView(raw.buffer).getUint32(4, true), worldLen = new DataView(raw.buffer).getUint32(8, true);
    console.info(`[checkpoint] 8 players after 180 s: ${raw.byteLength} B raw (json ${jsonLen}, rapier ${worldLen}), ${packed.byteLength} B gzip; save ${(t1 - t0).toFixed(1)} ms, gzip ${(t2 - t1).toFixed(1)} ms`);
    expect(packed.byteLength).toBeLessThan(120_000);
    m.dispose();
  }, 180_000);

  it('the map is rebuilt from its seed: fields the match changed are carried, objects shared with the match stay shared', async () => {
    const m = await Match.create({ players: [{ name: 'me', isBot: false }, ...bots(3)], seed: 11 });
    for (let i = 0; i < 300; i++) m.tick(new Map([[1, humanInput(i)]]));
    const raw = saveMatch(m);
    const json = new TextDecoder().decode(raw.subarray(12, 12 + new DataView(raw.buffer).getUint32(4, true)));
    expect(json).toContain('["D",'); // the def went as its seed, not in full
    const r = await loadMatch(raw) as unknown as { def: Record<string, unknown>; hazards: { list: { def: unknown }[] } };
    const o = m as unknown as typeof r;
    expect(JSON.stringify(r.def)).toBe(JSON.stringify(o.def)); // settings + colors (set by the match) included
    expect(o.hazards.list.length).toBeGreaterThan(0);
    o.hazards.list.forEach((h, i) => {
      const at = (o.def.hazards as unknown[]).indexOf(h.def);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(r.hazards.list[i].def).toBe((r.def.hazards as unknown[])[at]);
    });
    // an alive bot's last view is left out (rebuilt on its next think) and the match still ticks identically
    const b = (r as unknown as { bots: Map<number, { view?: unknown }> }).bots;
    expect([...b.values()].some((x) => x.view === undefined)).toBe(true);
    for (let i = 0; i < 90; i++) {
      const inputs = new Map([[1, humanInput(300 + i)]]);
      expect(stateHash((r as unknown as Match).tick(inputs))).toBe(stateHash(m.tick(inputs)));
    }
    m.dispose(); (r as unknown as Match).dispose();
  }, 60_000);

  it('still reads an FFC1 checkpoint (written before ids went on shared values only; replays recorded across a migration)', async () => {
    const bytes = await gunzip(new Uint8Array(readFileSync(new URL('./fixtures/checkpoint-ffc1.bin.gz', import.meta.url))));
    expect(new DataView(bytes.buffer).getUint32(0, true)).toBe(0x31434646);
    const a = await loadMatch(bytes);
    const b = await loadMatch(saveMatch(a)); // re-saved as FFC2
    for (let i = 0; i < 60; i++) expect(stateHash(b.tick(new Map()))).toBe(stateHash(a.tick(new Map())));
    expect(a.tick(new Map()).players.length).toBe(2);
    a.dispose(); b.dispose();
  }, 60_000);

  it('still plays an old replay segment that starts from an FFC1 checkpoint', async () => {
    const ffc1 = await gunzip(new Uint8Array(readFileSync(new URL('./fixtures/checkpoint-ffc1.bin.gz', import.meta.url))));
    const r = await loadMatch(ffc1);
    const setup = { players: [{ name: 'a', isBot: true, difficulty: 'hard' as const }, { name: 'b', isBot: true, difficulty: 'hard' as const }], seed: 3 };
    const rec = Recorder.fromCheckpoint(r, ffc1, { setup, kind: 'host', localId: 0, id: 'old', matchId: 'old0', segment: 1 });
    const live: number[] = [];
    for (let i = 0; i < 90; i++) live.push(stateHash(rec.tick(new Map())));
    const replay = await decodeReplay((await rec.finish()).bytes);
    r.dispose();
    expect(new DataView(replay.checkpoint!.buffer, replay.checkpoint!.byteOffset).getUint32(0, true)).toBe(0x31434646);
    const runner = await ReplayRunner.create(replay, { checkpointEvery: 30 });
    for (const h of live) expect(stateHash(runner.step()!)).toBe(h);
    expect(runner.divergedAt).toBeNull();
  }, 60_000);

  it('rejects garbage', async () => {
    await expect(loadMatch(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]))).rejects.toThrow(/magic/);
  });
});

describe('sealed checkpoint envelope', () => {
  const meta: SessionMeta = { slots: [], seatIds: [1, 2], islands: [0, 1], mapChoice: 'harbor', tokens: [[1, 'tok-123456']], tick: 42 };

  it('round-trips with the right key', async () => {
    const key = await newCheckpointKey();
    const match = new Uint8Array([9, 8, 7, 6, 5]);
    const sealed = await sealCheckpoint({ meta, match }, key);
    const back = await openCheckpoint(sealed, key);
    expect(back.meta).toEqual(meta);
    expect([...back.match]).toEqual([...match]);
  });

  it('cannot be opened (or read) without the key', async () => {
    const sealed = await sealCheckpoint({ meta, match: new Uint8Array(64) }, await newCheckpointKey());
    await expect(openCheckpoint(sealed, await newCheckpointKey())).rejects.toThrow();
    expect(new TextDecoder().decode(sealed)).not.toContain('tok-123456');
    const tampered = new Uint8Array(sealed.slice(0));
    tampered[20] ^= 1;
    const key = await newCheckpointKey();
    await expect(openCheckpoint(tampered.buffer, key)).rejects.toThrow();
  });
});
