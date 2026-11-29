import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

// A remote player's hotbar is private, so the host sends `held` (net/snapshotCodec.ts): client B's third-person
// avatar of host A shows the grenade / smoke / flash / hook launcher A has in hand, and A's gun again after.

type P = { id: number; pos: { x: number; z: number }; hotbar: (string | null)[]; held?: string; equipped: string };

const dbg = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => {
    const api = (window as unknown as { __faefight?: Record<string, (...x: unknown[]) => unknown> }).__faefight;
    return (api ? api[f as string](...(a as unknown[])) : null) as T;
  }, [fn, args] as const);
const players = async (p: Page) => (await dbg<{ players: P[] } | null>(p, 'snapshot'))?.players ?? [];

test.describe.configure({ mode: 'serial' });

test("client B sees host A's held grenade, smoke, flash and hook launcher on A's avatar", async ({ context }) => {
  test.skip(ON_CI, NEEDS_GPU);
  const errors: string[] = [];
  const a = await context.newPage();
  const b = await context.newPage();
  for (const [tag, p] of [['A', a], ['B', b]] as const) {
    p.on('console', (m) => { if (m.type() === 'error') errors.push(`${tag}: ${m.text()}`); });
    p.on('pageerror', (e) => errors.push(`${tag}: ${String(e)}`));
  }
  await a.goto('/?net=local&debug=1');
  await a.getByTestId('name-input').fill('Alice');
  await a.getByTestId('host-game').click();
  const codeEl = a.getByTestId('lobby-code');
  await expect(codeEl).toHaveText(/^[A-Z2-9]{6}$/);
  const code = (await codeEl.textContent())!;
  await b.goto('/?net=local&debug=1');
  await b.getByTestId('name-input').fill('Bob');
  await b.getByTestId('code-input').fill(code.toLowerCase());
  await b.getByTestId('join-game').click();
  await expect(a.getByTestId('seat-1')).toContainText('Bob');
  await a.getByTestId('start-match').click();
  await expect.poll(async () => (await players(b)).length, { timeout: 40_000 }).toBe(2);
  const aId = await dbg<number>(a, 'humanId'), bId = await dbg<number>(b, 'humanId');

  // Bob stands next to Alice, so interest management never hides her from him.
  const me = (await players(a)).find((p) => p.id === aId)!;
  await dbg(a, 'teleport', me.pos.x + 3, me.pos.z, bId);
  await expect.poll(async () => {
    const q = (await players(a)).find((p) => p.id === bId)!;
    return Math.hypot(q.pos.x - me.pos.x - 3, q.pos.z - me.pos.z);
  }, { timeout: 10_000 }).toBeLessThan(1.5);

  await dbg(a, 'give', { grenades: 2, smokes: 1, flashes: 1, grapples: 2 });
  await expect.poll(async () => {
    const bar = (await players(a)).find((p) => p.id === aId)!.hotbar;
    return ['grenade', 'smoke', 'flash', 'grapple'].every((k) => bar.includes(k));
  }, { timeout: 10_000 }).toBe(true);
  const bar = (await players(a)).find((p) => p.id === aId)!.hotbar;
  const gunSlot = bar.findIndex((k) => k === 'pistol');
  expect(gunSlot).toBeGreaterThanOrEqual(0);

  // B's view of A: the wire field and the model in the avatar's hand.
  const onB = async () => ({ held: (await players(b)).find((p) => p.id === aId)?.held ?? null, model: (await dbg<Record<string, string | null>>(b, 'heldModels'))[aId] });
  await a.bringToFront();
  await a.locator('canvas.game').focus();
  for (const k of ['grenade', 'smoke', 'flash', 'grapple']) {
    await a.keyboard.press(`Digit${bar.indexOf(k) + 1}`);
    await expect.poll(onB, { timeout: 10_000 }).toEqual({ held: k, model: k });
    // B's copy of A's hotbar stays private.
    expect((await players(b)).find((p) => p.id === aId)!.hotbar.every((x) => x === null)).toBe(true);
  }
  await a.keyboard.press(`Digit${gunSlot + 1}`);
  await expect.poll(onB, { timeout: 10_000 }).toEqual({ held: null, model: 'pistol' });

  expect(errors, errors.join('\n')).toEqual([]);
});
