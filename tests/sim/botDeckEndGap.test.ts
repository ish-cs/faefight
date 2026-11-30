import { describe, expect, test } from 'vitest';
import { Bot } from '../../src/sim/bots/bot';
import { DEFAULT_BOT_PARAMS } from '../../src/sim/bots/params';
import { Match } from '../../src/sim/match';
import { Nav, lane, laneAt, landEdge, navNodes } from '../../src/sim/bots/nav';
import { mulberry32 } from '../../src/sim/rng';
import type { BotView } from '../../src/sim/bots/view';
import type { Vec3 } from '../../src/sim/types';
import { v3, yawOf } from '../../src/sim/vec';

// Mixed ×120 seed 49 (vault-inside r7a3; the same strand on r4-r7 at the same spot): a PRO finished its bridge to @6's
// island (harbor, node 0 → 5) with the last deck ~1.5 m short of the shore. Nav calls a gap up to STEP_GAP walked
// across, so the bridge read as complete and every goal (seal @6, collect, attack) walked at the shore. safeDir only lets
// a walk through where the body's edges cross too: from the tip a ~14° window (61-74°), which its 23° detour steps jumped
// over from the 54° walk, so it returned null every tick; and the tip rescue headed for the nearest end (@6: the same held
// walk). 7:47 to the end of the game on the deck end, 3 decks in hand. Fixed three ways (each a judgement, not a rule):
// the half-step detours find the window; held with none, a jump that comes down on land beyond (nav.landsAcross); and
// the tip rescue passes over an end it was held short of, for the other end (back along the bridge).

const TIP = v3(51.356411, 2.220102, 67.286064); // where it stood (full precision from the game)
const heading = (deg: number) => v3(Math.sin(deg * Math.PI / 180), 0, Math.cos(deg * Math.PI / 180));

/** The seed-49 bridge as the bot laid it (decks 4 m apart, the last at s 167.79), the bot on its far end. */
async function deckEnd(opts: { makeBot?: (id: number, d: 'pro', rng: () => number) => Bot } = {}) {
  const m = await Match.create({
    players: [{ name: 'a', isBot: true, difficulty: 'pro' }, ...Array.from({ length: 7 }, (_, i) => ({ name: 'h' + i, isBot: false }))],
    seed: 49,
  }, opts.makeBot ? { makeBot: opts.makeBot as never } : undefined);
  m.tick(new Map());
  const nodes = navNodes(m.def.islands, m.def.center);
  const l = lane(nodes, 0, 5), rotY = yawOf(l.dir);
  for (let s = 167.794; s >= landEdge(nodes[0]) + 1.5; s -= 4) { const q = laneAt(l, s); m.debugPlacePiece('scaffold', v3(q.x, 2, q.z), rotY, 0); }
  m.tick(new Map());
  // Standing where it stood (no tick after: the bot would walk off).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the match's own state and bot view of seat 1
  const M = m as any, me = M.s.players.get(1);
  m.debugTeleport(1, TIP);
  me.pos = { ...TIP }; me.vel = v3(0, 0, 0);
  const view = M.botView(me) as BotView;
  return { m, view, nodes };
}

describe('stranded at a deck end facing a short gap to the shore (mixed ×120 seed 49)', () => {
  test('safeDir finds the narrow way across that its coarse detours step over; with none, a jump lands beyond', async () => {
    const { m, view } = await deckEnd();
    try {
      expect(view.groundAt(TIP.x, TIP.z)).not.toBeNull();
      const nav = new Nav();
      nav.begin(view);
      const want = heading(54); // the held walk toward @6's bunker
      const d = nav.safeDir(want);
      expect(d, 'a heading off the deck end').not.toBeNull();
      const deg = Math.atan2(d!.x, d!.z) * 180 / Math.PI;
      expect(deg).toBeGreaterThan(58);
      expect(deg).toBeLessThan(77);
      // The jump: toward the shore it lands beyond the gap; along the deck (back home) it isn't one (lands on the deck);
      // out to sea, nothing to land on.
      expect(nav.landsAcross(want, true)).toBe(true);
      expect(nav.landsAcross(heading(247.5), true)).toBe(false);
      expect(nav.landsAcross(heading(160), true)).toBe(false);
    } finally { m.dispose(); }
  }, 60_000);

  test('a goal walk held at the tip gets onto the shore (real movement, the seed-49 spot)', async () => {
    const goal = v3(TIP.x + 20 * Math.sin(54 * Math.PI / 180), 2, TIP.z + 20 * Math.cos(54 * Math.PI / 180));
    const { m, nodes } = await deckEnd({
      makeBot: (id, d, rng) => {
        const b = new Bot(id, d, rng);
        // The goal, whatever it is, walks at @6's island (seal / collect / attack did, 54° from the tip).
        (b as unknown as Record<string, unknown>).act = function (this: { goTo: (p: Vec3, r: number) => unknown }) { return this.goTo(goal, 1.5); };
        return b;
      },
    });
    try {
      let landed = -1, held = 0, alive = true, last = '';
      for (let i = 0; i < 30 * 20 && landed < 0; i++) {
        const p = m.tick(new Map()).players.find((x) => x.id === 1)!;
        if (!p.alive) { alive = false; break; }
        last = `${p.pos.x.toFixed(2)},${p.pos.y.toFixed(2)},${p.pos.z.toFixed(2)}`;
        if (Math.hypot(p.pos.x - TIP.x, p.pos.z - TIP.z) < 0.5) held = i / 30;
        if (Math.hypot(p.pos.x - nodes[5].center.x, p.pos.z - nodes[5].center.z) < nodes[5].radius - 2 && Math.abs(p.vel.y) < 0.05) landed = i / 30;
      }
      expect(alive, 'dry').toBe(true);
      expect(landed, `on @6's island (last at the tip ${held.toFixed(1)} s, ended at ${last})`).toBeGreaterThanOrEqual(0);
      expect(landed).toBeLessThan(10);
    } finally { m.dispose(); }
  }, 60_000);
});

describe('the tip rescue: a held walk to the nearest end tries the other end of the bridge', () => {
  type B = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- private helpers stubbed
  const at = (x: number, z: number) => ({ x, y: 2, z });
  const c = (now: number) => ({
    me: { pos: at(10, 0), alive: true, inv: { pieces: { scaffold: 3 } } }, enemy: null, danger: false,
    home: { index: 0, center: at(-90, 0) }, view: { now, suddenDeath: false, sealed: [false], groundAt: () => 2 },
  }) as never;
  const mk = () => {
    const b = new Bot(1, 'pro', mulberry32(1)) as unknown as B;
    // A finished bridge from node 0 (far, behind me) to node 5 (just ahead): both ends are walk starts.
    b.nav = { ...b.nav, nodeAt: () => -1, standNodes: () => [0, 5], nodes: [{ center: at(-90, 0), groundY: 2, radius: 22 }, null, null, null, null, { center: at(32, 0), groundY: 2, radius: 22 }] };
    b.goTo = (p: Vec3) => ({ dir: v3(Math.sign(p.x - 10), 0, 0) });
    b.goal = 'seal';
    return b;
  };
  test('first the nearest end; held there (moveDir null), the end it hangs off', () => {
    const b = mk(), S = DEFAULT_BOT_PARAMS.drive.tipSec, push = { dir: v3(1, 0, 0) };
    b.moveDir = null;
    b.tipAct(c(100), push);
    expect(b.tipAct(c(100 + S + 0.1), push).dir.x).toBe(1); // toward node 5
    // safeDir held that walk: still no move a beat later → back along the bridge.
    b.moveDir = null;
    expect(b.tipAct(c(100 + S + 1.2), push).dir.x).toBe(-1);
    // Not for ever: the held end is tried again later (the way across may open, e.g. a deck laid there).
    b.moveDir = null;
    expect(b.tipAct(c(100 + S + 1.2 + 4 * S), push).dir.x).toBe(1);
  });
});
