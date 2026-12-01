/// <reference types="node" />
/**
 * RL full-game research, phase 1 item 5: index the user's replays and prototype (observation, action) extraction for
 * behaviour cloning. LOCAL ONLY: the replays are private; the outputs go to an ops folder outside the repo and must
 * never be committed.
 *
 *   npx tsx scripts/rl-game/userReplays.ts [--dir ~/Downloads] --out /Users/ish/_Projects/faefight-ops/rl/user-replays
 *
 * Works on the recorded data alone (no re-simulation: old replays diverge on today's sim). Per human tick:
 *   action = the recorded PlayerInput (move x/z, yaw/pitch change, fire/ads/jump/sprint, build/shop/slot/interact);
 *   obs    = own + rivals' state from the per-second summaries (hp, shield, cash, position, alive), interpolated to
 *            the tick, plus the sealed flags and time. (The full in-sim observation needs a same-build re-sim; see spec.)
 * Also the human-likeness baselines the spec asks for: turn rate (deg/s) percentiles, strafe switches/s, fire share.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { TICK_HZ } from '../../src/sim/constants';
import type { PlayerInput } from '../../src/sim/types';
import { loadReplays } from '../replays/extract';

const arg = (n: string, d?: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const dir = arg('dir', path.join(os.homedir(), 'Downloads'))!;
const out = arg('out');
if (!out) { console.error('userReplays: --out <dir outside the repo> is required'); process.exit(2); }
if (path.resolve(out).startsWith(path.resolve('.'))) { console.error('userReplays: --out must be OUTSIDE the repo (private data)'); process.exit(2); }

const wrap = (a: number) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const q = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] : NaN);
const r2 = (v: number) => Math.round(v * 100) / 100;

const OBS = ['t', 'hp', 'shield', 'cash', 'x', 'z', 'alive', 'kills', 'deaths', 'rivals_left', 'rivals_alive', 'near_d', 'near_hp', 'own_sealed', 'rivals_sealed'];
const ACT = ['mx', 'mz', 'dyaw', 'dpitch', 'fire', 'ads', 'jump', 'sprint', 'build', 'shop', 'slot', 'interact', 'reload', 'nade'];

async function main() {
  const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.faereplay')).map((f) => path.join(dir, f)).sort();
  const loaded = (await Promise.all(files.map((f) => loadReplays(f)))).flat();
  fs.mkdirSync(out!, { recursive: true });
  const index: Record<string, unknown>[] = [];
  const pairs: string[] = [[...OBS, ...ACT, 'file'].join(',')];
  const turn: number[] = [], strafeFlips: number[] = [], fireShare: number[] = [];
  let pairN = 0;
  for (const { file, replay } of loaded) {
    const h = replay.header, f = replay.footer;
    const humans = h.players.filter((p) => !p.isBot);
    const me = h.localId || humans[0]?.id || 0;
    const myPlace = (() => {
      const elim = replay.events.filter((e) => e.type === 'eliminated').map((e) => (e.data as { player: number }).player);
      if (f.winner === me) return 1;
      const k = elim.indexOf(me);
      return k < 0 ? null : h.players.length - k;
    })();
    index.push({
      file: path.basename(file), kind: h.kind, build: h.build, recordedAt: new Date(h.recordedAt).toISOString().slice(0, 16),
      players: h.players.length, humans: humans.length, bots: h.players.filter((p) => p.isBot).map((p) => p.difficulty ?? '?').join('/'),
      map: h.setup.map ?? 'harbor', segment: h.segment, durationSec: Math.round(f.duration), ticks: f.ticks, unfinished: f.unfinished,
      me, winner: f.winner, won: f.winner === me, myPlace,
      inputTicks: replay.ticks.reduce((a, t) => a + (t.some((x) => x.id === me) ? 1 : 0), 0),
    });
    if (!me) continue;
    // Per-second summaries → per-player state, linear in time between seconds.
    const secs = replay.seconds;
    const ix = (t: number) => { let lo = 0, hi = secs.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (secs[mid].t <= t) lo = mid; else hi = mid - 1; } return lo; };
    const row = (s: (typeof secs)[number], id: number) => s.p.find((r) => r[0] === id)!;
    const myIsland = h.players.find((p) => p.id === me)?.island ?? 0;
    let prev: PlayerInput | null = null, flips = 0, aliveTicks = 0, fireTicks = 0, lastSign = 0;
    for (let i = 0; i < replay.ticks.length; i++) {
      const inp = replay.ticks[i].find((x) => x.id === me)?.input;
      if (!inp) { prev = null; continue; }
      const t = (h.startTick + i + 1) / TICK_HZ;
      const s = secs[ix(t)];
      if (!s) continue;
      const mine = row(s, me);
      if (!mine) continue;
      const alive = Number(mine[6]) === 1;
      const dyaw = prev ? wrap(inp.yaw - prev.yaw) : 0, dpitch = prev ? inp.pitch - prev.pitch : 0;
      if (alive && prev) {
        aliveTicks++;
        turn.push(Math.abs(dyaw) * TICK_HZ * 180 / Math.PI);
        if (inp.fire) fireTicks++;
        const sg = Math.sign(Math.round(inp.moveX * 10));
        if (sg !== 0 && lastSign !== 0 && sg !== lastSign) flips++;
        if (sg !== 0) lastSign = sg;
      }
      prev = inp;
      // Obs at 10 Hz is plenty for the prototype (the action stream is kept at 30 Hz in the stats above).
      if (i % 3 !== 0 || !alive) continue;
      const rivals = s.p.filter((r) => r[0] !== me && Number(r[12]) !== 1);
      const rAlive = rivals.filter((r) => Number(r[6]) === 1);
      let nd = 999, nhp = 0;
      for (const r of rAlive) { const d = Math.hypot(Number(r[1]) - Number(mine[1]), Number(r[3]) - Number(mine[3])); if (d < nd) { nd = d; nhp = Number(r[4]) + Number(r[5]); } }
      const obs = [r2(t), mine[4], mine[5], mine[7], mine[1], mine[3], 1, mine[8], mine[9], rivals.length, rAlive.length, Math.round(nd), nhp,
        s.sealed[myIsland] ?? 0, s.sealed.reduce((a, v, k) => a + (k !== myIsland ? v : 0), 0)];
      const act = [r2(inp.moveX), r2(inp.moveZ), r2(dyaw), r2(dpitch), +inp.fire, +inp.ads, +inp.jump, +inp.sprint, inp.build ? 1 : 0,
        inp.shop ? 1 : 0, inp.slot ?? '', +inp.interact, +inp.reload, +inp.throwGrenade];
      pairs.push([...obs, ...act, path.basename(file)].join(','));
      pairN++;
    }
    if (aliveTicks > 0) { strafeFlips.push(flips / (aliveTicks / TICK_HZ)); fireShare.push(fireTicks / aliveTicks); }
  }
  turn.sort((a, b) => a - b);
  const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
  const sf = sorted(strafeFlips), fs_ = sorted(fireShare);
  const human = {
    replays: loaded.length, withInputs: strafeFlips.length, pairs: pairN,
    turnRateDegPerSec: { p50: r2(q(turn, 0.5)), p90: r2(q(turn, 0.9)), p99: r2(q(turn, 0.99)), max: r2(turn[turn.length - 1] ?? NaN), stillShare: r2(turn.filter((x) => x < 1).length / Math.max(1, turn.length)) },
    strafeSwitchesPerSec: { median: r2(q(sf, 0.5)), min: r2(sf[0] ?? NaN), max: r2(sf[sf.length - 1] ?? NaN) },
    fireShare: { median: r2(q(fs_, 0.5)) },
  };
  fs.writeFileSync(path.join(out!, 'index.json'), JSON.stringify(index, null, 1));
  fs.writeFileSync(path.join(out!, 'human-baseline.json'), JSON.stringify(human, null, 1));
  fs.writeFileSync(path.join(out!, 'obs-action.csv.gz'), zlib.gzipSync(pairs.join('\n') + '\n'));
  const by = (k: string) => { const c: Record<string, number> = {}; for (const r of index) c[String(r[k])] = (c[String(r[k])] ?? 0) + 1; return c; };
  console.log(JSON.stringify({
    replays: index.length, totalMin: Math.round(index.reduce((a, r) => a + (r.durationSec as number), 0) / 60),
    byPlayers: by('players'), byKind: by('kind'), byMap: by('map'), won: index.filter((r) => r.won).length, unfinished: index.filter((r) => r.unfinished).length,
    builds: Object.keys(by('build')).length, human,
  }, null, 1));
}

main().catch((e) => { console.error(e); process.exit(1); });
