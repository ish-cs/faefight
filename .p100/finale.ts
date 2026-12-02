// tsx .p100/finale.ts <n> <seed> [secs]: full bots-only match: tick ms per minute, SD time + alive, winner time, plan-fail counts.
import { Match } from '../src/sim/match';
const n = Number(process.argv[2] ?? 100), seed = Number(process.argv[3] ?? 1), secs = Number(process.argv[4] ?? 1500);
const fails = new Map<string, number>();
(globalThis as { __planFail?: (k: string) => void }).__planFail = (k) => fails.set(k, (fails.get(k) ?? 0) + 1);
const tiers = ['easy', 'medium', 'hard', 'pro'] as const;
const m = await Match.create({ players: Array.from({ length: n }, (_, i) => ({ name: '', isBot: true, difficulty: tiers[i % 4] })), seed });
let snap = m.tick(new Map()); const ms: number[] = []; let all: number[] = []; let sdAt = -1, sdAlive = -1;
for (let i = 0; i < secs * 30 && snap.winner === null; i++) {
  const a = performance.now(); snap = m.tick(new Map()); const d = performance.now() - a; ms.push(d); all.push(d);
  for (const e of snap.events) if (e.type === 'suddenDeath') { sdAt = snap.time; sdAlive = snap.players.filter((p) => !p.eliminated).length; }
  if (i % 1800 === 1799) { const r = ms.splice(0).sort((x, y) => x - y); console.log(`t=${snap.time.toFixed(0)} alive=${snap.players.filter((p) => !p.eliminated).length} p50=${r[r.length >> 1].toFixed(1)} p95=${r[Math.floor(r.length * .95)].toFixed(1)} storm=${snap.storm ? 'r' + snap.storm.r.toFixed(0) : '-'}`); }
}
all.sort((x, y) => x - y);
console.log(JSON.stringify({ n, seed, end: +snap.time.toFixed(1), winner: snap.winner, sdAt: +sdAt.toFixed(1), sdAlive, finaleSec: sdAt > 0 ? +(snap.time - sdAt).toFixed(1) : null, p50: +all[all.length >> 1].toFixed(2), p95: +all[Math.floor(all.length * .95)].toFixed(2), planFails: Object.fromEntries(fails) }));
