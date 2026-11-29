import { describe, expect, test } from 'vitest';
import { InputAccumulator } from '../../src/client/inputAccum';
import { MoveQueue } from '../../src/client/moveQueue';
import { Predictor } from '../../src/client/predict';
import { ThrowCharge, type ThrowKind } from '../../src/client/throwCharge';
import { predictThrow } from '../../src/sim/combat';
import { DT, THROW, TICK_HZ } from '../../src/sim/constants';
import { Match } from '../../src/sim/match';
import type { MoveCmd } from '../../src/sim/movement';
import { NO_INPUT, type PlayerInput, type Vec3 } from '../../src/sim/types';

// The throw preview (dotted arc, world/throwArc.ts) must end where the throw actually goes off. The user's report:
// "the grenade overshoots it". This runs the client's frame loop as main.ts does (input sampled at the top of a
// frame, fixed-step move commands into the Predictor, the arc drawn from the predicted feet with predictThrow against
// the predictor's world, the release arriving between two frames) against the host (InputAccumulator + MoveQueue +
// Match, as worker.ts), and compares the last arc drawn before the release with where the sim's throw went off.

/** The worker's 30 Hz tick timer runs on its own phase. */
const HOST_PHASE_MS = 13;
const humans = { players: [{ name: 'a', isBot: false }, { name: 'b', isBot: false }] };

type Case = { kind: ThrowKind; fps: number; holdMs: number; pitch: number; moveX?: number; moveZ?: number; sprint?: boolean };

async function throwOnce(c: Case) {
  const m = await Match.create(humans);
  const s0 = m.tick(new Map());
  const me0 = s0.players.find((p) => p.id === 1)!;
  const isl = m.def.islands[me0.island];
  // On the island's open ground, throwing toward +X across it (as tests/e2e/grenadeCharge.spec.ts).
  m.debugTeleport(1, { x: isl.center.x - 14, y: isl.groundY + 0.5, z: isl.center.z - 10 });
  m.debugGive(1, { grenades: 1, smokes: 1, flashes: 1 });
  let snap = s0;
  for (let i = 0; i < 20; i++) snap = m.tick(new Map()); // land and settle
  const pr = await Predictor.create(m.def, 1);
  pr.onSnapshot(snap);

  const yaw = -Math.PI / 2;
  const tc = new ThrowCharge();
  const acc = new InputAccumulator();
  const q = new MoveQueue();
  const frameMs = 1000 / c.fps;
  const pressAt = 300; // ms
  const releaseAt = pressAt + c.holdMs + frameMs * 0.7; // between two frames, as a real mouseup
  const buf = new Float32Array((Math.round(THROW.fuseSec * TICK_HZ) + 2) * 3);
  const rendered = { pos: { x: 0, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 } };
  let pressed = false, released = false, queued: Partial<PlayerInput> = {};
  let moveAcc = 0, seq = 0, hostMs = 0, lastMs = 0;
  let unsent: MoveCmd[] = [];
  let lastArc: { end: Vec3; hit: boolean } | null = null;
  let boom: Vec3 | null = null;
  const moving = (c.moveX ?? 0) !== 0 || (c.moveZ ?? 0) !== 0;
  const live = (n: number): MoveCmd => ({ seq: n, moveX: c.moveX ?? 0, moveZ: c.moveZ ?? 0, yaw, jump: false, sprint: !!c.sprint });

  for (let f = 1; f < c.fps * 9 && !boom; f++) {
    // Frames a little uneven and out of step with the host's ticks, as in a browser.
    const now = f * frameMs + (((f * 7919) % 5) - 2) * 0.6;
    const dt = (now - lastMs) / 1000;
    lastMs = now;
    // Mouse events that came in since the last frame.
    if (!pressed && now >= pressAt) { pressed = true; tc.start(c.kind, pressAt); }
    if (pressed && !released && now >= releaseAt) {
      released = true;
      const r = tc.release(releaseAt)!;
      queued = r.kind === 'grenade' ? { throwGrenade: true, throwPower: r.power } : { throwUtil: r.kind, throwPower: r.power };
    }
    // Top of the frame: the sample (with the queued one-shot), then fixed-step move commands.
    const walk = moving && pressed && now < releaseAt + 400;
    const sample: PlayerInput = { ...NO_INPUT, yaw, pitch: c.pitch, ...queued, ...(walk ? { moveX: c.moveX ?? 0, moveZ: c.moveZ ?? 0, sprint: !!c.sprint } : {}) };
    queued = {};
    moveAcc += dt;
    while (moveAcc >= DT) {
      moveAcc -= DT;
      const cmd = walk ? live(++seq) : { ...live(++seq), moveX: 0, moveZ: 0, sprint: false };
      pr.step(cmd);
      unsent.push(cmd);
    }
    const liveCmd = walk ? live(seq + 1) : { ...live(seq + 1), moveX: 0, moveZ: 0 };
    pr.renderState(liveCmd, moveAcc / DT, dt, rendered);
    // The preview, as main.ts: drawn from the rendered (predicted) feet with the charge this frame shows.
    if (tc.charging) {
      const power = tc.show(now);
      const r = predictThrow(pr.world, { id: 1, pos: rendered.pos, yaw, pitch: c.pitch }, c.kind, power, buf);
      lastArc = { end: { ...r.end }, hit: r.hit };
    }
    // Local host (backend.inputHz null): every frame's sample + new commands go straight in.
    acc.push(sample);
    q.push(unsent);
    unsent = [];
    // Host ticks at 30 Hz.
    while (hostMs + DT * 1000 + HOST_PHASE_MS <= now) {
      hostMs += DT * 1000;
      const input = acc.take();
      snap = m.tick(new Map([[1, input]]), new Map([[1, q.take(input)]]));
      pr.onSnapshot(snap);
      for (const e of snap.events) {
        // This throw going off (not, say, a barrel it sets off nearby).
        const d = e.data as { by?: number; kind?: string; pos: Vec3 };
        const ours = e.type === 'explosion' ? d.kind === 'grenade' && c.kind === 'grenade' : e.type === c.kind;
        if (ours && d.by === 1 && !boom) boom = d.pos;
      }
    }
  }
  if (!lastArc) throw new Error(`no arc drawn for ${JSON.stringify(c)}`);
  if (!boom) throw new Error(`no boom for ${JSON.stringify(c)}`);
  return { arc: lastArc, boom, err: Math.hypot(boom.x - lastArc.end.x, boom.y - lastArc.end.y, boom.z - lastArc.end.z) };
}

const CASES: Case[] = [
  { kind: 'grenade', fps: 60, holdMs: 300, pitch: 0.25 },
  { kind: 'grenade', fps: 60, holdMs: 550, pitch: 0.1 },
  { kind: 'grenade', fps: 60, holdMs: 800, pitch: 0.4 },
  { kind: 'grenade', fps: 30, holdMs: 450, pitch: 0.25 },
  { kind: 'grenade', fps: 144, holdMs: 650, pitch: 0 },
  { kind: 'grenade', fps: 60, holdMs: 1400, pitch: 0.25 }, // full charge
  { kind: 'smoke', fps: 60, holdMs: 500, pitch: 0.3 },
  { kind: 'flash', fps: 45, holdMs: 700, pitch: 0.15 },
  { kind: 'grenade', fps: 60, holdMs: 500, pitch: 0.2, moveZ: 1, sprint: true }, // running forward
  { kind: 'grenade', fps: 30, holdMs: 600, pitch: 0.3, moveX: 1 }, // strafing
  { kind: 'smoke', fps: 60, holdMs: 400, pitch: 0.25, moveZ: -1 }, // backing off
];

describe('throw preview ends where the throw goes off', () => {
  for (const c of CASES) {
    test(`${c.kind} ${c.fps} fps, hold ${c.holdMs} ms, pitch ${c.pitch}${c.moveX || c.moveZ ? `, moving ${c.moveX ?? 0}/${c.moveZ ?? 0}${c.sprint ? ' sprint' : ''}` : ''}`, async () => {
      const r = await throwOnce(c);
      expect(r.arc.hit).toBe(true);
      expect(r.err, `arc end ${JSON.stringify(r.arc.end)} vs boom ${JSON.stringify(r.boom)}`).toBeLessThanOrEqual(0.3);
    });
  }
});

describe('the dotted line reaches the end of a long lob', () => {
  test('steep full-charge lob (path > MAX_DOTS × spacing): the last dot sits just short of the end dot', async () => {
    const { ThrowArc } = await import('../../src/client/world/throwArc');
    const THREE = await import('three/webgpu');
    // Flat ground at y = 0, nothing else.
    const world = { raycast: () => null, surfaceBelow: (_x: number, y: number, _z: number, depth: number) => (y >= 0 && y - depth <= 0 ? 0 : null) };
    const arc = new ThrowArc();
    for (const pitch of [0.25, 0.6, 0.8]) {
      arc.update(world, { id: 1, pos: { x: 0, y: 0, z: 0 }, yaw: 0, pitch }, 'grenade', 1, new THREE.Vector3(0, 3, 4));
      expect(arc.end.hit).toBe(true);
      const n = arc.dotCount;
      const last = arc.dotAt(n - 2), end = arc.dotAt(n - 1); // the end dot goes in last
      expect(Math.hypot(end.x - arc.end.x, end.z - arc.end.z), `pitch ${pitch}: end dot`).toBeLessThan(0.05);
      expect(Math.hypot(end.x - last.x, end.y - last.y, end.z - last.z), `pitch ${pitch}: gap before the end dot`).toBeLessThan(1.5);
    }
  });
});
