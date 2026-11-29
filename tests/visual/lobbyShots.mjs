// Screenshots of every out-of-match screen (menu, lobby host/guest, join, settings, how-to, replays, end screen)
// at desktop, laptop and phone-width windows → <outDir>/<width>-<name>.png. Headless; local net (BroadcastChannel).
//   pnpm vite --port 5680 --strictPort &   node tests/visual/lobbyShots.mjs http://localhost:5680 <outDir> [only,comma,list] [widths]
import { chromium, devices } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const base = process.argv[2] ?? 'http://localhost:5680';
const out = process.argv[3] ?? 'docs/screens/lobby';
const only = process.argv[4] && process.argv[4] !== 'all' ? new Set(process.argv[4].split(',')) : null;
const widths = (process.argv[5] ?? '1440x900,1280x720,390x844').split(',').map((s) => s.split('x').map(Number));
mkdirSync(out, { recursive: true });
const want = (n) => !only || only.has(n);
const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-webgpu', '--mute-audio'] });
const seen = JSON.stringify({ v: 2, onboarding: { howToSeen: true } });

for (const [w, h] of widths) {
  const tag = `${w}`;
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  await ctx.addInitScript((s) => { if (!localStorage.getItem('faefight.settings.v1')) localStorage.setItem('faefight.settings.v1', s); }, seen);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error(`[${tag} pageerror]`, String(e).slice(0, 300)));
  const shot = async (name, p = page, full = false) => { await p.screenshot({ path: `${out}/${tag}-${name}.png`, fullPage: full }); console.log('shot', tag, name); };
  const menuReady = async (p = page, q = '?debug=1&net=local') => {
    await p.goto(`${base}/${q}`);
    await p.getByTestId('play-medium').waitFor({ timeout: 30_000 });
    await p.waitForFunction(() => !window.__faefightLoading?.visible(), null, { timeout: 30_000 });
    await p.waitForTimeout(600);
  };
  const safe = async (name, fn) => { if (!want(name)) return; try { await fn(); } catch (e) { console.error(`${tag} ${name} skipped:`, String(e).slice(0, 160)); } };

  await menuReady();
  await safe('menu', async () => { await shot('menu'); });
  await safe('menu-focus', async () => {
    await page.keyboard.press('Tab'); await page.keyboard.press('Tab'); await page.keyboard.press('Tab');
    await page.waitForTimeout(200); await shot('menu-focus');
  });
  await safe('menu-gs', async () => {
    await menuReady();
    await page.getByTestId('menu-settings-toggle').click(); await page.waitForTimeout(300); await shot('menu-gs');
  });
  await safe('menu-noname', async () => {
    await menuReady();
    await page.getByTestId('name-input').fill('');
    await page.getByTestId('host-game').click(); await page.waitForTimeout(200); await shot('menu-noname');
  });
  await safe('menu-badcode', async () => {
    await menuReady();
    await page.getByTestId('name-input').fill('Captain');
    await page.getByTestId('code-input').fill('ab');
    await page.getByTestId('join-game').click(); await page.waitForTimeout(200); await shot('menu-badcode');
  });
  await safe('join-error', async () => {
    await menuReady();
    await page.getByTestId('name-input').fill('Captain');
    await page.getByTestId('code-input').fill('ZZZZZZ');
    await page.getByTestId('join-game').click();
    await page.waitForTimeout(250); await shot('joining');
    await page.getByTestId('lobby-error').waitFor({ timeout: 20_000 }); await page.waitForTimeout(300); await shot('join-error');
  });
  await safe('howto', async () => {
    await menuReady();
    await page.getByTestId('open-how-to').click(); await page.waitForTimeout(450); await shot('howto');
  });
  await safe('settings', async () => {
    await menuReady();
    await page.getByTestId('open-settings').first().click(); await page.waitForTimeout(450); await shot('settings');
    await page.getByTestId('settings-tab-controls').click().catch(() => {}); await page.waitForTimeout(250); await shot('settings-controls');
  });
  await safe('replays', async () => {
    await menuReady();
    await page.getByTestId('open-replays').click(); await page.waitForTimeout(500); await shot('replays');
  });
  await safe('lobby', async () => {
    await menuReady();
    await page.getByTestId('name-input').fill('Captain');
    await page.getByTestId('host-game').click();
    await page.getByTestId('lobby-code').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(400); await shot('lobby-host-fresh');
    const code = (await page.getByTestId('lobby-code').textContent()).trim();
    // A guest in a second tab of the same context (BroadcastChannel is per-origin, per-context).
    const g = await ctx.newPage();
    await menuReady(g);
    await g.getByTestId('name-input').fill('Marlin');
    await g.getByTestId('code-input').fill(code);
    await g.getByTestId('join-game').click();
    await g.getByTestId('ready-toggle').waitFor({ timeout: 20_000 });
    await g.waitForTimeout(400); await shot('lobby-guest', g);
    await g.getByTestId('ready-toggle').click(); await g.waitForTimeout(300); await shot('lobby-guest-ready', g);
    await page.getByTestId('add-seat').click().catch(() => {});
    await page.waitForTimeout(300); await shot('lobby-host-open');
    await page.getByTestId('seat-slider-2').locator('.stop').nth(3).click().catch(() => {});
    await page.waitForTimeout(400); await shot('lobby-host');
    for (let i = 0; i < 6; i++) await page.getByTestId('add-seat').click().catch(() => {});
    await page.waitForTimeout(300);
    for (let i = 3; i < 8; i++) await page.getByTestId(`seat-slider-${i}`).locator('.stop').nth(2).click().catch(() => {});
    await page.waitForTimeout(400); await shot('lobby-full');
    await page.getByTestId('lobby-chat-input').fill('gl hf');
    await page.getByTestId('lobby-chat-input').press('Enter');
    await page.getByTestId('lobby-settings-teamMode').locator('button').nth(1).click().catch(() => {});
    await page.waitForTimeout(400); await shot('lobby-teams');
    await g.close();
  });
  await safe('end', async () => {
    await menuReady();
    await page.getByTestId('play-easy').click();
    await page.waitForFunction(() => window.__faefight?.snapshot?.()?.players?.length > 1, null, { timeout: 60_000 });
    await page.waitForFunction(() => !window.__faefightLoading?.visible(), null, { timeout: 60_000 });
    await page.waitForTimeout(1500);
    const me = await page.evaluate(() => window.__faefight.humanId());
    await page.evaluate((id) => window.__faefight.eliminate(id), me);
    await page.getByTestId('end-screen').waitFor({ timeout: 15_000 });
    await page.waitForTimeout(900); await shot('end-elim');
    const bot = await page.evaluate((id) => window.__faefight.snapshot().players.find((p) => p.id !== id).id, me);
    await menuReady();
    await page.getByTestId('play-easy').click();
    await page.waitForFunction(() => window.__faefight?.snapshot?.()?.players?.length > 1, null, { timeout: 60_000 });
    await page.waitForFunction(() => !window.__faefightLoading?.visible(), null, { timeout: 60_000 });
    await page.waitForTimeout(1500);
    await page.evaluate((id) => window.__faefight.eliminate(id), bot);
    await page.getByTestId('end-screen').waitFor({ timeout: 15_000 });
    await page.waitForTimeout(900); await shot('end-win');
  });
  await ctx.close();
}
if (want('phone')) {
  const pctx = await browser.newContext({ ...devices['iPhone 13'] });
  const pp = await pctx.newPage();
  await pp.goto(`${base}/`);
  await pp.getByTestId('computer-only').waitFor({ timeout: 20_000 });
  await pp.waitForTimeout(900);
  await pp.screenshot({ path: `${out}/phone-block.png` });
  console.log('shot phone-block');
  await pctx.close();
}
await browser.close();
console.log('done');
