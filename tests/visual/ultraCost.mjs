// GPU cost per pass at the ULTRA preset, by GPU-done fps (the only throughput number Apple GPUs report honestly; see
// docs/frame-budget.md "Measuring"). Live toggles only (no recompiles). Each variant is measured between two `base`
// windows in the same page (base, v1, base, v2, … base), over --rounds rounds, so machine-load drift cancels:
// cost(v) = frame ms(base, interpolated) − frame ms(v). Valid only while the frame is GPU-bound (cpu ms column ≪ frame ms).
//   GAME_URL=… node tests/visual/ultraCost.mjs [--dpr=2] [--rounds=3] [--throttle=1] [--spot=across] [--variants=…] [--params=…]
import { chromium } from '@playwright/test';

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const preset = arg('preset', 'ultra');
const dpr = Number(arg('dpr', '2'));
const rounds = Number(arg('rounds', '3'));
const throttle = Number(arg('throttle', '1'));
const params = arg('params', '');
const spotName = arg('spot', 'across');
const winMs = Number(arg('win', '2500'));
const url = process.env.GAME_URL ?? 'http://localhost:5640';
const VARIANTS = arg('variants', 'scene,ao,aoS6,bloom,shadows,grass,ocean,output,scale06').split(',');
const SPOTS = {
  harbor: { at: [6, 13], look: [14, 60], pitch: 0.02 },
  across: { at: [-3, -15], look: [-3, -80], pitch: -0.02 },
  edge: { at: [-15, 12], look: [-25, 30], pitch: -0.12 },
  props: { at: [-8, -12], look: [-1, -8], pitch: -0.32 },
};

const browser = await chromium.launch({ channel: 'chromium', args: ['--enable-unsafe-webgpu', '--mute-audio', '--disable-gpu-vsync', '--disable-frame-rate-limit'] });
const page = await browser.newPage({ viewport: { width: Number(arg('w', '1600')), height: Number(arg('h', '900')) }, deviceScaleFactor: dpr });
page.setDefaultTimeout(240_000);
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.addInitScript((q) => { localStorage.setItem('faefight.settings.v1', JSON.stringify({ v: 2, video: { quality: q, dynamicResolution: false, power: 'quality' }, onboarding: { howToSeen: true } })); }, preset);
await page.goto(`${url}/?debug=1&bots=7&gputime=1${params ? `&${params}` : ''}`);
await page.getByTestId('play-easy').click();
await page.waitForFunction(() => window.__faefight?.snapshot?.() && !window.__faefightLoading?.visible(), null, { timeout: 180_000 });
await page.waitForTimeout(2500);
if (throttle > 1) { const cdp = await page.context().newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle }); }
const sp = SPOTS[spotName];
await page.evaluate((sp) => {
  const f = window.__faefight, me = f.snapshot().players.find((p) => p.id === f.humanId()), isl = f.map()[me.island ?? 0];
  const y = isl.bunker.facingYaw, W = ([x, z]) => ({ x: isl.center.x + x * Math.cos(y) + z * Math.sin(y), z: isl.center.z - x * Math.sin(y) + z * Math.cos(y) });
  const a = W(sp.at), b = W(sp.look);
  window.__keep = setInterval(() => f.hp(100000), 200);
  f.teleport(a.x, a.z);
  f.input.yaw = Math.atan2(-(b.x - a.x), -(b.z - a.z)); f.input.pitch = sp.pitch;
  // --move=1: a slow ±0.25 rad look sweep (live-play camera: far cascades keep re-rendering, one per frame)
  if (sp.move) { const y0 = f.input.yaw, t0 = performance.now(); window.__sweep = setInterval(() => { f.input.yaw = y0 + 0.25 * Math.sin((performance.now() - t0) / 700); }, 8); }
}, { ...sp, move: arg('move', '0') === '1' });

const shot = new Set();
async function set(v) {
  await page.evaluate((v) => {
    const r = window.__faefight.renderer, w = r.world, sky = w.sky, s = sky.scenePass;
    const st = (sky.__st ??= { s0: s.getResolutionScale(), ao0: sky.aoPass?.resolutionScale, aoS: sky.aoPass?.samples?.value, pr: r.gpu.getPixelRatio() });
    s.setResolutionScale(v === 'scene' ? 0.05 : v === 'scale06' ? st.s0 * 0.6 / 0.7 : st.s0);
    if (sky.aoPass) { sky.aoPass.resolutionScale = v === 'ao' ? 0.02 : st.ao0; sky.aoPass.samples.value = v === 'aoS6' ? 6 : st.aoS; }
    sky.bloomPass?.setResolutionScale(v === 'bloom' ? 0.02 : 0.5 * s.getResolutionScale());
    // shadows: no cascade renders at all (maps keep their last contents); base: the normal cache schedule
    if (v === 'shadows') sky.cacheFarCascades = (ls) => { for (const l of ls) { l.shadow.autoUpdate = false; l.shadow.needsUpdate = false; } };
    else if (/^noC\d$/.test(v)) {
      // one cascade never re-renders; the others keep their normal schedule
      const k = Number(v[3]), orig = Object.getPrototypeOf(sky).cacheFarCascades;
      sky.cacheFarCascades = function (ls, near) { orig.call(this, ls, near); ls[k].shadow.needsUpdate = false; };
    } else delete sky.cacheFarCascades;
    const tap = sky.aoPass?.tapDepth;
    if (tap && tap.on !== (v !== 'aotapOff')) { tap.on = v !== 'aotapOff'; sky.aoPass._currentSamples = -1; window.__rebuilt = true; } // GTAO shader rebuild
    const ss = sky.shadowSchedule, ss0 = (sky.__ss0 ??= { ...ss });
    if (ss) { ss.nearEvery = v === 'near3' ? 3 : ss0.nearEvery; ss.minAge = v === 'farMin4' ? 4 : v === 'farMin3' ? 3 : ss0.minAge; }
    w.grass.root.visible = v !== 'grass';
    if (w.water?.mesh) w.water.mesh.visible = v !== 'ocean';
    r.gpu.setPixelRatio(v === 'output' ? 0.25 : st.pr);
    if (v === 'output') s.setResolutionScale(st.s0 * st.pr / 0.25);
  }, v);
  await page.waitForTimeout(1200);
  if (await page.evaluate(() => { const r = window.__rebuilt; window.__rebuilt = false; return r; })) await page.waitForTimeout(2500);
  if (arg('shots', '') && !shot.has(v)) { shot.add(v); await page.screenshot({ path: `${arg('shots', '')}-${spotName}-${v}.png` }); }
  await page.evaluate(() => window.__faefight.resetFrames());
  await page.waitForTimeout(winMs);
  return page.evaluate(() => { const f = window.__faefight; const fr = f.frames(); const ri = f.renderInfo(); return { gfps: f.gpuFps(), cpu: fr.cpuAvg, ts: f.gpuMs().avg ?? 0, draws: ri.drawCalls, ri }; });
}

// --census=1: scene subtrees the shadow passes walk: objects visited vs shadow casters per subtree (depth ≤ 3).
if (arg('census', '0') === '1') {
  await set('base');
  const rows = await page.evaluate(() => {
    const scene = window.__faefight.renderer.world.sky.camera.parent ?? null;
    const sc = window.__faefight.renderer.scene ?? window.__faefight.renderer.world.scene;
    const out = [];
    const stat = (o) => { let n = 0, c = 0, vis = 0; o.traverseVisible((x) => { n++; if (x.castShadow && (x.isMesh || x.isInstancedMesh || x.isBatchedMesh)) c++; }); o.traverse(() => vis++); return { n, c, all: vis }; };
    const walk = (o, d, path) => { for (const ch of o.children) { const s = stat(ch); const name = `${path}/${ch.name || ch.type}`; if (s.n >= 15) out.push({ name, ...s }); if (d < 3 && s.n >= 60) walk(ch, d + 1, name); } };
    walk(sc, 0, '');
    return { total: stat(sc), rows: out };
  });
  console.log('scene total', JSON.stringify(rows.total));
  for (const r of rows.rows) console.log(`${r.name}\tvisible ${r.n}\tcasters ${r.c}\tall ${r.all}`);
  await browser.close(); process.exit(0);
}

// --profile=1: CPU-sample the base frame for 4 s and print where the shadow passes' time goes (inclusive under
// ShadowNode.updateShadow, by function self time), next to the whole frame's render() share.
if (arg('profile', '0') === '1') {
  await set('base');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
  await cdp.send('Profiler.start'); await page.waitForTimeout(4000);
  const { profile } = await cdp.send('Profiler.stop');
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const total = profile.nodes.reduce((a, n) => a + (n.hitCount ?? 0), 0);
  const incl = (n) => (n.hitCount ?? 0) + (n.children ?? []).reduce((a, c) => a + incl(byId.get(c)), 0);
  const roots = (name) => { const out = []; const walk = (n, inside) => { const hit = n.callFrame.functionName === name; if (hit && !inside) out.push(n); for (const c of n.children ?? []) walk(byId.get(c), inside || hit); }; walk(profile.nodes[0], false); return out; };
  const pct = (x) => `${((100 * x) / total).toFixed(1)}%`;
  for (const name of ['updateShadow', 'renderShadow', 'projectObject', '_renderObjectDirect', 'render']) console.log(name, pct(roots(name).reduce((a, n) => a + incl(n), 0)));
  const self = new Map();
  const walk = (n) => { self.set(n.callFrame.functionName || '(anon)', (self.get(n.callFrame.functionName || '(anon)') ?? 0) + (n.hitCount ?? 0)); for (const c of n.children ?? []) walk(byId.get(c)); };
  for (const r of roots('updateShadow')) walk(r);
  console.log('under updateShadow, self:', [...self].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k} ${pct(v)}`).join(' | '));
  const fr = await page.evaluate(() => window.__faefight.frames());
  console.log(`frames: avg ${fr.avg?.toFixed(2)} ms cpu ${fr.cpuAvg?.toFixed(2)} ms; samples ${total}`);
  await browser.close(); process.exit(0);
}

const acc = Object.fromEntries(VARIANTS.map((v) => [v, []]));
const bases = [];
for (let r = 0; r < rounds; r++) {
  let prev = await set('base'); bases.push(prev);
  for (const v of (r % 2 ? [...VARIANTS].reverse() : VARIANTS)) {
    const m = await set(v), next = await set('base'); bases.push(next);
    const baseMs = (1000 / prev.gfps + 1000 / next.gfps) / 2;
    acc[v].push({ saved: baseMs - 1000 / m.gfps, baseMs, ms: 1000 / m.gfps, cpu: m.cpu, ts: m.ts });
    if (r === 0 && v === VARIANTS[0]) console.log('renderInfo base', JSON.stringify(prev.ri));
    console.log(JSON.stringify({ r, v, gfps: +m.gfps.toFixed(1), baseGfps: +(1000 / baseMs).toFixed(1), saved: +(baseMs - 1000 / m.gfps).toFixed(3), cpu: +m.cpu.toFixed(2), draws: m.draws }));
    prev = next;
  }
}
await browser.close();
const med = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const bms = bases.map((b) => 1000 / b.gfps);
console.log(`\n== ultraCost ${preset} dpr ${dpr} throttle ${throttle}× spot ${spotName}${params ? ` ${params}` : ''}: base ${med(bms).toFixed(2)} ms (${(1000 / med(bms)).toFixed(1)} GPU-done fps), base cpu ${med(bases.map((b) => b.cpu)).toFixed(2)} ms ==`);
console.log('| removed / changed | frame ms (median) | saved ms (median of paired) | per-round saved |');
console.log('|---|---|---|---|');
for (const v of VARIANTS) console.log(`| ${v} | ${med(acc[v].map((x) => x.ms)).toFixed(2)} | ${med(acc[v].map((x) => x.saved)).toFixed(2)} | ${acc[v].map((x) => x.saved.toFixed(2)).join(' ')} |`);
if (errors.length) console.log('errors:', errors.slice(0, 5));
