import { beforeAll, describe, expect, test } from 'vitest';
import { DT, GRAPPLE, PIECES } from '../../src/sim/constants';
import { buildMap, type IslandLayout } from '../../src/sim/map';
import { newMoveState, stepMove, type MoveCmd } from '../../src/sim/movement';
import { Physics } from '../../src/sim/physics';
import type { Vec3 } from '../../src/sim/types';
import { add, forward, right, scale, v3, yawOf } from '../../src/sim/vec';

// ffa8-mixed seed 1, 132 s (vault-inside r2/r3 CI): a PRO on its bridge hooked across a 24 m gap to island 3 (reach
// 26 m). The rope ran along the decks at foot level, aimed a little into the far island's ground, and the capsule
// (Rapier's character controller) now and then refused a step outright: a step pressing the least bit down into a flat
// floor sometimes comes back as no motion at all. Each refused step counted as a pull blocked by a wall (stepPull: the
// clock runs stallDrain x), six of them burnt ~1.6 s of the 2.4 s, and the rope let go ~3 m short over the water.
// A human hooking along the ground hit the same stutter. Here: rope pulls along flat island ground and along a bridge
// of decks, from a sweep of start points, toward a point a little below the feet: never a refused step on the
// floor, and every pull gets there with time to spare, at the full reach (a bot's crossTo aims up to range - 0.5 from
// the eye).
let map: IslandLayout[];
beforeAll(() => { map = buildMap(2); });

const cmd: MoveCmd = { seq: 1, moveX: 0, moveZ: 0, yaw: 0, jump: false, sprint: false };

describe('a rope pull along the floor', () => {
  test('never stalls on flat ground or decks, and arrives', async () => {
    const isl = map[0];
    const fwd = forward(isl.bunker.facingYaw), side = right(isl.bunker.facingYaw);
    const ph = await Physics.create(map);
    // A bridge of three decks out from the island's front rim, top flush with the ground (as bots lay them).
    const deckY = isl.groundY - PIECES.scaffold.h;
    for (let k = 0; k < 3; k++) {
      const c = add(isl.center, add(scale(fwd, isl.radius + 1 + 4 * k), scale(side, 3)));
      ph.addPiece({ id: 900 + k, kind: 'scaffold', owner: 1, pos: v3(c.x, deckY, c.z), rotY: yawOf(fwd), hp: 160 });
    }
    const starts: { on: string; at: Vec3 }[] = [];
    for (let d = 3; d <= 9; d += 0.5) for (const o of [2.5, 3, 3.5]) starts.push({ on: 'ground', at: add(isl.center, add(scale(fwd, d), scale(side, o))) });
    for (let d = isl.radius + 0.5; d <= isl.radius + 9; d += 0.25) for (const o of [2.6, 3, 3.4]) starts.push({ on: 'deck', at: add(isl.center, add(scale(fwd, d), scale(side, o))) });
    const bad: string[] = [];
    let id = 1;
    for (const s of starts) {
      ph.addPlayer(id, v3(s.at.x, isl.groundY + 0.05, s.at.z));
      const m = { pos: v3(s.at.x, isl.groundY + 0.05, s.at.z), vel: v3(), mv: newMoveState() };
      const body = { movePlayer: (d: Vec3) => ph.movePlayer(id, d) };
      for (let i = 0; i < 10; i++) stepMove(m, cmd, DT, body); // settle onto the floor
      const reach = GRAPPLE.range - 0.5;
      const to = add(m.pos, v3(fwd.x * reach, -0.2, fwd.z * reach));
      m.mv.pull = { x: to.x, y: to.y, z: to.z, left: GRAPPLE.pullSec };
      let refused = 0, steps = 0, spare = 0;
      const probe = {
        movePlayer: (d: Vec3) => {
          const was = m.pos, onFloor = m.mv.grounded, r = body.movePlayer(d);
          const want = Math.hypot(d.x, d.z), got = Math.hypot(r.pos.x - was.x, r.pos.z - was.z);
          if (onFloor && want > 0.05 && got < 0.25 * want) refused++;
          return r;
        },
      };
      for (; m.mv.pull && steps < 120; steps++) { spare = m.mv.pull.left; stepMove(m, cmd, DT, probe); }
      const short = Math.hypot(to.x - m.pos.x, to.y - m.pos.y, to.z - m.pos.z);
      if (refused || short > GRAPPLE.arriveDist + 0.5 || spare < 0.6)
        bad.push(`${s.on} ${s.at.x.toFixed(2)},${s.at.z.toFixed(2)}: ${refused} refused steps, ended ${short.toFixed(1)} m short with ${spare.toFixed(2)} s left`);
      ph.removePlayer(id++);
    }
    expect(bad, bad.join('\n')).toEqual([]);
  });
});
