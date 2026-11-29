import { PIECES } from './constants';
import type { Physics } from './physics';
import type { PieceKind, PieceState, Vec3 } from './types';
import { add, rotateY, v3 } from './vec';

/** How close (m) a piece's base must be to the island/bunker to count as resting on it, and how far pieces may be apart to count as touching. */
const GROUND_EPS = 0.12;
export const TOUCH_EPS = 0.06;

function grounded(physics: Physics, p: Pick<PieceState, 'id' | 'kind' | 'pos' | 'rotY'>): boolean {
  const s = PIECES[p.kind];
  const hx = s.w / 2 - 0.05, hz = s.d / 2 - 0.05;
  for (const local of [v3(0, 0, 0), v3(-hx, 0, -hz), v3(hx, 0, -hz), v3(-hx, 0, hz), v3(hx, 0, hz)]) {
    const w = add(p.pos, rotateY(local, p.rotY));
    // Skip the piece's own collider: the probe starts inside it and can report its own base first.
    // Solid: a base sunk more than GROUND_EPS into the island starts the probe inside the ground, which
    // must still count as ground (a hollow probe would pass through to the island's underside and miss).
    const below = physics.probeDown(w.x, p.pos.y + GROUND_EPS, w.z, 2 * GROUND_EPS, p.id, true);
    if (below?.hit.type === 'world') return true;
  }
  // Built against a crane leg or onto its beam: anchored like the ground.
  const center = v3(p.pos.x, p.pos.y + s.h / 2, p.pos.z);
  return physics.touchesAnchor(center, v3(s.w / 2 + TOUCH_EPS, s.h / 2 + TOUCH_EPS, s.d / 2 + TOUCH_EPS), p.rotY);
}

/**
 * Pieces with no chain of touching pieces down to solid ground (island, bunker): these must collapse.
 * Run after a piece is removed.
 */
export function unsupportedPieces(physics: Physics, pieces: Map<number, PieceState>): number[] {
  const reached = new Set<number>();
  const queue: number[] = [];
  for (const p of pieces.values()) if (grounded(physics, p)) { reached.add(p.id); queue.push(p.id); }
  while (queue.length) {
    const p = pieces.get(queue.pop()!)!;
    const s = PIECES[p.kind];
    const center = v3(p.pos.x, p.pos.y + s.h / 2, p.pos.z);
    const half = v3(s.w / 2 + TOUCH_EPS, s.h / 2 + TOUCH_EPS, s.d / 2 + TOUCH_EPS);
    for (const t of physics.overlapsBox(center, half, p.rotY)) {
      if (t.type !== 'piece' || reached.has(t.id) || !pieces.has(t.id)) continue;
      reached.add(t.id);
      queue.push(t.id);
    }
  }
  return [...pieces.keys()].filter((id) => !reached.has(id));
}

/**
 * Would a new piece of `kind` resting at `pos` be supported by support.ts's own rule (grounded, or touching a piece
 * within TOUCH_EPS)? Placement checks this so nothing is ever placed floating: every standing piece is supported
 * (placement keeps that true, collapseUnsupported restores it after a destruction), so touching any piece is enough.
 */
export function supportedAt(physics: Physics, kind: PieceKind, pos: Vec3, rotY: number): boolean {
  if (grounded(physics, { id: -1, kind, pos, rotY })) return true;
  const s = PIECES[kind];
  const center = v3(pos.x, pos.y + s.h / 2, pos.z);
  return physics.overlapsBox(center, v3(s.w / 2 + TOUCH_EPS, s.h / 2 + TOUCH_EPS, s.d / 2 + TOUCH_EPS), rotY).some((t) => t.type === 'piece');
}
