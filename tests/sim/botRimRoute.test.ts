import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import { Nav, navNodes } from '../../src/sim/bots/nav';
import type { BotView } from '../../src/sim/bots/view';
import { v3 } from '../../src/sim/vec';

// Mixed ×120 seed 40 (strand r8): a PRO sealing @8's bunker was knocked back onto @8's island at 21.91 m from its centre
// (radius 22). nodeAt keeps 0.1 m in from the rim, so nav put it on no island; no lane runs there either, so routeTo
// returned null under every goal (seal, disengage, collect, bridge): 482 s stood at the rim.
describe('standing on an island rim (outside nodeAt, on its ground)', () => {
  test('a walk inland still routes, from every rim heading', async () => {
    const m = await Match.create({
      players: [{ name: 'a', isBot: true, difficulty: 'pro' }, ...Array.from({ length: 7 }, (_, i) => ({ name: 'h' + i, isBot: false }))],
      seed: 40,
    });
    try {
      m.tick(new Map());
      const nodes = navNodes(m.def.islands, m.def.center), n = nodes[7];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the match's own state and bot view of seat 1
      const M = m as any, me = M.s.players.get(1);
      let tried = 0;
      for (let k = 0; k < 16; k++) {
        const a = (k / 16) * 2 * Math.PI, r = n.radius - 0.09;
        const at = v3(n.center.x + Math.sin(a) * r, n.groundY, n.center.z + Math.cos(a) * r);
        m.debugTeleport(1, at);
        me.pos = { ...at }; me.vel = v3(0, 0, 0);
        const view = M.botView(me) as BotView;
        if (view.groundAt(at.x, at.z) === null) continue; // a rim spot over a cut-out
        tried++;
        const nav = new Nav();
        nav.begin(view);
        expect(nav.nodeAt(at), 'outside nodeAt').toBe(-1);
        const dest = v3(n.center.x + Math.sin(a) * 8, n.groundY, n.center.z + Math.cos(a) * 8);
        const wp = nav.routeTo(dest);
        expect(wp, `heading ${k}`).not.toBeNull();
        // ...inland, not out to sea.
        expect(Math.hypot(wp!.x - n.center.x, wp!.z - n.center.z)).toBeLessThan(r);
      }
      expect(tried).toBeGreaterThan(8);
    } finally { m.dispose(); }
  }, 60_000);
});
