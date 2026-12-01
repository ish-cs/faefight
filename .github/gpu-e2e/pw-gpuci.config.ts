// Overlay for the gpu-e2e workflow (macOS runner, real GPU). The workflow copies it next to playwright.config.ts
// of the checkout under test and runs with CI unset, so the specs take the local (real-GPU, WebGPU) path.
// Adds: 1 worker (3-core runner), no retries (a gate counts every failure), html+json reports, traces on
// failure, the anti-throttling flags (same as faefight-ops/pw-nothrottle.config.ts), and EXTRA_CHROME_ARGS.
import base from './playwright.config';

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
const extra = [
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  '--disable-features=CalculateNativeWinOcclusion',
  ...(env.EXTRA_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean),
];
const out = env.GPUCI_OUT ?? 'gpuci-out';

export default {
  ...base,
  workers: 1,
  retries: 0,
  outputDir: `${out}/test-results`,
  reporter: [['list'], ['html', { open: 'never', outputFolder: `${out}/html` }], ['json', { outputFile: `${out}/results.json` }]],
  use: {
    ...base.use,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: { ...base.use!.launchOptions, args: [...(base.use!.launchOptions!.args ?? []), ...extra] },
  },
};
