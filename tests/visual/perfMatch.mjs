// Engine perf harness: 8-player vs-bot match (?debug=1&bots=7), headless, fixed 1600×900 @1x, vsync off, dynamic
// resolution + governor off. Per preset (fresh page each): load time, avg fps, p99 frame ms, draw calls, triangles,
// averaged over fixed camera spots. Optional same-view screenshots.
// Needs a dev server (`pnpm vite --port 5299`); run under the heavy lock:
//   node tests/visual/perfMatch.mjs [--query=noprops] [--time=870] [--stress=3] [--presets=low,high,ultra] [--shots=docs/screens/perf-before] [--label=x]
import { chromium } from '@playwright/test';

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const stress = Number(arg('stress', '1'));
const presets = arg('presets', 'low,high,ultra').split(',');
const shots = arg('shots', '');
const label = arg('label', stress > 1 ? `stress${stress}` : 'base');
const url = process.env.GAME_URL ?? 'http://localhost:5299';
const sampleMs = Number(arg('sample', '3000'));
/** device pixel ratio of the page (2 = a Retina MacBook: the presets' render scale then applies) */
const dpr = Number(arg('dpr', '1'));
const competitive = arg('competitive', '0') === '1';
/** motion blur while playing (Settings → Video): off | low | high (ignored by builds without the setting) */
const mblur = arg('mblur', 'off');
const views = arg('views', 'base');
/** extra URL params for both A and B (e.g. --params=upscale=0) */
const params = arg('params', '');
/** match time (s) to jump to before measuring (e.g. 870 = night under the day/night cycle); 0 = match start */
const atTime = Number(arg('time', '0'));

const SPOTS = [
  { name: 'harbor', at: [6, 13], look: [14, 60], pitch: 0.02 },
  { name: 'across', at: [-3, -15], look: [-3, -80], pitch: -0.02 },
  { name: 'edge', at: [-15, 12], look: [-25, 30], pitch: -0.12 },
  { name: 'props', at: [-8, -12], look: [-1, -8], pitch: -0.32 },
];

async function run(quality) {
  const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-webgpu', '--mute-audio', '--disable-gpu-vsync', '--disable-frame-rate-limit'] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: dpr });
  page.setDefaultTimeout(240_000);
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript((q) => {
    try {
      localStorage.setItem('faefight.settings.v1', JSON.stringify({ v: 2, onboarding: { howToSeen: true }, video: { quality: q.q, dynamicResolution: false, competitive: q.c, motionBlur: q.mb, power: q.pw } }));
      if (q.m) localStorage.setItem('faefight.map', q.m); // --map=yard: the container-heavy template
    } catch { /* fresh profile */ }
  }, { q: quality, c: competitive, m: arg('map', ''), mb: mblur, pw: arg('power', undefined) }); // --power=quality: no saver trims
  await page.goto(`${url}/?debug=1&bots=7&gputime=1${stress > 1 ? `&stress=${stress}` : ''}${arg('query', '') ? `&${arg('query', '')}` : ''}${params ? `&${params}` : ''}`);
  const t0 = Date.now();
  await page.getByTestId('play-easy').click();
  await page.waitForFunction(() => window.__faefight?.snapshot?.(), null, { timeout: 120_000 });
  await page.waitForFunction(() => !window.__faefightLoading?.visible(), null, { timeout: 180_000 });
  const loadMs = Date.now() - t0;
  const pbr = await page.evaluate(() => window.__faefight.pbr?.() ?? null);
  await page.waitForTimeout(2500);
  const dbg = (f, ...a) => page.evaluate(([f, a]) => window.__faefight[f](...a), [f, a]);
  const humanId = await dbg('humanId');
  const map = await dbg('map');
  const me = (await dbg('snapshot')).players.find((p) => p.id === humanId);
  const home = map[me.island ?? 0];
  const yaw0 = home.bunker.facingYaw;
  const toWorld = (x, z) => ({ x: home.center.x + x * Math.cos(yaw0) + z * Math.sin(yaw0), z: home.center.z - x * Math.sin(yaw0) + z * Math.cos(yaw0) });
  const yawToward = (from, to) => { const a = toWorld(...from), b = toWorld(...to); return Math.atan2(-(b.x - a.x), -(b.z - a.z)); };
  if (atTime > 0) { await dbg('time', atTime); await page.waitForTimeout(1500); }
  const per = [];
  // --views=extra adds 'mid' (on the centre island, looking across the map at the other islands and bots) and
  // 'storm' (sudden death, inside the closing ring looking out at the wall through the rain; irreversible, so last)
  const L = Math.hypot(home.center.x, home.center.z), ux = home.center.x / L, uz = home.center.z / L;
  const extra = ([
    { name: 'mid', world: { x: ux * 6, z: uz * 6 }, yaw: Math.atan2(uz, -ux), pitch: 0.0 },
    { name: 'storm', storm: true, world: { x: ux * 6, z: uz * 6 }, yaw: Math.atan2(-ux, -uz), pitch: 0.04 },
  ]);
  // --views=base | extra (base + mid + storm) | storm (storm only)
  const spots = views === 'storm' ? extra.slice(1) : [...SPOTS, ...(views === 'extra' ? extra : [])];
  for (const s of spots) {
    await dbg('hp', 100000);
    // a dead player at sudden death is eliminated for good: wait out any respawn first
    if (s.storm) await page.waitForFunction(() => { const f = window.__faefight; return f.snapshot().players.find((p) => p.id === f.humanId())?.alive; }, null, { timeout: 20_000 });
    if (s.storm) { await dbg('teleport', s.world.x, s.world.z); await page.evaluate(() => { window.__keepAlive = setInterval(() => window.__faefight.hp(100000), 100); }); await dbg('time', 899); await page.waitForTimeout(9000); await dbg('time', 1000); await page.waitForTimeout(1500); await dbg('hp', 100000); }
    const w = s.world ?? toWorld(...s.at);
    await dbg('teleport', w.x, w.z);
    await page.evaluate(([y, p]) => { window.__faefight.input.yaw = y; window.__faefight.input.pitch = p; }, [s.yaw ?? yawToward(s.at, s.look), s.pitch]);
    await page.waitForTimeout(900);
    await dbg('resetFrames');
    await dbg('resetLatency');
    const bs0 = await page.evaluate(() => window.__faefight.bundleStats?.() ?? null);
    // input latency probe: tiny alternating mouse-look moves (view stays put) → look event to GPU done
    await page.evaluate(() => { window.__faefight.lookProbe(true); let k = 1; window.__probe = setInterval(() => { k = -k; window.dispatchEvent(new MouseEvent('mousemove', { movementX: k })); }, 8); });
    // draw calls / triangles: sampled a few times during the window (bots move, LOD changes)
    const infos = [];
    for (let i = 0; i < 4; i++) { await page.waitForTimeout(sampleMs / 4); infos.push(await dbg('renderInfo')); }
    await page.evaluate(() => clearInterval(window.__probe));
    // a spot must measure the live game: dead (respawn / eliminated view) or in the water (drowning) fails the run
    const me = await page.evaluate(() => { const f = window.__faefight; const p = f.snapshot().players.find((q) => q.id === f.humanId()); return p ? { alive: p.alive, y: p.pos.y } : null; });
    if (!me?.alive || me.y < 0.5) throw new Error(`spot '${s.name}' is not measuring live play: ${me ? (me.alive ? `player at water level (y ${me.y.toFixed(2)})` : 'player dead') : 'no player'}`);
    const f = await dbg('frames');
    const bs1 = await page.evaluate(() => window.__faefight.bundleStats?.() ?? null);
    // hitches in the window, and static-bundle (re)records that landed in it (bundleSubmit.ts): p99 diagnosis
    const log = await dbg('frameLog');
    const spikes = log.dt.filter((x) => x > 33.4).length, spikes50 = log.dt.filter((x) => x > 50).length;
    const rerec = bs0 && bs1 ? `${bs1.records - bs0.records}r/${bs1.staleRerecords - bs0.staleRerecords}s` : '-';
    const gpu = await dbg('gpuMs');
    const lat = await dbg('latency');
    const gfps = await page.evaluate(() => window.__faefight.gpuFps?.() ?? 0);
    per.push({
      spot: s.name, avgMs: f.avg, p99: f.p99, spikes, spikes50, rerec, cpu: f.cpuAvg, gpu: gpu.avg ?? 0, lat: lat.gpuAvg, gfps,
      draws: infos.reduce((a, x) => a + x.drawCalls, 0) / infos.length,
      tris: infos.reduce((a, x) => a + x.triangles, 0) / infos.length,
    });
    if (shots) await page.screenshot({ path: `${shots}-${quality}-${s.name}.png` });
  }
  await browser.close();
  const mean = (k) => per.reduce((a, x) => a + x[k], 0) / per.length;
  const avgMs = mean('avgMs');
  return {
    preset: quality, loadMs, pbr, fps: +(1000 / avgMs).toFixed(1), avgMs: +avgMs.toFixed(2), p99: +Math.max(...per.map((x) => x.p99)).toFixed(2),
    cpuMs: +mean('cpu').toFixed(2), gpuMs: +mean('gpu').toFixed(2), latMs: +mean('lat').toFixed(1), gpuFps: +mean('gfps').toFixed(1), draws: Math.round(mean('draws')), tris: Math.round(mean('tris')),
    p99Med: +[...per.map((x) => x.p99)].sort((a, b) => a - b)[Math.floor(per.length / 2)].toFixed(2),
    spikes: per.reduce((a, x) => a + x.spikes, 0), spikes50: per.reduce((a, x) => a + x.spikes50, 0),
    perSpot: per.map((x) => `${x.spot}:${(1000 / x.avgMs).toFixed(0)}fps/p99 ${x.p99.toFixed(1)}/${x.spikes}sp/${x.rerec}/${x.gfps.toFixed(0)}gfps/${x.gpu.toFixed(1)}gms/${x.lat.toFixed(0)}lat/${x.cpu.toFixed(1)}cms/${Math.round(x.draws)}dc/${Math.round(x.tris / 1000)}kt`).join(' '),
    errors: errors.slice(0, 5),
  };
}

const rows = [];
for (const q of presets) rows.push(await run(q));
console.log(`\n== ${label} (stress ×${stress}) ==`);
console.log('| preset | load s | avg fps | p99 ms | cpu ms | gpu ms | look→GPU done ms | GPU-done fps | draws | tris |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.preset} | ${(r.loadMs / 1000).toFixed(1)} | ${r.fps} | ${r.p99} | ${r.cpuMs} | ${r.gpuMs} | ${r.latMs} | ${r.gpuFps} | ${r.draws} | ${(r.tris / 1e6).toFixed(2)}M |`);
if (rows[0]?.pbr) console.log(`textures: ${JSON.stringify(rows[0].pbr)}`);
for (const r of rows) console.log(`${r.preset}: ${r.perSpot}${r.errors.length ? `  errors: ${JSON.stringify(r.errors)}` : ''}`);
console.log(JSON.stringify({ label, stress, rows }));
