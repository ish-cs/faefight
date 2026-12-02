import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

/**
 * 100 players (you + 99 bots, a cluster map): the HUD stays compact (seal chips for your own cluster plus one ALIVE
 * count, compass markers for your cluster's islands only), and far enemies are drawn as instanced stand-ins.
 */
type Snap = { players: { id: number; island: number; eliminated: boolean }[] };
const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => {
    const api = (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight;
    return api[f as string](...(a as unknown[])) as T;
  }, [fn, args] as const);

test('100 players: compact chip row and compass, far enemies as stand-ins', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto('/?debug=1&bots=99');
  await page.getByTestId('play-hard').click();
  await expect(page.getByTestId('cash')).toBeVisible({ timeout: 180_000 });
  await expect.poll(async () => (await dbg<Snap | null>(page, 'snapshot'))?.players.length ?? 0, { timeout: 30_000 }).toBe(100);
  const snap = (await dbg<Snap>(page, 'snapshot'));

  // Chip row: your cluster (8-10 islands, "You" among them) plus the ALIVE count, not 100 chips.
  const chips = page.locator('.seal-chip');
  const n = await chips.count();
  expect(n).toBeGreaterThanOrEqual(9);
  expect(n).toBeLessThanOrEqual(11);
  await expect(page.locator('.seal-chip .name').filter({ hasText: /^You$/ })).toHaveCount(1);
  const alive = snap.players.filter((p) => !p.eliminated).length;
  await expect(page.getByTestId('alive-count')).toContainText(/ALIVE/);
  await expect(page.getByTestId('alive-count')).toContainText(new RegExp(`\\d+/100`));
  expect(alive).toBeGreaterThan(90);
  // Whole chip row fits on screen.
  const row = await page.locator('.seals').boundingBox();
  const vw = page.viewportSize()!.width;
  expect(row!.x).toBeGreaterThanOrEqual(0);
  expect(row!.x + row!.width).toBeLessThanOrEqual(vw);

  // Compass: island markers only for your own cluster.
  await page.waitForTimeout(1000);
  const shown = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="compass"] .qc-marker.island:not(.center)')]
    .filter((e) => e.style.display !== 'none').length);
  expect(shown).toBeLessThanOrEqual(10);

  // Far enemies: one instanced stand-in mesh with some instances (other clusters are in view at the start).
  await expect.poll(() => page.evaluate(() => {
    const r = (window as unknown as { __faefight: { renderer: { scene: { getObjectByName(n: string): { count: number } | undefined } } } }).__faefight.renderer;
    return r.scene.getObjectByName('farPlayers')?.count ?? 0;
  }), { timeout: 20_000 }).toBeGreaterThan(0);
});
