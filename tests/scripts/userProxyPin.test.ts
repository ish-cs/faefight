import { describe, expect, test } from 'vitest';
import { pinnedProxyParams, UP_PARAMS } from '../../scripts/ci/measure';
import { Bot } from '../../src/sim/bots/bot';
import { DEFAULT_BOT_PARAMS, type BotParams } from '../../src/sim/bots/params';

// bot-measure *-userproxy: the UserProxy stands in for the user, so it must play the same whatever the bots' defaults
// are (a shared aim gain must not lift it too). Its params are pinned in measure.ts (UP_PARAMS).
describe('UserProxy pinned params', () => {
  /** Every numeric leaf of p changed (x → x·1.5 + 1; Infinity stays, so flip it to 7). */
  const perturbed = (p: unknown): unknown => {
    if (typeof p === 'number') return Number.isFinite(p) ? p * 1.5 + 1 : 7;
    if (Array.isArray(p)) return p.map(perturbed);
    if (p && typeof p === 'object') return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, perturbed(v)]));
    return p;
  };

  test('every bot knob is pinned (a new knob must be added to UP_PARAMS at the value that plays as main did)', () => {
    const { missing, unpinned } = pinnedProxyParams(DEFAULT_BOT_PARAMS);
    expect(unpinned).toEqual([]);
    expect(missing).toEqual([]);
  });

  test('the proxy params do not change when the bot defaults change', () => {
    const now = pinnedProxyParams(DEFAULT_BOT_PARAMS).params;
    const moved = perturbed(DEFAULT_BOT_PARAMS);
    expect(moved).not.toEqual(DEFAULT_BOT_PARAMS);
    expect(pinnedProxyParams(moved).params).toEqual(now);
  });

  test('the pin is frozen, its own copy, and a Bot plays with it', () => {
    expect(Object.isFrozen(UP_PARAMS)).toBe(true);
    const p = pinnedProxyParams(DEFAULT_BOT_PARAMS).params as BotParams;
    expect(p).not.toBe(DEFAULT_BOT_PARAMS);
    expect(p.drive).not.toBe(DEFAULT_BOT_PARAMS.drive);
    const bot = new Bot(1, 'hard', () => 0.5, undefined, p);
    expect((bot as unknown as { P: BotParams }).P).toBe(p);
  });

  test('a ref knob outside the pin is reported, and a pinned knob the ref lacks is reported', () => {
    const extra = structuredClone(DEFAULT_BOT_PARAMS) as unknown as { gunSkill: { hard: Record<string, number> } };
    extra.gunSkill.hard.newKnob = 3;
    expect(pinnedProxyParams(extra).unpinned).toEqual(['gunSkill.hard.newKnob']);
    expect(pinnedProxyParams(DEFAULT_BOT_PARAMS, { ...UP_PARAMS, 'drive.nope': 1 }).missing).toEqual(['drive.nope']);
  });
});
