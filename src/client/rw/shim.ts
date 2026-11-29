/**
 * Render worker (?rw=1) globals: the renderer / world modules were written for the page and touch a few DOM globals.
 * Imported FIRST by renderWorker.ts so these exist before any of them evaluates. Seeded from self.name (JSON set
 * by the page: its location.search, settings blob, size, dpr).
 */
type Seed = { search: string; href: string; settings: Record<string, string>; w: number; h: number; dpr: number };
const seed = JSON.parse((self as unknown as { name: string }).name || '{}') as Seed;
const g = self as unknown as Record<string, unknown>;

// location: the PAGE's query (?perf, ?gputime, ?nobundle, quality flags...), not the worker script URL
const pageUrl = new URL(seed.href || self.location.href);
Object.defineProperty(self, 'location', { configurable: true, value: { search: seed.search ?? '', href: pageUrl.href, origin: pageUrl.origin, pathname: pageUrl.pathname, hostname: pageUrl.hostname, host: pageUrl.host, protocol: pageUrl.protocol } });

const store = new Map<string, string>(Object.entries(seed.settings ?? {}));
g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); }, removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(), key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; } };

const noop = () => {};
/** canvases made by texture code become OffscreenCanvas (2D works the same; no DOM style) */
const doc = {
  createElement(tag: string) {
    if (tag === 'canvas') { const c = new OffscreenCanvas(300, 150) as unknown as Record<string, unknown>; c.style = {}; return c; }
    return { style: {}, append: noop, appendChild: noop, remove: noop, setAttribute: noop, classList: { add: noop, remove: noop, toggle: noop } };
  },
  body: { append: noop, appendChild: noop },
  documentElement: { style: { setProperty: noop } },
  addEventListener: noop, removeEventListener: noop,
  querySelectorAll: () => [],
  pointerLockElement: null,
  visibilityState: 'visible',
};
g.document = doc;
g.window = self;
g.innerWidth = seed.w || 1280;
g.innerHeight = seed.h || 720;
g.devicePixelRatio = seed.dpr || 1;
if (typeof g.addEventListener !== 'function') g.addEventListener = noop;

/** <img> for SVG/data URLs (loot icons): fetch → createImageBitmap, drawImage takes the bitmap */
class WorkerImage {
  onload: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  bitmap: ImageBitmap | null = null;
  width = 0; height = 0;
  set src(u: string) {
    fetch(u).then((r) => r.blob()).then((b) => createImageBitmap(b)).then((bm) => {
      this.bitmap = bm; this.width = bm.width; this.height = bm.height; this.onload?.();
    }, (e) => { console.warn('[rw] image decode failed (SVG via createImageBitmap is unsupported in some browsers)', e); this.onerror?.(e); });
  }
}
g.Image = WorkerImage;
// drawImage(WorkerImage) → its bitmap
const proto = OffscreenCanvasRenderingContext2D.prototype as unknown as { drawImage: (...a: unknown[]) => void };
const draw = proto.drawImage;
proto.drawImage = function (img: unknown, ...rest: unknown[]) { draw.call(this, img instanceof WorkerImage ? img.bitmap : img, ...rest); };

export const rwSeed = seed;

// three's TextureLoader decodes through an <img> (document.createElementNS): in the worker decode with
// createImageBitmap instead (the WebGPU backend applies texture.flipY when it copies a bitmap to the GPU)
import { ImageBitmapLoader, Texture, TextureLoader } from 'three/webgpu';
TextureLoader.prototype.load = function (this: TextureLoader, url: string, onLoad?: (t: Texture) => void, _p?: unknown, onError?: (e: unknown) => void) {
  const tex = new Texture();
  const l = new ImageBitmapLoader(this.manager);
  l.setOptions({ imageOrientation: 'none', premultiplyAlpha: 'none' });
  l.setCrossOrigin(this.crossOrigin); l.setPath(this.path); l.setRequestHeader(this.requestHeader);
  l.load(url, (bm) => { tex.image = bm; tex.needsUpdate = true; onLoad?.(tex); }, undefined, (e) => { console.error(`[rw] texture ${url} failed`, e); onError?.(e); });
  return tex;
} as typeof TextureLoader.prototype.load;
