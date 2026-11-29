/// <reference types="node" />
/**
 * Throughput + sanity: `npx tsx scripts/rl-duel/bench.ts [rounds=20] [opp=static] [policy=random|idle|aimbot]`.
 * random: uniform random actions. idle: stand still. aimbot: a scripted turn-to-target-and-fire baseline (the
 * ceiling a perfect-aim policy with this action space reaches; it is NOT used for training).
 */
import { DuelEnv, HEAD_SIZES, OPPONENTS, REPEAT, type Opponent } from './duel';

const rounds = Number(process.argv[2] ?? 20);
const opp = (process.argv[3] ?? 'static') as Opponent;
const pol = process.argv[4] ?? 'random';
if (!OPPONENTS.includes(opp)) throw new Error(`bench: opp must be one of ${OPPONENTS.join(', ')}`);
const env = new DuelEnv(1);
const out = { win: 0, loss: 0, draw: 0, dealt: 0, taken: 0, steps: 0, ret: 0 };
const YAWS = [0, 0.02, -0.02, 0.08, -0.08, 0.25, -0.25, 0.7, -0.7];
const t0 = performance.now();
let tReset = 0;
for (let i = 0; i < rounds; i++) {
  const tr = performance.now();
  await env.reset(opp);
  tReset += performance.now() - tr;
  let o = env.obs(1);
  for (;;) {
    let a: number[];
    if (pol === 'random') a = HEAD_SIZES.map((n) => Math.floor(Math.random() * n));
    else if (pol === 'idle') a = [0, 0, 0, 0, 0, 0, 0, 0];
    else {
      // aimbot: obs[15] visible-or-remembered flag, obs[20] yawErr/pi, obs[21] pitchErr.
      const err = o[20] * Math.PI;
      let yi = 0, best = Math.abs(err);
      YAWS.forEach((y, j) => { if (Math.abs(err - y) < best) { best = Math.abs(err - y); yi = j; } });
      const pe = o[21];
      const pi = Math.abs(pe) < 0.01 ? 0 : pe > 0.06 ? 3 : pe > 0 ? 1 : pe < -0.06 ? 4 : 2;
      const fire = o[15] === 1 && Math.abs(err) < 0.06 ? 1 : 0;
      a = [0, o[15] || o[25] < 1 ? yi : 5, pi, fire, 0, 0, o[4] === 0 ? 1 : 0, 0];
    }
    const { r, done, info } = env.step(a, null);
    out.ret += r; out.steps++;
    if (done) { out[info!.outcome]++; out.dealt += info!.dealt; out.taken += info!.taken; break; }
    o = env.obs(1);
  }
}
const ms = performance.now() - t0;
await env.close();
console.log(JSON.stringify({ opp, pol, rounds, ...out, avgRet: +(out.ret / rounds).toFixed(3), avgLenSec: +((out.steps * REPEAT) / 30 / rounds).toFixed(1),
  stepsPerSec: Math.round(out.steps / ((ms - tReset) / 1000)), ticksPerSec: Math.round((out.steps * REPEAT) / ((ms - tReset) / 1000)), resetMs: +(tReset / rounds).toFixed(1) }));
