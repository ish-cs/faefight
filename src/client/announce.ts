import type { MatchEvent, Snapshot } from '../sim/types';

type Named = { id: number; name: string };

/** A name's possessive. A player literally named "You" (the vs-bot human's seat name) reads "YOUR", never "You's". */
const possessive = (n: string) => (/^you$/i.test(n) ? 'YOUR' : `${n}'s`);

/**
 * Headline for a bunker-sealed event. `me` is the LOCAL player's id (0 = none of our own: spectating host, or our
 * seat handed to a bot): "you" means only them, never the player a dead / spectating viewer's camera follows.
 * Null for anything else.
 */
export function sealAnnouncement(e: MatchEvent, me: number, players: Named[]): string | null {
  if (e.type !== 'sealed') return null;
  const name = (id: unknown) => players.find((p) => p.id === id)?.name ?? 'Someone';
  const owner = e.data.owner, by = e.data.by;
  const isMe = (id: unknown) => me !== 0 && id === me;
  if (by == null) return isMe(owner) ? 'YOUR bunker is sealed' : `${possessive(name(owner))} bunker is sealed`;
  if (isMe(by) && isMe(owner)) return 'You sealed your own bunker!';
  if (isMe(by)) return `You sealed ${possessive(name(owner))} bunker`;
  if (isMe(owner)) return `${name(by)} sealed YOUR bunker`;
  return `${name(by)} sealed ${possessive(name(owner))} bunker`;
}

const SHOW_MS = 3200;

/** Big centre-screen headline + screen shake when any bunker gets sealed. */
export class SealAnnouncer {
  private el = document.createElement('div');
  private hideTimer = 0;

  constructor(parent: HTMLElement, private shake: (strength: number) => void) {
    this.el.className = 'seal-announce';
    parent.append(this.el);
  }

  /** `me`: the local player's id (not the spectated one), as for sealAnnouncement. */
  onSnapshot(snap: Snapshot, me: number) {
    for (const e of snap.events) {
      const text = sealAnnouncement(e, me, snap.players);
      if (!text) continue;
      this.el.textContent = text;
      const mine = me !== 0 && e.data.owner === me;
      this.el.classList.toggle('mine', mine);
      this.el.classList.remove('show');
      void this.el.offsetWidth; // restart the CSS animation
      this.el.classList.add('show');
      clearTimeout(this.hideTimer);
      this.hideTimer = window.setTimeout(() => this.el.classList.remove('show'), SHOW_MS);
      this.shake(mine ? 1 : 0.6);
    }
  }
}
