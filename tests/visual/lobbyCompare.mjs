// Before/after sheet from two lobbyShots.mjs runs: node tests/visual/lobbyCompare.mjs <beforeDir> <afterDir> <out.png> [names]
import { chromium } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';

const [before, after, out] = process.argv.slice(2, 5);
const names = (process.argv[5] ?? '1280-menu,1280-lobby-host,1440-lobby-guest-ready,1280-join-error,390-menu,390-lobby-host,1280-end-elim').split(',');
const img = (p) => (existsSync(p) ? `data:image/png;base64,${readFileSync(p).toString('base64')}` : '');
const rows = names.map((n) => `<div class="r"><b>${n}</b><img src="${img(`${before}/${n}.png`)}"><img src="${img(`${after}/${n}.png`)}"></div>`).join('');
const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage({ viewport: { width: 1480, height: 900 } });
await page.setContent(`<style>body{margin:0;background:#04121b;color:#f5efe4;font:700 15px sans-serif}.h,.r{display:grid;grid-template-columns:110px 1fr 1fr;gap:10px;padding:6px 10px;align-items:start}img{width:100%;display:block;max-height:900px;object-fit:contain;object-position:top}b{writing-mode:vertical-rl;transform:rotate(180deg);text-transform:uppercase;letter-spacing:.15em}</style><div class="h"><span></span><span>BEFORE (origin/main)</span><span>AFTER (ui/lobby-pass)</span></div>${rows}`);
await page.screenshot({ path: out, fullPage: true });
await browser.close();
console.log('wrote', out);
