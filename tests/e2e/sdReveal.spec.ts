import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

const SHOTS = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.E2E_SHOTS;
type P = { id: number; alive: boolean };
type Snap = { suddenDeath: boolean; players: P[] };

const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => {
    const api = (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight;
    return api[f as string](...(a as unknown[])) as T;
  }, [fn, args] as const);

test('sudden-death reveal: no outlines before it; every living rival outlined once it starts; the dead are not', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/?debug=1&bots=3');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText('$50', { timeout: 30_000 });
  const humanId = await dbg<number>(page, 'humanId');
  const snap = () => dbg<Snap>(page, 'snapshot');
  const rivals = async () => (await snap()).players.filter((p) => p.alive && p.id !== humanId).map((p) => p.id).sort((a, b) => a - b);

  await page.waitForTimeout(500);
  expect(await dbg<number[]>(page, 'sdOutlined')).toEqual([]);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/sdreveal-before.png` });

  await dbg(page, 'time', 899.5);
  await expect.poll(async () => (await snap()).suddenDeath, { timeout: 15_000 }).toBe(true);
  // Outlines are applied on render frames: allow for a slow, contended machine (few fps), and say what was seen.
  const want = JSON.stringify(await rivals());
  await expect.poll(async () => JSON.stringify(await dbg<number[]>(page, 'sdOutlined')), { timeout: 20_000, message: `outlined ids should equal living rivals ${want}` }).toBe(want);
  expect((await rivals()).length).toBeGreaterThan(0);
  // The compass marks the rivals too (off-screen ones included).
  await expect(page.locator('.qol-compass .qc-marker.rival').first()).toBeAttached();
  await page.waitForTimeout(800);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/sdreveal-on.png` });

  const victim = (await rivals())[0];
  await dbg(page, 'kill', victim, null);
  await expect.poll(async () => (await dbg<number[]>(page, 'sdOutlined')).includes(victim), { timeout: 20_000 }).toBe(false);
  expect(await dbg<number[]>(page, 'sdOutlined')).toEqual(await rivals());
  expect(errors).toEqual([]);
});
