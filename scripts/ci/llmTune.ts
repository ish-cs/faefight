/// <reference types="node" />
/**
 * LLM brain v2 PoC (docs/superpowers/specs/2026-11-29-llm-brain-v2.md): the LLM as an OFFLINE designer. It reads a
 * digest of headless games plus the replay-diagnosed weaknesses, proposes small BotParams patches with a hypothesis
 * each, and the deterministic sim decides (head-to-head vs the defaults: measure.ts params file `"h2h": true`).
 * A random-perturbation arm with the same key budget is the control: the LLM must beat blind search to earn its keep.
 *
 *   tsx scripts/ci/llmTune.ts digest  --in <shard.json...> --out digest.json
 *   tsx scripts/ci/llmTune.ts propose --digest digest.json --out <dir> [--history history.json] [--n 4] [--gen 1]
 *   tsx scripts/ci/llmTune.ts random  --out <dir> [--n 4] [--seed 1] [--gen 1]
 *   tsx scripts/ci/llmTune.ts score   --in <shard.json...>       (candidate share per params file label)
 *
 * propose needs GROQ_API_KEY in the env (never printed, never written). Model: LLM_TUNE_MODEL (default
 * openai/gpt-oss-120b; Groq free tier 1K RPD / 8K TPM, so the prompt is kept under ~5K tokens).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_BOT_PARAMS, PARAM_RANGES, flattenParams } from '../../src/sim/bots/params';
import { placements, type GameOut } from './measure';

const TIERS = ['easy', 'medium', 'hard', 'pro'];
const GROUPS = ['drive.', 'discipline.', 'strength.', 'heal.', 'vault.'];
const MAX_KEYS = 4;
const MODEL = process.env.LLM_TUNE_MODEL || 'openai/gpt-oss-120b';

/** Weaknesses found by hand in the user's replays (r8beb1e, rde3d3d, bot-cognition live notes). */
const REPLAY_WEAKNESSES = [
  'does not track an intruder on its own island (forgets them, goes shopping or to the generator)',
  'leaves home while a rival is sealing / about to seal its bunker',
  'shops with an intruder nearby',
  'plinks at hopeless ranges across water instead of closing in or doing something useful',
  'hoards cash (banked or carried) instead of converting it into a seal kit / push',
  '1v1 stalemates: both bots wait, nobody pushes until sudden death',
];

function arg(name: string, def?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (def !== undefined) return def;
  throw new Error(`llmTune: --${name} is required`);
}
function args(name: string): string[] {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) throw new Error(`llmTune: --${name} is required`);
  const out: string[] = [];
  for (let j = i + 1; j < process.argv.length && !process.argv[j].startsWith('--'); j++) out.push(process.argv[j]);
  return out;
}
const readGames = (files: string[]): GameOut[] => files.flatMap((f) => {
  const j = JSON.parse(fs.readFileSync(f, 'utf8')) as { games?: GameOut[] };
  if (!Array.isArray(j.games)) throw new Error(`llmTune: ${f} has no games[]`);
  return j.games;
});
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const r2 = (x: number) => Math.round(x * 100) / 100;

// ---------- digest: what an analyst would read off the games ----------

export function digest(games: GameOut[]) {
  const by: Record<string, Record<string, number[]>> = {};
  const push = (sc: string, k: string, v: number | undefined | null) => { if (v === undefined || v === null || !Number.isFinite(v)) return; ((by[sc] ??= {})[k] ??= []).push(v); };
  for (const g of games) {
    const pl = placements(g);
    push(g.scenario, 'decisive', g.decisive ? 1 : 0);
    push(g.scenario, 'endMin', g.time / 60);
    push(g.scenario, 'firstSealMin', g.firstSeal === null ? null : g.firstSeal / 60);
    push(g.scenario, 'deadAirSec', g.deadAir);
    g.seats.forEach((s, i) => {
      const t = `${g.scenario}/${s.difficulty}`;
      const hd = s.hitDists ?? [];
      push(t, 'place', pl[i]);
      push(t, 'kills', s.kills); push(t, 'deaths', s.deaths); push(t, 'seals', s.seals);
      push(t, 'idleHomeSec', s.idleHome); push(t, 'longestHomeIdleSec', s.longestHomeIdle);
      push(t, 'frozenMaxSec', (s as { frozenMax?: number }).frozenMax);
      push(t, 'hitsBeyond35mShare', hd.length ? hd.filter((d) => d > 35).length / hd.length : null);
      push(t, 'healsUsedMidFight', s.healsUsedFight); push(t, 'lowHpDeathsWithHealUnused', s.lowHpDeaths);
      push(t, 'bankedTotal', s.banked); push(t, 'attackShare', s.aliveSec ? s.attackSec / s.aliveSec : null);
    });
  }
  const out: Record<string, Record<string, number>> = {};
  for (const [k, m] of Object.entries(by)) out[k] = Object.fromEntries(Object.entries(m).map(([kk, v]) => [kk, r2(mean(v))]));
  return { games: games.length, scenarios: [...new Set(games.map((g) => g.scenario))], stats: out };
}

// ---------- the search space the LLM sees ----------

/** One-line docs per param name, from the `- name / other: text` bullets in params.ts' doc comments. */
function paramDocs(): Record<string, string> {
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../../src/sim/bots/params.ts'), 'utf8');
  const docs: Record<string, string> = {};
  const lines = src.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\*\s+-\s+([\w ,/.]+?):\s+(.*)$/.exec(lines[i]);
    if (!m) continue;
    let text = m[2];
    for (let j = i + 1; j < lines.length && /^\s*\*\s{2,}\S/.test(lines[j]) && !/^\s*\*\s+-\s/.test(lines[j]); j++) text += ' ' + lines[j].replace(/^\s*\*\s+/, '');
    for (const n of m[1].split(/\s*[,/]\s*/)) if (/^\w+$/.test(n) && !docs[n]) docs[n] = text.slice(0, 150);
  }
  return docs;
}

export function searchSpace(): { key: string; v: number; lo: number; hi: number; doc: string }[] {
  const flat = flattenParams(DEFAULT_BOT_PARAMS), docs = paramDocs();
  return Object.keys(PARAM_RANGES).filter((k) => GROUPS.some((g) => k.startsWith(g))).flatMap((k) => {
    const seg = k.split('.'), last = seg[seg.length - 1];
    if (TIERS.includes(last) && last !== 'hard') return [];
    const name = TIERS.includes(last) ? seg[seg.length - 2] : last;
    const doc = docs[name];
    if (!doc) return [];
    const [lo, hi] = PARAM_RANGES[k];
    return [{ key: k, v: flat[k], lo, hi, doc }];
  });
}

export type Candidate = { label: string; why: string; target: string; patch: Record<string, number> };

/** Keys must be in the search space; values are clamped into the box. Throws on an empty or unknown patch. */
export function validate(patch: Record<string, number>, space = searchSpace()): Record<string, number> {
  const box = new Map(space.map((s) => [s.key, s]));
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(patch).slice(0, MAX_KEYS)) {
    const s = box.get(k);
    if (!s) throw new Error(`llmTune: ${k} is not in the search space`);
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`llmTune: ${k} = ${v} is not a number`);
    out[k] = Math.min(s.hi, Math.max(s.lo, v));
  }
  if (!Object.keys(out).length) throw new Error('llmTune: empty patch');
  return out;
}

function writeCands(dir: string, cands: Candidate[]) {
  fs.mkdirSync(dir, { recursive: true });
  for (const c of cands) fs.writeFileSync(path.join(dir, `${c.label}.json`), JSON.stringify({ h2h: true, label: c.label, why: c.why, target: c.target, params: c.patch }, null, 1));
  fs.writeFileSync(path.join(dir, 'candidates.json'), JSON.stringify(cands, null, 1));
  for (const c of cands) console.log(`${c.label}: ${JSON.stringify(c.patch)} — ${c.why}`);
}

// ---------- LLM proposals ----------

const SYSTEM = `You are a senior game-AI designer tuning the HARD-tier bot of FAEFight, a 3D island battle royale (8-player FFA
or 1v1). Each player owns an island with a bunker (respawn point), a generator (income) and a vault (bank). Players buy
guns, bridges, walls, heals and seal kits at a shop. Elimination = seal a rival's bunker door, then kill them (no respawn).
Sudden death at 15:00. Strong human play: track intruders, defend home while being sealed, seal THEN kill, heal mid-fight
behind cover, convert cash into kits and pushes, never plink at hopeless ranges, break 1v1 stalemates.
You change only numeric parameters of the hand-written bot brain. Each candidate: at most ${MAX_KEYS} keys, values inside
[lo,hi]. Candidates must be DIFFERENT hypotheses (different weakness or mechanism), each falsifiable by the sim.
Patched Hard bots will play head-to-head against unpatched Hard bots; the score is the patched bot's win share.`;

function prompt(dg: unknown, history: unknown[], n: number): string {
  const space = searchSpace();
  const rows = space.map((s) => `${s.key}=${r2(s.v)} [${s.lo},${s.hi}] ${s.doc}`).join('\n');
  return [
    `Digest of headless games on the current defaults (means; 1v1-hard = Hard vs Hard, ffa8-mixed = 2 of each tier; place 1 = best):`,
    JSON.stringify(dg),
    `Weaknesses diagnosed in replays of the bots vs the human:\n- ${REPLAY_WEAKNESSES.join('\n- ')}`,
    history.length ? `Earlier candidates, best first, with their measured head-to-head win share vs defaults (0.5 = no change; ±0.1 is noise) and what their patched bots' stats did vs the defaults' (moved = whether the targeted stat moved as hypothesised):\n${JSON.stringify(history)}\nLearn from this: random probes are real evidence too. Spend half the candidates refining the best patches so far (any arm: combine them, push their values further), half on new mechanisms. Never repeat a patch.` : '',
    `Tunable parameters (key=default [lo,hi] meaning):\n${rows}`,
    `Propose ${n} candidates. For each: label (short id), why (<=200 chars: weakness → mechanism → expected effect), target (the digest stat you expect to move), patch.`,
  ].filter(Boolean).join('\n\n');
}

async function propose() {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('llmTune propose: GROQ_API_KEY is not set');
  const dg = JSON.parse(fs.readFileSync(arg('digest'), 'utf8'));
  const hf = process.argv.includes('--history') ? arg('history') : null;
  const history = hf ? JSON.parse(fs.readFileSync(hf, 'utf8')) as unknown[] : [];
  const n = Number(arg('n', '4')), gen = arg('gen', '1');
  const user = prompt(dg, history, n);
  console.log(`llmTune: prompt ≈ ${Math.round((SYSTEM.length + user.length) / 4)} tokens, ${searchSpace().length} keys, model ${MODEL}`);
  const schema = {
    type: 'object', additionalProperties: false, required: ['candidates'],
    properties: { candidates: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['label', 'why', 'target', 'patch'],
      properties: {
        label: { type: 'string' }, why: { type: 'string' }, target: { type: 'string' },
        patch: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['key', 'value'], properties: { key: { type: 'string' }, value: { type: 'number' } } } },
      },
    } } },
  };
  let res: Response | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }],
        response_format: { type: 'json_schema', json_schema: { name: 'candidates', strict: true, schema } },
        reasoning_effort: 'medium', include_reasoning: false, max_completion_tokens: 4200, temperature: 0.8,
      }),
    });
    // 400 json_validate_failed with an empty failed_generation: the reasoning ate the completion budget; retry once.
    if (res.status === 400 && attempt === 0 && (await res.clone().text()).includes('json_validate_failed')) { console.log('llmTune: json_validate_failed, retrying'); continue; }
    if (res.status !== 429) break;
    const wait = Math.min(70, Number(res.headers.get('retry-after')) || 20);
    console.log(`llmTune: 429, waiting ${wait} s`);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
  if (!res || !res.ok) throw new Error(`llmTune: Groq ${res?.status}: ${(await res?.text())?.slice(0, 300)}`);
  const j = await res.json() as { choices: { message: { content: string } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
  console.log(`llmTune: usage ${JSON.stringify(j.usage)}`);
  const raw = JSON.parse(j.choices[0].message.content) as { candidates: { label: string; why: string; target: string; patch: { key: string; value: number }[] }[] };
  const space = searchSpace();
  const cands: Candidate[] = [];
  raw.candidates.slice(0, n).forEach((c, i) => {
    try {
      const patch = validate(Object.fromEntries(c.patch.map((p) => [p.key, p.value])), space);
      const seen = history.some((h) => JSON.stringify((h as { patch?: unknown }).patch) === JSON.stringify(patch));
      if (seen) throw new Error(`repeats an earlier patch ${JSON.stringify(patch)}`);
      cands.push({ label: `g${gen}-llm${i + 1}`, why: `${c.label}: ${c.why}`.slice(0, 260), target: c.target, patch });
    } catch (e) { console.log(`llmTune: dropped candidate ${i + 1} (${(e as Error).message})`); }
  });
  if (!cands.length) throw new Error('llmTune: no valid candidate');
  writeCands(arg('out'), cands);
}

/** The control arm: same key budget, keys and values drawn at random (±35% of the box around the default). */
function random() {
  let s = Number(arg('seed', '1')) >>> 0;
  const rnd = () => { // mulberry32
    s = (s + 0x6d2b79f5) >>> 0; let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const space = searchSpace(), n = Number(arg('n', '4')), gen = arg('gen', '1');
  const cands: Candidate[] = [];
  for (let i = 0; i < n; i++) {
    const k = 1 + Math.floor(rnd() * MAX_KEYS), patch: Record<string, number> = {};
    while (Object.keys(patch).length < k) {
      const p = space[Math.floor(rnd() * space.length)];
      patch[p.key] = r2(p.v + (rnd() * 2 - 1) * 0.35 * (p.hi - p.lo));
    }
    cands.push({ label: `g${gen}-rnd${i + 1}`, why: 'random control', target: '-', patch: validate(patch, space) });
  }
  writeCands(arg('out'), cands);
}

// ---------- scoring: the sim is the judge ----------

/** Per shard file: the patched seats' share (1v1: wins, a no-winner game counts half; FFA: mean place vs the defaults). */
export function score(games: GameOut[]) {
  const wins: number[] = [], pPlace: number[] = [], dPlace: number[] = [];
  for (const g of games) {
    if (!g.h2h) throw new Error(`llmTune score: ${g.scenario} seed ${g.seed} is not an h2h game`);
    if (g.seats.length === 2) wins.push(g.winner === null ? 0.5 : g.h2h.includes(g.winner - 1) ? 1 : 0);
    else { const pl = placements(g); g.seats.forEach((_, i) => (g.h2h!.includes(i) ? pPlace : dPlace).push(pl[i])); }
  }
  const share = mean(wins), se = Math.sqrt(Math.max(share * (1 - share), 0.01) / Math.max(1, wins.length));
  return { n: wins.length, share: r2(share), se: r2(se), ffaGames: pPlace.length ? games.length - wins.length : 0, placePatched: r2(mean(pPlace)), placeDefault: r2(mean(dPlace)) };
}

const cmd = process.argv[2];
if (cmd === 'digest') {
  const d = digest(readGames(args('in')));
  fs.writeFileSync(arg('out'), JSON.stringify(d, null, 1));
  console.log(JSON.stringify(d));
} else if (cmd === 'propose') {
  await propose();
} else if (cmd === 'random') {
  random();
} else if (cmd === 'score') {
  for (const f of args('in')) console.log(`${path.basename(f)}: ${JSON.stringify(score(readGames([f])))}`);
} else if (cmd === 'space') {
  const sp = searchSpace();
  console.log(`${sp.length} keys, ≈${Math.round(sp.map((s) => s.key.length + s.doc.length + 20).reduce((a, b) => a + b, 0) / 4)} tokens`);
} else if (cmd) {
  throw new Error(`llmTune: unknown command ${cmd}`);
}
