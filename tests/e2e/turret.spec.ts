import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU); // plays a match

// Sentry turret end to end (vs an easy bot): buy one at the home shop, hold it: a green ghost and its range ring
// show on my island (red, "only on your own island", and no turret on the bot's); click: it stands where the ghost
// was, locks on to the bot walking up and shoots it, and never me. TURRET_SHOTS=1 saves screenshots to docs/screens.

const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => {
    const api = (window as unknown as { __faefight: Record<string, (...x: unknown[]) => unknown> }).__faefight;
    return api[f as string](...(a as unknown[])) as T;
  }, [fn, args] as const);

type V = { x: number; y: number; z: number };
type Player = { id: number; island: number; hp: number; shield: number; alive: boolean; pos: V; hotbar: (string | null)[]; inv: { turrets?: number; cash: number } };
type Turret = { id: number; owner: number; pos: V; yaw: number; hp: number; tgt: number; fired: number; arm: number };
type Snap = { time: number; players: Player[]; turrets?: Turret[] };
type Info = { drawn: number; shots: number; bars: number; ghost: (V & { ok: boolean }) | null; ring: number | null };

const SHOTS = !!(globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.TURRET_SHOTS;
const shot = (page: Page, name: string) => page.screenshot({ path: SHOTS ? `docs/screens/turret-${name}.png` : `test-results/turret-${name}.png` });
const look = (page: Page, yaw: number, pitch: number) => page.evaluate(([y, p]) => {
  const input = (window as unknown as { __faefight: { input: { yaw: number; pitch: number } } }).__faefight.input;
  input.yaw = y; input.pitch = p;
}, [yaw, pitch]);

test('buy a sentry turret, set it on my island (not theirs); it shoots the enemy, never me', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/?debug=1');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText('$50', { timeout: 30_000 });
  await expect.poll(async () => (await dbg<{ drawCalls: number }>(page, 'renderInfo')).drawCalls, { timeout: 15_000 }).toBeGreaterThan(10);

  const humanId = await dbg<number>(page, 'humanId');
  const map = await dbg<{ center: V; shop: V; radius: number }[]>(page, 'map');
  const snap = () => dbg<Snap>(page, 'snapshot');
  const info = () => dbg<Info>(page, 'turrets');
  const me = async () => (await snap()).players.find((p) => p.id === humanId)!;
  const island = (await me()).island;
  const c = map[island].center;

  // Buy it at the home shop: the card's info text, $300 off, one in the hotbar.
  await dbg(page, 'give', { cash: 400 });
  await dbg(page, 'teleport', map[island].shop.x + 1.2, map[island].shop.z);
  await page.waitForTimeout(800);
  await page.keyboard.press('e');
  // Shop v2: it's on the GEAR tab, the featured card (key 1, the tab's priciest), with its baked render.
  await page.getByTestId('shop-tab-gear').click();
  const card = page.getByTestId('buy-turret');
  await expect(card).toBeVisible({ timeout: 10_000 });
  await expect(card.locator('.sh-key')).toHaveText('1');
  await expect(card.locator('.shop-art')).toHaveCount(1);
  await card.hover();
  await expect(page.getByTestId('shop-info')).toContainText('Sentry turret');
  await expect(page.getByTestId('shop-info')).toContainText('$300');
  await shot(page, 'shop');
  const cash0 = (await me()).inv.cash;
  await card.click();
  await expect.poll(async () => (await me()).inv.turrets ?? 0, { timeout: 5000 }).toBe(1);
  expect((await me()).inv.cash).toBe(cash0 - 300);
  await page.keyboard.press('Escape');
  const slot = (await me()).hotbar.indexOf('turret');
  expect(slot).toBeGreaterThanOrEqual(0);
  await page.locator('canvas.game').click();
  await page.keyboard.press(`Digit${slot + 1}`);

  // On the bot's island: a red ghost, the reason, and a click places nothing.
  const bot0 = (await snap()).players.find((p) => p.id !== humanId)!;
  const theirs = map[bot0.island].center;
  await dbg(page, 'teleport', theirs.x - 4, theirs.z + 3);
  await look(page, -Math.PI / 2, -0.75);
  await expect.poll(async () => (await info()).ghost?.ok, { timeout: 5000 }).toBe(false);
  await expect(page.locator('.center-msg')).toContainText('only on your own island');
  await shot(page, 'refused');
  await page.mouse.click(640, 360);
  await page.waitForTimeout(700);
  expect((await snap()).turrets?.length ?? 0).toBe(0);
  expect((await me()).inv.turrets).toBe(1);

  // Open ground on my island, looking down at a spot ~3 m ahead (toward +X): a green ghost and the range ring.
  await dbg(page, 'teleport', c.x - 4, c.z + 3);
  await look(page, -Math.PI / 2, -0.45);
  await expect.poll(async () => (await info()).ghost?.ok, { timeout: 5000 }).toBe(true);
  expect((await info()).ring).toBe(25);
  await expect(page.locator('.center-msg')).toContainText('Sentry turret (1)');
  await page.waitForTimeout(300);
  await shot(page, 'ghost');
  const g = (await info()).ghost!;
  await page.mouse.click(640, 360);
  await expect.poll(async () => (await snap()).turrets?.filter((t) => t.owner === humanId).length ?? 0, { timeout: 5000 }).toBe(1);
  const tu = (await snap()).turrets!.find((t) => t.owner === humanId)!;
  expect(Math.hypot(tu.pos.x - g.x, tu.pos.z - g.z)).toBeLessThan(0.1);
  expect((await me()).inv.turrets ?? 0).toBe(0);
  await expect.poll(async () => (await info()).drawn).toBe(1);
  expect((await info()).ghost).toBeNull(); // nothing left to place

  // Standing next to my own turret: it never shoots me.
  const hp0 = (await me()).hp;
  await dbg(page, 'teleport', tu.pos.x + 3, tu.pos.z);
  await page.waitForTimeout(2500);
  expect((await me()).hp).toBe(hp0);
  expect((await snap()).turrets![0].tgt).toBe(-1);
  // Full health (only decay so far): no health bar.
  expect((await info()).bars).toBe(0);

  // Watch from behind it while the bot walks up in front (kept there, out of its spawn protection): lock, shots, damage.
  await dbg(page, 'teleport', tu.pos.x - 4, tu.pos.z + 1.5);
  await look(page, -Math.PI / 2 - 0.2, -0.12);
  const botHp = bot0.hp + bot0.shield;
  let fired = false, locked = false;
  for (let i = 0; i < 40 && !fired; i++) {
    await dbg(page, 'teleport', tu.pos.x + 7, tu.pos.z - 2, bot0.id);
    await page.waitForTimeout(200);
    const t = (await snap()).turrets?.find((x) => x.id === tu.id);
    locked ||= t?.tgt === bot0.id;
    fired = (t?.fired ?? -1) >= 0;
  }
  expect(locked).toBe(true);
  expect(fired).toBe(true);
  await expect.poll(async () => (await info()).shots, { timeout: 3000 }).toBeGreaterThan(0);
  await page.waitForTimeout(150);
  await shot(page, 'firing');
  const after = (await snap()).players.find((p) => p.id === bot0.id)!;
  expect(after.hp + after.shield < botHp || !after.alive).toBe(true);
  expect((await me()).hp).toBe(hp0);

  // Damaged (a hostile grenade 3.2 m off: ~120 of its 200 hp): its health bar shows over it.
  await dbg(page, 'teleport', tu.pos.x - 6, tu.pos.z + 2);
  await look(page, -Math.PI / 2 - 0.3, -0.1);
  const hpBefore = (await snap()).turrets!.find((x) => x.id === tu.id)!.hp;
  await dbg(page, 'explode', 'grenade', tu.pos.x + 3.2, tu.pos.z, 0, bot0.id);
  await expect.poll(async () => (await snap()).turrets?.find((x) => x.id === tu.id)?.hp ?? 0, { timeout: 3000 }).toBeLessThan(hpBefore - 50);
  expect((await snap()).turrets?.find((x) => x.id === tu.id)?.hp ?? 0).toBeGreaterThan(0);
  await expect.poll(async () => (await info()).bars, { timeout: 3000 }).toBe(1);
  await page.waitForTimeout(400);
  await shot(page, 'healthbar');
  expect(errors).toEqual([]);
});
