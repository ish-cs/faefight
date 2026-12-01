import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

// The minimap (src/client/minimap): renders in the top-right column, G opens the whole map, the settings turn it
// off, and it costs ≤ 0.1 ms of CPU per frame on average (it redraws at 12 Hz, not every frame).
const SHOTS = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.E2E_SHOTS;
type Stats = { draws: number; ms: number; frames: number; big: boolean; markers: number; baked: boolean; bake: { ms: number; cpuMs: number; taskMs: number } };
type BakeInfo = { w: number; h: number; opaque: number; sea: number; colours: number };

const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight[f as string](...(a as unknown[])) as T, [fn, args] as const);

/** Opaque pixels in the canvas (it draws something), sampled. */
const inked = (page: Page, sel: string) => page.locator(sel).evaluate((c) => {
  const cv = c as HTMLCanvasElement, g = cv.getContext('2d')!;
  const d = g.getImageData(0, 0, cv.width, cv.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4 * 7) if (d[i] > 0) n++;
  return n;
});

test('minimap: renders, big map on G, off in settings, under 0.1 ms per frame', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/?debug=1&bots=7');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText(/\$\d+/, { timeout: 60_000 });
  await page.locator('canvas.game').focus();

  const mm = page.getByTestId('minimap');
  await expect(mm).toBeVisible();
  await expect.poll(() => inked(page, '[data-testid="minimap"] canvas'), { timeout: 10_000 }).toBeGreaterThan(200);
  // v2: the ground is a top-down bake of the real world (minimap/bake.ts), done right after the warm-up.
  await expect.poll(async () => (await dbg<Stats>(page, 'minimap')).baked, { timeout: 20_000 }).toBe(true);
  const st = await dbg<Stats>(page, 'minimap');
  console.info(`[minimap] bake: main thread ${st.bake.cpuMs.toFixed(0)} ms (longest task ${st.bake.taskMs.toFixed(0)} ms), ${st.bake.ms.toFixed(0)} ms wall`);
  expect(st.bake.cpuMs).toBeLessThanOrEqual(150);
  expect(st.bake.taskMs).toBeLessThanOrEqual(50); // in small tasks: no long freeze
  // A real picture, not a blank or flat target: an 8-player Harbor is mostly sea with islands and docks, many colours.
  const info = (await dbg<BakeInfo>(page, 'minimapBake'))!;
  console.info(`[minimap] bake ${info.w}×${info.h}: ${(info.sea * 100).toFixed(0)} % sea, ${info.colours} colours`);
  expect(info.w).toBeGreaterThanOrEqual(2048);
  expect(info.opaque).toBe(1);
  expect(info.sea).toBeGreaterThan(0.35);
  expect(info.sea).toBeLessThan(0.9);
  expect(info.colours).toBeGreaterThan(150);
  if (SHOTS) {
    const png = await dbg<string>(page, 'minimapBake', true);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(`${SHOTS}/minimap-bake.png`, Buffer.from(png.split(',')[1], 'base64'));
  }
  // In the top-right column, under the fps counter.
  const [fps, box] = [await page.getByTestId('fps').boundingBox(), await mm.boundingBox()];
  expect(box!.y).toBeGreaterThanOrEqual(fps!.y + fps!.height);
  expect(box!.x + box!.width).toBeGreaterThan(1280 - 40);

  // Perf: average CPU per frame over a few seconds of play.
  await dbg(page, 'minimap'); // warm
  const a = await dbg<Stats>(page, 'minimap');
  await page.waitForTimeout(4000);
  const b = await dbg<Stats>(page, 'minimap');
  const perFrame = (b.ms - a.ms) / Math.max(1, b.frames - a.frames);
  console.info(`[minimap] ${b.draws - a.draws} redraws over ${b.frames - a.frames} frames, ${(b.ms - a.ms).toFixed(1)} ms → ${perFrame.toFixed(3)} ms/frame`);
  expect(b.frames - a.frames).toBeGreaterThan(30);
  expect(perFrame).toBeLessThanOrEqual(0.1);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/minimap-corner.png` });

  // G: the whole map.
  await page.keyboard.press('KeyG');
  await expect(page.getByTestId('minimap-big')).toBeVisible();
  await expect.poll(() => inked(page, '[data-testid="minimap-big"] canvas'), { timeout: 10_000 }).toBeGreaterThan(200);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/minimap-big.png` });
  await page.keyboard.press('KeyG');
  await expect(page.getByTestId('minimap-big')).toBeHidden();

  // Sudden death: the storm ring shows; every living player is revealed.
  await dbg(page, 'time', 899.5);
  await expect(page.getByTestId('storm-warn')).toBeVisible({ timeout: 10_000 });
  await expect.poll(async () => (await dbg<Stats>(page, 'minimap')).markers, { timeout: 10_000 }).toBe(7);
  await page.keyboard.press('KeyG');
  await page.waitForTimeout(400);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/minimap-big-sd.png` });
  await page.keyboard.press('KeyG');

  // Settings: off hides it; size changes it.
  const set = (key: string, v: unknown) => page.evaluate(([k, x]) => (window as unknown as { __faefight: { updateSettings(m: (d: { gameplay: Record<string, unknown> }) => void): void } })
    .__faefight.updateSettings((d) => { d.gameplay[k as string] = x; }), [key, v] as const);
  await set('minimapSize', 'large');
  await expect.poll(async () => (await mm.boundingBox())?.width ?? 0).toBeGreaterThan(box!.width + 20);
  await set('minimap', false);
  await expect(mm).toBeHidden();
});
