import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import { lane, laneAt, landEdge, navNodes } from '../../src/sim/bots/nav';
import { v3, yawOf } from '../../src/sim/vec';

// ffa8-mixed seed 2, 499 s (vault-inside r2/r3 CI): a PRO on its bridge goal walked west off the tip of its bridge at
// x 41.2 toward a crossing bridge ~1.4 m away (decks at ~68 deg to its lane). Nav walks a gap up to STEP_GAP (1.5 m), so
// the edge guard (safeDir) let it on; but it walked, sights up on a far foe (3.75 m/s), and walking the capsule eases
// down off the near edge and the far deck's face catches it under its lip. Measured (nav.ts WALK_GAP): a walk crosses
// 1.35 m but drops into 1.5 m as often as not; a sprint crosses 2.2 m. Now a bot sprints a gap wider than WALK_GAP
// (sights down). Here the same layout, far deck across at 68 / 90 deg or end-on, storm prep (bridge to the center),
// a human far off in sight: the bot crosses, never drops in, never stands at the edge (before: drowned or stuck).
describe('a bridge tip a short gap from a crossing bridge', () => {
  for (const [g, deg] of [[1.2, 68], [1.3, 68], [1.2, 90], [1.3, 90], [1.3, 0]]) test(`a PRO bridging to the center crosses a ${g} m gap (far deck at ${deg} deg) without dropping in`, async () => {
    const m = await Match.create({ players: [{ name: 'a', isBot: true, difficulty: 'pro' }, { name: 'b', isBot: false }], map: 'harbor', seed: 3 });
    m.tick(new Map());
    const nodes = navNodes(m.def.islands, m.def.center);
    const C = m.def.islands.length;
    const l = lane(nodes, 0, C);
    const rotY = yawOf(l.dir);
    const s0 = landEdge(nodes[0]) - 0.5 + 2, end = l.length - landEdge(nodes[C]);
    let last = s0;
    for (let s = s0; s < s0 + (end - s0) / 2; s += 4) { const c = laneAt(l, s); m.debugPlacePiece('scaffold', v3(c.x, 2, c.z), rotY, 1); last = s; }
    // The crossing deck: its near face `g` beyond my tip along the lane (end-on: 2 m from its centre; across: 1 / sin).
    const phi = deg * Math.PI / 180;
    const cross = laneAt(l, last + 2 + g + (deg === 0 ? 2 : 1 / Math.sin(phi)));
    m.debugPlacePiece('scaffold', v3(cross.x, 2, cross.z), rotY + phi, 2);
    m.debugTeleport(2, v3(m.def.islands[1].center.x, m.def.islands[1].groundY + 0.1, m.def.islands[1].center.z));
    m.debugGive(1, { cash: 0, pieces: { scaffold: 4 } });
    m.debugSetTime(13 * 60 + 40);
    const drowned: number[] = [];
    let crossed: number | null = null, edge = 0, edgeMax = 0;
    const tip = laneAt(l, last + 2);
    for (let i = 0; i < 30 * 60; i++) {
      const s = m.tick(new Map());
      for (const e of s.events) if (e.type === 'kill' && e.data.victim === 1 && e.data.inWater) drowned.push(+s.time.toFixed(1));
      const p = s.players.find((x) => x.id === 1)!;
      const along = (p.pos.x - tip.x) * l.dir.x + (p.pos.z - tip.z) * l.dir.z;
      if (p.alive && crossed === null && along > g + 0.5 && p.pos.y > 2.1) crossed = +s.time.toFixed(1);
      edge = p.alive && Math.hypot(p.pos.x - tip.x, p.pos.z - tip.z) < 1.5 ? edge + 1 / 30 : 0;
      edgeMax = Math.max(edgeMax, edge);
    }
    m.dispose();
    expect(drowned).toEqual([]);
    expect(crossed).not.toBeNull();
    expect(edgeMax).toBeLessThan(5);
  }, 180_000);
});
