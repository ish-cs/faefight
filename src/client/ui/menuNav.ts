import { playSfx } from '../audio/api';

/**
 * Out-of-match screens (main menu, lobby, end screen, settings, How to play): arrow-key and gamepad
 * navigation between controls, plus quiet interface sounds (hover/move tick, confirm, back).
 * Installed once at boot; it only acts while one of those screens is on top and no match has the pointer.
 *
 * Arrow keys move focus to the nearest control in that direction (spatial, by on-screen position).
 * Controls that use arrows themselves (text inputs, range sliders, the seat slider) keep them.
 * Gamepad: d-pad / left stick = arrows, A = activate, B = back (Escape, or the screen's back button).
 */

/** Screens this applies to, topmost first (an open overlay beats the menu under it). */
const SCREENS = '.settings-overlay, .howto-overlay, .overlay, .hud .end-screen, .menu';
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';
/** Arrow keys belong to these while focused. */
const OWNS_ARROWS = 'input[type="text"], input:not([type]), input[type="range"], select, textarea, [role="slider"], .seat-slider';
/** Back buttons, by test id, in the order tried when B / Escape has nobody else to close. */
const BACK_IDS = ['settings-close', 'how-to-close', 'lobby-back', 'replays-back'];

type Dir = 'up' | 'down' | 'left' | 'right';
const KEY_DIR: Record<string, Dir> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };

const visible = (e: Element) => {
  const r = e.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  const s = getComputedStyle(e);
  return s.visibility !== 'hidden' && s.display !== 'none';
};

/** The topmost out-of-match screen on the page, or null (in a match with nothing open). */
export function activeScreen(): HTMLElement | null {
  for (const sel of SCREENS.split(', ')) {
    const all = [...document.querySelectorAll<HTMLElement>(sel)].filter(visible);
    if (all.length) return all[all.length - 1];
  }
  return null;
}

/**
 * Nearest candidate from `from` in direction `dir`. Pure geometry (unit-tested): candidates must lie on that
 * side; the score weights distance along the direction once and the sideways offset three times, so
 * "straight ahead" beats "closer but diagonal".
 */
export function pickNext(from: DOMRect, dir: Dir, cands: { r: DOMRect; i: number }[]): number | null {
  const cx = from.left + from.width / 2, cy = from.top + from.height / 2;
  let best: number | null = null, bestScore = Infinity;
  for (const { r, i } of cands) {
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    // along: how far in the wanted direction (edges, so neighbours in a row count even when sizes differ)
    const along = dir === 'down' ? r.top - from.bottom : dir === 'up' ? from.top - r.bottom : dir === 'right' ? r.left - from.right : from.left - r.right;
    const centre = dir === 'down' ? y - cy : dir === 'up' ? cy - y : dir === 'right' ? x - cx : cx - x;
    if (centre <= 1 || along < -Math.min(from.height, from.width) / 2) continue;
    const side = dir === 'up' || dir === 'down'
      ? Math.max(0, Math.max(r.left, from.left) - Math.min(r.right, from.right)) // 0 when they overlap horizontally
      : Math.max(0, Math.max(r.top, from.top) - Math.min(r.bottom, from.bottom));
    const score = Math.max(0, along) + side * 3 + Math.abs((dir === 'up' || dir === 'down') ? x - cx : y - cy) * 0.15;
    if (score < bestScore) { bestScore = score; best = i; }
  }
  return best;
}

function move(dir: Dir): boolean {
  const screen = activeScreen();
  if (!screen) return false;
  const items = [...screen.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible);
  if (!items.length) return false;
  const cur = document.activeElement as HTMLElement | null;
  if (!cur || !screen.contains(cur) || cur === document.body) {
    // Nothing focused yet: start on the screen's primary action, else the first control.
    (items.find((e) => e.classList.contains('primary')) ?? items[0]).focus();
    tick();
    return true;
  }
  const i = pickNext(cur.getBoundingClientRect(), dir, items.filter((e) => e !== cur).map((e) => ({ r: e.getBoundingClientRect(), i: items.indexOf(e) })));
  if (i === null) return false;
  items[i].focus();
  items[i].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  tick();
  return true;
}

let lastTick = 0;
/** Quiet tick for moving between controls (hover, arrows, d-pad); throttled so a fast sweep isn't a buzz. */
function tick() {
  const now = performance.now();
  if (now - lastTick < 45) return;
  lastTick = now;
  playSfx('click', null, { gain: 0.16 });
}

function back(): boolean {
  const screen = activeScreen();
  if (!screen) return false;
  // Overlays close on Escape themselves (settings, How to play): hand them the key.
  if (screen.matches('.settings-overlay, .howto-overlay')) {
    document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', bubbles: true }));
    return true;
  }
  for (const id of BACK_IDS) {
    const b = screen.querySelector<HTMLButtonElement>(`[data-testid="${id}"]:not(:disabled)`);
    if (b && visible(b)) { b.click(); return true; }
  }
  return false;
}

/** Install the keyboard, gamepad and sound hooks (idempotent). */
export function installMenuNav() {
  if ((window as { __menuNav?: boolean }).__menuNav) return;
  (window as { __menuNav?: boolean }).__menuNav = true;

  document.addEventListener('keydown', (e) => {
    // Enter with nothing focused (menu screens only; in a match Enter is chat): focus the main action first.
    if (e.key === 'Enter' && (document.activeElement === document.body || !document.activeElement) && !document.pointerLockElement) {
      const screen = activeScreen();
      const main = screen && !screen.closest('.hud') ? screen.querySelector<HTMLElement>('.btn.primary:not(:disabled)') : null;
      if (main && visible(main)) { main.focus(); tick(); e.preventDefault(); }
      return;
    }
    const dir = KEY_DIR[e.key];
    if (!dir || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented || document.pointerLockElement) return;
    if (document.querySelector('.keycap.listening')) return; // Settings is waiting for a key to bind
    const t = e.target as Element | null;
    if (t?.closest?.(OWNS_ARROWS)) return;
    if (move(dir)) e.preventDefault();
  });

  // Sounds: confirm on any button press, back for back/leave buttons, tick on hover. Out-of-match screens only.
  document.addEventListener('click', (e) => {
    const b = (e.target as Element | null)?.closest?.('button');
    if (!b || b.disabled || !b.closest(SCREENS)) return;
    const id = b.dataset.testid ?? '';
    const isBack = BACK_IDS.includes(id) || id === 'back-to-menu' || id === 'chrome-banner-close';
    playSfx('click', null, { gain: isBack ? 0.32 : b.classList.contains('primary') ? 0.6 : 0.42 });
  }, { capture: true });
  document.addEventListener('pointerover', (e) => {
    const b = (e.target as Element | null)?.closest?.('button, .seat-slider .stop');
    if (!b || (b as HTMLButtonElement).disabled || !b.closest(SCREENS) || b.contains(e.relatedTarget as Node | null)) return;
    tick();
  });

  // Gamepad: polled only while a gamepad is connected (no rAF loop otherwise).
  let raf = 0;
  const held = new Map<string, number>();
  const REPEAT_FIRST = 380, REPEAT_NEXT = 120;
  const poll = () => {
    raf = 0;
    const pads = navigator.getGamepads?.() ?? [];
    const pad = [...pads].find((p) => p?.connected);
    if (!pad) return;
    raf = requestAnimationFrame(poll);
    if (document.pointerLockElement) return;
    const now = performance.now();
    const ax = pad.axes[0] ?? 0, ay = pad.axes[1] ?? 0;
    const btn = (i: number) => !!pad.buttons[i]?.pressed;
    const state: Record<string, boolean> = {
      up: btn(12) || ay < -0.6, down: btn(13) || ay > 0.6, left: btn(14) || ax < -0.6, right: btn(15) || ax > 0.6,
      a: btn(0), b: btn(1),
    };
    for (const [k, on] of Object.entries(state)) {
      if (!on) { held.delete(k); continue; }
      const since = held.get(k);
      const fire = since === undefined || now - since >= REPEAT_FIRST;
      if (since === undefined) held.set(k, now);
      else if (fire) held.set(k, now - REPEAT_FIRST + REPEAT_NEXT); // auto-repeat for directions
      if (!fire || ((k === 'a' || k === 'b') && since !== undefined)) continue;
      if (k === 'a') { const f = document.activeElement as HTMLElement | null; if (f && f !== document.body && activeScreen()?.contains(f)) f.click(); else move('down'); }
      else if (k === 'b') back();
      else move(k as Dir);
    }
  };
  const start = () => { if (!raf) raf = requestAnimationFrame(poll); };
  window.addEventListener('gamepadconnected', (e) => { console.info(`[menu] gamepad connected: ${(e as GamepadEvent).gamepad.id}`); start(); });
  if ([...(navigator.getGamepads?.() ?? [])].some((p) => p?.connected)) start();
}
