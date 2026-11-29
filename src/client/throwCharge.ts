import { THROW } from '../sim/constants';
import type { UtilityKind } from '../sim/types';

export type ThrowKind = 'grenade' | UtilityKind;

/**
 * A throw being charged: hold to charge, release to throw (input.ts drives it; main.ts draws the preview).
 * The release sends the charge the preview last drew (arc + meter), not the charge at the release instant: by then
 * the charge has grown for up to a frame since the arc was drawn (~1.5% of full at 60 fps, 3% at 30), which threw the
 * grenade 0.7-1.5 m past the end of the arc on a medium lob.
 */
export class ThrowCharge {
  /** When charging started (ms, the caller's clock), or null. */
  private at: number | null = null;
  /** Charge the preview last drew for this hold; -1 = none drawn yet. */
  private drawn = -1;
  kind: ThrowKind | null = null;

  start(kind: ThrowKind, now: number) {
    this.at = now;
    this.kind = kind;
    this.drawn = -1;
  }

  /** Charge 0 (just pressed) .. 1 (THROW.chargeSec or more), rounded to 1/100; -1 when not charging. */
  level(now: number): number {
    if (this.at === null) return -1;
    return Math.round(Math.min(1, Math.max(0, (now - this.at) / (THROW.chargeSec * 1000))) * 100) / 100;
  }

  /** The frame's preview: the charge to draw now, which a release before the next frame throws with. */
  show(now: number): number {
    const c = this.level(now);
    if (c >= 0) this.drawn = c;
    return c;
  }

  /** Release: what to throw (the charge drawn last; a release before any frame drew one uses the live charge). */
  release(now: number): { kind: ThrowKind; power: number } | null {
    if (this.at === null || !this.kind) return null;
    const out = { kind: this.kind, power: this.drawn >= 0 ? this.drawn : this.level(now) };
    this.cancel();
    return out;
  }

  /** Drop the charge without throwing; true if one was being charged. */
  cancel(): boolean {
    const was = this.at !== null;
    this.at = null;
    this.kind = null;
    this.drawn = -1;
    return was;
  }

  get charging() { return this.at !== null; }
}
