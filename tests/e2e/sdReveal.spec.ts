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

type Isl = { center: { x: number; z: number }; bunker: { facingYaw: number } };
type Px = { red: number; box: [number, number, number, number] | null; interior: number; interiorChanged: number; interiorRed: number; interiorDiff: number };
type Mask = { w: number; h: number; mask: string };

/**
 * Screenshots A1, A2 (outline drawn) vs B1, B2 (outline off): pixels next to a revealed body that turned the
 * occluded-outline red in A (and their box), and, over the body's interior (the reveal mask eroded by 3 px), how many pixels changed between A and B.
 * A change counts only if every A/B pairing shows it: storm rain streaks (one frame each) cancel out, the outline doesn't.
 */
const compare = (page: Page, a: Buffer[], b: Buffer[], m: Mask) => page.evaluate(async ([as, bs, m]) => {
  const load = async (s: string) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob());
    const c = new OffscreenCanvas(img.width, img.height);
    const x = c.getContext('2d')!;
    x.drawImage(img, 0, 0);
    return { w: img.width, h: img.height, d: x.getImageData(0, 0, img.width, img.height).data };
  };
  const As = await Promise.all(as.map(load)), Bs = await Promise.all(bs.map(load));
  const A = As[0], B = Bs[0];
  const diff = (i: number) => {
    let d = 1e9;
    for (const a of As) for (const b of Bs) d = Math.min(d, Math.max(Math.abs(a.d[i] - b.d[i]), Math.abs(a.d[i + 1] - b.d[i + 1]), Math.abs(a.d[i + 2] - b.d[i + 2])));
    return d;
  };
  const isRed = (d: Uint8ClampedArray, i: number) => d[i] > 170 && d[i] - d[i + 1] > 90 && d[i] - d[i + 2] > 60;
  // the mask at screenshot resolution; interior = covered with every pixel within 3 px covered too
  const cov = (x: number, y: number) => {
    const mx = Math.floor((x * m.w) / A.w), my = Math.floor((y * m.h) / A.h);
    return mx >= 0 && my >= 0 && mx < m.w && my < m.h && m.mask.charCodeAt(my * m.w + mx) === 49;
  };
  // next to a revealed body (where an outline can be): other red (damage flashes, the HUD) is not the reveal's
  const near = (x: number, y: number) => cov(x, y) || [[6, 0], [-6, 0], [0, 6], [0, -6], [4, 4], [-4, 4], [4, -4], [-4, -4]].some(([dx, dy]) => cov(x + dx, y + dy));
  let red = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  // the HUD (top banners, bottom bars) is not the world: middle band only
  for (let y = 300; y < 560; y++) for (let x = 0; x < A.w; x++) {
    const i = (y * A.w + x) * 4;
    // A1 only (the shot just before the mask readback): the rival may move between shots
    if (near(x, y) && isRed(A.d, i) && !Bs.some((b) => isRed(b.d, i))) { red++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  let interior = 0, interiorChanged = 0, interiorRed = 0, sum = 0;
  for (let y = 3; y < A.h - 3; y++) for (let x = 3; x < A.w - 3; x++) {
    if (!cov(x, y) || !cov(x - 3, y) || !cov(x + 3, y) || !cov(x, y - 3) || !cov(x, y + 3)) continue;
    const i = (y * A.w + x) * 4;
    const d = diff(i);
    interior++;
    sum += d;
    if (d > 15) interiorChanged++; // a faint fill (the old shell: ~14 % additive) changes every interior pixel by > 15
    if (As.every((a) => isRed(a.d, i)) && !Bs.some((b) => isRed(b.d, i))) interiorRed++; // (every: a body moving between shots isn't a tint)
  }
  return { red, box: red ? [x0, y0, x1, y1] : null, interior, interiorChanged, interiorRed, interiorDiff: sum / Math.max(1, interior) };
}, [a.map((x) => x.toString('base64')), b.map((x) => x.toString('base64')), m] as const) as Promise<Px>;

test('sudden-death reveal is an outline only: a crisp line round a rival behind a wall, the body itself untouched, none in plain view close up', async ({ page }) => {
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/?debug=1&bots=1');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText('$50', { timeout: 30_000 });
  await expect(page.getByTestId('loading')).toHaveCount(0, { timeout: 30_000 });
  await page.locator('canvas.game').click();

  const humanId = await dbg<number>(page, 'humanId');
  const snap = () => dbg<Snap>(page, 'snapshot');
  const me = (await dbg<{ players: (P & { island: number })[] }>(page, 'snapshot')).players.find((p) => p.id === humanId)!;
  const home = (await dbg<Isl[]>(page, 'map'))[me.island];
  const yaw = home.bunker.facingYaw;
  const f = { x: -Math.sin(yaw), z: -Math.cos(yaw) }, r = { x: Math.cos(yaw), z: -Math.sin(yaw) };
  const at = (d: number, side: number) => ({ x: home.center.x + f.x * d + r.x * side, z: home.center.z + f.z * d + r.z * side });
  const rival = (await snap()).players.find((p) => p.id !== humanId)!.id;
  // We stand still facing +f (third person, camera behind us); a steel wall 6 m out.
  const stand = at(-2, 0);
  await dbg(page, 'teleport', stand.x, stand.z);
  await dbg(page, 'hp', 100_000);
  await dbg(page, 'shield', 100_000, rival);
  await page.evaluate((y) => { const i = (window as unknown as { __faefight: { input: { yaw: number; pitch: number } } }).__faefight.input; i.yaw = y; i.pitch = 0; }, yaw);
  await dbg(page, 'time', 899.5);
  await expect.poll(async () => (await snap()).suddenDeath, { timeout: 15_000 }).toBe(true);
  const w = at(6, 0);
  await dbg(page, 'place', 'steel', w.x, w.z, yaw);
  await expect.poll(async () => JSON.stringify(await dbg<number[]>(page, 'sdOutlined')), { timeout: 20_000 }).toBe(JSON.stringify([rival]));
  expect(await dbg<number[]>(page, 'sdOutlined'), 'never yourself').not.toContain(humanId);

  /** The rival at `pos`; shots with the outline drawn (A) and not (B). */
  const ab = async (pos: { x: number; z: number }, name: string) => {
    await dbg(page, 'teleport', pos.x, pos.z, rival);
    await page.waitForTimeout(400);
    await dbg(page, 'teleport', pos.x, pos.z, rival);
    await page.waitForTimeout(300);
    const a = [await page.screenshot()];
    const m = await dbg<Mask>(page, 'sdMask');
    a.push(await page.screenshot());
    await dbg(page, 'sdOutlineDraw', false);
    await page.waitForTimeout(200);
    const b = [await page.screenshot(), await page.screenshot()];
    await dbg(page, 'sdOutlineDraw', true);
    if (SHOTS) { await page.waitForTimeout(200); await page.screenshot({ path: `${SHOTS}/sdoutline-${name}.png` }); }
    return compare(page, a, b, m);
  };

  // Behind the wall (5 m past it): an outline, a thin line (a small share of the box), and the chest is NOT tinted.
  const occ = await ab(at(11, 0), 'occluded');
  expect(occ.red, `outline pixels behind the wall: ${JSON.stringify(occ)}`).toBeGreaterThan(120);
  const [x0, y0, x1, y1] = occ.box!;
  expect(y1 - y0, `silhouette box ${JSON.stringify(occ.box)}`).toBeGreaterThan(40);
  expect(occ.red / ((x1 - x0 + 1) * (y1 - y0 + 1)), 'a line, not a fill').toBeLessThan(0.35);
  // the body's own pixels (here: the wall in front of it) are not tinted
  expect(occ.interior, `mask interior ${JSON.stringify(occ)}`).toBeGreaterThan(150);
  // (a few px of slack: the rival's pose moves between the shots and the mask readback)
  expect(occ.interiorRed / occ.interior, `body interior tinted: ${JSON.stringify(occ)}`).toBeLessThan(0.03);
  expect(occ.interiorChanged / occ.interior, `body interior changed by the outline: ${JSON.stringify(occ)}`).toBeLessThan(0.05);

  // In plain view, close (beside the wall, ~9 m): no occluded-colour line at all.
  const open = await ab(at(7, 3.5), 'open-near');
  expect(open.red, `plain view, close: ${JSON.stringify(open)}`).toBeLessThan(15);
  expect(open.interior, `mask interior ${JSON.stringify(open)}`).toBeGreaterThan(150);
  expect(open.interiorRed / open.interior, `body interior tinted: ${JSON.stringify(open)}`).toBeLessThan(0.03);
  expect(errors).toEqual([]);
});

test('sudden-death reveal never outlines the player you spectate nor your own (bot-driven) seat', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('/?debug=1&bots=3');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('cash')).toHaveText('$50', { timeout: 30_000 });
  const seat = await dbg<number>(page, 'humanId');
  await page.locator('canvas.game').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.type('/spectate');
  await page.keyboard.press('Enter');
  await expect.poll(() => dbg<number>(page, 'humanId'), { timeout: 15_000 }).toBe(0);
  await dbg(page, 'time', 899.5);
  await expect.poll(async () => (await dbg<Snap>(page, 'snapshot')).suddenDeath, { timeout: 15_000 }).toBe(true);
  const living = async () => (await dbg<Snap>(page, 'snapshot')).players.filter((p) => p.alive).map((p) => p.id).sort((a, b) => a - b);

  // Free fly: everyone but our old seat.
  await expect.poll(async () => JSON.stringify(await dbg<number[]>(page, 'sdOutlined')), { timeout: 20_000 })
    .toBe(JSON.stringify((await living()).filter((id) => id !== seat)));
  // Following player 2: not them either.
  await page.keyboard.press('Digit2');
  await expect.poll(async () => (await dbg<{ followId: number | null }>(page, 'spectator')).followId, { timeout: 10_000 }).toBe(2);
  await expect.poll(async () => JSON.stringify(await dbg<number[]>(page, 'sdOutlined')), { timeout: 20_000 })
    .toBe(JSON.stringify((await living()).filter((id) => id !== seat && id !== 2)));
  expect(errors).toEqual([]);
});
