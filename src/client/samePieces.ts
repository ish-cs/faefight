import type { PieceKind, PieceState, Snapshot } from '../sim/types';

/**
 * Worker → main thread only (not the network, not replays): most ticks no piece changes, yet the snapshot's piece
 * list (thousands of objects at 100 players) was structured-cloned 30×/s. The worker sends `samePieces` with an empty
 * list when nothing a client draws changed; the main thread puts its last list back (the same array, so consumers
 * that key on identity can skip work).
 */
const KIND: Record<PieceKind, number> = { sandbags: 1, wood: 2, metal: 3, steel: 4, scaffold: 5, ramp: 6, container: 7 };
const F = 8; // id, kind, owner, x, y, z, rotY, hp*2 + burning

/** Worker side: has anything in the piece list changed since the last call? */
export class PieceDiff {
  private last = new Float64Array(0);
  private n = -1;

  same(pieces: readonly PieceState[]): boolean {
    const n = pieces.length;
    let same = n === this.n;
    if (this.last.length < n * F) { const a = new Float64Array(Math.max(n * F, this.last.length * 2)); a.set(this.last); this.last = a; }
    const a = this.last;
    for (let i = 0, o = 0; i < n; i++, o += F) {
      const p = pieces[i];
      const v0 = p.id, v1 = KIND[p.kind], v2 = p.owner, v3 = p.pos.x, v4 = p.pos.y, v5 = p.pos.z, v6 = p.rotY, v7 = p.hp * 2 + (p.burning ? 1 : 0);
      if (same && (a[o] !== v0 || a[o + 1] !== v1 || a[o + 2] !== v2 || a[o + 3] !== v3 || a[o + 4] !== v4 || a[o + 5] !== v5 || a[o + 6] !== v6 || a[o + 7] !== v7)) same = false;
      if (!same) { a[o] = v0; a[o + 1] = v1; a[o + 2] = v2; a[o + 3] = v3; a[o + 4] = v4; a[o + 5] = v5; a[o + 6] = v6; a[o + 7] = v7; }
    }
    this.n = n;
    return same;
  }

  /** The snapshot to post: pieces left out when unchanged. */
  pack(snap: Snapshot): { snap: Snapshot; samePieces?: true } {
    return this.same(snap.pieces) ? { snap: { ...snap, pieces: [] }, samePieces: true } : { snap };
  }
}

/** Main-thread side: restores the left-out piece list (in place) and remembers the latest full one. */
export class PieceRestore {
  private last: PieceState[] = [];
  apply(m: { snap: Snapshot; samePieces?: true }): Snapshot {
    if (m.samePieces) m.snap.pieces = this.last;
    else this.last = m.snap.pieces;
    return m.snap;
  }
}
