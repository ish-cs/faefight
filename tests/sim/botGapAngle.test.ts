import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import { lane, laneAt, landEdge, navNodes } from '../../src/sim/bots/nav';
import { v3, yawOf } from '../../src/sim/vec';

// The angle sweep (vault agent's nav study, 2026-12-01; coordinator: the "gap counted walkable but never crossed"
// freeze). The same layout as botGapWalk with the crossing deck at other angles and gaps just under STEP_GAP: nav
// should count a 1.45 m gap as walked across, but its float steps stopped at 1.38 m: the bridge ended at the tip, no
// deck fit past it (the crossing deck is in the way) and the bot stood there. At 20 / 160 deg the lane meets the
// crossing deck's end, a real 2.1 m gap: no deck fits and no walk crosses it, but a running jump does (nav.leapAcross).
// Before the fix the bot never crossed at any of these.
describe('a bridge tip a near-STEP_GAP gap from a crossing bridge at an angle', () => {
  for (const [g, deg] of [[1.45, 45], [1.45, 68], [1.45, 90], [1.45, 135], [1.3, 20], [1.3, 160]]) test(`a PRO bridging to the center gets past a ${g} m gap (far deck at ${deg} deg): no freeze, no drop`, async () => {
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
    const cross = laneAt(l, last + 2 + g + (deg === 0 ? 2 : 1 / Math.abs(Math.sin(phi))));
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
    console.log(`gap ${g} m @ ${deg} deg: crossed ${crossed} s, edgeMax ${edgeMax.toFixed(1)} s, drowned ${JSON.stringify(drowned)}`);
    expect(drowned).toEqual([]);
    expect(crossed).not.toBeNull();
    expect(edgeMax).toBeLessThan(5);
  }, 180_000);
});
