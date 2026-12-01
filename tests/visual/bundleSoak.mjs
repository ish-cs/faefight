// Static render bundle soak: one long vs-bot match with live render-state changes every few seconds (shadow-map scale,
// power saver, preset, resolution scale, dynamic resolution) while the camera turns. Black-world check: the world
// region's luminance sampled every ~second must never drop under 40 % of the run's median, and no WebGPU validation
// error may be logged (a destroyed texture in a submit drops the whole scene pass: a black frame).
//   GAME_URL=http://localhost:5603 node tests/visual/bundleSoak.mjs [--minutes=10] [--every=6] [--params=bundle=1]
import { chromium } from '@playwright/test';

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const minutes = Number(arg('minutes', '10'));
const every = Number(arg('every', '6')) * 1000;
const params = arg('params', '');
const url = process.env.GAME_URL ?? 'http://localhost:5603';

const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-webgpu', '--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.setDefaultTimeout(240_000);
const errors = [];
page.on('console', (m) => { if (m.type() === 'error' || /GPUValidationError|Destroyed texture/.test(m.text())) errors.push(`${Date.now()} ${m.text().slice(0, 200)}`); });
page.on('pageerror', (e) => errors.push(String(e)));
await page.addInitScript(() => {
  localStorage.setItem('faefight.settings.v1', JSON.stringify({ v: 2, onboarding: { howToSeen: true }, video: { quality: 'high', power: 'quality', dynamicResolution: false } }));
});
await page.goto(`${url}/?debug=1&bots=3${params ? `&${params}` : ''}`);
await page.getByTestId('play-easy').click();
await page.waitForFunction(() => window.__faefight?.snapshot?.(), null, { timeout: 120_000 });
await page.waitForFunction(() => !window.__faefightLoading?.visible(), null, { timeout: 180_000 });
await page.waitForTimeout(3000);
// keep turning (moving is when prod's world went black) and keep the match from ending under us
await page.evaluate(() => {
  const f = window.__faefight; let t0 = performance.now();
  const loop = (t) => { f.input.yaw += 0.6 * (t - t0) / 1000; t0 = t; requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
});
const lum = async () => {
  const png = await page.screenshot({ clip: { x: 192, y: 86, width: 640, height: 288 } });
  return page.evaluate(async (b64) => {
    const bmp = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d'); g.drawImage(bmp, 0, 0);
    const d = g.getImageData(0, 0, bmp.width, bmp.height).data; let s = 0;
    for (let i = 0; i < d.length; i += 16) s += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return s / (d.length / 16);
  }, png.toString('base64'));
};
const CHANGES = [
  ['shadowScale', 0.5], ['shadowScale', 0.75], ['shadowScale', 1],
  ['power', 'performance'], ['power', 'quality'],
  ['quality', 'low'], ['quality', 'high'], ['quality', 'ultra'],
  ['resolutionScale', 0.75], ['resolutionScale', 1], ['dynScale', 0.7], ['dynScale', 0.85], ['dynScale', 1],
];
let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
const samples = [], log = [];
const end = Date.now() + minutes * 60_000;
let next = Date.now() + every, nChanges = 0;
while (Date.now() < end) {
  if (Date.now() >= next) {
    const [k, v] = CHANGES[Math.floor(rnd() * CHANGES.length)];
    await page.evaluate(([k, v]) => {
      const f = window.__faefight, sky = f.renderer.world.sky;
      if (k === 'shadowScale') sky.setGovernor({ ao: 0, shadowScale: v });
      else if (k === 'dynScale') sky.setDynamicScale(v);
      else f.updateSettings((s) => { s.video[k] = v; });
    }, [k, v]);
    log.push(`${Math.round((Date.now() - end) / 1000 + minutes * 60)}s ${k}=${v}`);
    nChanges++; next = Date.now() + every;
  }
  const st = await page.evaluate(() => ({ bundle: window.__faefight.renderer.scene.getObjectByName('staticBundle')?.isBundleGroup ?? null, q: window.__faefight.settings().video.quality, busy: window.__faefight.renderer.world.sky.busy }));
  samples.push({ t: Date.now(), l: await lum(), ...st, after: log.at(-1) });
  await page.waitForTimeout(700);
}
const stats = await page.evaluate(() => window.__faefight.bundleStats?.());
await browser.close();
const ls = samples.filter((s) => !s.busy).map((s) => s.l).sort((a, b) => a - b);
const med = ls[Math.floor(ls.length / 2)];
const dark = samples.filter((s) => !s.busy && s.l < med * 0.4);
const onShare = samples.filter((s) => s.bundle).length / samples.length;
console.log(`[bundleSoak] ${minutes} min · ${nChanges} changes · ${samples.length} samples · median lum ${med.toFixed(1)} · min ${ls[0].toFixed(1)} · dark ${dark.length} · bundle-on ${(onShare * 100).toFixed(0)} % · validation/console errors ${errors.length} · stats ${JSON.stringify(stats)}`);
for (const d of dark.slice(0, 10)) console.log(`  dark: lum ${d.l.toFixed(1)} q=${d.q} bundle=${d.bundle} after ${d.after}`);
for (const e of [...new Set(errors.map((e) => e.slice(14, 140)))].slice(0, 5)) console.log(`  error: ${e}`);
console.log(`  changes: ${log.join(' | ')}`);
process.exit(dark.length || errors.length ? 1 : 0);
