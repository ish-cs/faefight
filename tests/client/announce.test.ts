import { describe, expect, test } from 'vitest';
import { sealAnnouncement } from '../../src/client/announce';

const players = [{ id: 1, name: 'You' }, { id: 2, name: 'IceTeaOnly' }, { id: 3, name: 'Captain_Walrus' }];
const sealed = (data: Record<string, unknown>) => ({ t: 1, type: 'sealed' as const, data });

describe('sealAnnouncement', () => {
  test('someone sealed someone else', () => {
    expect(sealAnnouncement(sealed({ island: 2, owner: 3, by: 2 }), 1, players)).toBe("IceTeaOnly sealed Captain_Walrus's bunker");
  });
  test('you sealed someone', () => {
    expect(sealAnnouncement(sealed({ island: 1, owner: 2, by: 1 }), 1, players)).toBe("You sealed IceTeaOnly's bunker");
  });
  test('someone sealed yours', () => {
    expect(sealAnnouncement(sealed({ island: 0, owner: 1, by: 3 }), 1, players)).toBe('Captain_Walrus sealed YOUR bunker');
  });
  test('sealed yourself in', () => {
    expect(sealAnnouncement(sealed({ island: 0, owner: 1, by: 1 }), 1, players)).toBe('You sealed your own bunker!');
  });
  test('sudden death / unknown sealer', () => {
    expect(sealAnnouncement(sealed({ island: 2, owner: 3, by: null }), 1, players)).toBe("Captain_Walrus's bunker is sealed");
  });
  test('other events give nothing', () => {
    expect(sealAnnouncement({ t: 1, type: 'unsealed', data: { island: 1 } }, 1, players)).toBeNull();
  });

  // User report (replay b18560): dead, the camera following the bot that sealed them, the headline read
  // "YOU SEALED YOU'S BUNKER" because the spectated id was passed as "me". `me` is the LOCAL player only.
  describe('perspective: "you" is the local player, never the spectated one', () => {
    const vsBot = [{ id: 1, name: 'You' }, { id: 2, name: 'Doc_Sprout' }, { id: 3, name: 'Leo' }];
    const LOCAL = 1;
    test('local alive: someone else seals the local bunker', () => {
      expect(sealAnnouncement(sealed({ island: 0, owner: LOCAL, by: 2 }), LOCAL, vsBot)).toBe('Doc_Sprout sealed YOUR bunker');
    });
    test('local dead, spectating the sealer: still "X sealed YOUR bunker" (the replay case)', () => {
      // The caller passes the local id whoever the camera follows; 2 here would be the old bug.
      expect(sealAnnouncement(sealed({ island: 0, owner: LOCAL, by: 2 }), LOCAL, vsBot)).toBe('Doc_Sprout sealed YOUR bunker');
      expect(sealAnnouncement(sealed({ island: 0, owner: LOCAL, by: 2 }), 2, vsBot)).not.toMatch(/You's/i);
    });
    test('the sealer is local', () => {
      expect(sealAnnouncement(sealed({ island: 1, owner: 2, by: LOCAL }), LOCAL, vsBot)).toBe("You sealed Doc_Sprout's bunker");
    });
    test('the owner is local, sealer unknown', () => {
      expect(sealAnnouncement(sealed({ island: 0, owner: LOCAL, by: null }), LOCAL, vsBot)).toBe('YOUR bunker is sealed');
    });
    test('both are others (local spectating either of them)', () => {
      expect(sealAnnouncement(sealed({ island: 2, owner: 3, by: 2 }), LOCAL, vsBot)).toBe("Doc_Sprout sealed Leo's bunker");
    });
    test('no player of our own (after /spectate, id 0): a seat literally named "You" reads YOUR, never "You\'s"', () => {
      expect(sealAnnouncement(sealed({ island: 0, owner: 1, by: 2 }), 0, vsBot)).toBe('Doc_Sprout sealed YOUR bunker');
      expect(sealAnnouncement(sealed({ island: 0, owner: 1, by: null }), 0, vsBot)).toBe('YOUR bunker is sealed');
      expect(sealAnnouncement(sealed({ island: 2, owner: 3, by: 2 }), 0, vsBot)).toBe("Doc_Sprout sealed Leo's bunker");
    });
  });
});
