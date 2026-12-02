import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import { lane, laneAt, navNodes } from '../../src/sim/bots/nav';
import { PIECES } from '../../src/sim/constants';
import { v3, yawOf } from '../../src/sim/vec';

// bot-measure ffa8-mixed seed 43 p1 (PRO, 428 s): bridging home → centre it hooked the last 12 m onto the centre with
// 4 decks still to lay, spent those decks on bridges toward three rivals, and was cut off: no walk home, no shop, the
// island beyond hook reach (69 m). Its own bridge's end was 12 m off the centre's shore, in hook reach, and walkable
// home. It farmed the gold 7+ min. A cut-off player with a hook hooks onto the end of its own bridge and walks home.
describe('cut off on the center, my own unfinished bridge home in hook reach', () => {
  test('a PRO hooks onto its bridge end and gets home instead of farming the centre', async () => {
    const m = await Match.create({
      players: [{ name: 'a', isBot: true, difficulty: 'pro' }, ...Array.from({ length: 7 }, (_, i) => ({ name: 'h' + i, isBot: false }))],
      map: 'harbor', seed: 5,
    });
    const s0 = m.tick(new Map());
    const homeIdx = s0.players.find((p) => p.id === 1)!.island;
    const nodes = navNodes(m.def.islands, m.def.center);
    const C = m.def.islands.length, home = m.def.islands[homeIdx], cr = nodes[C].radius;
    const l = lane(nodes, homeIdx, C);
    // Decks from my shore to 12 m short of the centre's edge.
    for (let s = home.radius - 1; s < l.length - cr - 12; s += PIECES.scaffold.d) {
      const p = laneAt(l, s);
      m.debugPlacePiece('scaffold', v3(p.x, home.groundY - PIECES.scaffold.h, p.z), yawOf(l.dir), 1);
    }
    m.debugSetTime(5 * 60);
    m.debugGive(1, { grapples: 1, cash: 1500 });
    m.debugTeleport(1, v3(-3, m.def.center.groundY + 0.05, -6));
    let homeAt = -1, alive = true;
    for (let i = 0; i < 30 * 90 && homeAt < 0; i++) {
      const s = m.tick(new Map());
      const p = s.players.find((x) => x.id === 1)!;
      alive &&= p.alive;
      if (p.alive && Math.hypot(p.pos.x - home.center.x, p.pos.z - home.center.z) < home.radius - 1) homeAt = i / 30;
    }
    m.dispose();
    expect(alive, 'no swim into the water').toBe(true);
    expect(homeAt, 'never got home').toBeGreaterThanOrEqual(0);
  }, 120_000);
});
