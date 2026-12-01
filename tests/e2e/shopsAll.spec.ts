import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU); // the shader warm-up makes a software-GL match load exceed 30 s

// Every counter in the shop v2 style: the potion seller (one page: featured big shield, tiles, detail panel, 1–5 buy,
// click buy, can't afford, R re-buy) and the vault (frame, item-render cells, upgrade card with real stats, 1–9 bank
// a hotbar slot, can't-afford upgrade, upgrade). SHOP_SHOTS=<dir> also saves a screenshot of each panel.
type Inv = { cash: number; potions: Record<string, number>; pieces: Record<string, number>; medkits: number };
type Me = { id: number; island: number; inv: Inv; vault: Inv; vaultLevel?: number; hotbar: (string | null)[] };
type Isl = { center: { x: number; z: number }; shop: { x: number; z: number }; vault: { x: number; z: number } };
const SHOTS = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SHOP_SHOTS;

const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight[f as string](...(a as unknown[])) as T, [fn, args] as const);

async function start(page: Page, errors: string[]) {
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/?debug=1');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText('$50', { timeout: 60_000 });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __faefight: { input: { enabled: boolean } } }).__faefight.input.enabled), { timeout: 60_000 }).toBe(true);
  await expect(page.getByTestId('loading')).toHaveCount(0, { timeout: 60_000 });
  const humanId = await dbg<number>(page, 'humanId');
  const me = async () => (await dbg<{ players: Me[] }>(page, 'snapshot')).players.find((p) => p.id === humanId)!;
  const home = (await dbg<Isl[]>(page, 'map'))[(await me()).island];
  return { me, home };
}

/** Every tile shows its baked render (the atlas), never an SVG icon or emoji. */
async function expectAtlasArt(page: Page, sel: string, n: number) {
  await expect(page.locator(`${sel} .shop-art`)).toHaveCount(n);
  expect(await page.locator(`${sel} .shop-art`).evaluateAll((es) => es.every((e) => getComputedStyle(e).backgroundImage.includes('shop-items')))).toBe(true);
  await expect(page.locator(`${sel} :is(.sh-art, .sicon, .sh-hero) svg`)).toHaveCount(0); // (the hidden padlock overlay is an SVG)
}

test('potion seller: shop v2 look, featured card, detail stats, click buy, can\'t afford, 1–5 hotkeys, R re-buy', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { me, home } = await start(page, errors);
  const dx = home.center.x - home.shop.x, dz = home.center.z - home.shop.z, d = Math.hypot(dx, dz);
  const sx = home.center.x + dx / d * 4, sz = home.center.z + dz / d * 4;
  await dbg(page, 'potionShop', sx, sz);
  await dbg(page, 'teleport', sx - (dx / d) * 1.2, sz - (dz / d) * 1.2);
  await expect(page.getByText('E  Potion seller')).toBeVisible({ timeout: 10_000 });
  await page.locator('canvas.game').focus();
  await page.keyboard.press('KeyE');
  const panel = page.locator('.shop2[data-catalog="potions"]');
  await expect(panel).toBeVisible();
  await expect(page.locator('.panel-title')).toHaveText('Potion seller');
  await expect(page.locator('.hud .panel .sh-brackets')).toHaveCount(1);
  // One page: no tabs, no quick strip; the big shield is the featured card on key 1; 5 tiles with real renders.
  await expect(panel.locator('.sh-tabs')).toHaveCount(0);
  await expect(panel.locator('.sh-qbtn')).toHaveCount(0);
  const tiles = panel.locator('.sh-grid .shop-item');
  await expect(tiles).toHaveCount(5);
  await expect(tiles.first()).toHaveAttribute('data-item', 'shieldBig');
  await expect(tiles.first()).toHaveClass(/big/);
  await expectAtlasArt(page, '.shop2[data-catalog="potions"] .sh-grid', 5);
  await expect(page.getByTestId('buy-medkit')).toHaveCount(0);
  for (const [i, k] of ['shieldBig', 'shieldSmall', 'healPotion', 'speedPotion', 'grapple'].entries()) await expect(page.getByTestId(`buy-${k}`).locator('.sh-key')).toHaveText(String(i + 1));
  // Rarity edge by price (cosmetic): $50 common, $100 rare.
  await expect(page.getByTestId('buy-shieldSmall')).toHaveAttribute('data-rarity', 'common');
  await expect(page.getByTestId('buy-shieldBig')).toHaveAttribute('data-rarity', 'rare');

  // Can't afford with $50: the big shield ($100) is red, refused, nothing spent. The detail panel says how much is missing.
  const big = page.getByTestId('buy-shieldBig');
  await expect(big).toHaveClass(/poor/);
  await expect(big).toHaveAttribute('aria-disabled', 'true');
  await big.click({ force: true });
  await page.keyboard.press('Digit1');
  await page.waitForTimeout(400);
  expect((await me()).inv.cash).toBe(50);
  expect((await me()).inv.potions.shieldBig ?? 0).toBe(0);
  await big.hover();
  await expect(page.getByTestId('shop-detail')).toContainText('Big shield potion');
  await expect(page.locator('.sh-detail .sh-stat')).toHaveCount(3);
  await expect(page.locator('.sh-detail .sh-stat').first()).toContainText('+50');
  await expect(page.getByTestId('shop-info')).toContainText('need $50 more');
  await expect(page.getByTestId('shop-buy')).toHaveClass(/poor/);

  // Click buys (the small shield, $50).
  await page.getByTestId('buy-shieldSmall').click();
  await expect.poll(async () => (await me()).inv.potions.shieldSmall ?? 0).toBe(1);
  await expect(page.getByTestId('buy-shieldSmall').locator('.ibadge')).toHaveText('×1');
  // Hotkeys: 1 = big shield, 3 = heal; the BUY button buys the selection.
  await dbg(page, 'give', { cash: 1000 });
  await expect.poll(async () => (await me()).inv.cash).toBe(1000);
  await page.keyboard.press('Digit1');
  await expect.poll(async () => (await me()).inv.potions.shieldBig ?? 0).toBe(1);
  await page.keyboard.press('Digit3');
  await expect.poll(async () => (await me()).inv.potions.healPotion ?? 0).toBe(1);
  await page.getByTestId('buy-speedPotion').hover();
  await page.getByTestId('shop-buy').click();
  await expect.poll(async () => (await me()).inv.potions.speedPotion ?? 0).toBe(1);
  if (SHOTS) { await big.hover(); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/potions.png` }); }

  // R: the last visit again (its own loadout, separate from the home shop's).
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await page.locator('canvas.game').focus();
  await page.keyboard.press('KeyE');
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('shop-rebuy')).toContainText('$330');
  const before = (await me()).inv.potions;
  await page.keyboard.press('KeyR');
  await expect.poll(async () => (await me()).inv.potions).toEqual({
    shieldSmall: (before.shieldSmall ?? 0) + 1, shieldBig: (before.shieldBig ?? 0) + 1, healPotion: (before.healPotion ?? 0) + 1, speedPotion: (before.speedPotion ?? 0) + 1,
  });
  await page.keyboard.press('Escape');
  expect(errors, errors.join('\n')).toEqual([]);
});

test('vault: shop v2 frame, item-render cells, upgrade card with stats, 1–9 bank a slot, can\'t afford, upgrade', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  const { me, home } = await start(page, errors);
  await dbg(page, 'give', { pieces: { wood: 10 }, medkits: 3 });
  await expect.poll(async () => (await me()).inv.pieces.wood).toBe(10);
  const dx = home.center.x - home.vault.x, dz = home.center.z - home.vault.z, d = Math.hypot(dx, dz);
  await dbg(page, 'teleport', home.vault.x + (dx / d) * 1.2, home.vault.z + (dz / d) * 1.2);
  await expect(page.getByText('E  Vault')).toBeVisible({ timeout: 10_000 });
  await page.locator('canvas.game').focus();
  await page.keyboard.press('KeyE'); // a tap opens the panel
  const panel = page.locator('.shop2.vault2');
  await expect(panel).toBeVisible();
  await expect(page.locator('.panel-title')).toHaveText('Vault');
  await expect(panel.locator('.sh-brackets')).toHaveCount(1);
  await expect(panel.locator('.sh-cash b')).toHaveText('$50');
  // Cells: baked item renders with a rarity edge and the hotbar slot key.
  const carried = page.getByTestId('vault-grid-carried');
  const n = await carried.locator('.vcell:not(.empty)').count();
  expect(n).toBeGreaterThanOrEqual(3); // pistol, wood, medkit
  await expectAtlasArt(page, '[data-testid="vault-grid-carried"]', n);
  const woodSlot = (await me()).hotbar.indexOf('wood');
  await expect(page.getByTestId(`vault-hot-${woodSlot}`).locator('.sh-key')).toHaveText(String(woodSlot + 1));
  await expect(page.getByTestId(`vault-hot-${woodSlot}`)).toHaveAttribute('data-rarity', 'common');

  // Upgrade card: real stats (this level → next), the vault render, can't afford at $50 ($250).
  const card = page.getByTestId('vault-card');
  await expect(card.locator('.sh-stat')).toHaveCount(4);
  await expect(card.locator('.sh-stat').first()).toContainText('2% → 3%/min');
  await expectAtlasArt(page, '[data-testid="vault-card"] .sh-hero', 1);
  await expect(card.locator('.sh-kicker')).toContainText('Lv1 → Lv2');
  const up = page.getByTestId('vault-upgrade');
  await expect(up).toHaveText(/Upgrade → Lv2 · \$250/);
  await expect(up).toHaveAttribute('aria-disabled', 'true');
  await expect(up).toHaveClass(/poor/);
  await up.click({ force: true });
  await page.waitForTimeout(400);
  expect((await me()).vaultLevel ?? 1).toBe(1);

  // Hotkeys: the wood slot's number banks the stack; Shift + the medkit slot banks one.
  await page.keyboard.press(`Digit${woodSlot + 1}`);
  await expect.poll(async () => [(await me()).inv.pieces.wood ?? 0, (await me()).vault.pieces.wood ?? 0]).toEqual([0, 10]);
  const medSlot = (await me()).hotbar.indexOf('medkit');
  await page.keyboard.press(`Shift+Digit${medSlot + 1}`);
  await expect.poll(async () => [(await me()).inv.medkits, (await me()).vault.medkits]).toEqual([2, 1]);
  // An empty slot's key does nothing.
  const empty = (await me()).hotbar.findIndex((k) => !k);
  if (empty >= 0) { await page.keyboard.press(`Digit${empty + 1}`); await page.waitForTimeout(300); expect((await me()).vault.medkits).toBe(1); }

  // Stat bars show what you have (solid) and what the next level adds (lighter), not four identical full bars.
  const bars = await card.locator('.sh-stat').evaluateAll((rows) => rows.map((r) => [Number((r as HTMLElement).dataset.now), Number((r as HTMLElement).dataset.next)]));
  for (const [now, next] of bars) { expect(next).toBeGreaterThan(now); expect(now).toBeLessThan(1); }
  await expect(card.locator('.sh-gain')).toHaveCount(4);

  // The long upgrade tip in the footer is set up to end in "…" (full text as its tooltip) and never runs into MORE, even at 1024 wide.
  await page.setViewportSize({ width: 1024, height: 768 });
  await up.hover();
  const info = page.getByTestId('vault-info');
  await expect(info).toContainText('interest');
  const foot = await info.evaluate((el) => {
    const cs = getComputedStyle(el), more = el.parentElement!.querySelector('.vault-link')!.getBoundingClientRect(), r = el.getBoundingClientRect();
    return { cut: el.scrollWidth > el.clientWidth, ellipsis: cs.textOverflow === 'ellipsis' && cs.display === 'block' && cs.overflowX === 'hidden', tip: (el as HTMLElement).title === el.textContent, gap: more.left - r.right };
  });
  expect(foot.ellipsis).toBe(true);
  expect(foot.tip).toBe(true);
  expect(foot.gap).toBeGreaterThanOrEqual(0);
  await page.setViewportSize({ width: 1600, height: 900 });

  // Upgrade with enough cash: the card moves on to the next level.
  await dbg(page, 'give', { cash: 500 });
  await expect(up).toHaveAttribute('aria-disabled', 'false');
  await up.click();
  await expect(page.getByTestId('vault-level')).toContainText('Vault Lv2');
  await expect(card.locator('.sh-kicker')).toContainText('Lv2 → Lv3');
  await expect(up).toHaveText(/Upgrade → Lv3 · \$600/);
  if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/vault.png` }); }
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  expect(errors, errors.join('\n')).toEqual([]);
});

/** Width / height of every visible item render under `root` (atlas cells are square: 1.0). */
const aspects = (page: Page, sel: string) => page.locator(sel).evaluateAll((es) => es.map((e) => {
  const r = e.getBoundingClientRect();
  return { item: (e as HTMLElement).dataset.item ?? '?', ar: r.height > 0 ? r.width / r.height : 0, w: Math.round(r.width) };
}));

test('item renders keep the atlas cell aspect (±3%) in every tile and detail hero: shop tabs, potion seller, vault', async ({ page }) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  await start(page, errors);
  const want = 1; // shopArt.ts SHOP_ART_CELL: square 256×256 cells
  const bad: string[] = [];
  const checkAll = async (where: string, sel: string) => {
    for (const a of await aspects(page, sel)) if (a.w < 8 || Math.abs(a.ar / want - 1) > 0.03) bad.push(`${where} ${a.item}: aspect ${a.ar.toFixed(3)} (w ${a.w})`);
  };
  await dbg(page, 'give', { cash: 5000, pieces: { wood: 5, metal: 2 }, medkits: 1, grenades: 1 });
  for (const vp of [{ width: 1600, height: 900 }, { width: 1024, height: 768 }]) {
    await page.setViewportSize(vp);
    const at = `${vp.width}x${vp.height}`;
    // Home shop: every tab, every tile, and the hero of every item (hover paints the detail panel).
    await dbg(page, 'openPanel', 'shop');
    for (const tab of ['weapons', 'building', 'gear', 'support']) {
      await page.getByTestId(`shop-tab-${tab}`).click();
      await checkAll(`${at} shop/${tab} tile`, '.sh-grid .shop-art');
      await checkAll(`${at} shop quick`, '.sh-qbtn .shop-art');
      for (const t of await page.locator('.sh-grid .shop-item').all()) {
        await t.hover();
        const item = await t.getAttribute('data-item');
        await expect(page.locator('.sh-detail')).toHaveAttribute('data-item', item!);
        await checkAll(`${at} shop/${tab} hero`, '.sh-hero .shop-art');
      }
    }
    await page.keyboard.press('Escape');
    // Potion seller.
    await dbg(page, 'openPanel', 'potions');
    await checkAll(`${at} potions tile`, '.sh-grid .shop-art');
    for (const t of await page.locator('.sh-grid .shop-item').all()) {
      await t.hover();
      await expect(page.locator('.sh-detail')).toHaveAttribute('data-item', (await t.getAttribute('data-item'))!);
      await checkAll(`${at} potions hero`, '.sh-hero .shop-art');
    }
    if (SHOTS && vp.width === 1600) { await page.getByTestId('buy-shieldBig').hover(); await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/potions-detail.png` }); }
    await page.keyboard.press('Escape');
    // Vault: the cells and the upgrade card's safe.
    await dbg(page, 'openPanel', 'vault');
    await expect(page.getByTestId('vault-card')).toBeVisible();
    await checkAll(`${at} vault cell`, '.vault-grid .shop-art');
    await checkAll(`${at} vault hero`, '.vault-card .sh-hero .shop-art');
    if (SHOTS && vp.width === 1600) { await page.waitForTimeout(300); await page.screenshot({ path: `${SHOTS}/vault-detail.png` }); }
    await page.keyboard.press('Escape');
  }
  expect(bad, bad.join('\n')).toEqual([]);
  expect(errors, errors.join('\n')).toEqual([]);
});
