import { describe, expect, it } from 'vitest';
import { boxesOverlap, columnFloor, laneWidth, liftPast, MIN_LANE, type Box } from '../../src/client/ui/hudLayout';

// Bottom-up coordinates: b / t are distances from the bottom edge of the window.
const vitals: Box = { l: 16, r: 340, b: 16, t: 120 };
const ammo: Box = { l: 1000, r: 1264, b: 16, t: 90 };

describe('hudLayout placement', () => {
  it('keeps the natural spot when nothing is in the way', () => {
    expect(liftPast(400, 200, 40, 16, [vitals, ammo])).toBe(16);
  });

  it('lifts a box above what it would touch, with a gap', () => {
    const b = liftPast(18, 300, 60, 16, [vitals]);
    expect(b).toBe(128);
    expect(boxesOverlap({ l: 18, r: 318, b, t: b + 60 }, vitals)).toBe(false);
  });

  it('keeps lifting past a stack of obstacles', () => {
    const chat: Box = { l: 18, r: 318, b: 128, t: 300 };
    expect(liftPast(200, 600, 40, 16, [vitals, ammo, chat])).toBe(308);
  });

  it('a centred lane is the room between the side stacks overlapping its band', () => {
    expect(laneWidth(640, 16, 40, [vitals, ammo])).toBe(2 * (640 - 340 - 8));
    // the ammo box is lower than this band: only the vitals count
    expect(laneWidth(640, 100, 40, [vitals, ammo])).toBe(2 * (640 - 340 - 8));
    // nothing beside the band
    expect(laneWidth(640, 400, 40, [vitals, ammo])).toBe(Infinity);
  });

  it('no lane when an obstacle sits across the centre', () => {
    expect(laneWidth(640, 16, 40, [{ l: 500, r: 800, b: 16, t: 100 }])).toBeNull();
  });

  it('MIN_LANE stays readable', () => {
    expect(MIN_LANE).toBeGreaterThanOrEqual(280);
  });

  it('top-right column stops above a lifted hotbar it spans, ignores one beside it', () => {
    // 1024x768 HUD 1.25 spectating (100p r10): bar [304..720] lifted to b 185..282; column [704..1012].
    const bar: Box = { l: 304, r: 720, b: 185, t: 282 };
    expect(columnFloor({ l: 704, r: 1012, b: 200, t: 752 }, [bar])).toBe(290);
    expect(columnFloor({ l: 760, r: 1012, b: 200, t: 752 }, [bar])).toBe(0);
    expect(columnFloor({ l: 704, r: 1012, b: 200, t: 752 }, [])).toBe(0);
  });
});
