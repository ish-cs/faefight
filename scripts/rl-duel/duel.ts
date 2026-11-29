/// <reference types="node" />
/**
 * RL duel arena (research only; nothing here ships to the game). A 1v1 on the 2-player Yard map's centre island
 * (radius 10 m, three low cover walls), built from the real sim: same movement, guns, damage, LOS. src/sim is
 * imported read-only; the env only drives it through the public tick() input and the replay ops a recorded match
 * already supports (teleport / give), so every round can be saved as a normal .faereplay and re-simulated exactly.
 *
 * Round: fork a prepared template (both players already on the centre island, spawn protection run out), teleport
 * both to random spots, then step. Ends at a death (either side; water counts) or ROUND_SEC.
 * Seat 1 = the learner (human seat, inputs from the policy). Seat 2 = the opponent: a dummy (static / strafe), a
 * code bot tier (bot seat, the shipped Bot brain), or a policy (human seat, inputs from Python).
 */
import fs from 'node:fs';
import { Match } from '../../src/sim/match';
import { applyOp } from '../../src/sim/replay/runner';
import type { ReplayOp } from '../../src/sim/replay/format';
import { Recorder } from '../../src/sim/replay/recorder';
import { NO_INPUT, type Difficulty, type PlayerInput, type PlayerState, type Vec3 } from '../../src/sim/types';
import { yawOf } from '../../src/sim/vec';
import { mulberry32 } from '../../src/sim/rng';

export const TIERS = ['easy', 'medium', 'hard', 'pro'] as const;
export const OPPONENTS = ['static', 'strafe', ...TIERS, 'policy'] as const;
export type Opponent = (typeof OPPONENTS)[number];

export const DT = 1 / 30;
/** Ticks per agent decision (15 Hz decisions). */
export const REPEAT = 2;
export const ROUND_SEC = 30;
const ROUND_TICKS = ROUND_SEC * 30;
/** Ticks the template runs after the teleport + loadout (no spawn protection applies after a teleport; checked).  */
const PREP_TICKS = 1;
/** Visual latency (ticks) on everything the agent knows about the opponent: 4 ticks = 133 ms (Hard reacts in 240 ms). */
const SEE_DELAY = 4;
/** Turn-rate cap = the Hard bot hand's maxTurn (bots/aim.ts: 11 rad/s), so the comparison with Hard is fair. */
export const MAX_TURN = 11;
const MAP = 'yard' as const;

/** Action heads (multi-discrete). */
export const HEADS = { move: 9, yaw: 9, pitch: 5, fire: 2, ads: 2, jump: 2, misc: 4, sprint: 2 } as const;
export const HEAD_SIZES = Object.values(HEADS);
const MOVES: [number, number][] = [[0, 0], [0, 1], [1, 1], [1, 0], [1, -1], [0, -1], [-1, -1], [-1, 0], [-1, 1]];
/** Yaw change per decision (rad, split over REPEAT ticks). Largest = 0.7 rad / 2 ticks = 10.5 rad/s <= MAX_TURN. */
const YAWS = [0, 0.02, -0.02, 0.08, -0.08, 0.25, -0.25, 0.7, -0.7];
const PITCHES = [0, 0.02, -0.02, 0.1, -0.1];
const MAX_PITCH = 1.4;
const RAYS = 8, RAY_MAX = 12;
export const OBS_DIM = 29 + RAYS;

/** Reward: damage dealt/taken per 100 hp, kill/death, a small time cost per decision. */
export const REWARD = { dmg: 1, kill: 1, death: 1, step: 0.002 };

type Seen = { vis: boolean; pos: Vec3; vel: Vec3; hp: number };
export type Outcome = 'win' | 'loss' | 'draw';
export type RoundInfo = { outcome: Outcome; opp: Opponent; ticks: number; dealt: number; taken: number };

const physicsOf = (m: Match) => (m as unknown as { physics: { raycast(o: Vec3, d: Vec3, max: number, ignore?: number, slits?: boolean): { dist: number; hit: { type: string; id: number } } | null } }).physics;
const norm3 = (v: Vec3): Vec3 => { const l = Math.hypot(v.x, v.y, v.z) || 1; return { x: v.x / l, y: v.y / l, z: v.z / l }; };
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
/** World vector into the frame of `yaw` (x = right, z = forward). */
const local = (dx: number, dz: number, yaw: number): [number, number] => {
  const fx = -Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
  return [dx * rx + dz * rz, dx * fx + dz * fz];
};

/** Line of sight exactly as Match.botView decides it (chest ray, or head over a prop). */
function canSee(m: Match, self: PlayerState, o: PlayerState): boolean {
  if (!o.alive) return false;
  const ph = physicsOf(m);
  const eye = { x: self.pos.x, y: self.pos.y + 1.6, z: self.pos.z };
  for (const h of [1.2, 1.62]) {
    const to = { x: o.pos.x, y: o.pos.y + h, z: o.pos.z };
    const d = Math.hypot(to.x - eye.x, to.y - eye.y, to.z - eye.z);
    const hit = ph.raycast(eye, norm3({ x: to.x - eye.x, y: to.y - eye.y, z: to.z - eye.z }), d + 0.5, self.id, true);
    if (hit?.hit.type === 'player' && hit.hit.id === o.id) return true;
    if (hit?.hit.type !== 'prop') return false;
  }
  return false;
}

type Template = { m: Match; center: Vec3 };
const templates = new Map<string, Promise<Template>>();

/** Prepared round-start state, one per (seat-2 kind, seed), built once per process. */
function template(kind: 'human' | Difficulty, seed: number): Promise<Template> {
  const key = `${kind}:${seed}`;
  let t = templates.get(key);
  if (!t) { t = freshArena(kind, seed, null).then(({ m, center }) => ({ m, center })); templates.set(key, t); }
  return t;
}

/** Create a match and run the prep phase (recorded when `rec` is wanted). */
async function freshArena(kind: 'human' | Difficulty, seed: number, recordTags: Record<string, unknown> | null) {
  const setup = { players: [{ name: 'Learner', isBot: false }, kind === 'human' ? { name: 'Dummy', isBot: false } : { name: kind[0].toUpperCase() + kind.slice(1), isBot: true, difficulty: kind }], seed, map: MAP };
  const m = await Match.create(setup);
  m.cloneSnapshots = false;
  const rec = recordTags ? new Recorder(m, { setup, kind: 'test', localId: 0, tags: recordTags }) : null;
  const tick = (inp: Map<number, PlayerInput>) => (rec ? rec.tick(inp) : m.tick(inp));
  const op = (o: ReplayOp) => { applyOp(m, o); rec?.op(o); };
  tick(new Map());
  const c = m.def.center!;
  const center = c.center, gy = c.groundY;
  op({ k: 'teleport', id: 1, pos: { x: center.x - 5, y: gy + 0.05, z: center.z } });
  op({ k: 'teleport', id: 2, pos: { x: center.x + 5, y: gy + 0.05, z: center.z } });
  // Fixed loadout: SMG (30 + 90) and the pistol everyone spawns with (topped up).
  for (const id of [1, 2]) op({ k: 'give', id, inv: { weapons: { smg: { mag: 30, spare: 90 }, pistol: { mag: 0, spare: 24 } } } as never });
  for (let i = 0; i < PREP_TICKS; i++) tick(new Map());
  return { m, center, gy, rec, tick, op };
}

export class DuelEnv {
  private m: Match | null = null;
  private rec: Recorder | null = null;
  private recPath: string | null = null;
  private center: Vec3 = { x: 0, y: 0, z: 0 };
  private rng: () => number;
  opp: Opponent = 'static';
  private t = 0;
  private yaw = [0, 0, 0];
  private pitch = [0, 0, 0];
  private hpPrev = [0, 0, 0];
  private seen: Seen[][] = [[], [], []];
  private lastSeen: (Seen & { t: number })[] = [];
  private strafe = { dir: 1, until: 0 };
  private stepDealt = [0, 0, 0];
  private stepTaken = [0, 0, 0];
  private dealt = 0;
  private taken = 0;

  constructor(private seed: number, private seeds = 2) { this.rng = mulberry32(seed * 7919 + 17); }

  /** Start a round against `opp`. recPath: also record it as a .faereplay there (fresh match, no fork). */
  async reset(opp: Opponent, recPath: string | null = null): Promise<void> {
    this.finishRecording();
    this.m?.dispose();
    this.opp = opp;
    const kind: 'human' | Difficulty = (TIERS as readonly string[]).includes(opp) ? (opp as Difficulty) : 'human';
    const seed = 1 + Math.floor(this.rng() * this.seeds);
    let op: (o: ReplayOp) => void;
    if (recPath) {
      const a = await freshArena(kind, seed, { rl: 'duel', opp });
      this.m = a.m; this.rec = a.rec; this.recPath = recPath; this.center = a.center; op = a.op;
      for (const id of [1, 2]) this.yaw[id] = 0;
    } else {
      const tp = await template(kind, seed);
      this.m = tp.m.fork(); this.m.cloneSnapshots = false; this.rec = null; this.recPath = null; this.center = tp.center;
      op = (o) => applyOp(this.m!, o);
    }
    // Two spots on the island, roughly opposite, 3.5..8 m from the centre.
    const a = this.rng() * Math.PI * 2, b = a + Math.PI + (this.rng() - 0.5) * 1.6;
    const ra = 3.5 + this.rng() * 4.5, rb = 3.5 + this.rng() * 4.5;
    const gy = this.m.def.center!.groundY;
    const pa = { x: this.center.x + Math.cos(a) * ra, y: gy + 0.05, z: this.center.z + Math.sin(a) * ra };
    const pb = { x: this.center.x + Math.cos(b) * rb, y: gy + 0.05, z: this.center.z + Math.sin(b) * rb };
    op({ k: 'teleport', id: 1, pos: pa });
    op({ k: 'teleport', id: 2, pos: pb });
    // Facing: toward the other one, off by up to +-90 deg (the agent has to find them).
    this.yaw[1] = wrap(yawOf({ x: pb.x - pa.x, z: pb.z - pa.z }) + (this.rng() - 0.5) * Math.PI);
    this.yaw[2] = wrap(yawOf({ x: pa.x - pb.x, z: pa.z - pb.z }) + (this.rng() - 0.5) * Math.PI);
    this.pitch = [0, 0, 0];
    this.t = 0; this.dealt = 0; this.taken = 0;
    const ps = this.players();
    for (const id of [1, 2]) this.hpPrev[id] = ps[id].hp + ps[id].shield;
    this.seen = [[], [], []];
    this.lastSeen = [];
    this.strafe = { dir: this.rng() < 0.5 ? 1 : -1, until: 0 };
  }

  private players(): PlayerState[] {
    const s = (this.m as unknown as { s: { players: Map<number, PlayerState> } }).s.players;
    return [s.get(1)!, s.get(1)!, s.get(2)!];
  }

  private inputFor(id: number, act: number[] | null, firstTick: boolean): PlayerInput {
    if (!act) return { ...NO_INPUT, yaw: this.yaw[id], pitch: this.pitch[id] };
    const [mv, yw, pt, fire, ads, jump, misc, sprint] = act;
    this.yaw[id] = wrap(this.yaw[id] + YAWS[yw] / REPEAT);
    this.pitch[id] = clamp(this.pitch[id] + PITCHES[pt] / REPEAT, -MAX_PITCH, MAX_PITCH);
    const [mx, mz] = MOVES[mv];
    const l = Math.hypot(mx, mz) || 1;
    return {
      ...NO_INPUT, moveX: mx / l, moveZ: mz / l, yaw: this.yaw[id], pitch: this.pitch[id],
      fire: fire === 1, ads: ads === 1, jump: jump === 1 && firstTick, sprint: sprint === 1,
      reload: misc === 1 && firstTick, slot: firstTick && misc === 2 ? 'smg' : firstTick && misc === 3 ? 'pistol' : null,
    };
  }

  private dummyInput(): PlayerInput {
    const ps = this.players();
    const me = ps[2], o = ps[1];
    this.yaw[2] = yawOf({ x: o.pos.x - me.pos.x, z: o.pos.z - me.pos.z });
    if (this.opp === 'static') return { ...NO_INPUT, yaw: this.yaw[2] };
    const now = this.t * DT;
    if (now >= this.strafe.until) { this.strafe.dir = -this.strafe.dir; this.strafe.until = now + 0.4 + this.rng() * 1.2; }
    // Keep on the island: drift back toward the centre when near the edge.
    const [cx, cz] = local(this.center.x - me.pos.x, this.center.z - me.pos.z, this.yaw[2]);
    const r = Math.hypot(me.pos.x - this.center.x, me.pos.z - this.center.z);
    const moveX = r > 7 ? Math.sign(cx) : this.strafe.dir, moveZ = r > 7 ? Math.sign(cz) * 0.6 : 0;
    return { ...NO_INPUT, yaw: this.yaw[2], moveX, moveZ, jump: this.rng() < 0.01 };
  }

  /** One decision: REPEAT ticks. b: seat 2's action when opp = 'policy'. */
  step(a: number[], b: number[] | null): { r: number; done: boolean; info: RoundInfo | null } {
    const m = this.m!;
    let r = 0, done = false, outcome: Outcome = 'draw';
    this.stepDealt = [0, 0, 0]; this.stepTaken = [0, 0, 0];
    for (let k = 0; k < REPEAT && !done; k++) {
      const inputs = new Map<number, PlayerInput>();
      inputs.set(1, this.inputFor(1, a, k === 0));
      if (this.opp === 'policy') inputs.set(2, this.inputFor(2, b, k === 0));
      else if (this.opp === 'static' || this.opp === 'strafe') inputs.set(2, this.dummyInput());
      if (this.rec) this.rec.tick(inputs); else m.tick(inputs);
      this.t++;
      const ps = this.players();
      for (const id of [1, 2]) {
        const hp = ps[id].alive ? ps[id].hp + ps[id].shield : 0;
        const lost = Math.max(0, this.hpPrev[id] - hp);
        this.hpPrev[id] = hp;
        this.stepTaken[id] += lost; this.stepDealt[3 - id] += lost;
      }
      // What each seat sees this tick (queued: the agent gets it SEE_DELAY ticks late).
      for (const id of [1, 2]) {
        const o = ps[3 - id];
        this.seen[id].push({ vis: ps[id].alive && canSee(m, ps[id], o), pos: { ...o.pos }, vel: { ...o.vel }, hp: o.hp });
        if (this.seen[id].length > SEE_DELAY + 1) this.seen[id].shift();
      }
      const d1 = !ps[1].alive, d2 = !ps[2].alive;
      if (d1 || d2) { done = true; outcome = d2 && !d1 ? 'win' : d1 && !d2 ? 'loss' : 'draw'; }
      else if (this.t >= ROUND_TICKS) done = true;
    }
    this.dealt += this.stepDealt[1]; this.taken += this.stepTaken[1];
    r += REWARD.dmg * (this.stepDealt[1] - this.stepTaken[1]) / 100 - REWARD.step;
    if (outcome === 'win') r += REWARD.kill;
    if (outcome === 'loss') r -= REWARD.death;
    return { r, done, info: done ? { outcome, opp: this.opp, ticks: this.t, dealt: this.dealt, taken: this.taken } : null };
  }

  /** Egocentric observation for seat `id` (1 learner, 2 policy opponent). */
  obs(id: 1 | 2): number[] {
    const m = this.m!;
    const ps = this.players();
    const me = ps[id];
    const yaw = this.yaw[id];
    const w = me.inv.weapons[me.equipped as 'smg' | 'pistol'];
    const cap = me.equipped === 'smg' ? 30 : 12;
    const [vx, vz] = local(me.vel.x, me.vel.z, yaw);
    const [px, pz] = local(me.pos.x - this.center.x, me.pos.z - this.center.z, yaw);
    const now = this.t * DT;
    const simNow = (m as unknown as { s: { time: number } }).s.time;
    const out = [
      me.hp / 100, me.shield / 100, me.equipped === 'smg' ? 1 : 0, me.equipped === 'pistol' ? 1 : 0,
      w ? w.mag / cap : 0, w ? Math.min(1, w.spare / (cap * 3)) : 0, me.reloadUntil > simNow ? 1 : 0,
      this.pitch[id], vx / 6, vz / 6, me.vel.y / 6, px / 10, pz / 10, Math.hypot(px, pz) / 10, this.t / ROUND_TICKS,
    ];
    // Opponent, as seen SEE_DELAY ticks ago (else where it was last seen, else unknown).
    const q = this.seen[id];
    const s = q.length > SEE_DELAY ? q[0] : null;
    if (s?.vis) this.lastSeen[id] = { ...s, t: now };
    const ls = this.lastSeen[id];
    const src = s?.vis ? s : ls ?? null;
    if (src) {
      const dx = src.pos.x - me.pos.x, dy = src.pos.y - me.pos.y, dz = src.pos.z - me.pos.z;
      const [lx, lz] = local(dx, dz, yaw);
      const [ovx, ovz] = local(src.vel.x, src.vel.z, yaw);
      const dh = Math.hypot(dx, dz);
      const yawErr = wrap(yawOf({ x: dx, z: dz }) - yaw);
      const pitchErr = Math.atan2(dy + 1.2 - 1.6, dh) - this.pitch[id];
      out.push(s?.vis ? 1 : 0, lx / 20, dy / 5, lz / 20, Math.hypot(dx, dy, dz) / 20, yawErr / Math.PI, pitchErr, ovx / 6, ovz / 6, src.hp / 100,
        Math.min(1, (now - (ls?.t ?? now)) / 5));
    } else out.push(0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1);
    out.push(this.stepTaken[id] / 50, this.stepDealt[id] / 50, 1);
    // Wall / cover feelers at waist height around the view direction.
    const ph = physicsOf(m);
    for (let i = 0; i < RAYS; i++) {
      const ang = yaw + (i * 2 * Math.PI) / RAYS;
      const dir = { x: -Math.sin(ang), y: 0, z: -Math.cos(ang) };
      const hit = ph.raycast({ x: me.pos.x, y: me.pos.y + 0.9, z: me.pos.z }, dir, RAY_MAX, me.id, false);
      out.push(hit && hit.hit.type !== 'player' ? hit.dist / RAY_MAX : 1);
    }
    if (out.length !== OBS_DIM) throw new Error(`duel: obs has ${out.length} values, OBS_DIM is ${OBS_DIM}`);
    for (let i = 0; i < out.length; i++) if (!Number.isFinite(out[i])) throw new Error(`duel: obs[${i}] = ${out[i]} (seat ${id}, tick ${this.t})`);
    return out;
  }

  /** The current round's replay, written when the next round starts (or close()). */
  private finishRecording(): void {
    if (!this.rec || !this.recPath) return;
    const rec = this.rec, path = this.recPath;
    this.rec = null; this.recPath = null;
    pendingWrites.push(rec.finish().then(({ bytes }) => fs.writeFileSync(path, bytes)));
  }

  async close(): Promise<void> {
    this.finishRecording();
    await Promise.all(pendingWrites);
    this.m?.dispose(); this.m = null;
  }
}

const pendingWrites: Promise<void>[] = [];
export const flushRecordings = () => Promise.all(pendingWrites);
