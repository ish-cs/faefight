import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

type F = { updateSettings(m: (s: { video: Record<string, unknown> }) => void): void; renderer: { world: { sky: { setGovernor(g: { ao: number; shadowScale: number }): void } } } };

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
 * refreshSkip.ts draws frozen world meshes without re-running three's per-object uniform refresh. After every live
 * graphics change mid-match (quality preset, shadow-map scale, AO, power saver, canvas resize) the uniforms those
 * meshes were drawn with must equal what a forced full refresh computes (no stale frame), and the world must not
 * go black. The check: collect the marked render objects drawn over a few frames, copy their object-group uniform
 * buffers, force a full refresh (bumpStaticUniforms), let it run, and compare.
 */
test('live graphics changes mid-match: refresh-skipped meshes never draw stale uniforms, world never black', async ({ page }, info) => {
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error' || /GPUValidationError|Destroyed texture/.test(m.text())) errors.push(m.text().slice(0, 240)); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.addInitScript(() => {
    (window as unknown as { __refreshSkipTrack: Set<unknown> }).__refreshSkipTrack = new Set();
    const k = 'faefight.settings.v1', s = JSON.parse(localStorage.getItem(k) ?? '{}');
    s.video = { ...(s.video ?? {}), quality: 'ultra', power: 'quality', dynamicResolution: false };
    localStorage.setItem(k, JSON.stringify(s));
  });
  await page.goto('/?debug=1&bots=3');
  await page.getByTestId('play-easy').click();
  await expect(page.getByTestId('loading')).toHaveCount(0, { timeout: 120_000 });
  await page.waitForTimeout(3000);
  const base = await worldLum(page);

  /** Uniform buffers of the marked objects drawn in the next frames vs the same after a forced full refresh. */
  const staleCheck = (corrupt = false) => page.evaluate(async (corrupt) => {
    type B = { isUniformsGroup?: boolean; buffer?: Float32Array; values?: Float32Array; groupNode?: { shared?: boolean } };
    type RO = { object: { name: string }; getBindings(): { bindings: B[] }[] };
    const w = window as unknown as { __refreshSkipTrack: Set<RO>; __refreshSkip?: { bump(): void } };
    const frames = (n: number) => new Promise<void>((res) => { const f = () => (n-- > 0 ? requestAnimationFrame(f) : res()); f(); });
    const snap = () => {
      const m = new Map<RO, Float32Array[]>();
      for (const ro of w.__refreshSkipTrack) {
        const a: Float32Array[] = [];
        for (const g of ro.getBindings()) {
          if (g.bindings[0]?.groupNode?.shared) continue; // render-group buffers: refreshed every render anyway
          for (const b of g.bindings) if (b.isUniformsGroup && b.buffer) a.push(Float32Array.from(b.buffer));
        }
        m.set(ro, a);
      }
      return m;
    };
    if (!w.__refreshSkip) return { tracked: -1, bufs: 0, stale: [] as string[] };
    w.__refreshSkipTrack.clear();
    await frames(6);
    if (corrupt) {
      const ro = [...w.__refreshSkipTrack][0];
      const b = ro.getBindings().flatMap((g) => g.bindings).find((x) => x.isUniformsGroup && !x.groupNode?.shared && x.values && x.buffer)!;
      b.values![0] += 1; b.buffer![0] += 1;
    }
    const before = snap();
    w.__refreshSkip.bump();
    await frames(6);
    const after = snap();
    const stale: string[] = [];
    for (const [ro, a] of before) {
      const b = after.get(ro)!;
      if (a.length !== b.length || a.some((x, i) => x.length !== b[i].length || x.some((v, j) => v !== b[i][j]))) stale.push(ro.object.name || '(unnamed)');
    }
    let bufs = 0;
    for (const a of before.values()) bufs += a.length;
    return { tracked: before.size, bufs, stale: [...new Set(stale)].slice(0, 10) };
  }, corrupt);

  const apply = (k: string, v: string | number) => page.evaluate(([k, v]) => {
    const f = (window as unknown as { __faefight: F }).__faefight;
    if (k === 'shadowScale') f.renderer.world.sky.setGovernor({ ao: 0, shadowScale: v as number });
    else if (k === 'ao') f.renderer.world.sky.setGovernor({ ao: v as number, shadowScale: 1 });
    else f.updateSettings((s) => { s.video[k] = v; });
  }, [k, v] as const);

  const out: string[] = [];
  const first = await staleCheck();
  expect(first.tracked).toBeGreaterThan(20); // refreshSkip is on and the world's frozen meshes are tracked
  expect(first.stale).toEqual([]);
  // positive control: one tracked object's object-group uniform left out of date (its cached value and buffer both off,
  // as if its true value changed while refreshSkip held it) must be flagged
  const caught = await staleCheck(true);
  expect(caught.stale.length, 'the stale check must catch a deliberate stale uniform').toBe(1);
  expect((await staleCheck()).stale).toEqual([]);
  const changes: [string, string, string | number][] = [
    ['shadowHalf', 'shadowScale', 0.5], ['shadowFull', 'shadowScale', 1], ['aoOff', 'ao', 1], ['aoOn', 'ao', 0],
    ['high', 'quality', 'high'], ['low', 'quality', 'low'], ['ultra', 'quality', 'ultra'],
    ['saverOn', 'power', 'performance'], ['saverOff', 'power', 'quality'], ['resize', 'viewport', 0],
  ];
  for (const [label, k, v] of changes) {
    if (k === 'viewport') await page.setViewportSize({ width: 1100, height: 640 });
    else await apply(k, v);
    await page.waitForTimeout(3000); // a preset change recompiles behind a held frame
    const r = await staleCheck();
    const l = await worldLum(page);
    await page.screenshot({ path: info.outputPath(`${label}.png`) });
    out.push(`${label} lum ${Math.round(l)} tracked ${r.tracked} stale ${r.stale.length ? r.stale.join(',') : 0}`);
    expect(r.stale, `${label}: stale uniforms`).toEqual([]);
    expect(l, `${label}: world went black`).toBeGreaterThan(base * 0.4);
  }
  console.log(`[liveGraphicsStale] base ${Math.round(base)} · ${out.join(' · ')} · errors ${errors.length}`);
  expect(errors).toEqual([]);
});
