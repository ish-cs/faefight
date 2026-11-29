/**
 * LLM commander proxy (bot-cognition spec §5, phase P6): one PRO bot's compact state brief in, one macro + a short
 * reason out. The client sends structured numbers/flags only; the prompt is rendered here, so there is no free-text
 * path from the client into the model. Self-contained (Vercel bundles api/ on its own: no imports from src/).
 *
 * Every failure is "no answer" for the client: 204 (kill switch, budget spent, upstream error/timeout, invalid model
 * output), 429 (rate limit) or 400/413 (bad brief). The game's code commander keeps playing in all of them.
 */
import { clientIp, json, readLimited, type TokenBucket } from './ingest.js';

/** Same list and order as src/sim/bots/intent.ts MACROS (tests/api/commander.test.ts checks they match). */
export const MACROS = ['push', 'sealNow', 'bankThenPush', 'disengageHeal', 'flank', 'rotate', 'regear', 'hold', 'hunt', 'thirdParty'] as const;
export type Macro = typeof MACROS[number];

export const MAX_BRIEF_BYTES = 2048;
export const MAX_RIVALS = 7;
export const MAX_WHY = 60;
/** Groq free plan (checked 2026-11-29, console.groq.com/docs/rate-limits): gpt-oss-20b 30 RPM, 1K RPD, 8K TPM, 200K TPD. */
export const DEFAULT_MODEL = 'openai/gpt-oss-20b';
export const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
/** Reasoning tokens count toward this; low effort uses a few dozen. */
export const MAX_COMPLETION_TOKENS = 300;
export const UPSTREAM_TIMEOUT_MS = 2500;

export type RivalBrief = {
  id: number; alive: boolean; out: boolean; respawn: number | null; sealed: boolean; trapped: boolean;
  reach: boolean; doors: number; busy: boolean; dist: number | null; hp: number | null; kills: number;
};
/** One bot's view (its own beliefs: no ground truth). */
export type CommanderBrief = {
  v: 1; id: number; t: number; storm: boolean; sd: boolean;
  hp: number; sh: number; cash: number; gun: boolean; kit: number; trapped: boolean;
  intruder: number | null; target: number | null; banks: boolean; plan: Macro | null;
  rivals: RivalBrief[];
};
export type CommanderAnswer = { macro: Macro; target: number | null; why: string };

const BRIEF_KEYS = ['v', 'id', 't', 'storm', 'sd', 'hp', 'sh', 'cash', 'gun', 'kit', 'trapped', 'intruder', 'target', 'banks', 'plan', 'rivals'];
const RIVAL_KEYS = ['id', 'alive', 'out', 'respawn', 'sealed', 'trapped', 'reach', 'doors', 'busy', 'dist', 'hp', 'kills'];

const isInt = (x: unknown, lo: number, hi: number) => Number.isInteger(x) && (x as number) >= lo && (x as number) <= hi;
const isNum = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
const isBool = (x: unknown) => typeof x === 'boolean';
const exactKeys = (o: object, keys: string[]) => { const k = Object.keys(o); return k.length === keys.length && k.every((x) => keys.includes(x)); };

/** The brief, or the reason it is refused. Strict: exact keys, bounded numbers. */
export function validateBrief(raw: unknown): CommanderBrief | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'brief must be an object';
  const b = raw as Record<string, unknown>;
  if (!exactKeys(b, BRIEF_KEYS)) return `brief keys must be exactly ${BRIEF_KEYS.join(',')}`;
  if (b.v !== 1) return 'v must be 1';
  if (!isInt(b.id, 1, 16)) return 'bad id';
  if (!isNum(b.t, 0, 7200)) return 'bad t';
  for (const k of ['storm', 'sd', 'gun', 'trapped', 'banks']) if (!isBool(b[k])) return `bad ${k}`;
  if (!isNum(b.hp, 0, 1000) || !isNum(b.sh, 0, 1000) || !isNum(b.cash, 0, 1e6)) return 'bad hp/sh/cash';
  if (!isInt(b.kit, 0, 99)) return 'bad kit';
  if (b.intruder !== null && !isInt(b.intruder, 1, 16)) return 'bad intruder';
  if (b.target !== null && !isInt(b.target, 1, 16)) return 'bad target';
  if (b.plan !== null && !(MACROS as readonly unknown[]).includes(b.plan)) return 'bad plan';
  if (!Array.isArray(b.rivals) || b.rivals.length > MAX_RIVALS) return `rivals must be an array of ≤ ${MAX_RIVALS}`;
  const ids = new Set<number>();
  for (const r of b.rivals as unknown[]) {
    if (!r || typeof r !== 'object' || !exactKeys(r, RIVAL_KEYS)) return `rival keys must be exactly ${RIVAL_KEYS.join(',')}`;
    const o = r as Record<string, unknown>;
    if (!isInt(o.id, 1, 16) || o.id === b.id || ids.has(o.id as number)) return 'bad rival id';
    ids.add(o.id as number);
    for (const k of ['alive', 'out', 'sealed', 'trapped', 'reach', 'busy']) if (!isBool(o[k])) return `bad rival ${k}`;
    if (o.respawn !== null && !isNum(o.respawn, 0, 600)) return 'bad rival respawn';
    if (!isInt(o.doors, 0, 16) || !isInt(o.kills, 0, 999)) return 'bad rival doors/kills';
    if (o.dist !== null && !isNum(o.dist, 0, 5000)) return 'bad rival dist';
    if (o.hp !== null && !isNum(o.hp, 0, 1000)) return 'bad rival hp';
  }
  return b as unknown as CommanderBrief;
}

export const SYSTEM_PROMPT = [
  'You command one bot in FAEFight, a free-for-all island shooter.',
  'Win: seal an enemy bunker (seal kit, best while they are dead and their doors are open), then kill sealed players: a sealed player who dies is out.',
  'Cash comes from your generator; banking carried cash keeps it safe. Storm = get into the ring. You see only what this bot knows.',
  'Macros: push (go fight/seal target), sealNow (seal target bunker now; needs kit>0 and target reachable), bankThenPush (bank carried cash first),',
  'disengageHeal (break off and heal), flank (approach target from another side), rotate (move into the safe ring), regear (shop for guns/kit),',
  'hold (defend home), hunt (chase a sealed/trapped rival to eliminate them), thirdParty (attack a rival busy in another fight).',
  'target = rival id the macro is about, or 0 for none. why = a short reason, at most 60 characters.',
  'Reply JSON only.',
].join(' ');

const yn = (x: boolean) => (x ? 'y' : 'n');
const n0 = (x: number) => Math.round(x);

/** The user message, rendered only from validated numbers/flags. */
export function renderPrompt(b: CommanderBrief): string {
  const lines = [
    `t=${n0(b.t)}s storm=${yn(b.storm)} suddenDeath=${yn(b.sd)}`,
    `me=${b.id} hp=${n0(b.hp)} shield=${n0(b.sh)} cash=${n0(b.cash)} gun=${yn(b.gun)} kit=${b.kit} shutIn=${yn(b.trapped)} banks=${yn(b.banks)}` +
      ` intruderOnMyIsland=${b.intruder ?? 'none'} currentTarget=${b.target ?? 'none'} codePlan=${b.plan ?? 'none'}`,
    'rivals:',
    ...b.rivals.map((r) => `  ${r.id}: ${r.out ? 'OUT' : r.alive ? 'alive' : `dead respawn~${n0(r.respawn ?? 0)}s`} sealed=${yn(r.sealed)} trapped=${yn(r.trapped)}` +
      ` reachable=${yn(r.reach)} openDoors=${r.doors} busy=${yn(r.busy)} dist=${r.dist === null ? '?' : `${n0(r.dist)}m`} hp=${r.hp === null ? '?' : n0(r.hp)} kills=${r.kills}`),
    'Pick one macro.',
  ];
  return lines.join('\n');
}

/** JSON schema for Groq strict structured output (all fields required, no extras). */
export const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    macro: { type: 'string', enum: [...MACROS] },
    target: { type: 'integer' },
    why: { type: 'string' },
  },
  required: ['macro', 'target', 'why'],
  additionalProperties: false,
} as const;

/** The model's answer, or why it is rejected. Re-checked here even under strict decoding. */
export function validateAnswer(raw: unknown, b: CommanderBrief): CommanderAnswer | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'answer must be an object';
  const a = raw as Record<string, unknown>;
  if (!exactKeys(a, ['macro', 'target', 'why'])) return 'answer keys must be exactly macro,target,why';
  if (!(MACROS as readonly unknown[]).includes(a.macro)) return `unknown macro ${String(a.macro).slice(0, 20)}`;
  if (!Number.isInteger(a.target)) return 'target must be an integer';
  const t = a.target as number;
  const rival = b.rivals.find((r) => r.id === t);
  if (t !== 0 && (!rival || rival.out)) return `target ${t} is not a live rival`;
  if (typeof a.why !== 'string') return 'why must be a string';
  const why = a.why.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_WHY);
  if (!why) return 'empty why';
  return { macro: a.macro as Macro, target: t === 0 ? null : t, why };
}

/** In-memory daily soft cap (per function instance), reset at 00:00 UTC like Groq's daily limits. */
export class DailyBudget {
  private day = '';
  requests = 0;
  tokens = 0;
  constructor(private maxRequests: number, private maxTokens: number, private now: () => number = Date.now) {}
  private roll() { const d = new Date(this.now()).toISOString().slice(0, 10); if (d !== this.day) { this.day = d; this.requests = 0; this.tokens = 0; } }
  canSpend(): boolean { this.roll(); return this.requests < this.maxRequests && this.tokens < this.maxTokens; }
  spend(tokens: number) { this.roll(); this.requests++; this.tokens += tokens; }
}

export type CommanderDeps = {
  env: { GROQ_API_KEY?: string; GROQ_MODEL?: string; LLM_COMMANDER_OFF?: string };
  limiter: TokenBucket;
  budget: DailyBudget;
  fetch: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
};

const noAnswer = (why: string) => {
  console.warn(`[api/commander] no answer: ${why}`);
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store', 'x-commander': why.slice(0, 60) } });
};

/** Browser calls carry Origin: only the game's own hosts (prod, its previews, local dev). Absent Origin is allowed (same-origin tools). */
export function originAllowed(origin: string | null): boolean {
  if (!origin) return true;
  let host: string;
  try { host = new URL(origin).hostname; } catch { return false; }
  return host === 'localhost' || host === '127.0.0.1' || host === 'faefight.vercel.app' || /^faefight-[a-z0-9-]+\.vercel\.app$/.test(host);
}

export async function handleCommander(req: Request, deps: CommanderDeps): Promise<Response> {
  if (req.method !== 'POST') return json(405, { error: 'POST only' });
  if (!originAllowed(req.headers.get('origin'))) return json(403, { error: 'origin not allowed' });
  const off = deps.env.LLM_COMMANDER_OFF;
  if (off && off !== '0' && off !== 'false') return noAnswer('kill switch');
  if (!deps.env.GROQ_API_KEY) return noAnswer('no key configured');
  if (!deps.limiter.take(clientIp(req))) return json(429, { error: 'rate limited' });
  const bytes = await readLimited(req, MAX_BRIEF_BYTES);
  if (!bytes) return json(413, { error: `brief over ${MAX_BRIEF_BYTES} bytes` });
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder().decode(bytes)); } catch { return json(400, { error: 'brief is not JSON' }); }
  const brief = validateBrief(raw);
  if (typeof brief === 'string') return json(400, { error: brief });
  if (!deps.budget.canSpend()) return noAnswer('daily budget spent');

  const model = deps.env.GROQ_MODEL || DEFAULT_MODEL;
  const now = deps.now ?? Date.now;
  const t0 = now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), deps.timeoutMs ?? UPSTREAM_TIMEOUT_MS);
  let res: Response;
  try {
    res = await deps.fetch(GROQ_URL, {
      method: 'POST',
      signal: ctl.signal,
      headers: { authorization: `Bearer ${deps.env.GROQ_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: renderPrompt(brief) }],
        temperature: 0.2,
        max_completion_tokens: MAX_COMPLETION_TOKENS,
        reasoning_effort: 'low',
        include_reasoning: false,
        response_format: { type: 'json_schema', json_schema: { name: 'macro_choice', strict: true, schema: ANSWER_SCHEMA } },
      }),
    });
  } catch (e) {
    return noAnswer(ctl.signal.aborted ? 'upstream timeout' : `upstream fetch failed: ${(e as Error)?.message ?? e}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    deps.budget.spend(0);
    // Groq's error code only (e.g. json_validate_failed, rate_limit_exceeded): never the request or its headers.
    let code = '';
    try { const e = await res.json() as { error?: { code?: unknown; type?: unknown } }; code = String(e.error?.code ?? e.error?.type ?? '').slice(0, 40); } catch { /* not JSON */ }
    return noAnswer(`upstream ${res.status}${code ? ` ${code}` : ''}`);
  }
  let body: { choices?: { message?: { content?: string } }[]; usage?: { total_tokens?: number } };
  try { body = await res.json(); } catch { return noAnswer('upstream body is not JSON'); }
  deps.budget.spend(body.usage?.total_tokens ?? MAX_COMPLETION_TOKENS);
  let parsed: unknown;
  try { parsed = JSON.parse(body.choices?.[0]?.message?.content ?? ''); } catch { return noAnswer('model output is not JSON'); }
  const ans = validateAnswer(parsed, brief);
  if (typeof ans === 'string') return noAnswer(`model output rejected: ${ans}`);
  return json(200, { ...ans, ms: Math.round(now() - t0), model, tokens: body.usage?.total_tokens ?? null });
}
