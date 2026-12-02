/// <reference types="node" />
/**
 * Phase 2 policy env worker (docs/superpowers/specs/2026-12-01-rl-game-design.md §4–§6). One process plays full
 * headless matches one after another; seat 1 is the LEARNER: a code bot (its "hands": pathing, building, aim, all
 * FOV-gated with tiered reaction and turn limits) whose macro plan the Python trainer picks every DECIDE_TICKS.
 *
 * The learner sees only its bot's own command facts (view + memory, nothing hidden): policy.ts policyFeatures over the
 * legal candidates (policyCandidates). Action = one candidate (sent as Match.setIntent, src 'policy', a recorded
 * replay op) or -1 = "none": no plan, the code goal brain decides alone (the common-sense default).
 *
 * Protocol, newline-delimited JSON (stdout = requests, stdin = replies; logs go to stderr):
 *   <- {"t":"ready"}                                  -> {"t":"game","seed":S,"opp":"pro","hands":"pro","n":2,"rec":null|path}
 *   <- {"t":"dec","x":[[...]],"c":[[macro,target]],"row":[...]}   -> {"a":i}   (i = -1 for none)
 *   <- {"t":"end","win":0|1,"draw":0|1,"time":s,"hl":{...},"row":[...]}  -> next {"t":"game",...} or {"t":"stop"}
 *
 *   npx tsx scripts/rl-game/env.ts
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { decide, type StrategicIntent } from '../../src/sim/bots/intent';
import { policyCandidates, policyFeatures, POLICY_FEATURES } from '../../src/sim/bots/policy';
import type { Difficulty } from '../../src/sim/types';
import { COLS, playGame, specOf, type GameSpec } from './gen';

const DECIDE_TICKS = 30;          // 1 s: a human-paced plan cadence
const HOLD_SEC = 1.25;            // a plan lives until just past the next decision
const TURN_CAP = 600;             // °/s, the human-likeness "snap" line (rl/humanlike.md)

// stdout is the protocol: any sim log goes to stderr.
console.log = (...a: unknown[]) => console.error(...a);
console.info = console.log;

const rl = readline.createInterface({ input: process.stdin });
const queue: string[] = [];
let waiter: ((s: string) => void) | null = null;
rl.on('line', (l) => { if (waiter) { const w = waiter; waiter = null; w(l); } else queue.push(l); });
rl.on('close', () => { process.stderr.write('env: stdin closed\n'); process.exit(0); });
const next = (): Promise<Record<string, unknown>> => new Promise((res) => {
  const f = (l: string) => res(JSON.parse(l));
  if (queue.length) f(queue.shift()!); else waiter = f;
});
const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** Per-seat feel stats on alive ticks: turn rate and plan flips (spec §6 gates). */
type Feel = { ticks: number; capTicks: number; turns: number[]; lastYaw: number | null; flips: number; decisions: number };
const feel = (): Feel => ({ ticks: 0, capTicks: 0, turns: [], lastYaw: null, flips: 0, decisions: 0 });
const pctl = (a: number[], q: number) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

async function main() {
  if (POLICY_FEATURES.length < 10) throw new Error('env: policy features missing');
  send({ t: 'ready', nfeat: POLICY_FEATURES.length, nstate: POLICY_FEATURES.indexOf('cand.push'), isRule: POLICY_FEATURES.indexOf('isRule'), cols: COLS });
  for (;;) {
    const g = await next();
    if (g.t === 'stop') break;
    if (g.t !== 'game') throw new Error(`env: expected game, got ${JSON.stringify(g)}`);
    const n = Number(g.n ?? 2), opp = g.opp as Difficulty, hands = g.hands as Difficulty;
    const base = specOf(Number(g.seed));
    const spec: GameSpec = { ...base, n, tiers: [hands, ...Array(n - 1).fill(opp)], mode: 'mixed', maxSec: n === 2 ? 25 * 60 : base.maxSec };
    const F: Feel[] = Array.from({ length: n + 1 }, feel);
    let lastMacro = '', lastRow: (string | number)[] = [];
    const out = await playGame(spec, {
      record: !!g.rec, rows: false,
      hook: async ({ m, snap, ticks, bot, row }) => {
        for (const p of snap.players) {
          if (!p.alive) { F[p.id].lastYaw = null; continue; }
          const f = F[p.id];
          if (f.lastYaw !== null) {
            let d = Math.abs(p.yaw - f.lastYaw) % (2 * Math.PI); if (d > Math.PI) d = 2 * Math.PI - d;
            const r = (d * 30 * 180) / Math.PI;
            f.ticks++; if (r > TURN_CAP) f.capTicks++; if (ticks % 3 === 0) f.turns.push(r);
          }
          f.lastYaw = p.yaw;
        }
        if (ticks % DECIDE_TICKS !== 0) return;
        const me = snap.players[0];
        if (!me || me.eliminated) return;
        lastRow = row(1);
        const b = bot(1);
        const facts = b.commandFactsNow();
        if (!facts) return; // dead / respawning: nothing to plan
        const rule: StrategicIntent = decide(facts, 3);
        const cands = policyCandidates(facts, rule);
        const x = policyFeatures(facts, rule, cands).map((v) => v.map(r4));
        send({ t: 'dec', x, c: cands.map((c) => [c.macro, c.target]), row: lastRow });
        const a = Number((await next()).a);
        F[1].decisions++;
        const macro = a >= 0 && a < cands.length ? `${cands[a].macro}:${cands[a].target}` : 'none';
        if (macro !== lastMacro && lastMacro !== '') F[1].flips++;
        lastMacro = macro;
        if (a >= 0) {
          const c = cands[a];
          if (!c) throw new Error(`env: action ${a} out of ${cands.length} candidates`);
          m.setIntent(1, { macro: c.macro, target: c.target, risk: 0.5, until: snap.time + HOLD_SEC, why: 'rl policy', src: 'policy', conf: 1 });
        }
      },
    });
    if (g.rec && out.replay) fs.writeFileSync(String(g.rec), out.replay);
    const hl = (f: Feel, sec: number) => ({ capPct: f.ticks ? (100 * f.capTicks) / f.ticks : 0, p50: pctl(f.turns, 0.5), p90: pctl(f.turns, 0.9), p99: pctl(f.turns, 0.99), flipsPerMin: sec > 0 ? (60 * f.flips) / sec : 0 });
    send({ t: 'end', win: out.winner === 1 ? 1 : 0, draw: out.winner === null ? 1 : 0, time: out.time, place: out.elimOrder.includes(1) ? n - out.elimOrder.indexOf(1) : 1,
      hl: hl(F[1], out.time), hlOpp: hl(F[2], out.time), decisions: F[1].decisions, row: lastRow });
  }
  process.exit(0);
}

main().catch((e) => { process.stderr.write(`env: ${e?.stack ?? e}\n`); process.exit(1); });
