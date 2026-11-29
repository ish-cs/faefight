/**
 * POST /api/commander   one PRO bot's state brief → {macro, target, why} from Groq, or 204 (no answer).
 * Env: GROQ_API_KEY (required; never sent to the client), GROQ_MODEL (optional, default openai/gpt-oss-20b),
 * LLM_COMMANDER_OFF=1 (kill switch: always 204). See api/_lib/commander.ts.
 */
import { handleCommander, DailyBudget } from './_lib/commander.js';
import { TokenBucket } from './_lib/ingest.js';

// Per IP: burst 3, then one call every 4 s (the client asks at most every 4 s per host).
const limiter = new TokenBucket(3, 1 / 4);
// Soft cap per instance at ~90% of the Groq free plan's daily limits for gpt-oss-20b (1K RPD, 200K TPD).
const budget = new DailyBudget(900, 180_000);

async function handle(req: Request): Promise<Response> {
  try {
    return await handleCommander(req, { env: process.env, limiter, budget, fetch });
  } catch (e) {
    console.error('[api/commander] failed', e);
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }
}

export const POST = handle;
export const GET = handle;
