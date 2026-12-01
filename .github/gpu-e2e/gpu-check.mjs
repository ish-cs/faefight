// GPU check for the gpu-e2e workflow: launches Playwright's full Chromium (channel 'chromium', new headless, the
// same as the e2e config off CI) and reports what WebGPU and WebGL see. Run from a faefight checkout with deps.
//   node .github/gpu-e2e/gpu-check.mjs        env EXTRA_CHROME_ARGS="--use-angle=metal ..." (optional)
// Exit 0 = WebGPU adapter found and is not a software fallback; 1 = no usable WebGPU.
import { createRequire } from 'node:module';
const { chromium } = createRequire(`${process.cwd()}/package.json`)('@playwright/test');

const extra = (process.env.EXTRA_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean);
const args = ['--mute-audio', '--enable-unsafe-webgpu', ...extra];
console.log(`chromium args: ${args.join(' ')}`);
const browser = await chromium.launch({ channel: 'chromium', args });
console.log(`browser version: ${browser.version()}`);
const page = await browser.newPage();
// navigator.gpu needs a secure context: serve a blank page on a fake https origin.
await page.route('https://gpucheck.invalid/', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>gpu</title>' }));
await page.goto('https://gpucheck.invalid/');
const info = await page.evaluate(async () => {
  const out = { webgpu: null, webgpuErr: '', webgl: null };
  try {
    if (!navigator.gpu) out.webgpuErr = 'navigator.gpu undefined';
    else {
      const a = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!a) out.webgpuErr = 'requestAdapter() returned null';
      else {
        const i = a.info ?? {};
        out.webgpu = { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description,
          isFallbackAdapter: a.isFallbackAdapter ?? i.isFallbackAdapter ?? null, features: [...a.features].length,
          maxTextureDimension2D: a.limits.maxTextureDimension2D };
        const d = await a.requestDevice();
        out.webgpu.device_ok = !!d; d.destroy();
      }
    }
  } catch (e) { out.webgpuErr = String(e); }
  try {
    const gl = new OffscreenCanvas(4, 4).getContext('webgl2');
    const ext = gl?.getExtension('WEBGL_debug_renderer_info');
    out.webgl = gl ? { renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR) } : 'no webgl2';
  } catch (e) { out.webgl = String(e); }
  return out;
});
console.log(JSON.stringify(info, null, 2));
await browser.close();
const sw = /swiftshader|llvmpipe|lavapipe|software/i;
const ok = info.webgpu && !info.webgpu.isFallbackAdapter && !sw.test(JSON.stringify(info.webgpu));
console.log(ok ? 'GPU-CHECK OK: hardware WebGPU adapter' : `GPU-CHECK FAIL: ${info.webgpuErr || 'software/fallback adapter'}`);
process.exit(ok ? 0 : 1);
