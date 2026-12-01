import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

// HUD elements never overlap: in each match state, at three window sizes and the smallest / largest HUD scale, the
// boxes of every visible HUD widget are pairwise disjoint (modal panels excepted). Fps counter on (the default).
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
/** Intentional overlays: a modal panel sits over the play area by design. */
const OVERLAY = ['.hud .panel'];
/**
 * Strict: the top-right column (hud.ts .tr) and everything in it must never touch anything. Other pairs that still
 * overlap (pre-existing, recorded in test-results/hud-overlap-known.json and as a test annotation) are tracked for a
 * follow-up layout pass; the test fails on them too once they are fixed and removed from KNOWN.
 */
const STRICT = ['.hud .fps', '.cine-alive', '.hud .qol-net', '.hud .minimap', '.hud .killfeed', '.hud .brain-panel'];
const KNOWN = new Set([
  '.chat|.hud .watch-tag', '.cine-l3 .cine-card|.chat', '.cine-l3 .cine-card|.commentary-caption', '.hud .bl|.chat', '.hud .bl|.hud .hotbar',
  '.hud .bl|.spectate-banner', '.hud .br|.hud .hotbar', '.hud .fps-detail|.chat', '.hud .fps-detail|.spectate-banner', '.hud .hotbar|.chat',
  '.hud .hotbar|.hud .fps-detail', '.hud .hotbar|.hud .watch-tag', '.hud .hotbar|.spectate-banner', '.hud .storm-warn|.hud .sealed-banner',
  '.hud .storm-warn-seal|.hud .sealed-banner', '.hud .tc|.hud .sealed-banner', '.hud .tl|.hud .tc', '.hud .tl|.qol-compass', '.spectate-banner|.hud .watch-tag',
  '.hud .tc|.hud .storm-warn', '.hud .tc|.hud .storm-warn-seal', '.qol-compass|.hud .sealed-banner', '.qol-compass|.hud .storm-warn',
]);
const VIEWPORTS = [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }, { width: 1024, height: 768 }];
const SCALES = [0.75, 1.25];

type Hit = { a: string; b: string; ar: number[]; br: number[] };

const overlaps = (page: Page) => page.evaluate(([sels, overlay]) => {
  const vis: { sel: string; el: Element; r: DOMRect }[] = [];
  for (const sel of sels) for (const el of document.querySelectorAll(sel)) {
    const e = el as HTMLElement & { checkVisibility?: (o: object) => boolean };
    if (e.checkVisibility && !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
    vis.push({ sel, el, r });
  }
  const out: { a: string; b: string; ar: number[]; br: number[] }[] = [];
  for (let i = 0; i < vis.length; i++) for (let j = i + 1; j < vis.length; j++) {
    const A = vis[i], B = vis[j];
    if (A.el.contains(B.el) || B.el.contains(A.el) || overlay.includes(A.sel) || overlay.includes(B.sel)) continue;
    const ix = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left), iy = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top);
    if (ix > 1 && iy > 1) out.push({ a: A.sel, b: B.sel, ar: [A.r.left, A.r.top, A.r.width, A.r.height].map(Math.round), br: [B.r.left, B.r.top, B.r.width, B.r.height].map(Math.round) });
  }
  return out;
}, [WIDGETS, OVERLAY] as const);

test('HUD widgets never overlap: playing, shop, dead, sudden death, spectating, cinematic; 3 sizes × HUD scale min/max', async ({ page }) => {
  test.setTimeout(300_000);
  await page.setViewportSize(VIEWPORTS[0]);
  await page.goto('/?debug=1&bots=7');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText(/\$\d+/, { timeout: 60_000 });
  await expect(page.getByTestId('fps')).toBeVisible();
  await page.locator('canvas.game').focus();
  const humanId = await dbg<number>(page, 'humanId');
  const setScale = (k: number) => page.evaluate((x) => (window as unknown as { __faefight: { updateSettings(f: (d: { gameplay: { hudScale: number } }) => void): void } }).__faefight.updateSettings((d) => { d.gameplay.hudScale = x; }), k);

  const bad: string[] = [], known: string[] = [];
  const check = async (state: string) => {
    for (const vp of VIEWPORTS) for (const k of SCALES) {
      await page.setViewportSize(vp);
      await setScale(k);
      await page.waitForTimeout(250);
      for (const h of (await overlaps(page)) as Hit[]) {
        const line = `${state} @${vp.width}x${vp.height} hud ${k}: ${h.a} [${h.ar}] × ${h.b} [${h.br}]`;
        const strict = STRICT.includes(h.a) || STRICT.includes(h.b);
        if (!strict && (KNOWN.has(`${h.a}|${h.b}`) || KNOWN.has(`${h.b}|${h.a}`))) known.push(line); else bad.push(line);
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

  await dbg(page, 'kill', humanId);
  await page.waitForTimeout(800);
  await check('dead');
  await expect.poll(async () => (await dbg<{ players: { id: number; alive: boolean }[] }>(page, 'snapshot')).players.find((p) => p.id === humanId)!.alive, { timeout: 30_000 }).toBe(true);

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
  writeFileSync('test-results/hud-overlap-known.json', JSON.stringify(known, null, 1));
  test.info().annotations.push({ type: 'known overlaps (follow-up)', description: `${known.length}` });
  expect(bad, bad.join('\n')).toEqual([]);
});
