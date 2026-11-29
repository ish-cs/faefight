import { describe, expect, it } from 'vitest';
import { pickNext } from '../../src/client/ui/menuNav';

const R = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;

describe('pickNext (spatial menu navigation)', () => {
  // A 2x2 grid of 100x40 buttons with 10px gaps, plus a wide button under it.
  const grid = [R(0, 0, 100, 40), R(110, 0, 100, 40), R(0, 50, 100, 40), R(110, 50, 100, 40), R(0, 100, 210, 40)];
  const from = (k: number) => grid.flatMap((r, i) => (i === k ? [] : [{ r, i }]));

  it('moves to the neighbour straight ahead', () => {
    expect(pickNext(grid[0], 'right', from(0))).toBe(1);
    expect(pickNext(grid[0], 'down', from(0))).toBe(2);
    expect(pickNext(grid[3], 'left', from(3))).toBe(2);
    expect(pickNext(grid[3], 'up', from(3))).toBe(1);
  });

  it('reaches a wide control below from either column', () => {
    expect(pickNext(grid[2], 'down', from(2))).toBe(4);
    expect(pickNext(grid[3], 'down', from(3))).toBe(4);
  });

  it('returns null at an edge', () => {
    expect(pickNext(grid[1], 'right', from(1))).toBeNull();
    expect(pickNext(grid[0], 'up', from(0))).toBeNull();
    expect(pickNext(grid[4], 'down', from(4))).toBeNull();
  });

  it('prefers straight ahead over closer but diagonal', () => {
    const cur = R(0, 0, 100, 40);
    const diag = { r: R(300, 45, 100, 40), i: 0 }; // just below, far to the right
    const straight = { r: R(0, 120, 100, 40), i: 1 }; // further below, same column
    expect(pickNext(cur, 'down', [diag, straight])).toBe(1);
  });
});
