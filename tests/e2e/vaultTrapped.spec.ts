import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

// The vault on the bunker floor (2026-11-29): store a charge at it, get sealed in and killed, respawn trapped: the
// HUD points at the stored charge, the vault opens from the spawn, and taking the charge out clears the hint.

type Inv = { charges: number };
type Me = { id: number; island: number; alive: boolean; breakoutUntil: number | null; inv: Inv; vault: Inv; hotbar: (string | null)[] };
type P = { x: number; z: number };
type Isl = { center: P; vault: P; bunker: { center: P } };
type Snap = { players: Me[]; sealed: boolean[] };

const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => {
    const api = (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight;
    return api[f as string](...(a as unknown[])) as T;
  }, [fn, args] as const);

test('trapped respawn: the charge stored in the floor vault is pointed out and taken from the spawn', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?debug=1');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText('$50', { timeout: 30_000 });
  await expect.poll(() => page.evaluate(() =>
    !(window as unknown as { __faefightLoading?: { visible(): boolean } }).__faefightLoading?.visible()), { timeout: 60_000 }).toBe(true);

  const humanId = await dbg<number>(page, 'humanId');
  const map = await dbg<Isl[]>(page, 'map');
  const snap = () => dbg<Snap>(page, 'snapshot');
  const me = async () => (await snap()).players.find((p) => p.id === humanId)!;
  const island = (await me()).island;
  const home = map[island];
  const bot = (await snap()).players.find((p) => p.id !== humanId)!.id;

  // Store a charge: walk up to the safe inside the bunker (toward the island centre from it), click it into the vault.
  await dbg(page, 'give', { charges: 1 });
  await expect.poll(async () => (await me()).inv.charges).toBe(1);
  const dx = home.center.x - home.vault.x, dz = home.center.z - home.vault.z, d = Math.hypot(dx, dz);
  await dbg(page, 'teleport', home.vault.x + (dx / d) * 1.2, home.vault.z + (dz / d) * 1.2);
  await expect(page.getByText('E  Vault')).toBeVisible();
  await page.locator('canvas.game').focus();
  await page.keyboard.press('KeyE');
  await expect(page.locator('.panel.open')).toBeVisible(); // (closePanel drops the 'panel' test id)
  await page.getByTestId(`vault-hot-${(await me()).hotbar.indexOf('charge')}`).click();
  await expect.poll(async () => { const m = await me(); return [m.inv.charges, m.vault.charges]; }).toEqual([0, 1]);
  await page.keyboard.press('Escape');

  // Killed, then sealed in by the bot while waiting to respawn (dying with the bunker already sealed is final): the
  // respawn countdown already mentions the stored charge.
  await dbg(page, 'kill', humanId, bot);
  await expect.poll(async () => (await me()).alive).toBe(false);
  for (const door of [0, 1, 2]) await dbg(page, 'plugDoor', door, bot);
  await expect.poll(async () => (await snap()).sealed[island]).toBe(true);
  await expect(page.locator('.center-msg')).toContainText('Vault: 1 charge', { timeout: 10_000 });

  // Respawned trapped: BREAK OUT banner with the hint; the vault is in reach of the spawn.
  await expect.poll(async () => { const m = await me(); return m.alive && m.breakoutUntil !== null; }, { timeout: 20_000 }).toBe(true);
  const banner = page.locator('.sealed-banner');
  await expect(banner).toContainText('BREAK OUT');
  await expect(banner).toContainText('Vault: 1 charge');
  await expect(page.getByText('E  Vault')).toBeVisible();
  await page.locator('canvas.game').focus();
  await page.keyboard.press('KeyE');
  await expect(page.locator('.panel.open')).toBeVisible(); // (closePanel drops the 'panel' test id)
  await page.getByTestId('vault-store-charge').click();
  await expect.poll(async () => { const m = await me(); return [m.inv.charges, m.vault.charges]; }).toEqual([1, 0]);
  await page.keyboard.press('Escape');
  // In hand now: the banner stops pointing at the vault.
  await expect(banner).toContainText('BREAK OUT');
  await expect(banner).not.toContainText('Vault:');
  expect(errors, errors.join('\n')).toEqual([]);
});
