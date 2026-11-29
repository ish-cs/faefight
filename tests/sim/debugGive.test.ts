import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import type { Inventory } from '../../src/sim/types';

// debugGive (e2e / audit hook) used to merge any key into the inventory. An unknown piece kind ('wall') then rode
// along until the player died: the dropped loot pile rendered PIECES['wall'] (undefined) on every snapshot and the
// page threw "Cannot read properties of undefined (reading 'w')" ~80 times. Unknown kinds must fail at the call.
async function match() {
  return Match.create({ players: [{ name: 'p1', isBot: false }, { name: 'p2', isBot: false }], map: 'harbor', seed: 1 });
}
const invOf = (m: Match, id: number) => (m as unknown as { s: { players: Map<number, { inv: Inventory }> } }).s.players.get(id)!.inv;

describe('debugGive', () => {
  test('rejects an unknown piece, potion or weapon kind and leaves the inventory untouched', async () => {
    const m = await match();
    const before = structuredClone(invOf(m, 1));
    expect(() => m.debugGive(1, { pieces: { wall: 12, ramp: 4 } } as unknown as Partial<Inventory>)).toThrow(/unknown piece kind 'wall'/);
    expect(() => m.debugGive(1, { potions: { elixir: 1 } } as unknown as Partial<Inventory>)).toThrow(/unknown potion kind 'elixir'/);
    expect(() => m.debugGive(1, { weapons: { laser: { mag: 1, spare: 0 } } } as unknown as Partial<Inventory>)).toThrow(/unknown weapon kind 'laser'/);
    expect(invOf(m, 1)).toEqual(before);
  });

  test('still gives valid kinds', async () => {
    const m = await match();
    const wood0 = invOf(m, 1).pieces.wood ?? 0;
    m.debugGive(1, { pieces: { wood: 3, ramp: 2 }, potions: { healPotion: 1 } });
    expect(invOf(m, 1).pieces.wood).toBe(wood0 + 3);
    expect(invOf(m, 1).pieces.ramp).toBeGreaterThanOrEqual(2);
    expect(invOf(m, 1).potions.healPotion).toBeGreaterThanOrEqual(1);
  });
});
