import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import { v3 } from '../../src/sim/vec';

// ci/turret-r2 contest seed 289: a PRO with 9/9 hotbar slots (sandbags among them, no steel slot) went for the center's
// supply station for its steel, which needs a free slot: it never picked any up and stood there on $1000. The contest
// counts only the pieces I can take (a kind I hold, or a free slot): here it farms the gold station instead.
describe('a full hotbar at the center supply station', () => {
  test('a cut-off PRO with no slot for steel farms the gold instead of standing at the steel', async () => {
    const m = await Match.create({
      players: [{ name: 'a', isBot: true, difficulty: 'pro' }, ...Array.from({ length: 7 }, (_, i) => ({ name: 'h' + i, isBot: false }))],
      map: 'harbor', seed: 5,
    });
    m.tick(new Map());
    m.debugSetTime(5 * 60);
    m.debugGive(1, {
      cash: 1000, weapons: { pistol: { mag: 13, spare: 60 }, smg: { mag: 30, spare: 90 }, rifle: { mag: 25, spare: 75 } },
      pieces: { sandbags: 2, wood: 2, metal: 2 }, medkits: 1, grapples: 2, smokes: 1,
    });
    const s0 = m as unknown as { s: { players: Map<number, { hotbar: (string | null)[] }> }; center: { gold: number; bags: number; steel: number } };
    s0.s.players.get(1)!.hotbar.splice(0, 9, 'pistol', 'smg', 'rifle', 'sandbags', 'wood', 'metal', 'medkit', 'grapple', 'smoke');
    // Cut off on the center (its hooks can't reach home from any shore: botStrandedCenter), away from the barrels.
    m.debugTeleport(1, v3(-3, m.def.center.groundY + 0.05, -6));
    s0.center.gold = 0; s0.center.bags = 0; s0.center.steel = 3;
    let still = { x: -3, z: -6, t: 0 }, idle = 0, cash = 1000, earnAt = -99, farmed = 0, alive = true;
    for (let i = 0; i < 30 * 120; i++) {
      const s = m.tick(new Map());
      const p = s.players.find((x) => x.id === 1)!;
      const t = i / 30;
      if (p.alive && p.inv.cash > cash) { farmed += p.inv.cash - cash; earnAt = t; }
      cash = p.inv.cash;
      const earning = t - earnAt < 3.5;
      if (!p.alive || earning || Math.hypot(p.pos.x - still.x, p.pos.z - still.z) > 1) still = { x: p.pos.x, z: p.pos.z, t };
      idle = Math.max(idle, t - still.t);
      alive &&= p.alive;
    }
    const left = s0.center.steel;
    m.dispose();
    expect(left, 'the steel stays: no slot for it').toBeGreaterThan(0);
    expect(farmed).toBeGreaterThan(300);
    expect(idle).toBeLessThan(45);
    expect(alive).toBe(true);
  }, 120_000);
});
