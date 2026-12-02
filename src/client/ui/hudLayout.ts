/**
 * Bottom-of-screen HUD layout (docs: ui/hud.css "layout regions").
 *
 * The top of the screen lays itself out with CSS alone: a top-left cluster, a top-right column (hud.ts tr) and a
 * top-centre column (hud.ts topStack) that every top-centre call-out joins. The bottom can't: its widgets belong to
 * different modules (chat, cinematic lower third, commentary captions, click-to-resume hint) and their space depends
 * on each other (a hotbar that doesn't fit between the vitals and the ammo box, a chat that must sit above whatever is
 * in the bottom-left). So this module places them, in three stacks that grow upward from the bottom edge:
 *
 *  - fixed by CSS (obstacles): bottom-left vitals (.bl), bottom-right ammo (.br), the cinematic lower third, the killcam card;
 *  - the hotbar, bottom centre: if it would touch the vitals / ammo box it first goes compact (empty slots shrink to
 *    their key), and if it still doesn't fit it lifts above them;
 *  - the top-right column (hud.ts tr) stops above a lifted hotbar that reaches under it (its CSS cap only keeps clear
 *    of the ammo box), so the kill feed at its foot gives way instead of running into the bar;
 *  - then, each pushed up past everything placed before it: chat (left), the commentary status chip (right), and the
 *    centre call-outs (build hint, click-to-resume, commentary caption). A centre item that would clip a side stack
 *    first narrows to the lane between them (it wraps, never below MIN_LANE px) before it moves up.
 *
 * It runs when any of them changes size (ResizeObserver), on window resize, HUD scale / mode changes, and on a slow
 * timer that also picks up widgets created later. Every pass reads boxes first and only writes styles that changed.
 */

/** A box in "distance from the bottom edge" coordinates: x from the left, y up from the bottom of the window. */
export type Box = { l: number; r: number; b: number; t: number };

const GAP = 8;
/** A centre item narrows to fit between the side stacks, never below this (px); under it, it moves up instead. */
export const MIN_LANE = 300;
/** The compact hotbar may shrink to this fraction of its size to stay on the bottom row; any smaller and it lifts instead. */
const HOTBAR_MIN_FIT = 0.82;

const overlapX = (a: Box, b: Box) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0;
const overlapY = (a: Box, b: Box) => Math.min(a.t, b.t) - Math.max(a.b, b.b) > 0;
export const boxesOverlap = (a: Box, b: Box) => overlapX(a, b) && overlapY(a, b);

/**
 * Lowest bottom offset (≥ `base`) at which a `w`×`h` box spanning [l, l + w] clears every obstacle by GAP.
 * Pure: the layout pass and the unit tests share it.
 */
export function liftPast(l: number, w: number, h: number, base: number, obstacles: Box[]): number {
  let b = base;
  for (let guard = 0; guard < 64; guard++) {
    const me: Box = { l: l - GAP, r: l + w + GAP, b: b - GAP, t: b + h + GAP };
    const hit = obstacles.filter((o) => boxesOverlap(me, o));
    if (!hit.length) return b;
    b = Math.max(...hit.map((o) => o.t)) + GAP;
  }
  console.warn('[hudLayout] liftPast gave up', { l, w, h, base });
  return b;
}

/**
 * Widest centred box (centre `cx`) that clears the side obstacles overlapping the band [b, b + h], or null when an
 * obstacle sits across the centre itself (narrowing can't help).
 */
export function laneWidth(cx: number, b: number, h: number, obstacles: Box[]): number | null {
  let half = Infinity;
  for (const o of obstacles) {
    if (Math.min(o.t, b + h + GAP) - Math.max(o.b, b - GAP) <= 0) continue;
    if (o.l <= cx && o.r >= cx) return null;
    half = Math.min(half, o.r < cx ? cx - o.r : o.l - cx);
  }
  return Number.isFinite(half) ? Math.floor(2 * (half - GAP)) : Infinity;
}

/**
 * Distance from the bottom edge the top-right column must stay above (0: no limit) so it clears every box in `below`
 * that it spans horizontally (within GAP). Pure: shared with the unit tests.
 */
export function columnFloor(col: Box, below: Box[]): number {
  let floor = 0;
  for (const o of below) if (Math.min(col.r, o.r) - Math.max(col.l, o.l) > -GAP) floor = Math.max(floor, o.t + GAP);
  return floor;
}

type Anchor = 'left' | 'centre' | 'right';
/** Placed in this order; each one placed becomes an obstacle for the rest. */
const PLACED: { sel: string; anchor: Anchor }[] = [
  { sel: '.chat', anchor: 'left' },
  { sel: '.commentary-status', anchor: 'right' },
  { sel: '.hud .center-msg.small', anchor: 'centre' },
  { sel: '.click-hint', anchor: 'centre' },
  { sel: '.commentary-caption', anchor: 'centre' },
];
/** Centre-screen messages, top to bottom, kept below the top-centre column. */
const BELOW_TOP = ['.hud .center-msg:not(.small)', '.hud .qol-recap'];
const FIXED = ['.hud .bl', '.hud .br', '.cine-l3', '.hud .qol-killcam'];

const shown = (e: Element | null): e is HTMLElement => {
  if (!(e instanceof HTMLElement) || !e.isConnected) return false;
  const r = e.getBoundingClientRect();
  return r.width >= 2 && r.height >= 2;
};
const toBox = (r: DOMRect, H: number): Box => ({ l: r.left, r: r.right, b: H - r.bottom, t: H - r.top });
const setStyle = (e: HTMLElement, prop: 'bottom' | 'maxWidth' | 'top', v: string) => { if (e.style[prop] !== v) e.style[prop] = v; };

/** Items this module has moved or narrowed: put back when they stop matching (e.g. the centre message loses .small). */
const styled = new Set<HTMLElement>();

function pass(hud: HTMLElement) {
  const H = window.innerHeight, W = window.innerWidth;
  const edge = parseFloat(getComputedStyle(hud).getPropertyValue('--hud-bottom')) || 16;
  const fixed: Box[] = [];
  for (const sel of FIXED) for (const e of document.querySelectorAll(sel)) if (shown(e)) fixed.push(toBox(e.getBoundingClientRect(), H));

  // Hotbar: natural → compact → lifted, whichever first clears the corner clusters.
  const hb = hud.querySelector<HTMLElement>('.hotbar');
  const obstacles = [...fixed];
  let hbBox: Box | null = null;
  if (hb) {
    const wasCompact = hb.classList.contains('compact');
    if (hb.style.bottom) hb.style.bottom = '';
    if (hb.style.getPropertyValue('--hb-fit')) hb.style.removeProperty('--hb-fit');
    if (wasCompact) hb.classList.remove('compact');
    if (shown(hb)) {
      let box = toBox(hb.getBoundingClientRect(), H);
      let hits = fixed.filter((o) => boxesOverlap({ ...box, l: box.l - GAP, r: box.r + GAP }, o));
      if (hits.length) {
        hb.classList.add('compact');
        box = toBox(hb.getBoundingClientRect(), H);
        hits = fixed.filter((o) => boxesOverlap({ ...box, l: box.l - GAP, r: box.r + GAP }, o));
      }
      if (hits.length) {
        // Still a little too wide: shrink it to the lane, down to HOTBAR_MIN_FIT of its size (stays readable).
        const w = box.r - box.l, lane = laneWidth(W / 2, box.b, box.t - box.b, fixed);
        if (lane !== null && lane >= w * HOTBAR_MIN_FIT) {
          const fit = Math.floor((lane / w) * 1000) / 1000;
          hb.style.setProperty('--hb-fit', String(fit));
          box = toBox(hb.getBoundingClientRect(), H);
          hits = fixed.filter((o) => boxesOverlap({ ...box, l: box.l - GAP, r: box.r + GAP }, o));
        }
      }
      if (hits.length) {
        hb.style.removeProperty('--hb-fit');
        box = toBox(hb.getBoundingClientRect(), H);
        const b = liftPast(box.l, box.r - box.l, box.t - box.b, box.b, fixed);
        hb.style.bottom = `${b}px`;
        box = { ...box, t: box.t + b - box.b, b };
      }
      obstacles.push(box);
      hbBox = box;
    }
  }

  // Top-right column: its CSS max-height keeps it above max(--hud-br-reserve, --tr-floor).
  const tr = hud.querySelector<HTMLElement>('.tr');
  if (tr) {
    const floor = hbBox && shown(tr) ? columnFloor(toBox(tr.getBoundingClientRect(), H), [hbBox]) : 0;
    const v = floor ? `${Math.ceil(floor)}px` : '';
    if (tr.style.getPropertyValue('--tr-floor') !== v) {
      if (v) tr.style.setProperty('--tr-floor', v); else tr.style.removeProperty('--tr-floor');
    }
  }

  const matched = new Set<HTMLElement>();
  for (const { sel, anchor } of PLACED) for (const e of document.querySelectorAll<HTMLElement>(sel)) {
    matched.add(e);
    // Natural spot first: no inline offset or width, measured as the CSS lays it out. A `top` left over from when the
    // same element was a centre-screen message (BELOW_TOP) goes too: with the CSS `bottom` it would stretch the box.
    if (e.style.bottom) e.style.bottom = '';
    if (e.style.maxWidth) e.style.maxWidth = '';
    if (e.style.top) e.style.top = '';
    if (!shown(e)) continue;
    let r = e.getBoundingClientRect();
    const base = Math.max(edge, H - r.bottom);
    let w = r.width, h = r.height;
    let l = anchor === 'centre' ? W / 2 - w / 2 : r.left;
    let b = liftPast(l, w, h, base, obstacles);
    if (anchor === 'centre' && b !== base) {
      const lane = laneWidth(W / 2, base, h, obstacles);
      if (lane !== null && lane >= MIN_LANE && lane < w) {
        setStyle(e, 'maxWidth', `${lane}px`);
        r = e.getBoundingClientRect();
        w = r.width; h = r.height; l = W / 2 - w / 2;
        b = liftPast(l, w, h, base, obstacles);
      }
    }
    if (b !== base) setStyle(e, 'bottom', `${Math.round(b)}px`);
    if (e.style.bottom || e.style.maxWidth) styled.add(e);
    obstacles.push({ l, r: l + w, b, t: b + h });
  }

  // Centre-screen messages hang below the top-centre column: pushed down when a tall column (narrow window, big HUD,
  // several call-outs) reaches them. Each one placed is in the way of the next.
  const ts = hud.querySelector('.tstack');
  let floor = ts && shown(ts) ? ts.getBoundingClientRect().bottom + GAP : 0;
  for (const sel of BELOW_TOP) for (const e of document.querySelectorAll<HTMLElement>(sel)) {
    matched.add(e);
    // Same element, other role (the centre message is the bottom build hint while it has .small): a `bottom` or
    // `max-width` left from that role would, with the CSS `top`, stretch it into a tall empty panel (r2 bug on :3008).
    if (e.style.top) e.style.top = '';
    if (e.style.bottom) e.style.bottom = '';
    if (e.style.maxWidth) e.style.maxWidth = '';
    if (!shown(e)) continue;
    const r = e.getBoundingClientRect();
    // Pushed below the column, but never past the bottom stacks / the bottom edge: on a short window the message moves
    // back up (over the column's lowest call-out is better than off screen).
    const room = H - edge - r.height;
    const want = Math.min(Math.max(r.top, floor), Math.max(edge, room));
    if (Math.abs(want - r.top) >= 1) {
      setStyle(e, 'top', `${Math.round(parseFloat(getComputedStyle(e).top) + want - r.top)}px`);
      styled.add(e);
    }
    floor = want + r.height + GAP;
  }
  for (const e of styled) if (!matched.has(e)) { e.style.bottom = ''; e.style.maxWidth = ''; e.style.top = ''; styled.delete(e); }
}

/** Start laying out the bottom of `hud` (once per page: one match per load). */
export function startHudLayout(hud: HTMLElement) {
  if (typeof ResizeObserver === 'undefined' || typeof window === 'undefined') return;
  let queued = false;
  const run = () => {
    queued = false;
    try { pass(hud); } catch (err) { console.error('[hudLayout] pass failed', err); }
  };
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(run); } };
  // Deferred to the next animation frame, not run inside the ResizeObserver callback: a pass resizes observed widgets
  // (compact hotbar, narrowed caption), which inside the callback would raise "ResizeObserver loop" errors.
  const watched = new WeakSet<Element>();
  const ro = new ResizeObserver(() => later());
  const watch = () => {
    for (const sel of [...FIXED, '.hud .hotbar', ...PLACED.map((p) => p.sel.replace('.small', ''))]) {
      for (const e of document.querySelectorAll(sel)) if (!watched.has(e)) { watched.add(e); ro.observe(e); }
    }
  };
  watch();
  window.addEventListener('resize', later);
  // HUD scale lives on <html> (settings/apply.ts); modes (cinematic, no-player) are classes on the HUD and <body>.
  const mo = new MutationObserver(later);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
  mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  mo.observe(hud, { attributes: true, attributeFilter: ['class'] });
  // Widgets created later (captions, the cinematic card) and moves no size change reports (a transform, a class).
  setInterval(() => { watch(); later(); }, 250);
}
