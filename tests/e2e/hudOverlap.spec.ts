import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

// HUD elements never overlap: in each match state, at five window sizes (incl. tall/narrow 1046×1734) and the smallest /
// largest HUD scale, the boxes of every visible HUD widget are pairwise disjoint (modal panels excepted), every widget
// is fully inside the window, and centre/top banners stay under 35% of its height. Fps counter on (the default).
const SHOTS = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.E2E_SHOTS;

const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight[f as string](...(a as unknown[])) as T, [fn, args] as const);

/** Every HUD widget the player can see at once. Containers and their own children are never compared. */
const WIDGETS = [
  '.hud .tl', '.hud .bl', '.hud .br', '.hud .tc', '.hud .hotbar', '.hud .fps', '.hud .fps-detail', '.hud .killfeed', '.hud .qol-net',
  '.hud .minimap', '.cine-alive', '.cine-l3 .cine-card', '.cine-hint', '.spectate-banner', '.hud .storm-warn', '.hud .storm-warn-seal',
  '.hud .sealed-banner', '.hud .elim-banner', '.hud .brain-panel', '.qol-compass', '.chat', '.toast', '.ui-toast', '.hud .center-msg',
  '.hud .prompt', '.hud .watch-tag', '.hud .qol-doors', '.hud .qol-reopened', '.hud .qol-recap', '.click-hint', '.commentary-caption',
  '.commentary-status', '.hud .qol-killcam', '.hud .panel',
];
/**
 * Intentional overlays, never compared: a modal panel (shop / potions / vault) sits over the play area by design and
 * takes the input while it is open; the HUD under it is not meant to be read until it closes.
 */
const OVERLAY = ['.hud .panel'];
// 1046×1734: the user's tall, narrow window (r2 bug: a stretched respawn panel pushed the death recap off screen).
const VIEWPORTS = [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }, { width: 1024, height: 768 }, { width: 1046, height: 1734 }, { width: 1100, height: 700 }];
/** Centre / top call-outs: sized to their content, never taller than this share of the window. */
const BANNERS = ['.hud .center-msg', '.hud .qol-recap', '.spectate-banner', '.hud .elim-banner', '.hud .sealed-banner', '.hud .storm-warn', '.hud .storm-warn-seal', '.hud .qol-reopened', '.hud .qol-doors'];
const BANNER_MAX_H = 0.35;
const SCALES = [0.75, 1.25];

type Hit = { a: string; b: string; ar: number[]; br: number[] };

const overlaps = (page: Page) => page.evaluate(([sels, overlay, banners, maxH]) => {
  const vis: { sel: string; el: Element; r: DOMRect }[] = [];
  for (const sel of sels) for (const el of document.querySelectorAll(sel)) {
    const e = el as HTMLElement & { checkVisibility?: (o: object) => boolean };
    if (e.checkVisibility && !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    vis.push({ sel, el, r });
  }
  const out: { a: string; b: string; ar: number[]; br: number[] }[] = [];
  // Every visible widget is fully on screen (1 px slack for subpixel edges); a banner is never taller than its cap.
  for (const { sel, el, r } of vis) {
    const box = [r.left, r.top, r.width, r.height].map(Math.round);
    if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) out.push({ a: sel, b: 'VIEWPORT', ar: box, br: [0, 0, innerWidth, innerHeight] });
    if (banners.includes(sel) && r.height > maxH * innerHeight) out.push({ a: sel, b: `BANNER CAP ${Math.round(maxH * 100)}% height`, ar: box, br: [0, 0, innerWidth, innerHeight] });
    // Text spilling out of its own box (a word wider than a squeezed column) is clipped on screen even when the box fits.
    if ((banners.includes(sel) || sel === '.hud .tc') && el instanceof HTMLElement && el.scrollWidth > el.clientWidth + 2) out.push({ a: sel, b: `BANNER TEXT OVERFLOW ${el.scrollWidth}>${el.clientWidth}`, ar: box, br: [0, 0, innerWidth, innerHeight] });
  }
  for (let i = 0; i < vis.length; i++) for (let j = i + 1; j < vis.length; j++) {
    const A = vis[i], B = vis[j];
    if (A.el.contains(B.el) || B.el.contains(A.el) || overlay.includes(A.sel) || overlay.includes(B.sel)) continue;
    const ix = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left), iy = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top);
    if (ix > 1 && iy > 1) out.push({ a: A.sel, b: B.sel, ar: [A.r.left, A.r.top, A.r.width, A.r.height].map(Math.round), br: [B.r.left, B.r.top, B.r.width, B.r.height].map(Math.round) });
  }
  return out;
}, [WIDGETS, OVERLAY, BANNERS, BANNER_MAX_H] as const);

/**
 * Nothing on screen overlaps an open panel (shop / potion seller / vault): any visible positioned element outside it
 * (HUD widget, practice readout, hit arrow, banner…) whose box meets the panel's is a hit. Full-window layers (canvas,
 * tints, the HUD root) are skipped. User rule: UI elements never overlap.
 */
const panelCover = (page: Page) => page.evaluate(() => {
  const out: { a: string; b: string; ar: number[]; br: number[] }[] = [];
  const panel = document.querySelector('.hud .panel.open');
  if (!panel) return out;
  const P = panel.getBoundingClientRect();
  const box = (r: DOMRect) => [r.left, r.top, r.width, r.height].map(Math.round);
  for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
    if (panel.contains(el) || el.contains(panel)) continue;
    const pos = getComputedStyle(el).position;
    if (pos !== 'fixed' && pos !== 'absolute') continue;
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || (r.width > innerWidth * 0.9 && r.height > innerHeight * 0.9)) continue;
    if (Math.min(r.right, P.right) - Math.max(r.left, P.left) > 1 && Math.min(r.bottom, P.bottom) - Math.max(r.top, P.top) > 1) {
      out.push({ a: `PANEL COVER ${el.tagName.toLowerCase()}.${[...el.classList].join('.')}`, b: `.panel[data-kind=${(panel as HTMLElement).dataset.kind}]`, ar: box(r), br: box(P) });
    }
  }
  return out;
});

/**
 * Inside an open panel: the footer's parts never overlap each other (the vault's long tip line vs its MORE button), and
 * a line that doesn't fit ends in an ellipsis (block, overflow hidden, text-overflow) with the full text as its tooltip.
 */
const panelText = (page: Page) => page.evaluate(() => {
  const out: { a: string; b: string; ar: number[]; br: number[] }[] = [];
  const box = (r: DOMRect) => [r.left, r.top, r.width, r.height].map(Math.round);
  for (const foot of document.querySelectorAll('.hud .panel.open :is(.sh-foot, .vault-foot)')) {
    const kids = Array.from(foot.children).filter((k) => (k as HTMLElement).offsetWidth > 1 && getComputedStyle(k).display !== 'none');
    for (let i = 0; i < kids.length; i++) for (let j = i + 1; j < kids.length; j++) {
      const A = kids[i].getBoundingClientRect(), B = kids[j].getBoundingClientRect();
      if (Math.min(A.right, B.right) - Math.max(A.left, B.left) > 1 && Math.min(A.bottom, B.bottom) - Math.max(A.top, B.top) > 1) out.push({ a: `panel foot .${kids[i].className}`, b: `.${kids[j].className}`, ar: box(A), br: box(B) });
    }
  }
  for (const el of document.querySelectorAll<HTMLElement>('.hud .panel.open :is(.vault-foot .shop-info, .sh-detail .shop-info, .sh-hint)')) {
    if (el.offsetWidth < 2 || el.scrollWidth <= el.clientWidth + 2) continue;
    const cs = getComputedStyle(el);
    const clean = cs.display === 'block' && cs.overflowX === 'hidden' && cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap';
    const tip = !el.classList.contains('shop-info') || el.title === el.textContent;
    if (!clean || !tip) out.push({ a: `panel text .${el.className}`, b: `CLIPPED ${el.scrollWidth}>${el.clientWidth} (display ${cs.display}, text-overflow ${cs.textOverflow}, tooltip ${tip})`, ar: box(el.getBoundingClientRect()), br: [] });
  }
  return out;
});

test('HUD widgets never overlap and stay on screen, banners capped: playing, shop, potions, vault, build, dead, sudden death, spectating, cinematic; 5 sizes × HUD scale min/max', async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize(VIEWPORTS[0]);
  await page.goto('/?debug=1&bots=7');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText(/\$\d+/, { timeout: 60_000 });
  await expect(page.getByTestId('fps')).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __faefight: { input: { enabled: boolean } } }).__faefight.input.enabled), { timeout: 60_000 }).toBe(true);
  // Input is on from the first snapshot, but the loading screen (shader warm-up) still covers the game: wait until it
  // has gone, or its tip card is measured over the shop panel opened below (a loaded Mac: shop @1280x720 'div.ld-tip').
  await expect(page.getByTestId('loading')).toHaveCount(0, { timeout: 60_000 });
  await page.locator('canvas.game').focus();
  const humanId = await dbg<number>(page, 'humanId');
  const setScale = (k: number) => page.evaluate((x) => (window as unknown as { __faefight: { updateSettings(f: (d: { gameplay: { hudScale: number } }) => void): void } }).__faefight.updateSettings((d) => { d.gameplay.hudScale = x; }), k);

  const bad: string[] = [];
  const check = async (state: string) => {
    for (const vp of VIEWPORTS) for (const k of SCALES) {
      await page.setViewportSize(vp);
      await setScale(k);
      await page.waitForTimeout(250);
      if (SHOTS && (vp.width === 1024 || vp.width === 1046) && k === SCALES[SCALES.length - 1]) await page.screenshot({ path: `${SHOTS}/overlap-${state}-${vp.width}x${vp.height}-hud${k}.png` });
      for (const h of [...(await overlaps(page)), ...(await panelText(page)), ...(await panelCover(page))] as Hit[]) {
        bad.push(`${state} @${vp.width}x${vp.height} hud ${k}: ${h.a} [${h.ar}] × ${h.b} [${h.br}]`);
      }
    }
    await page.setViewportSize(VIEWPORTS[0]);
    await setScale(1);
    await page.waitForTimeout(250);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/overlap-${state}.png` });
  };

  await check('playing');
  await dbg(page, 'openShop');
  await expect(page.locator('.hud .panel')).toBeVisible();
  await check('shop');
  await page.keyboard.press('Escape');
  await page.locator('canvas.game').focus();
  // Every other counter in the same frame: the potion seller and the vault (with a few items in it).
  await dbg(page, 'give', { cash: 300 });
  for (const kind of ['potions', 'vault'] as const) {
    await dbg(page, 'openPanel', kind);
    await expect(page.locator(`.hud .panel.open[data-kind="${kind}"]`)).toBeVisible();
    // The vault's longest footer tip (the upgrade's): it must end in "…" with a tooltip, never run into MORE.
    if (kind === 'vault') await page.getByTestId('vault-upgrade').hover();
    await check(kind);
    await page.keyboard.press('Escape');
    await expect(page.locator('.hud .panel.open')).toHaveCount(0);
    await page.locator('canvas.game').focus();
  }

  // Dead while a build piece is selected (the respawn countdown must not keep the build hint's look or offsets), then
  // the build hint again after the respawn (it must not keep the countdown's offset: both used to stretch the box).
  type Snap = { players: { id: number; alive: boolean; hotbar: string[] }[] };
  const me = async () => (await dbg<Snap>(page, 'snapshot')).players.find((p) => p.id === humanId)!;
  await dbg(page, 'give', { pieces: { wood: 3 } });
  await expect.poll(async () => (await me()).hotbar.indexOf('wood'), { timeout: 10_000 }).toBeGreaterThanOrEqual(0);
  const woodKey = `Digit${(await me()).hotbar.indexOf('wood') + 1}`;
  await page.keyboard.press(woodKey);
  await expect(page.locator('.hud .center-msg.small')).toBeVisible({ timeout: 10_000 });
  await check('build');
  await dbg(page, 'kill', humanId);
  await page.waitForTimeout(800);
  await expect(page.locator('.hud .center-msg')).toContainText(/respawn/i);
  await expect(page.getByTestId('death-recap')).toBeVisible();
  await check('dead');
  // Very narrow windows (and big browser zoom): overlaps between the corner clusters are allowed there, but the top
  // column (controls hint, respawn banner, death recap) stays fully on screen and wraps instead of being clipped.
  for (const vp of [{ width: 640, height: 1000 }, { width: 800, height: 1300 }]) for (const k of SCALES) {
    await page.setViewportSize(vp);
    await setScale(k);
    await page.waitForTimeout(250);
    for (const h of (await overlaps(page)) as Hit[]) if (h.b === 'VIEWPORT' || h.b.startsWith('BANNER')) bad.push(`dead-narrow @${vp.width}x${vp.height} hud ${k}: ${h.a} [${h.ar}] × ${h.b}`);
  }
  await page.setViewportSize(VIEWPORTS[0]);
  await setScale(1);
  await expect.poll(async () => (await me()).alive, { timeout: 30_000 }).toBe(true);
  await page.locator('canvas.game').focus();
  if (!(await page.locator('.hud .center-msg.small').isVisible())) await page.keyboard.press(woodKey);
  await expect(page.locator('.hud .center-msg.small')).toBeVisible({ timeout: 10_000 });
  await check('build-after-respawn');
  await page.keyboard.press(woodKey === 'Digit1' ? 'Digit2' : 'Digit1');

  await dbg(page, 'time', 899.5);
  await expect(page.getByTestId('storm-warn')).toBeVisible({ timeout: 10_000 });
  await check('sudden-death');

  await page.locator('canvas.game').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('/spectate');
  await page.keyboard.press('Enter');
  await expect.poll(() => dbg<number>(page, 'humanId'), { timeout: 15_000 }).toBe(0);
  await page.keyboard.press('Digit2');
  await page.waitForTimeout(600);
  await check('spectating');
  await page.keyboard.press('KeyN');
  await expect(page.getByTestId('cinematic-alive')).toBeVisible({ timeout: 10_000 });
  await check('cinematic');

  mkdirSync('test-results', { recursive: true });
  writeFileSync('test-results/hud-overlap.json', JSON.stringify(bad, null, 1));
  expect(bad, bad.join('\n')).toEqual([]);
});

test('practice range: the practice readout and the rest of the HUD never overlap an open shop, potion seller or vault', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize(VIEWPORTS[0]);
  await page.goto('/?debug=1');
  await page.getByTestId('play-practice-range').click();
  await expect(page.getByTestId('cash')).toHaveText('$∞', { timeout: 60_000 });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __faefight?: { input: { enabled: boolean } } }).__faefight?.input.enabled), { timeout: 60_000 }).toBe(true);
  await expect(page.getByTestId('loading')).toHaveCount(0, { timeout: 60_000 });
  await expect(page.getByTestId('practice-panel')).toBeVisible();
  const bad: string[] = [];
  for (const kind of ['shop', 'potions', 'vault'] as const) {
    await dbg(page, 'openPanel', kind);
    await expect(page.locator(`.hud .panel.open[data-kind="${kind}"]`)).toBeVisible();
    await expect(page.getByTestId('practice-panel')).toBeHidden();
    for (const vp of [...VIEWPORTS, { width: 1600, height: 900 }]) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(250);
      for (const h of await panelCover(page)) bad.push(`practice ${kind} @${vp.width}x${vp.height}: ${h.a} [${h.ar}] × ${h.b} [${h.br}]`);
    }
    await page.setViewportSize(VIEWPORTS[0]);
    await page.keyboard.press('Escape');
    await expect(page.locator('.hud .panel.open')).toHaveCount(0);
    // Closed again: the readout and the HUD come back.
    await expect(page.getByTestId('practice-panel')).toBeVisible();
    await expect(page.locator('.hud .hotbar')).toBeVisible();
    await page.locator('canvas.game').focus();
  }
  expect(bad, bad.join('\n')).toEqual([]);
});
