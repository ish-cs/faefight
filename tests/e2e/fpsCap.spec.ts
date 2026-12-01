import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

/**
 * fps30 (battery 30 fps, faefight-ops/fps30/diagnosis.md): the FPS counter says why frames are capped at 30
 * (menu / unfocused / browser), a blur whose focus event never comes is undone by input, Shift+` toggles the perf
 * detail (F3 is Mission Control on a Mac), and a browser rAF throttle (Chrome Energy Saver: rAF at a steady 30 Hz,
 * simulated here by a 30 Hz requestAnimationFrame) is detected and explained in a dismissible hint.
 */
test.skip(ON_CI, NEEDS_GPU);
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};

const dbg = <T>(page: Page, fn: string) =>
  page.evaluate((f) => (window as unknown as { __faefight: Record<string, () => unknown> }).__faefight[f]() as T, fn);
type Pace = { cap: number; focused: boolean; throttled: boolean; tag: string | null };

const start = async (page: Page) => {
  await page.goto('/?debug=1&bots=1');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText(/\$\d+/, { timeout: 45_000 });
};

test('cap tag: menu and unfocused show "30 fps cap"; input undoes a stuck blur; Shift+` toggles perf detail', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('faefight.settings.v1', JSON.stringify({ v: 2, onboarding: { howToSeen: true }, video: { frameCap: 120, showFps: true } })));
  await start(page);
  const tag = page.getByTestId('fps-tag');
  await expect(tag).toBeHidden();
  expect((await dbg<Pace>(page, 'pace')).cap).toBe(120);

  // a blur with no matching focus event (DevTools, fullscreen / Space switches): capped and tagged…
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(tag).toHaveText('unfocused · 30 fps cap');
  expect((await dbg<Pace>(page, 'pace')).cap).toBe(30);
  // …until the player touches a key: back to the full cap
  await page.locator('canvas.game').focus();
  await page.keyboard.press('KeyQ');
  await expect(tag).toBeHidden();
  expect((await dbg<Pace>(page, 'pace')).cap).toBe(120);

  // pause menu (pointer lock released)
  await page.locator('canvas.game').click();
  await expect.poll(() => page.evaluate(() => !!document.pointerLockElement)).toBe(true);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.evaluate(() => document.exitPointerLock());
  await expect(page.getByTestId('pause')).toBeVisible();
  await expect(tag).toHaveText('menu · 30 fps cap');
  await page.getByTestId('pause').getByRole('button', { name: /resume/i }).click();
  await expect(page.getByTestId('pause')).toBeHidden();
  await expect(tag).toBeHidden();

  // Shift+` (Backquote): perf detail on and off (the setting; ?debug=1 always shows the detail lines); ` alone
  // toggles the counter like F3
  const detailOn = async () => (await dbg<{ video: { perfDetail: boolean } }>(page, 'settings')).video.perfDetail;
  expect(await detailOn()).toBe(false);
  await page.keyboard.press('Shift+Backquote');
  await expect.poll(detailOn).toBe(true);
  await expect(page.getByTestId('fps-detail')).toBeVisible();
  await page.keyboard.press('Shift+Backquote');
  await expect.poll(detailOn).toBe(false);
  await page.keyboard.press('Backquote');
  await expect(page.getByTestId('fps')).toBeHidden();
});

test('browser rAF throttle (steady 30 Hz, light main thread): detected, tagged, governor budgets 30, hint dismissible', async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    localStorage.setItem('faefight.settings.v1', JSON.stringify({ v: 2, onboarding: { howToSeen: true }, video: { frameCap: 120, showFps: true, quality: 'low' } }));
    // what Chrome's Energy Saver does: animation frames at a steady 30 Hz (every callback of an allowed frame runs
    // in it; the others wait for the next allowed frame)
    const raf = window.requestAnimationFrame.bind(window);
    let next = 0, open = -1;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => raf(function gate(t) {
      if (t !== open) {
        if (t + 1 < next) { raf(gate); return; }
        open = t;
        next = Math.max(next + 1000 / 30, t + 1000 / 30 - 4);
      }
      cb(t);
    });
  });
  await start(page);
  await page.locator('canvas.game').focus();
  await expect.poll(async () => { const p = await dbg<Pace>(page, 'pace'); if (env.FPS_DEBUG) console.log(JSON.stringify(p)); return p.throttled; }, { timeout: 30_000, intervals: [2000] }).toBe(true);
  await expect(page.getByTestId('fps-tag')).toHaveText('browser · 30 fps cap');
  // the slow-frames saver (cap 60, trims) gives way: saving can't buy back frames the browser withholds
  await expect.poll(async () => (await dbg<Pace>(page, 'pace')).cap).toBe(120);
  const hint = page.getByTestId('fps-throttle-hint');
  await expect(hint).toBeVisible();
  await expect(hint).toContainText('30 fps');
  await page.getByTestId('fps-throttle-hint-close').click();
  await expect(hint).toHaveCount(0);
});
