import { describe, expect, it } from 'vitest';
import { Match } from '../../src/sim/match';
import { decodeReplay } from '../../src/sim/replay/codec';
import type { ReplayOp } from '../../src/sim/replay/format';
import { stateHash } from '../../src/sim/replay/hash';
import { Recorder } from '../../src/sim/replay/recorder';
import { ReplayRunner } from '../../src/sim/replay/runner';
import { loadMatch, saveMatch } from '../../src/net/matchCheckpoint';
import { NO_INPUT, type PlayerInput, type Snapshot } from '../../src/sim/types';

// /playas (Match.takeOver → op setHuman) and /endgame (Match.startSuddenDeath → op suddenDeath): sim side.

const bot = (i: number) => ({ name: `Bot ${i}`, isBot: true, difficulty: 'hard' as const });
const setup = { players: [{ name: 'You', isBot: false }, bot(1), bot(2), bot(3)], seed: 41 };

/** Scripted play for whoever we drive: walk, turn, shoot now and then. */
function drive(t: number, me: Snapshot['players'][number]): PlayerInput {
  return { ...NO_INPUT, yaw: me.yaw + Math.sin(t / 29) * 0.05, pitch: 0, moveZ: t % 120 < 80 ? 1 : 0, moveX: t % 70 < 20 ? 0.5 : 0, sprint: t % 200 < 90, fire: t % 40 === 0, jump: t % 90 === 0 };
}

const playerOf = (s: Snapshot, id: number) => s.players.find((p) => p.id === id)!;

describe('/endgame: Match.startSuddenDeath', () => {
  it('starts sudden death now: storm from the current time, event in the next tick, bots see the real start', async () => {
    const m = await Match.create(setup);
    let s = m.tick(new Map());
    for (let t = 0; t < 300; t++) s = m.tick(new Map());
    expect(s.suddenDeath).toBe(false);
    const at = s.time;
    expect(m.startSuddenDeath()).toBe(true);
    s = m.tick(new Map());
    expect(s.suddenDeath).toBe(true);
    expect(s.events.some((e) => e.type === 'suddenDeath')).toBe(true);
    expect(s.storm).not.toBeNull();
    // Doorway barriers drop on the same tick, as at the scheduled time.
    expect(s.barrierAt).toBeCloseTo(s.time, 6);
    // Bots plan from when it really began (storm.startAt), not settings.suddenDeathSec (900 s).
    const view = (m as unknown as { botView(p: unknown): { suddenDeathAt?: number } }).botView(
      (m as unknown as { s: { players: Map<number, unknown> } }).s.players.get(2));
    expect(view.suddenDeathAt).toBeCloseTo(at, 9);
    // Only once.
    expect(m.startSuddenDeath()).toBe(false);
    for (let t = 0; t < 30; t++) s = m.tick(new Map());
    expect(s.events.some((e) => e.type === 'suddenDeath')).toBe(false);
    m.dispose();
  });

  it('does nothing on the practice range', async () => {
    const m = await Match.create({ players: [{ name: 'You', isBot: false }], practice: true });
    m.tick(new Map());
    expect(m.startSuddenDeath()).toBe(false);
    expect(m.tick(new Map()).suddenDeath).toBe(false);
    m.dispose();
  });
});

describe('/playas: Match.takeOver', () => {
  it('keeps the bot seat\'s player exactly as it was (hp, inventory, position, hotbar), and its bot stops', async () => {
    const m = await Match.create(setup);
    let s = m.tick(new Map());
    // /spectate first: our own player goes to a bot.
    m.setBot(1, 'medium');
    for (let t = 0; t < 400; t++) s = m.tick(new Map());
    const before = structuredClone(playerOf(s, 3));
    expect(before.isBot).toBe(true);
    expect(m.botBrain(3)).not.toBeNull();
    expect(m.takeOver(3)).toBe(before.island);
    expect(m.botBrain(3)).toBeNull();
    // Nothing else changed on the takeover itself: the next tick with us standing still keeps the inventory.
    s = m.tick(new Map([[3, { ...NO_INPUT, yaw: before.yaw, pitch: before.pitch }]]));
    const after = playerOf(s, 3);
    expect(after.isBot).toBe(false);
    expect(after.name).toBe(before.name);
    expect(after.hp).toBe(before.hp);
    expect(after.inv).toEqual(before.inv);
    expect(after.hotbar).toEqual(before.hotbar);
    expect(after.island).toBe(before.island);
    expect(Math.hypot(after.pos.x - before.pos.x, after.pos.z - before.pos.z)).toBeLessThan(0.5); // one tick of coasting at most
    // With no input the seat stands still (no bot behind it any more).
    const p0 = after.pos;
    for (let t = 0; t < 60; t++) s = m.tick(new Map([[3, { ...NO_INPUT, yaw: before.yaw, pitch: before.pitch }]]));
    const p1 = playerOf(s, 3);
    if (p1.alive) expect(Math.hypot(p1.pos.x - p0.x, p1.pos.z - p0.z)).toBeLessThan(0.5);
    // The old player stays a bot.
    expect(playerOf(s, 1).isBot).toBe(true);
    m.dispose();
  });

  it('refuses a human seat, a dead bot and an eliminated one', async () => {
    const m = await Match.create(setup);
    m.tick(new Map());
    expect(m.takeOver(1)).toBeNull(); // a person
    m.debugKill(2);
    m.tick(new Map());
    expect(m.takeOver(2)).toBeNull(); // dead (respawning)
    m.debugEliminate(4);
    m.tick(new Map());
    expect(m.takeOver(4)).toBeNull();
    expect(m.botBrain(2)).not.toBeNull();
    m.dispose();
  });
});

/** Record a match the way the worker does: /spectate (setBot), /playas (takeOver → setHuman op), /endgame (suddenDeath op). */
async function recordWithCommands(ticks: number) {
  const m = await Match.create(setup);
  const rec = new Recorder(m, { setup, kind: 'solo', localId: 1, recordedAt: 0, id: 'cmds' });
  let local = 1;
  let snap = rec.tick(new Map());
  const op = (o: ReplayOp) => rec.op(o);
  const live: number[] = [stateHash(snap)];
  let checkpoint: { raw: Uint8Array; tick: number } | null = null;
  for (let t = 2; t <= ticks; t++) {
    if (t === 120) { m.setBot(1, 'medium'); op({ k: 'setBot', id: 1, difficulty: 'medium' }); local = 0; }
    if (t === 240) {
      // The bot we spectate; pick the first living one other than our old player.
      const target = snap.players.find((p) => p.id !== 1 && p.alive && p.isBot)!;
      expect(m.takeOver(target.id)).not.toBeNull();
      op({ k: 'setHuman', id: target.id });
      local = target.id;
    }
    if (t === 360) { expect(m.startSuddenDeath()).toBe(true); op({ k: 'suddenDeath' }); }
    if (t === 600) checkpoint = { raw: saveMatch(m), tick: snap.tick };
    const me = local ? snap.players.find((p) => p.id === local) : undefined;
    const inputs = new Map<number, PlayerInput>();
    if (t < 120) inputs.set(1, drive(t, playerOf(snap, 1)));
    else if (me) inputs.set(local, drive(t, me));
    snap = rec.tick(inputs);
    live.push(stateHash(snap));
  }
  const out = await rec.finish();
  m.dispose();
  return { bytes: out.bytes, live, final: snap, local, checkpoint: checkpoint! };
}

describe('replays and host migration stay bit-exact with /spectate → /playas → /endgame', { timeout: 240_000 }, () => {
  it('a recording using the commands re-sims identically, every tick', async () => {
    const { bytes, live, final, local } = await recordWithCommands(1200);
    expect(final.suddenDeath).toBe(true);
    expect(playerOf(final, local).isBot).toBe(false);
    const replay = await decodeReplay(bytes);
    expect(replay.header.format).toBe(4);
    expect(replay.ops.map((o) => o.op.k)).toEqual(['setBot', 'setHuman', 'suddenDeath']);
    expect(replay.events.some((e) => e[1] === 'suddenDeath')).toBe(true);
    const runner = await ReplayRunner.create(replay, { checkpointEvery: 300 });
    for (let i = 0; i < live.length; i++) {
      const s = runner.step()!;
      if (stateHash(s) !== live[i]) throw new Error(`diverged at tick ${s.tick}`);
    }
    expect(runner.divergedAt).toBeNull();
    expect(runner.last).toEqual(final);
    // Seeking back across the ops (forks taken on the way) lands on the same states.
    for (const t of [100, 250, 365, 1100]) expect(stateHash(runner.seek(t)!), `seek ${t}`).toBe(live[t - 1]);
    runner.dispose();
  });

  it('a checkpoint taken after them (host migration) carries the takeover and the early storm', async () => {
    const { checkpoint } = await recordWithCommands(600);
    const a = await loadMatch(checkpoint.raw);
    const b = await loadMatch(checkpoint.raw);
    let sa: Snapshot | null = null, sb: Snapshot | null = null;
    for (let t = 0; t < 300; t++) { sa = a.tick(new Map()); sb = b.tick(new Map()); }
    expect(stateHash(sa!)).toBe(stateHash(sb!));
    expect(sa!.suddenDeath).toBe(true);
    expect(sa!.players.filter((p) => !p.isBot).map((p) => p.id)).toHaveLength(1);
    a.dispose(); b.dispose();
  });
});
