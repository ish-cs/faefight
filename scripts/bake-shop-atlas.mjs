#!/usr/bin/env node
// Bakes the shop item atlas: renders every item model (tools/item-bake.html) in Chromium with WebGPU and
// writes public/assets/ui/shop-items.png, then prints the cell map.
// usage: node scripts/bake-shop-atlas.mjs [--url http://localhost:5390] [--port 5390]
// Without --url a vite dev server is started on --port (default 5390) and stopped afterwards.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const port = Number(arg('--port') ?? 5390);
let base = arg('--url');
const OUT = resolve(root, 'public/assets/ui/shop-items.png');
const TIMEOUT_MS = 180_000;

async function waitForServer(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await fetch(url)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`dev server at ${url} did not come up within ${ms} ms`);
}

let vite = null;
const stopVite = () => { if (vite && vite.exitCode === null) vite.kill('SIGTERM'); };
process.on('exit', stopVite);

try {
  if (!base) {
    base = `http://localhost:${port}`;
    vite = spawn(resolve(root, 'node_modules/.bin/vite'), ['--port', String(port), '--strictPort'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    vite.on('exit', (code, sig) => { if (code && !sig && code !== 143) console.error(`[bake] vite exited with ${code}`); });
    await waitForServer(`${base}/tools/item-bake.html`, 60_000);
  }
  const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-webgpu', '--mute-audio'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1400 } });
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.error(`[page ${m.type()}] ${m.text()}`); });
    page.on('pageerror', (e) => console.error('[page error]', e));
    page.on('response', (r) => { if (r.status() >= 400) console.error(`[page] ${r.status()} ${r.url()}`); });
    await page.goto(`${base}/tools/item-bake.html`);
    await page.waitForFunction(() => window.__bake?.done, null, { timeout: TIMEOUT_MS });
    const res = await page.evaluate(() => window.__bake);
    if (res.error) throw new Error(`bake failed in page:\n${res.error}`);
    const png = Buffer.from(res.dataUrl.split(',')[1], 'base64');
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, png);
    // lossless recompression when oxipng is installed (optional)
    const ox = spawnSync('oxipng', ['-o', '4', '--strip', 'safe', '-q', OUT], { stdio: 'inherit' });
    if (ox.error) console.warn('[bake] oxipng not found: PNG left as the browser encoded it');
    console.log(`[bake] wrote ${OUT} (${(statSync(OUT).size / 1024).toFixed(0)} KB)`);
    console.log(JSON.stringify(res.cells, null, 0));
  } finally {
    await browser.close();
  }
} catch (e) {
  console.error('[bake]', e);
  process.exitCode = 1;
} finally {
  stopVite();
}
