import { expect, test, type Page } from '@playwright/test';
import { NEEDS_GPU, ON_CI } from './gpu';

test.skip(ON_CI, NEEDS_GPU);

// The loading screen's reveal timeout (main.ts REVEAL_TIMEOUT_MS) firing while the warm-up's compileAsync still had
// the renderer borrowed (scene pass target/MRT/context) let real frames draw with that state: the post chain's
// pipelines were built for the MRT scene target (WebGPU "Color target has no corresponding fragment stage output"),
// every command buffer after that was invalid and the screen stayed black. On prod (slow asset loads, busy GPU)
// that was ~1 load in 5. Here the timeout is fired deterministically mid-compile, RUNS times.
const RUNS = Number(process.env.REVEAL_RACE_RUNS ?? 3);
const BAD = /Color target|pipeline creation failed|Invalid CommandBuffer|Invalid RenderPipeline|fragment stage output/i;

type Api = { revealTimeout(): void; renderInfo(): { drawCalls: number; backend: string } };
type Ev = { kind: string; phase?: string; label?: string };

/** Mean luminance (0-255) of the game canvas, decoded in the page. */
async function meanLuma(page: Page, path: string): Promise<number> {
  const png = (await page.locator('canvas.game').screenshot({ path })).toString('base64');
  return page.evaluate(async (b64) => {
    const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const c = new OffscreenCanvas(img.width, img.height).getContext('2d')!;
    c.drawImage(img, 0, 0);
    const d = c.getImageData(0, 0, img.width, img.height).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4 * 16) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return sum / (d.length / (4 * 16));
  }, png);
}

for (let run = 1; run <= RUNS; run++) {
  test(`reveal timeout mid shader compile renders (run ${run}/${RUNS})`, async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto('/?debug=1');
    await page.getByTestId('play-medium').click();
    // the warm-up's compileAsync is running: fire the reveal timeout now
    await page.waitForFunction(() => {
      const l = (window as unknown as { __faefightLoading?: { events(): Ev[] } }).__faefightLoading;
      return !!(window as unknown as { __faefight?: Api }).__faefight && !!l?.events().some((e) => e.label?.startsWith('Compiling shaders'));
    }, null, { timeout: 60_000, polling: 20 });
    await page.evaluate(() => (window as unknown as { __faefight: Api }).__faefight.revealTimeout());
    expect(errors.join('\n')).toContain('warm-up took too long');

    await expect(page.getByTestId('cash')).toBeVisible({ timeout: 60_000 });
    // past the warm-up: frames keep drawing (a frozen chain stops submitting valid work), the screen isn't black
    await page.waitForFunction(() => {
      const l = (window as unknown as { __faefightLoading: { events(): Ev[] } }).__faefightLoading;
      return l.events().some((e) => e.kind === 'hide');
    }, null, { timeout: 60_000 });
    // drawing resumes once the compile finishes (the timeout only hid the loading screen)
    await expect.poll(() => page.evaluate(() => (window as unknown as { __faefight: Api }).__faefight.renderInfo().drawCalls), { timeout: 60_000 }).toBeGreaterThan(10);
    await page.waitForTimeout(3_000);
    const ri = await page.evaluate(() => (window as unknown as { __faefight: Api }).__faefight.renderInfo());
    console.log(`run ${run}: renderInfo ${JSON.stringify(ri)}`);
    expect(ri.drawCalls).toBeGreaterThan(10);
    const luma = await meanLuma(page, test.info().outputPath(`frame-${run}.png`));
    console.log(`run ${run}: mean luma ${luma.toFixed(1)}`);
    expect(errors.filter((e) => BAD.test(e))).toEqual([]);
    expect(luma).toBeGreaterThan(40); // a broken chain leaves the canvas ~15; a drawn frame ~80
  });
}
