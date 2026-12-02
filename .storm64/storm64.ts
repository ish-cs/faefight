// tsx storm64.ts <seed> [n=64] [map=yard] [secs=1100]: all-PRO bots-only match. Reports storm deaths, and for each the
// seconds the bot had stood still (<3 m from its death spot) before dying, plus its goal/cash/decks/bridge target
// over its last 40 s. Metric: stormIdle30 = storm deaths of bots idle >= 30 s. Tool only, never merged.
import { Match } from '../src/sim/match';
import { Bot } from '../src/sim/bots/bot';
const seed = Number(process.argv[2] ?? 1), n = Number(process.argv[3] ?? 64), map = process.argv[4] ?? 'yard', secs = Number(process.argv[5] ?? 1100);
const P = Bot.prototype as unknown as { context: (v: unknown) => unknown };
const orig = P.context;
P.context = function (this: { _c?: unknown }, v: unknown) { const c = orig.call(this, v); this._c = c; return c; };
const brains: Record<number, any> = {};
const m = await Match.create(
  { map, players: Array.from({ length: n }, () => ({ name: '', isBot: true, difficulty: 'pro' })), seed } as never,
  { makeBot: (id: number, d: never, rng: () => number) => { const b = new Bot(id, d, rng); brains[id] = b; return b as never; } } as never,
);
type S = { t: number; x: number; z: number; alive: boolean; goal: string; cash: number; decks: number; bt: number | null; cn: number; on: number; stormR: number | null };
const hist = new Map<number, S[]>();
let snap: any = m.tick(new Map());
const deaths: any[] = [];
let sdAt = -1, stormDeaths = 0;
for (let i = 0; i < secs * 30 && snap.winner === null; i++) {
  snap = m.tick(new Map());
  for (const e of snap.events) {
    if (e.type === 'suddenDeath') sdAt = snap.time;
    if (e.type === 'kill' && (e.data.cause === 'storm' || e.data.cause === 'lightning')) {
      stormDeaths++;
      const h = hist.get(e.data.victim) ?? [];
      const last = h[h.length - 1];
      let still = 0;
      if (last) for (let k = h.length - 1; k >= 0; k--) { if (!h[k].alive || Math.hypot(h[k].x - last.x, h[k].z - last.z) > 3) break; still = last.t - h[k].t; }
      const tail = h.filter((s) => s.t >= snap.time - 40 && s.t % 5 === 0).map((s) => `${s.t}:${s.goal}$${s.cash}d${s.decks}bt${s.bt}cn${s.cn}on${s.on}r${s.stormR}`);
      deaths.push({ t: +snap.time.toFixed(1), id: e.data.victim, cause: e.data.cause, still, x: last && +last.x.toFixed(0), z: last && +last.z.toFixed(0), killer: e.data.killer, tail });
    }
  }
  if (i % 30 === 0) {
    const st = snap.storm;
    for (const p of snap.players) {
      const b = brains[p.id], c = b?._c;
      const a = hist.get(p.id) ?? []; hist.set(p.id, a);
      a.push({ t: Math.round(snap.time), x: p.pos.x, z: p.pos.z, alive: p.alive, goal: b?.currentGoal ?? '?', cash: p.inv?.cash ?? -1, decks: p.inv?.pieces?.scaffold ?? 0, bt: c?.bridgeTo ?? null, cn: b?.nav?.centerNode ?? -9, on: c?.on ?? -9, stormR: st ? Math.round(st.r) : null });
      if (a.length > 200) a.shift();
    }
  }
}
const idle30 = deaths.filter((d) => d.still >= 30 && d.cause === 'storm');
console.log(JSON.stringify({ seed, n, map, end: +snap.time.toFixed(1), winner: snap.winner, sdAt: +sdAt.toFixed(1), alive: snap.players.filter((p: any) => !p.eliminated).length, stormDeaths, stormIdle30: idle30.length }));
for (const d of deaths) console.log(JSON.stringify(d));
