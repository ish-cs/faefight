import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import { lane, laneAt, landEdge, navNodes } from '../../src/sim/bots/nav';
import { v3, yawOf } from '../../src/sim/vec';

// ffa8-mixed ×120 seed 283 (projudge r2, the worst freeze, 409 s): a PRO out on its own deckless bridge tip off @7's
// island (lane toward @2's), its bunker sealed (a swim = elimination), a rival 35 m off on the centre in sight the whole
// time, never shooting. That rival counted as danger, so the tip rule (walk back off a deckless tip) never ran. A foe
// across the water who can't walk to me and isn't hitting me is no danger to wait out: it walks back onto the island.
describe('a deckless bridge tip with a far foe in sight', () => {
  test('a sealed-out PRO walks back off the tip instead of standing there', async () => {
    const m = await Match.create({
      players: [{ name: 'a', isBot: true, difficulty: 'pro' }, ...Array.from({ length: 7 }, (_, i) => ({ name: 'h' + i, isBot: false }))],
      map: 'harbor', seed: 5,
    });
    m.tick(new Map());
    const nodes = navNodes(m.def.islands, m.def.center);
    const C = m.def.islands.length;
    // Seed 283's bridge: off island 6 toward island 1, ~68 m of decks (its tip 35 m from the centre), no way on.
    const l = lane(nodes, 6, 1), rotY = yawOf(l.dir), s0 = landEdge(nodes[6]) - 0.5 + 2;
    let last = s0;
    for (let s = s0; s < s0 + 68; s += 4) { const q = laneAt(l, s); m.debugPlacePiece('scaffold', v3(q.x, 2, q.z), rotY, 1); last = s; }
    const tip = laneAt(l, last + 1);
    // My bunker sealed by someone else's plates.
    for (let d = 0; d < 3; d++) m.debugPlugDoor(0, d, 2);
    m.debugGive(1, { cash: 18, pieces: { scaffold: 0 }, grapples: 3 });
    m.debugTeleport(1, v3(tip.x, 2.3, tip.z));
    // A rival on the centre's rim nearest the tip, across the water, standing still (humans don't shoot here).
    const cn = nodes[C], dx = tip.x - cn.center.x, dz = tip.z - cn.center.z, dl = Math.hypot(dx, dz);
    const foe = v3(cn.center.x + (dx / dl) * (cn.radius - 3), cn.groundY + 0.1, cn.center.z + (dz / dl) * (cn.radius - 3));
    m.debugSetTime(6 * 60);
    let off: number | null = null, sealed = false;
    let p = m.tick(new Map()).players.find((x) => x.id === 1)!;
    for (let i = 0; i < 30 * 90 && off === null; i++) {
      m.debugTeleport(4, foe);
      const s = m.tick(new Map());
      p = s.players.find((x) => x.id === 1)!;
      sealed ||= (p.doorsBlocked ?? 0) >= 3;
      if (!p.alive) break;
      if (Math.hypot(p.pos.x - tip.x, p.pos.z - tip.z) > 12) off = +s.time.toFixed(1);
    }
    m.dispose();
    expect(sealed, 'home sealed (the swim would be an elimination)').toBe(true);
    expect(p.alive).toBe(true);
    expect(off, `walked back off the tip (at ${p.pos.x.toFixed(1)}, ${p.pos.z.toFixed(1)})`).not.toBeNull();
  }, 180_000);
});
