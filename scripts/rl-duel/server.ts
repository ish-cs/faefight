/// <reference types="node" />
/**
 * Batched env server for the Python trainer: one process hosts N DuelEnvs, newline-delimited JSON on stdin/stdout.
 *   -> {"cmd":"init","n":16,"seed":3}                        <- {"obsDim":37,"heads":[9,...]}
 *   -> {"cmd":"reset","opp":["static",...],"rec":[null|path]} <- {"obs":[[...]],"obsB":[[...]|null]}
 *   -> {"cmd":"step","a":[[8 ints]],"b":[[8 ints]|null],"opp":[...],"rec":[...]}
 *   <- {"obs","obsB","r":[...],"d":[0|1],"info":[RoundInfo|null]}
 * A finished env starts its next round at once against opp[i] (recorded to rec[i] when set); obs is then the new
 * round's first observation (standard auto-reset vector env). Errors go to stderr and exit 1 (the trainer fails loudly).
 */
import readline from 'node:readline';
import { DuelEnv, HEAD_SIZES, OBS_DIM, OPPONENTS, flushRecordings, type Opponent } from './duel';

let envs: DuelEnv[] = [];
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const obsOf = (e: DuelEnv, id: 1 | 2) => e.obs(id).map(r4);
const checkOpp = (o: string) => { if (!(OPPONENTS as readonly string[]).includes(o)) throw new Error(`server: unknown opponent '${o}'`); return o as Opponent; };

type Msg = { cmd: string; n?: number; seed?: number; opp?: string[]; rec?: (string | null)[]; a?: number[][]; b?: (number[] | null)[] };

async function handle(m: Msg): Promise<void> {
  if (m.cmd === 'init') {
    envs = Array.from({ length: m.n! }, (_, i) => new DuelEnv(m.seed! * 1000 + i));
    send({ obsDim: OBS_DIM, heads: HEAD_SIZES });
  } else if (m.cmd === 'reset') {
    for (let i = 0; i < envs.length; i++) await envs[i].reset(checkOpp(m.opp![i]), m.rec?.[i] ?? null);
    send({ obs: envs.map((e) => obsOf(e, 1)), obsB: envs.map((e) => (e.opp === 'policy' ? obsOf(e, 2) : null)) });
  } else if (m.cmd === 'step') {
    const r: number[] = [], d: number[] = [], info: unknown[] = [];
    for (let i = 0; i < envs.length; i++) {
      const e = envs[i];
      const s = e.step(m.a![i], m.b?.[i] ?? null);
      r.push(r4(s.r)); d.push(s.done ? 1 : 0); info.push(s.info);
      if (s.done) await e.reset(checkOpp(m.opp![i]), m.rec?.[i] ?? null);
    }
    send({ obs: envs.map((e) => obsOf(e, 1)), obsB: envs.map((e) => (e.opp === 'policy' ? obsOf(e, 2) : null)), r, d, info });
  } else if (m.cmd === 'close') {
    for (const e of envs) await e.close();
    await flushRecordings();
    send({ closed: true });
    process.exit(0);
  } else throw new Error(`server: unknown cmd '${m.cmd}'`);
}

const rl = readline.createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on('line', (line) => {
  chain = chain.then(() => handle(JSON.parse(line) as Msg)).catch((err) => {
    process.stderr.write(`rl-duel server error: ${err?.stack ?? err}\n`);
    process.exit(1);
  });
});
rl.on('close', () => { void chain.then(() => process.exit(0)); });
