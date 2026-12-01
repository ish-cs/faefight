import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

type Sky = { setGovernor(g: { ao: number; shadowScale: number }): void; setDynamicScale(s: number): void };
type F = {
  updateSettings(m: (s: { video: Record<string, unknown>; gameplay: Record<string, unknown> }) => void): void;
  input: { yaw: number };
  renderer: { world: { sky: Sky }; scene: { getObjectByName(n: string): { isBundleGroup?: boolean } | undefined } };
};

/** Mean luminance (0–255) of the world region (upper middle: above the hands/weapon, below the top HUD). */
async function worldLum(page: Page): Promise<number> {
  const vp = page.viewportSize()!;
  const png = await page.screenshot({ clip: { x: vp.width * 0.15, y: vp.height * 0.12, width: vp.width * 0.5, height: vp.height * 0.4 } });
  return page.evaluate(async (b64) => {
    const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d')!;
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, bmp.width, bmp.height).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return s / (d.length / 4);
  }, png.toString('base64'));
}

/**
 * The static render bundle (islands.ts 'staticBundle') records the bind groups it draws with, shadow map included.
 * Prod: a live shadow-map resize (frame governor / power saver) destroyed that texture and every later frame
 * submitted the old bundle ("Destroyed texture [ShadowDepthTexture] used in a submit"): the whole scene pass was
 * dropped, a black world. Every live render-state change that recreates a texture, binding or target the bundle
 * uses (shadow scale, power saver, preset, resolution scale, dynamic resolution) must leave the world drawn.
 */
test('static render bundle: live shadow / saver / preset / resolution changes keep the world drawn', async ({ page }, info) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || /GPUValidationError|Destroyed texture/.test(m.text())) errors.push(m.text().slice(0, 240)); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(() => {
    const k = 'faefight.settings.v1', s = JSON.parse(localStorage.getItem(k) ?? '{}');
    s.video = { ...(s.video ?? {}), quality: 'high', power: 'quality', dynamicResolution: false };
    localStorage.setItem(k, JSON.stringify(s));
  });
  // bundle=1: the bundle on every preset (ultra on mains too); also the opt-in on the hotfixed build, where this fails
  await page.goto('/?debug=1&bots=3&bundle=1');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('loading')).toHaveCount(0, { timeout: 120_000 });
  await page.waitForTimeout(2000);
  const bundled = () => page.evaluate(() => (window as unknown as { __faefight: F }).__faefight.renderer.scene.getObjectByName('staticBundle')?.isBundleGroup === true);
  expect(await bundled()).toBe(true);
  const base = await worldLum(page);
  const apply = (k: string, v: string | number) => page.evaluate(([k, v]) => {
    const f = (window as unknown as { __faefight: F }).__faefight;
    if (k === 'shadowScale') f.renderer.world.sky.setGovernor({ ao: 0, shadowScale: v as number });
    else if (k === 'dynScale') f.renderer.world.sky.setDynamicScale(v as number);
    else f.updateSettings((s) => { s.video[k] = v; });
  }, [k, v] as const);
  /** turn for a moment (the prod world went black once the player moved), then measure */
  const step = async (label: string) => {
    await page.evaluate(async () => {
      const f = (window as unknown as { __faefight: F }).__faefight, y0 = f.input.yaw, t0 = performance.now();
      await new Promise<void>((res) => { const loop = (t: number) => { f.input.yaw = y0 + 1.2 * (t - t0) / 1000; if (t - t0 < 1500) requestAnimationFrame(loop); else res(); }; requestAnimationFrame(loop); });
    });
    await page.waitForTimeout(1500);
    const l = await worldLum(page);
    await page.screenshot({ path: info.outputPath(`${label}.png`) });
    return [label, Math.round(l)] as const;
  };
  const out: (readonly [string, number])[] = [await step('start')];
  const changes: [string, string, string | number][] = [
    ['shadowHalf', 'shadowScale', 0.5], ['shadowFull', 'shadowScale', 1],
    ['saverOn', 'power', 'performance'], ['saverOff', 'power', 'quality'],
    ['res75', 'resolutionScale', 0.75], ['res100', 'resolutionScale', 1],
    ['dyn70', 'dynScale', 0.7], ['dyn100', 'dynScale', 1],
    ['ultra', 'quality', 'ultra'], ['shadowUltraHalf', 'shadowScale', 0.5], ['low', 'quality', 'low'], ['shadowLowHalf', 'shadowScale', 0.5], ['high', 'quality', 'high'],
    ['saverOn2', 'power', 'performance'], ['shadowFull2', 'shadowScale', 1], ['saverOff2', 'power', 'quality'],
  ];
  for (const [label, k, v] of changes) {
    await apply(k, v);
    await page.waitForTimeout(3000); // a preset change recompiles behind a held frame
    out.push(await step(label));
  }
  const stats = await page.evaluate(() => (window as unknown as { __faefight: { bundleStats?(): unknown } }).__faefight.bundleStats?.());
  console.log(`[bundleToggles] stats ${JSON.stringify(stats)}`);
  console.log(`[bundleToggles] base ${Math.round(base)} · ${out.map(([l, v]) => `${l} ${v}`).join(' · ')} · errors ${errors.length}\n${[...new Set(errors.map((e) => e.slice(0, 160)))].slice(0, 5).join('\n')}`);
  expect(await bundled()).toBe(true); // still drawn from the bundle on high
  for (const [, v] of out) expect(v).toBeGreaterThan(base * 0.4);
  expect(errors).toEqual([]);
});
