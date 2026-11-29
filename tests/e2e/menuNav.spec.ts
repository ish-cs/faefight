import { expect, test } from '@playwright/test';

// Out-of-match UI: keyboard navigation, menu states (error / busy), lobby header count, join error card.
// No match is played, so this runs on CI too.

test('main menu: arrows move focus between controls, Enter starts; bad input is flagged', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/?net=local');
  const medium = page.getByTestId('play-medium');
  await expect(medium).toBeVisible();

  // The whole menu fits a 720p window: wordmark, difficulty tiles, join row and utility buttons all in view.
  for (const id of ['play-pro', 'join-game', 'open-replays', 'watch-bots']) {
    const b = (await page.getByTestId(id).boundingBox())!;
    expect(b.y, id).toBeGreaterThanOrEqual(0);
    expect(b.y + b.height, id).toBeLessThanOrEqual(720);
  }
  const h1 = (await page.getByText('FAEFight', { exact: true }).boundingBox())!;
  expect(h1.y).toBeGreaterThanOrEqual(0);

  // Spatial arrow navigation across the difficulty tiles.
  await medium.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('play-hard')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('play-easy')).toBeFocused();
  // Text fields keep their arrows (caret moves, focus stays).
  await page.getByTestId('name-input').fill('Ann');
  await page.getByTestId('name-input').press('ArrowLeft');
  await expect(page.getByTestId('name-input')).toBeFocused();

  // Bad invite code: red error tone, field flagged.
  await page.getByTestId('code-input').fill('ab');
  await page.getByTestId('join-game').click();
  await expect(page.getByTestId('menu-status')).toHaveAttribute('data-tone', 'error');
  await expect(page.getByTestId('code-input')).toHaveAttribute('aria-invalid', 'true');
  await page.getByTestId('code-input').fill('K7Q2MX');
  await expect(page.getByTestId('code-input')).not.toHaveAttribute('aria-invalid', 'true');

  // No name: flagged and focused.
  await page.getByTestId('name-input').fill('');
  await page.getByTestId('host-game').click();
  await expect(page.getByTestId('name-input')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByTestId('name-input')).toBeFocused();

  // Enter in the name field hosts (no code typed).
  await page.getByTestId('code-input').fill('');
  await page.getByTestId('name-input').fill('Ann');
  await page.getByTestId('name-input').press('Enter');
  await expect(page.getByTestId('lobby-code')).toHaveText(/^[A-Z2-9]{6}$/);
  await expect(page.getByTestId('seat-count')).toHaveText(/^\d \/ \d/);
  expect(errors).toEqual([]);
});

test('join error card: titled, reason shown, Back focused', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/?net=local');
  await page.getByTestId('name-input').fill('Ann');
  await page.getByTestId('code-input').fill('ZZZZZZ');
  await page.getByTestId('join-game').click();
  await expect(page.getByTestId('menu-status')).toHaveAttribute('data-tone', 'busy');
  await expect(page.getByTestId('lobby-error')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Couldn't join")).toBeVisible();
  await expect(page.getByTestId('lobby-error-back')).toBeFocused();
});

test('phone-width window: menu is one column with no sideways scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?net=local');
  await expect(page.getByTestId('play-medium')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  // Every control sits inside the window horizontally (the card's corner brackets may poke out by design).
  const outside = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.menu-card button, .menu-card input, .menu-card select')]
    .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.left < 0 || r.right > innerWidth); })
    .map((e) => e.dataset.testid ?? e.textContent));
  expect(outside).toEqual([]);
});
