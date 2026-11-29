import { describe, expect, test } from 'vitest';
import { Match } from '../../src/sim/match';
import { v3 } from '../../src/sim/vec';

// ci/turret-r3 mixed seed 254 (477 s): a PRO at home with $2.1k banked, no way to any rival and 9/9 hotbar slots (an
// empty smg among them) sat at its generator: 'bridge' at 0 for "no scaffolds", 'shop' for "nothing to buy" (no slot
// for decks). The full-hotbar deck rule (deckSlot) covers home too: it gives up a slot and buys decks to bridge out.
describe('a full hotbar at home with no way out', () => {
  test('a PRO gives up a slot for decks and gets bridging', async () => {
    const m = await Match.create({
      players: [{ name: 'a', isBot: true, difficulty: 'pro' }, ...Array.from({ length: 7 }, (_, i) => ({ name: 'h' + i, isBot: false }))],
      map: 'harbor', seed: 3,
    });
    m.tick(new Map());
    m.debugGive(1, {
      cash: 2500, weapons: { pistol: { mag: 13, spare: 60 }, smg: { mag: 0, spare: 0 }, rifle: { mag: 25, spare: 75 } },
      pieces: { wood: 1, metal: 3 }, medkits: 3, grapples: 1, smokes: 2, flashes: 1,
    });
    const p = (m as unknown as { s: { players: Map<number, { hotbar: (string | null)[]; pos: { x: number; z: number } }> } }).s.players.get(1)!;
    p.hotbar.splice(0, 9, 'medkit', 'pistol', 'smg', 'wood', 'grapple', 'rifle', 'smoke', 'flash', 'metal');
    m.debugSetTime(5 * 60);
    const home = m.def.islands[0].center;
    m.debugTeleport(1, v3(home.x + 4, 2.05, home.z));
    let decks = 0;
    for (let i = 0; i < 90 * 30 && decks === 0; i++) {
      const s = m.tick(new Map());
      decks = s.players.find((q) => q.id === 1)!.inv.pieces.scaffold ?? 0;
    }
    m.dispose();
    expect(decks).toBeGreaterThan(0);
  }, 120_000);
});
