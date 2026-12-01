// FAEFight deploy probe (copy of faefight-ops/probe.mjs for the gpu-e2e workflow; keep the two in step).
// usage: node .github/gpu-e2e/probe.mjs <baseUrl> [runs=10] [shareUrl]   (needs a faefight checkout with node_modules)
//   env PW_FROM=/path/to/faefight-checkout (default: cwd), QUALITY=low|medium|high|ultra (optional),
//   EXTRA_CHROME_ARGS="--use-angle=metal ..." (optional), PROBE_SHOTS=<dir> for failure screenshots
// Each run: fresh browser context (real GPU, WebGPU), optional share link first (SSO-protected preview), then
// <base>/?debug=1 → Play Medium → wait for the HUD → 8 s of play → renderInfo + canvas luma + error scan.
// A run is CLEAN when: HUD shows, drawCalls > 50, mean luma > 15 (not black), 0 page errors, 0 pipeline/validation errors.
// Exit 0 = all runs clean, 1 = any run dirty.
import { createRequire } from 'node:module';
const from = process.env.PW_FROM ?? process.cwd();
const { chromium } = createRequire(`${from}/package.json`)('@playwright/test');

const [base, runsArg, share] = process.argv.slice(2);
if (!base) { console.error('usage: node probe.mjs <baseUrl> [runs] [shareUrl]'); process.exit(2); }
const runs = Number(runsArg ?? 10);
const BAD = /pipeline|validation|Invalid (CommandBuffer|RenderPipeline|BindGroup|Texture)|Color target|fragment stage output|GPUValidationError|device lost/i;
const origin = new URL(base).origin;
const settings = { v: 2, onboarding: { howToSeen: true }, ...(process.env.QUALITY ? { video: { quality: process.env.QUALITY } } : {}) };

const browser = await chromium.launch({ channel: 'chromium', args: ['--mute-audio', '--enable-unsafe-webgpu', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion', ...(process.env.EXTRA_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean)] });
let clean = 0;
for (let i = 1; i <= runs; i++) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await ctx.addInitScript(([o, s]) => { if (location.origin === o) localStorage.setItem('faefight.settings.v1', s); }, [origin, JSON.stringify(settings)]);
  // FORCE_WEBGL=1: hide navigator.gpu so three's WebGPURenderer falls back to WebGL2 (diagnostic for GPUs whose WebGPU fails).
  if (process.env.FORCE_WEBGL === '1') await ctx.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined }); });
  const page = await ctx.newPage();
  const pageErrors = [], gpuErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)));
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && BAD.test(m.text())) gpuErrors.push(m.text().slice(0, 200)); });
  const r = { run: i, hud: false, drawCalls: 0, backend: '?', luma: 0, pageErrors, gpuErrors, err: '' };
  const t0 = Date.now();
  try {
    if (share) await page.goto(share, { waitUntil: 'load', timeout: 60_000 });
    await page.goto(`${base.replace(/\/$/, '')}/?debug=1`, { waitUntil: 'load', timeout: 60_000 });
    await page.getByTestId('play-medium').click({ timeout: 60_000 });
    await page.getByTestId('cash').waitFor({ state: 'visible', timeout: 90_000 });
    r.hud = true; r.loadSec = ((Date.now() - t0) / 1000).toFixed(1);
    // The HUD shows under the loading veil; wait for shader compile to finish (slow on a virtual GPU) before judging.
    await page.getByTestId('loading').waitFor({ state: 'detached', timeout: Number(process.env.PROBE_COMPILE_MS ?? 300_000) });
    r.readySec = ((Date.now() - t0) / 1000).toFixed(1);
    await page.waitForTimeout(Number(process.env.PROBE_WAIT_MS ?? 8_000));
    // Achieved frame rate (rAF callbacks over 3 s): tells a slow (virtual) GPU apart from a broken one.
    r.rafFps = await page.evaluate(() => new Promise((res) => { let n = 0; const t0 = performance.now();
      const f = () => { n++; if (performance.now() - t0 < 3000) requestAnimationFrame(f); else res(Math.round(n * 1000 / (performance.now() - t0))); };
      requestAnimationFrame(f); }));
    // renderInfo is a per-frame counter: sample 10× over 2 s and keep the max (one sample can land on a reset/empty frame).
    for (let k = 0; k < 10; k++) {
      const ri = await page.evaluate(() => window.__faefight?.renderInfo?.() ?? null);
      if (ri) { r.drawCalls = Math.max(r.drawCalls, ri.drawCalls); r.backend = ri.backend; }
      await page.waitForTimeout(200);
    }
    const png = (await page.locator('canvas.game').screenshot()).toString('base64');
    r.luma = Math.round(await page.evaluate(async (b64) => {
      const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(img.width, img.height).getContext('2d'); c.drawImage(img, 0, 0);
      const d = c.getImageData(0, 0, img.width, img.height).data; let s = 0;
      for (let k = 0; k < d.length; k += 64) s += 0.2126 * d[k] + 0.7152 * d[k + 1] + 0.0722 * d[k + 2];
      return s / (d.length / 64);
    }, png));
  } catch (e) {
    r.err = String(e).split('\n')[0].slice(0, 200);
    const shot = `${process.env.PROBE_SHOTS ?? '/tmp'}/probe-fail-${Date.now()}-${i}.png`;
    await page.screenshot({ path: shot }).then(() => { r.shot = shot; }, () => {});
    r.url = page.url();
  }
  r.pace = await page.evaluate(() => { const p = window.__faefight?.pace?.(); return p ? { cap: p.cap, throttled: p.throttled, tag: p.tag, hz: p.displayHz } : null; }).catch(() => null);
  if (!r.shot && !(r.hud && r.drawCalls > 50 && r.luma > 15)) {
    const shot = `${process.env.PROBE_SHOTS ?? '/tmp'}/probe-dirty-${Date.now()}-${i}.png`;
    await page.screenshot({ path: shot }).then(() => { r.shot = shot; }, () => {});
  }
  const ok = r.hud && r.drawCalls > 50 && r.luma > 15 && !pageErrors.length && !gpuErrors.length && !r.err;
  if (ok) clean++;
  console.log(`${ok ? 'CLEAN' : 'DIRTY'} ${JSON.stringify(r)}`);
  await ctx.close();
}
await browser.close();
console.log(`probe ${base}: ${clean}/${runs} clean`);
process.exit(clean === runs ? 0 : 1);
