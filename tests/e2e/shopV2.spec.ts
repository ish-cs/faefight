import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU); // the shader warm-up makes a software-GL match load exceed 30 s

// Shop v2: four tabs, tile states (buy / can't afford / owned → lock → locked / max stock), hotkeys (Tab ←→ 1–9 R),
// the quick strip and BUY ×N, opening on the last tab. SHOP_SHOTS=<dir> also saves a screenshot of each tab.
type Snap = { players: { id: number; island: number; locked: string[]; inv: { cash: number; medkits: number; smokes?: number; pieces: Record<string, number>; weapons: Record<string, unknown> } }[] };
type Isl = { center: { x: number; z: number }; shop: { x: number; z: number } };
const SHOTS = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SHOP_SHOTS;

const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight[f as string](...(a as unknown[])) as T, [fn, args] as const);

test('shop v2: tabs, tile states, hotkeys, quick strip, BUY ×N, re-buy, opens on last tab', async ({ page }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/?debug=1');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText(/\$\d+/, { timeout: 60_000 });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __faefight: { input: { enabled: boolean } } }).__faefight.input.enabled), { timeout: 60_000 }).toBe(true);
  await expect(page.getByTestId('loading')).toHaveCount(0, { timeout: 60_000 });
  const humanId = await dbg<number>(page, 'humanId');
  const me = async () => (await dbg<Snap>(page, 'snapshot')).players.find((p) => p.id === humanId)!;
  const home = (await dbg<Isl[]>(page, 'map'))[(await me()).island];
  const dx = home.center.x - home.shop.x, dz = home.center.z - home.shop.z, d = Math.hypot(dx, dz);
  await dbg(page, 'teleport', home.shop.x + (dx / d) * 1.5, home.shop.z + (dz / d) * 1.5);
  await expect(page.getByText('E  Shop')).toBeVisible({ timeout: 10_000 });
  const cash0 = (await me()).inv.cash; // $50 start
  await page.locator('canvas.game').focus();
  await page.keyboard.press('KeyE');
  await expect(page.locator('.shop2')).toBeVisible();

  // Opens on WEAPONS the first time; featured card first (key 1), every tile has real baked art (no emoji / SVG icons).
  await expect(page.getByTestId('shop-tab-weapons')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.sh-grid .shop-item').first()).toHaveClass(/big/);
  await expect(page.locator('.sh-grid .shop-item .sh-art > *')).toHaveCount(7);
  expect(await page.locator('.sh-grid .shop-item .sh-art > *').evaluateAll((es) => es.every((e) => getComputedStyle(e).backgroundImage.includes('shop-items')))).toBe(true);
  await expect(page.locator('.sh-grid .sicon')).toHaveCount(0);

  // Can't afford: the sniper ($800) with $50 → red price, click refused, no money spent.
  const sniper = page.getByTestId('buy-sniper');
  await expect(sniper).toHaveClass(/poor/);
  await expect(sniper).toHaveAttribute('aria-disabled', 'true');
  await sniper.click({ force: true }); // aria-disabled: Playwright would wait for it to enable
  await page.waitForTimeout(400);
  expect((await me()).inv.cash).toBe(cash0);
  // Detail panel: real stats from the item params.
  await sniper.hover();
  await expect(page.getByTestId('shop-detail')).toContainText('Sniper rifle');
  await expect(page.locator('.sh-detail .sh-stat')).toHaveCount(4);
  await expect(page.getByTestId('shop-info')).toContainText('need $');

  // Owned → LOCK $x → LOCKED ✓ on the same tile (no separate lock tiles).
  await dbg(page, 'give', { cash: 3000 });
  await expect.poll(async () => (await me()).inv.cash).toBe(cash0 + 3000);
  const pistol = page.getByTestId('buy-pistol');
  await expect(pistol).toHaveAttribute('data-mode', 'lock');
  await expect(pistol.locator('.iprice')).toHaveText('LOCK $200');
  await expect(pistol.locator('.ibadge svg')).toHaveCount(1);
  await expect(page.locator('[data-testid^="buy-lock"]')).toHaveCount(0);
  // Key 2 = the pistol's slot (key 1 is the featured sniper).
  await expect(pistol.locator('.sh-key')).toHaveText('2');
  await page.keyboard.press('Digit2');
  await expect(pistol).toHaveAttribute('data-mode', 'locked');
  await expect(pistol.locator('.iprice')).toHaveText('LOCKED');
  await expect(pistol).toHaveAttribute('aria-disabled', 'true');
  expect((await me()).locked).toEqual(['pistol']);
  // A gun you don't own: BUY, then the same tile turns into its lock.
  const smg = page.getByTestId('buy-smg');
  await expect(smg).toHaveAttribute('data-mode', 'buy');
  await smg.click();
  await expect(smg).toHaveAttribute('data-mode', 'lock');
  if (SHOTS) { await sniper.hover(); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/shop-weapons.png` }); }

  // Tab / ← → switch category (letter keys don't).
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('shop-tab-building')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('shop-tab-weapons')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('KeyQ');
  await page.keyboard.press('KeyD');
  await expect(page.getByTestId('shop-tab-weapons')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('shop-tab-building')).toHaveAttribute('aria-selected', 'true');

  // BUILDING: number key buys that slot; BUY ×N buys several.
  const woodSlot = Number(await page.getByTestId('buy-wood').getAttribute('data-slot'));
  const wood0 = (await me()).inv.pieces.wood ?? 0;
  await page.keyboard.press(`Digit${woodSlot}`);
  await expect.poll(async () => (await me()).inv.pieces.wood ?? 0).toBe(wood0 + 1);
  await page.getByTestId('buy-wood').hover();
  await expect(page.getByTestId('shop-buy-n')).toHaveText('Buy ×5');
  await page.getByTestId('shop-buy-n').click();
  await expect.poll(async () => (await me()).inv.pieces.wood ?? 0, { timeout: 10_000 }).toBe(wood0 + 6);
  if (SHOTS) { await page.getByTestId('buy-container').hover(); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/shop-building.png` }); }

  // GEAR: max stock (carry 3 smokes).
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('shop-tab-gear')).toHaveAttribute('aria-selected', 'true');
  await dbg(page, 'give', { smokes: 3 });
  const smoke = page.getByTestId('buy-smoke');
  await expect(smoke.locator('.istatus')).toHaveText('Max stock');
  await expect(smoke).toHaveAttribute('aria-disabled', 'true');
  if (SHOTS) { await page.getByTestId('buy-charge').hover(); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/shop-gear.png` }); }

  // SUPPORT: medkit + generator upgrade + the centre-shop note.
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('shop-tab-support')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.sh-grid .shop-item')).toHaveCount(2);
  await expect(page.getByTestId('buy-genUpgrade')).toBeVisible();
  await expect(page.getByTestId('shop-support-note')).toContainText('Potions and shields');
  if (SHOTS) { await page.getByTestId('buy-genUpgrade').hover(); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/shop-support.png` }); }

  // Quick strip: a common buy is one click from any tab (here: wood from SUPPORT, medkit too).
  const med0 = (await me()).inv.medkits;
  await page.getByTestId('quick-medkit').click();
  await expect.poll(async () => (await me()).inv.medkits).toBe(med0 + 1);
  await page.getByTestId('quick-wood').click();
  await expect.poll(async () => (await me()).inv.pieces.wood ?? 0).toBe(wood0 + 7);

  // Close: reopening lands on the last tab; R re-buys the last visit's loadout (what can still be bought).
  await page.keyboard.press('Escape');
  await expect(page.locator('.shop2')).toHaveCount(0);
  await page.locator('canvas.game').focus();
  await page.keyboard.press('KeyE');
  await expect(page.getByTestId('shop-tab-support')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('shop-rebuy')).toContainText('Re-buy last');
  const before = await me();
  await page.keyboard.press('KeyR');
  // Last visit: pistol lock (now locked: skipped), smg (owned: skipped), 6 wood + 1 wood, 1 medkit.
  await expect.poll(async () => (await me()).inv.pieces.wood ?? 0, { timeout: 15_000 }).toBe((before.inv.pieces.wood ?? 0) + 7);
  await expect.poll(async () => (await me()).inv.medkits).toBe(before.inv.medkits + 1);
  expect(Object.keys((await me()).inv.weapons).sort()).toEqual(Object.keys(before.inv.weapons).sort());

  // Fits every window without scrolling (1024×768 up to 1920×1080, the user's tall 1046×1734, short 1100×700).
  for (const vp of [{ width: 1024, height: 768 }, { width: 1280, height: 720 }, { width: 1100, height: 700 }, { width: 1920, height: 1080 }, { width: 1046, height: 1734 }]) {
    await page.setViewportSize(vp);
    await page.waitForTimeout(200);
    const fit = await page.evaluate(() => {
      const r = document.querySelector('.hud .panel')!.getBoundingClientRect(), f = document.querySelector('.sh-foot')!.getBoundingClientRect();
      return { footInPanel: f.bottom <= r.bottom + 1, inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight };
    });
    expect(fit, `${vp.width}x${vp.height}`).toEqual({ footInPanel: true, inside: true });
  }
  await page.keyboard.press('Escape');

  expect(errors).toEqual([]);
});
