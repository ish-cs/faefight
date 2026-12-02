/// <reference types="node" />
/**
 * RL full-game research, phase 1 (docs/superpowers/specs/2026-12-01-rl-game-design.md): headless bot-vs-bot games
 * → replays + per-decision feature rows for the "judge" (win-probability model). Node only, imports only src/sim.
 *
 *   npx tsx scripts/rl-game/gen.ts bench [--sizes 2,4,8] [--sec 120] [--tier pro]       ms/tick per player count
 *   npx tsx scripts/rl-game/gen.ts run --out DIR [--minutes 300] [--workers 3] [--seed0 1] [--games N]
 *   npx tsx scripts/rl-game/gen.ts worker --out DIR --index i --of W --seed0 S --deadline <epoch ms> [--games N]
 *
 * One game per seed; its spec (size, tiers, map) is a pure function of the seed (specOf), so workers split seeds
 * i, i+W, ... and a resumed chain just starts at a later seed0. Per worker:
 *   DIR/rows-w<i>.csv.gz   one row per player still in the game every ROW_TICKS (0.5 s), multi-member gzip, the
 *                          header line once at the top of each file; outcome columns (place, win) filled at game end;
 *   DIR/games-w<i>.jsonl   one line per game (spec, winner, duration, ms/tick, seals);
 *   DIR/replays/<seed>.faereplay   the full replay (deterministic re-run on this build).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Bot } from '../../src/sim/bots/bot';
import { LIFECYCLE, TICK_HZ } from '../../src/sim/constants';
import { Match } from '../../src/sim/match';
import type { MapTemplate } from '../../src/sim/map';
import { Recorder } from '../../src/sim/replay/recorder';
import type { Difficulty, PlayerState, Snapshot } from '../../src/sim/types';

const ROW_TICKS = 15;
const SD = LIFECYCLE.suddenDeathAt;
const TIERS: Difficulty[] = ['easy', 'medium', 'hard', 'pro'];
const MAPS: MapTemplate[] = ['harbor', 'yard'];
const GOODGUN = ['smg', 'shotgun', 'rifle', 'sniper', 'rocket'];

export type GameSpec = { seed: number; n: number; tiers: Difficulty[]; mode: 'same' | 'mixed'; map: MapTemplate; maxSec: number };

/** Small deterministic hash rng (mulberry32) so a seed always names the same game spec. */
function rngOf(seed: number) {
  let a = (seed * 2654435761) >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Size mix 1v1 35% / 4p 30% / 8p 35%; tiers: all one tier 40%, else each seat random; map uniform. */
export function specOf(seed: number): GameSpec {
  const r = rngOf(seed);
  const u = r();
  const n = u < 0.35 ? 2 : u < 0.65 ? 4 : 8;
  const same = r() < 0.4;
  const t0 = TIERS[Math.floor(r() * 4)];
  const tiers = Array.from({ length: n }, () => (same ? t0 : TIERS[Math.floor(r() * 4)]));
  const map = MAPS[Math.floor(r() * MAPS.length)];
  return { seed, n, tiers, mode: same ? 'same' : 'mixed', map, maxSec: n === 2 ? 25 * 60 : SD + 180 };
}

export const COLS = [
  'seed', 'n', 'map', 'mode', 't', 'id', 'tier', 'arch', 'alive', 'hp', 'shield', 'cash', 'vault', 'kills', 'deaths',
  'guns', 'goodgun', 'ammo', 'pieces', 'medkits', 'potions', 'nades', 'genlv', 'own_sealed', 'trapped', 'respawn_in',
  'left', 'rivals_alive', 'rivals_sealed', 'near_d', 'near_hp', 'n_close', 'dmg_out', 'dmg_in', 'seals_cum', 'lead_kills',
  'storm', 'sd', 'water_y', 'on_home', 'home_d', 'center_d',
  'goal', 'target', 'tgt_d', 'tgt_alive', 'tgt_sealed', 'macro',
  'ev_seal', 'ev_seal_dead', 'ev_seal_mykill', 'ev_kill', 'ev_death', 'ev_sealed_me', 'ev_buy', 'ev_hit_out', 'ev_hit_in',
  'place', 'win', 'elim_at', 'dur',
] as const;

type Brain = { currentGoal?: string; currentTarget?: number | null; personality?: { archetype: string } };
const d2 = (a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z);
const r1 = (v: number) => Math.round(v * 10) / 10;

export type GameOut = { spec: GameSpec; rows: (string | number)[][]; replay: Uint8Array | null; winner: number | null; time: number; ticks: number; msPerTick: number; seals: number; elimOrder: number[] };

/** Called after every tick (env.ts, the policy learner): `row(id)` is that player's feature row now (judge features). */
export type GameHook = (c: { m: Match; snap: Snapshot; ticks: number; bot: (id: number) => Bot; row: (id: number) => (string | number)[] }) => void | Promise<void>;

export async function playGame(spec: GameSpec, opts: { record?: boolean; rows?: boolean; maxSec?: number; hook?: GameHook } = {}): Promise<GameOut> {
  const brains: Brain[] = [];
  const setup = { players: spec.tiers.map((d) => ({ name: '', isBot: true, difficulty: d })), seed: spec.seed, map: spec.map };
  const m = await Match.create(setup, { makeBot: (id, d, rng) => { const b = new Bot(id, d, rng); brains[id - 1] = b as unknown as Brain; return b; } });
  const rec = opts.record ? new Recorder(m, { setup, kind: 'selfplay', localId: 0, tags: { rlgame: 1, mode: spec.mode } }) : null;
  const tick = (): Snapshot => (rec ? rec.tick(new Map()) : m.tick(new Map()));
  const n = spec.n;
  const maxTicks = Math.round((opts.maxSec ?? spec.maxSec) * TICK_HZ);
  const center = m.def.center?.goldGen ?? { x: 0, z: 0 };
  const bunkers = m.map.map((isl) => isl.bunker.center);
  // Accumulators: per player cumulative damage out/in and seals; per row window event flags.
  const dmgOut = new Float64Array(n + 1), dmgIn = new Float64Array(n + 1), sealsCum = new Int32Array(n + 1);
  type Win = { seal: number; sealDead: number; sealMyKill: number; kill: number; death: number; sealedMe: number; buy: number; hitOut: number; hitIn: number };
  const zero = (): Win => ({ seal: 0, sealDead: 0, sealMyKill: 0, kill: 0, death: 0, sealedMe: 0, buy: 0, hitOut: 0, hitIn: 0 });
  let win: Win[] = Array.from({ length: n + 1 }, zero);
  const lastKiller = new Map<number, number | null>();
  const elimAt = new Map<number, number>();
  const elimOrder: number[] = [];
  const lastMoney = new Map<number, number>();
  const rows: (string | number)[][] = [];
  let seals = 0;
  const w0 = performance.now();
  let snap = tick();
  let ticks = 1;
  for (; ticks < maxTicks && snap.winner === null; ticks++) {
    snap = tick();
    for (const e of snap.events) {
      const d = e.data as Record<string, unknown>;
      if (e.type === 'hit') {
        const by = d.by as number | null, tg = d.target as number, a = Number(d.amount) || 0;
        if (by != null && by !== tg) { dmgOut[by] += a; dmgIn[tg] += a; win[by].hitOut += a; win[tg].hitIn += a; }
      } else if (e.type === 'kill') {
        const v = d.victim as number, k = d.killer as number | null;
        lastKiller.set(v, k);
        win[v].death = 1;
        if (k != null && k !== v) win[k].kill++;
      } else if (e.type === 'sealed') {
        const by = d.by as number | null, owner = d.owner as number | null;
        if (by != null && owner != null && by !== owner) {
          seals++; sealsCum[by]++; win[by].seal++; win[owner].sealedMe = 1;
          const o = snap.players[owner - 1];
          if (o && !o.alive) { win[by].sealDead++; if (lastKiller.get(owner) === by) win[by].sealMyKill++; }
        }
      } else if (e.type === 'eliminated') {
        const id = d.player as number;
        if (!elimAt.has(id)) { elimAt.set(id, e.t); elimOrder.push(id); }
      }
    }
    for (const p of snap.players) {
      const money = p.inv.cash + p.vault.cash, before = lastMoney.get(p.id);
      if (before !== undefined && p.alive && money < before) win[p.id].buy = 1;
      lastMoney.set(p.id, money);
    }
    if (opts.rows !== false && ticks % ROW_TICKS === 0) {
      const left = snap.players.filter((p) => !p.eliminated);
      const best = Math.max(...snap.players.map((p) => p.kills));
      for (const p of snap.players) {
        if (p.eliminated) continue;
        rows.push(rowOf(p, snap, spec, brains[p.id - 1], left, best, win[p.id]));
      }
      win = Array.from({ length: n + 1 }, zero);
    }
    if (opts.hook) {
      const h = opts.hook({ m, snap, ticks, bot: (id) => brains[id - 1] as unknown as Bot,
        row: (id) => rowOf(snap.players[id - 1], snap, spec, brains[id - 1], snap.players.filter((p) => !p.eliminated),
          Math.max(...snap.players.map((p) => p.kills)), win[id]) });
      if (h) await h;
    }
  }
  const msPerTick = (performance.now() - w0) / ticks;
  function rowOf(p: PlayerState, s: Snapshot, sp: GameSpec, b: Brain | undefined, left: PlayerState[], best: number, w: Win): (string | number)[] {
    const rivals = left.filter((o) => o.id !== p.id);
    const alive = rivals.filter((o) => o.alive);
    let near: PlayerState | null = null, nd = 999;
    for (const o of alive) { const dd = d2(o.pos, p.pos); if (dd < nd) { nd = dd; near = o; } }
    const guns = Object.keys(p.inv.weapons).filter((k) => k !== 'fists');
    const ammo = Object.values(p.inv.weapons).reduce((a, g) => a + ((g as { spare?: number })?.spare ?? 0) + ((g as { mag?: number })?.mag ?? 0), 0);
    const pieces = Object.values(p.inv.pieces).reduce((a: number, v) => a + (v ?? 0), 0);
    const potions = Object.values(p.inv.potions).reduce((a: number, v) => a + (v ?? 0), 0);
    const tgt = b?.currentTarget != null ? s.players[b.currentTarget - 1] : undefined;
    const macro = (b as unknown as { intent?: { macro?: string } | null })?.intent?.macro ?? '';
    const home = bunkers[p.island];
    return [
      sp.seed, sp.n, sp.map, sp.mode, r1(s.time), p.id, sp.tiers[p.id - 1], b?.personality?.archetype ?? '', p.alive ? 1 : 0,
      Math.round(p.hp), Math.round(p.shield), p.inv.cash, p.vault.cash, p.kills, p.deaths,
      guns.length, guns.some((g) => GOODGUN.includes(g)) ? 1 : 0, ammo, pieces, p.inv.medkits, potions, p.inv.grenades,
      s.genLevels[p.island] ?? 0, s.sealed[p.island] ? 1 : 0, p.breakoutUntil !== null ? 1 : 0,
      p.respawnAt !== null ? r1(Math.max(0, p.respawnAt - s.time)) : 0,
      left.length, alive.length, rivals.filter((o) => s.sealed[o.island]).length,
      near ? Math.round(nd) : 999, near ? Math.round(near.hp + near.shield) : 0, alive.filter((o) => d2(o.pos, p.pos) < 30).length,
      Math.round(dmgOut[p.id]), Math.round(dmgIn[p.id]), sealsCum[p.id], p.kills - best,
      s.suddenDeath ? 1 : 0, s.time >= SD ? 1 : 0, r1(s.waterY), d2(p.pos, home) < 12 ? 1 : 0, Math.round(d2(p.pos, home)), Math.round(d2(p.pos, center)),
      b?.currentGoal ?? '', b?.currentTarget ?? 0, tgt ? Math.round(d2(tgt.pos, p.pos)) : 0, tgt?.alive ? 1 : 0, tgt && s.sealed[tgt.island] ? 1 : 0, macro,
      w.seal, w.sealDead, w.sealMyKill, w.kill, w.death, w.sealedMe, w.buy, Math.round(w.hitOut), Math.round(w.hitIn),
      0, 0, 0, 0,
    ];
  }
  // Placement: the winner 1st; the rest by elimination time (later = better), still-in players (time cap) tied after the winner.
  const winner = snap.winner !== null && snap.winner > 0 ? snap.winner : null;
  const place = new Map<number, number>();
  const stillIn = snap.players.filter((p) => !p.eliminated && p.id !== winner).map((p) => p.id);
  if (winner) place.set(winner, 1);
  const base = winner ? 2 : 1;
  for (const id of stillIn) place.set(id, base);
  const out = [...elimOrder].reverse();
  out.forEach((id, k) => place.set(id, base + stillIn.length + k));
  const iP = COLS.indexOf('place'), iW = COLS.indexOf('win'), iE = COLS.indexOf('elim_at'), iD = COLS.indexOf('dur'), iId = COLS.indexOf('id');
  for (const r of rows) {
    const id = r[iId] as number;
    r[iP] = place.get(id) ?? n; r[iW] = id === winner ? 1 : 0; r[iE] = elimAt.has(id) ? r1(elimAt.get(id)!) : -1; r[iD] = r1(snap.time);
  }
  const replay = rec ? (await rec.finish()).bytes : null;
  m.dispose();
  return { spec, rows, replay, winner, time: snap.time, ticks, msPerTick, seals, elimOrder };
}

const csvCell = (v: string | number) => (typeof v === 'string' && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : String(v));

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}

async function bench() {
  const sizes = (arg('sizes', '2,4,8') as string).split(',').map(Number);
  const sec = Number(arg('sec', '120'));
  const games = Number(arg('games', '2'));
  const tier = arg('tier') as Difficulty | undefined;
  for (const n of sizes) {
    let ms = 0, ticks = 0, simSec = 0;
    for (let g = 0; g < games; g++) {
      const spec: GameSpec = { ...specOf(1000 + g), n, map: MAPS[g % 2], mode: 'same', tiers: Array(n).fill(tier ?? 'hard'), seed: 1000 + g, maxSec: sec };
      const o = await playGame(spec, { record: true, rows: true, maxSec: sec });
      ms += o.msPerTick * o.ticks; ticks += o.ticks; simSec += o.time;
    }
    const msTick = ms / ticks;
    console.log(JSON.stringify({ bench: 'rl-game', n, tier: tier ?? 'hard', games, simSec: Math.round(simSec), msPerTick: +msTick.toFixed(3), simSecPerWallSec: +(1000 / msTick / TICK_HZ).toFixed(1) }));
  }
}

async function worker() {
  const out = arg('out')!, index = Number(arg('index', '0')), of = Number(arg('of', '1')), seed0 = Number(arg('seed0', '1'));
  const deadline = Number(arg('deadline', String(Date.now() + 60_000))), maxGames = Number(arg('games', '1000000'));
  fs.mkdirSync(path.join(out, 'replays'), { recursive: true });
  const rowsFile = path.join(out, `rows-w${index}.csv.gz`), gamesFile = path.join(out, `games-w${index}.jsonl`);
  if (!fs.existsSync(rowsFile)) fs.writeFileSync(rowsFile, zlib.gzipSync(COLS.join(',') + '\n'));
  let played = 0;
  // Each game must fit before the deadline: estimate from the slowest game so far (8p, ~SD+180 s of sim).
  let worstWall = 0;
  for (let seed = seed0 + index; played < maxGames; seed += of) {
    if (Date.now() + worstWall * 1.2 > deadline) break;
    const spec = specOf(seed);
    const t0 = Date.now();
    const o = await playGame(spec, { record: true, rows: true });
    const wall = Date.now() - t0;
    worstWall = Math.max(worstWall, wall);
    fs.appendFileSync(rowsFile, zlib.gzipSync(o.rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n'));
    if (o.replay) fs.writeFileSync(path.join(out, 'replays', `${seed}.faereplay`), o.replay);
    fs.appendFileSync(gamesFile, JSON.stringify({ ...spec, winner: o.winner, winnerTier: o.winner ? spec.tiers[o.winner - 1] : null, time: Math.round(o.time), ticks: o.ticks, msPerTick: +o.msPerTick.toFixed(3), wallSec: Math.round(wall / 1000), seals: o.seals, rows: o.rows.length, elimOrder: o.elimOrder }) + '\n');
    played++;
    console.log(`[w${index}] seed ${seed} ${spec.n}p ${spec.mode} ${spec.map} → winner ${o.winner ?? '-'} at ${Math.round(o.time)} s, ${(wall / 1000).toFixed(0)} s wall, ${o.rows.length} rows`);
  }
  console.log(`[w${index}] done: ${played} games`);
}

async function run() {
  const out = arg('out')!, minutes = Number(arg('minutes', '300')), workers = Number(arg('workers', '3')), seed0 = arg('seed0', '1')!;
  const deadline = Date.now() + minutes * 60_000;
  const self = fileURLToPath(import.meta.url);
  const games = arg('games');
  const kids = Array.from({ length: workers }, (_, i) => new Promise<number>((res) => {
    const a = [self, 'worker', '--out', out, '--index', String(i), '--of', String(workers), '--seed0', seed0, '--deadline', String(deadline), ...(games ? ['--games', games] : [])];
    const c = spawn(process.execPath, [...process.execArgv, ...a], { stdio: 'inherit' });
    c.on('exit', (code) => res(code ?? 1));
  }));
  const codes = await Promise.all(kids);
  if (codes.some((c) => c !== 0)) { console.error(`run: worker exit codes ${codes.join(',')}`); process.exit(1); }
}

const cmd = process.argv[2];
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const f = cmd === 'bench' ? bench : cmd === 'worker' ? worker : cmd === 'run' ? run : null;
  if (!f) { console.error('usage: gen.ts bench|run|worker ...'); process.exit(2); }
  f().catch((e) => { console.error(e); process.exit(1); });
}
