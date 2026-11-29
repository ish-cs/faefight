import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

// The in-match HUD pass (docs/ui/hud-pass.md): composited bars, kill confirm, cash counter, HUD size setting.
const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight[f as string](...(a as unknown[])) as T, [fn, args] as const);

test('HUD: bars, kill confirm, cash counter and HUD size', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/?debug=1');
  await page.getByTestId('bots-2').click();
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText('$50', { timeout: 30_000 });

  // HP fill is a transform (no width), and follows HP.
  await dbg(page, 'hp', 40);
  await expect.poll(() => page.locator('.hud .hp-fill').evaluate((n) => (n as HTMLElement).style.transform), { timeout: 5_000 }).toMatch(/scaleX\(0\.4/);
  expect(await page.locator('.hud .hp-fill').evaluate((n) => (n as HTMLElement).style.width)).toBe('');
  await expect(page.getByTestId('hp')).toContainText('40');

  // Cash rolls, then settles on the exact amount.
  await dbg(page, 'give', { cash: 500 });
  const humanId = await dbg<number>(page, 'humanId');
  await expect.poll(async () => (await dbg<{ players: { id: number; inv: { cash: number } }[] }>(page, 'snapshot')).players.find((p) => p.id === humanId)!.inv.cash).toBeGreaterThanOrEqual(500);
  const real = (await dbg<{ players: { id: number; inv: { cash: number } }[] }>(page, 'snapshot')).players.find((p) => p.id === humanId)!.inv.cash;
  await expect(page.getByTestId('cash')).toHaveText(`$${real}`);

  // A kill by us: hit marker (kill) + "KILL name" under the crosshair.
  const victim = (await dbg<{ players: { id: number; name: string }[] }>(page, 'snapshot')).players.find((p) => p.id !== humanId)!;
  await dbg(page, 'kill', victim.id, humanId);
  await expect(page.getByTestId('crosshair')).toHaveClass(/\bkill\b/, { timeout: 5_000 });
  await expect(page.getByTestId('kill-confirm')).toContainText(victim.name);

  // HUD size: the setting lands on <html> as --hud-scale and scales the clusters (transform, not layout).
  await page.evaluate(() => (window as unknown as { __faefight: { updateSettings(f: (d: { gameplay: { hudScale: number } }) => void): void } }).__faefight.updateSettings((d) => { d.gameplay.hudScale = 1.2; }));
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--hud-scale').trim())).toBe('1.2');
  const m = await page.locator('.hud .bl').evaluate((n) => getComputedStyle(n).transform);
  expect(m).toMatch(/^matrix\(1\.2,/);
  await page.screenshot({ path: 'test-results/hud-pass.png' });
});
