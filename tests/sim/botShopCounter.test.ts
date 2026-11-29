import { describe, expect, test } from 'vitest';
import { nextPurchase, type Needs } from '../../src/sim/bots/plans';
import { Match } from '../../src/sim/match';
import { newPlayer } from '../../src/sim/player';
import type { Difficulty, PlayerState } from '../../src/sim/types';
import { v3 } from '../../src/sim/vec';

const stock = (p: PlayerState) =>
  JSON.stringify([p.inv.pieces, p.inv.medkits, p.inv.smokes, p.inv.flashes, Object.keys(p.inv.weapons), p.inv.grapples, p.inv.charges]);

/** Bot 1 starts at its own shop with `cash`: seconds of its first counter visit (within 3 m) and the buys made in it. */
async function firstVisit(difficulty: Difficulty, seed: number, cash: number) {
  const m = await Match.create({ players: [{ name: 'a', isBot: true, difficulty }, { name: 'b', isBot: false }], map: 'harbor', seed });
  m.tick(new Map());
  const shop = m.def.islands[0].shop;
  m.debugTeleport(1, v3(shop.x, m.def.islands[0].groundY + 0.1, shop.z));
  m.debugGive(1, { cash });
  let last = '', at = 0, buys = 0;
  for (let i = 0; i < 30 * 70; i++) {
    const p = m.tick(new Map()).players.find((x) => x.id === 1)!;
    const g = stock(p);
    if (last && g !== last) buys++;
    last = g;
    if (Math.hypot(p.pos.x - shop.x, p.pos.z - shop.z) <= 3) at += 1 / 30;
    else if (at > 1) break;
  }
  m.dispose();
  return { at, buys };
}

// Mixed x120 on cbccb655: Medium bots spent 40-47% of their alive time on the shop goal and Easy bots stood 55-66 s at
// the counter, one unit per BUY_GAP (replay de3d3d: a human sniped a bot at its counter twice). On a run the next buy
// goes at STACK_GAP.
describe('shop counter time', () => {
  test('a Medium bot with a long list clicks through it instead of standing half a minute at the counter', async () => {
    const { at, buys } = await firstVisit('medium', 4, 1500);
    // cbccb655: 14 buys in 30 s.
    expect(buys).toBeGreaterThanOrEqual(12);
    expect(at).toBeLessThan(16);
  }, 120_000);

  test('an Easy bot too, slower than Medium', async () => {
    const { at, buys } = await firstVisit('easy', 4, 1500);
    // cbccb655: 14 buys in 41 s.
    expect(buys).toBeGreaterThanOrEqual(12);
    expect(at).toBeLessThan(28);
  }, 120_000);
});

describe('shop order when hurt', () => {
  const hurtBuyer = (hp: number, cash = 2173) => {
    const p = newPlayer(1, 'p', false, 0, v3());
    p.inv.cash = cash;
    p.inv.weapons.smg = { mag: 30, spare: 60 };
    p.hotbar.splice(0, 2, 'pistol', 'smg');
    p.equipped = 'smg';
    p.hp = hp;
    return p;
  };
  const needs: Needs = { scaffolds: 12, kit: 3, charge: false, medkits: 3, build: { wood: 4 } };

  test('at 15 hp with no heal, a medkit comes before the decks even when the cash won\'t cover both', () => {
    // $250: 12 decks ($240) and a medkit ($75) don't both fit. Healthy, the decks go first (a crossing isn't held up).
    expect(nextPurchase(hurtBuyer(15, 250), needs, 'medium')).toBe('medkit');
    expect(nextPurchase(hurtBuyer(100, 250), needs, 'medium')).toBe('scaffold');
  });

  test('hurt, holding one heal of a stock of three: the next medkit still comes first', () => {
    const p = hurtBuyer(30);
    p.inv.medkits = 1;
    p.hotbar[2] = 'medkit';
    expect(nextPurchase(p, needs, 'medium')).toBe('medkit');
    p.inv.medkits = 3;
    expect(nextPurchase(p, needs, 'medium')).not.toBe('medkit');
  });
});
