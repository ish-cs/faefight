import { describe, expect, it } from 'vitest';
import { PieceDiff, PieceRestore } from '../../src/client/samePieces';
import type { PieceState, Snapshot } from '../../src/sim/types';

const piece = (id: number, over: Partial<PieceState> = {}): PieceState => ({ id, kind: 'wood', owner: 1, pos: { x: id, y: 0, z: 2 }, rotY: 0, hp: 100, ...over });
const snapOf = (pieces: PieceState[]) => ({ time: 1, pieces } as unknown as Snapshot);
// what crosses postMessage: a deep copy
const wire = (m: { snap: Snapshot; samePieces?: true }) => structuredClone(m);

describe('samePieces (worker → main piece list elision)', () => {
  it('leaves out an unchanged list and restores the last full one by identity', () => {
    const d = new PieceDiff(), r = new PieceRestore();
    const live = [piece(1), piece(2)];
    const a = r.apply(wire(d.pack(snapOf(live))));
    expect(a.pieces).toEqual(live);
    const m = d.pack(snapOf(live));
    expect(m.samePieces).toBe(true);
    expect(m.snap.pieces).toEqual([]);
    const b = r.apply(wire(m));
    expect(b.pieces).toBe(a.pieces);
  });

  it('sends the full list on any change a client draws (in-place mutations included)', () => {
    const changes: ((p: PieceState[]) => PieceState[])[] = [
      (p) => { p[0].hp -= 1; return p; },
      (p) => { p[1].pos.y += 0.5; return p; },
      (p) => { p[0].rotY = 1.5; return p; },
      (p) => { p[1].burning = true; return p; },
      (p) => { p[0].owner = 3; return p; },
      (p) => { p[1].kind = 'metal'; return p; },
      (p) => p.slice(1),
      (p) => [...p, piece(9)],
      (p) => [piece(7), ...p.slice(1)], // same length, different id
    ];
    for (const ch of changes) {
      const d = new PieceDiff(), r = new PieceRestore();
      let live = [piece(1), piece(2)];
      r.apply(wire(d.pack(snapOf(live))));
      live = ch(live);
      const m = d.pack(snapOf(live));
      expect(m.samePieces, String(ch)).toBeUndefined();
      expect(r.apply(wire(m)).pieces).toEqual(live);
      expect(d.pack(snapOf(live)).samePieces).toBe(true); // and unchanged again afterwards
    }
  });

  it('an empty list stays empty', () => {
    const d = new PieceDiff(), r = new PieceRestore();
    expect(r.apply(wire(d.pack(snapOf([])))).pieces).toEqual([]);
    expect(r.apply(wire(d.pack(snapOf([])))).pieces).toEqual([]);
  });
});
