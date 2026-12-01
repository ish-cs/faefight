import * as THREE from 'three/webgpu';
import {
  abs, float, interleavedGradientNoise, max, orthographicDepthToViewZ, renderOutput, screenCoordinate, smoothstep, step, texture, uniform, uv, vec2, vec4,
} from 'three/tsl';
import type { Renderer } from '../render';
import { lods } from '../world/lod';
import { lightU } from '../world/lightUniforms';

/**
 * Top-down bake of the real world for the minimap (minimap.ts draws it under its live layers).
 *
 * Once per match, after the shader warm-up: the actual scene (terrain, docks, containers, cranes, bunkers, foliage,
 * ocean) drawn straight down through an orthographic projection, tone mapped like the game, with sun shadows cast
 * from the bake's own height map, read back into a 2D canvas.
 *
 * Reusing the game's pipelines is what makes this cheap (~60 ms, vs ~100 synchronous pipeline builds and seconds of
 * stalls otherwise). three keys render objects on (object, material, render context, lights node), and most of this
 * scene's materials are object-specific (never shared between render objects), so the draw must hit the SAME render
 * objects as the scene pass. Hence: the game camera object itself (moved, with an orthographic projection matrix: an
 * OrthographicCamera has its own lights node and render state), the scene pass's target format / sample count / MRT
 * (attachment names matter) / depth texture / context node, the same call depth (the scene pass draws one call deep,
 * inside the post chain), and only DRAWABLES hidden, never a group holding a light (the lights node's key would
 * change, rebuilding every lit material twice: for the bake and again for the next frame).
 *
 * Shadows: the game's cascades are fitted to a perspective view and don't reach the ground from up here, so they're
 * off for the bake (intensity 0, maps not redrawn: a uniform, no recompile) and the final pass casts its own from the
 * height map instead (a short march toward the key light), the same everywhere on the map.
 *
 * Memory: the scene target is MSAA × 3 attachments, so it is drawn in TILE² tiles (~35 MB of transient GPU memory
 * instead of ~0.5 GB for one 2048² target), a few per task so no task blocks the page for long; each tile lands in a
 * full-size colour + height target, then one shadow pass and one readback.
 * The camera sits low (EYE_Y) and the haze density is zeroed for the draw: aerial haze is distance-driven.
 */

/** Top-level scene children (by name) the bake draws. Everything else drawable is hidden for it. */
const KEEP = new Set(['islands', 'ocean', 'groundAO', 'cosmetics', 'docks', 'dockProps', 'hazards', 'gameProps', 'scatter']);
/** Camera height above the water (m): above every crane and mast, under the haze's 250 m "far" ramp. */
const EYE_Y = 230;
const NEAR = 1, FAR = EYE_Y + 20;
/** Tile edge (px). Multiple of 64, so a readback row needs no padding. */
const TILE = 512;
/** Tiles drawn per task (WebGL submits each draw on the main thread: fewer per task there). */
const TILES_PER_TASK = { webgpu: 4, webgl: 2 };
/** Shadow march: steps and reach (m; a ~40 m crane in a 38° sun casts ~50 m), shade of a shadowed pixel. */
const SHADOW = { steps: 40, reach: 56, dark: 0.58 };

export type Baked = {
  canvas: HTMLCanvasElement;
  /** World rect the canvas covers (m). */
  minX: number; minZ: number; maxX: number; maxZ: number;
  /** Wall time (ms, includes waiting on the GPU and on other tasks), main-thread time and the longest task (ms). */
  ms: number; cpuMs: number; taskMs: number;
};

type Bounds = { minX: number; maxX: number; minZ: number; maxZ: number };
type Ctx = { contextNode: unknown; _callDepth: number };
type PassCtx = { _getContextNode(g: THREE.WebGPURenderer): unknown; contextNode: unknown };

/** Per renderer: the tile → colour+height quad and the shadow quad (built once: one pipeline each). */
type Quads = {
  tile: Quad; color: THREE.TextureNode; depth: THREE.TextureNode;
  shade: Quad; acc: THREE.TextureNode; step: THREE.UniformNode<'vec2', THREE.Vector2>; rise: THREE.UniformNode<'float', number>;
  on: THREE.UniformNode<'float', number>;
};
const quads = new WeakMap<THREE.WebGPURenderer, Quads>();

/**
 * A full-target quad as a plain mesh + camera. (No compileAsync for these: it must not run while frames draw: three's
 * precompile state redirects them; see warmup.ts. Their two small pipelines build on the first bake.)
 */
class Quad {
  readonly mesh: THREE.Mesh;
  readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  constructor(mat: THREE.Material) {
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    this.mesh.frustumCulled = false;
  }
  render(gpu: THREE.WebGPURenderer) { gpu.render(this.mesh, this.cam); }
}
/** Quad uv with the origin at the top-left (row 0 = north, min z), like the targets' rows on WebGPU. */
const quv = () => vec2(uv().x, uv().y.oneMinus());

function buildQuads(gpu: THREE.WebGPURenderer, rt: THREE.RenderTarget, acc: THREE.RenderTarget): Quads {
  // WebGL targets are stored bottom-up: sample them flipped so every target reads top row = north (min z).
  const flip = gpu.coordinateSystem === THREE.WebGLCoordinateSystem;
  const tuv = flip ? uv() : quv();
  const color = texture(rt.texture, tuv);
  const depth = texture(rt.depthTexture!, tuv);
  // display-space colour (the frame's Neutral tone map + sRGB) and height above the water (m) in alpha
  const tileMat = new THREE.MeshBasicNodeMaterial();
  tileMat.name = 'minimapBakeTile';
  const h = orthographicDepthToViewZ(depth.r, float(NEAR), float(FAR)).add(EYE_Y);
  tileMat.fragmentNode = vec4(renderOutput(color).rgb, h);

  const acc0 = texture(acc.texture, tuv);
  const stp = uniform(new THREE.Vector2()), rise = uniform(0), on = uniform(0);
  const here = acc0.sample(tuv);
  // per-pixel jittered start: no stair steps from the march stride, just a fine dither at the penumbra
  const jit = interleavedGradientNoise(screenCoordinate.xy);
  let occ: THREE.Node<'float'> = float(0);
  for (let i = 1; i <= SHADOW.steps; i++) {
    const t = jit.add(i - 1);
    const at = quv().add(stp.mul(t));
    // off the image: nothing known there, no shadow (else the border pixels smear in)
    const inside = float(1).sub(step(0.5, max(abs(at.x.sub(0.5)), abs(at.y.sub(0.5)))));
    const hs = acc0.sample(flip ? vec2(at.x, at.y.oneMinus()) : at).a;
    // a sample toward the light standing above the ray from here to the light shades this pixel
    occ = max(occ, smoothstep(0.15, 0.9, hs.sub(here.a).sub(rise.mul(t))).mul(inside));
  }
  const shadeMat = new THREE.MeshBasicNodeMaterial();
  shadeMat.name = 'minimapBakeShade';
  shadeMat.fragmentNode = vec4(here.rgb.mul(float(1).sub(occ.mul(on).mul(1 - SHADOW.dark))), 1);
  return { tile: new Quad(tileMat), color, depth, shade: new Quad(shadeMat), acc: acc0, step: stp, rise, on };
}

/**
 * A software WebGL rasteriser (SwiftShader / llvmpipe: CI runners, GPU-less VMs): there each tile is a full software
 * frame of the whole map (seconds of main thread per bake), so the caller keeps the schematic instead.
 */
export function softwareRenderer(gpu: THREE.WebGPURenderer): boolean {
  const gl = (gpu.backend as { gl?: WebGL2RenderingContext }).gl;
  if (!gl) return false;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const name = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
  return /swiftshader|llvmpipe|softpipe|software/i.test(name);
}

/**
 * Bake `b` at about `pxPerM` (capped so the longer side is ≤ maxPx). The rect grows to whole tiles, centred.
 * Throws if the renderer has no scene pass (nothing to match pipelines against).
 */
export async function bakeTopDown(r: Renderer, b: Bounds, pxPerM: number, maxPx: number): Promise<Baked> {
  const t0 = performance.now();
  const gpu = r.gpu;
  const pass = r.world.sky.scenePass;
  if (!pass) throw new Error('[minimap/bake] no scene pass to match');
  const w0 = b.maxX - b.minX, h0 = b.maxZ - b.minZ;
  const k = Math.min(pxPerM, maxPx / Math.max(w0, h0));
  const nx = Math.max(1, Math.ceil((w0 * k) / TILE)), nz = Math.max(1, Math.ceil((h0 * k) / TILE));
  const W = nx * TILE, H = nz * TILE;
  const cx = (b.minX + b.maxX) / 2, cz = (b.minZ + b.maxZ) / 2;
  const rect = { minX: cx - W / k / 2, maxX: cx + W / k / 2, minZ: cz - H / k / 2, maxZ: cz + H / k / 2 };

  const src = pass.renderTarget;
  const rt = new THREE.RenderTarget(TILE, TILE, {
    type: src.texture.type, format: src.texture.format as THREE.PixelFormat, samples: src.samples, count: src.textures.length,
    depthBuffer: src.depthBuffer, stencilBuffer: src.stencilBuffer,
  });
  src.textures.forEach((t, i) => { rt.textures[i].name = t.name; }); // MRT outputs bind to attachments by name
  rt.depthTexture = new THREE.DepthTexture(TILE, TILE, src.depthTexture?.type ?? THREE.UnsignedIntType);
  const acc = new THREE.RenderTarget(W, H, { type: THREE.HalfFloatType, depthBuffer: false });
  const out = new THREE.RenderTarget(W, H, { type: THREE.UnsignedByteType, depthBuffer: false });
  let q = quads.get(gpu);
  if (!q) { q = buildQuads(gpu, rt, acc); quads.set(gpu, q); }
  q.color.value = rt.texture; q.depth.value = rt.depthTexture; q.acc.value = acc.texture;

  let cpu = 0, task = 0, ts = t0;
  const lap = () => { const n = performance.now(), d = n - ts; cpu += d; task = Math.max(task, d); };
  try {
    const per = gpu.coordinateSystem === THREE.WebGLCoordinateSystem ? TILES_PER_TASK.webgl : TILES_PER_TASK.webgpu;
    for (let i = 0; i < nx * nz; i += per) {
      if (i > 0) { lap(); await new Promise((res) => setTimeout(res, 0)); ts = performance.now(); }
      drawTiles(r, pass, rt, acc, q.tile, rect, TILE / k, nx, nz, i, Math.min(nx * nz, i + per));
    }
    // Shadows toward the key light, in uv per march step; `rise`: how much higher the ray is per step (m).
    const key = lightU.keyDir.value as THREE.Vector3;
    const hl = Math.hypot(key.x, key.z), dm = SHADOW.reach / SHADOW.steps;
    q.on.value = key.y > 0.05 && hl > 1e-3 ? 1 : 0;
    q.step.value.set(hl ? (key.x / hl) * dm * k / W : 0, hl ? (key.z / hl) * dm * k / H : 0);
    q.rise.value = hl ? (key.y / hl) * dm : 0;
    const keepRt = gpu.getRenderTarget();
    gpu.setRenderTarget(out);
    q.shade.render(gpu);
    gpu.setRenderTarget(keepRt);
    const read = gpu.readRenderTargetPixelsAsync(out, 0, 0, W, H) as Promise<Uint8Array>;
    lap();
    const px = await read;
    ts = performance.now();
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const g = canvas.getContext('2d')!;
    const img = g.createImageData(W, H);
    const flip = gpu.coordinateSystem === THREE.WebGLCoordinateSystem;
    if (flip) for (let y = 0; y < H; y++) img.data.set(px.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
    else img.data.set(px.subarray(0, W * H * 4));
    g.putImageData(img, 0, 0);
    lap();
    const ms = performance.now() - t0;
    console.info(`[minimap/bake] ${W}×${H} (${nx * nz} tiles, ${k.toFixed(2)} px/m): main thread ${cpu.toFixed(0)} ms (longest task ${task.toFixed(0)} ms), ${ms.toFixed(0)} ms wall`);
    return { canvas, ...rect, ms, cpuMs: cpu, taskMs: task };
  } finally {
    rt.dispose(); acc.dispose(); out.dispose();
  }
}

/** Tiles [from, to) in one go: borrow the camera / LODs / visibility / shadows, draw, restore before any frame runs. */
function drawTiles(
  r: Renderer, pass: THREE.PassNode, rt: THREE.RenderTarget, acc: THREE.RenderTarget, tileQuad: Quad,
  rect: Bounds, tm: number, nx: number, nz: number, from: number, to: number,
) {
  const gpu = r.gpu, scene = r.scene, cam = r.camera, g = gpu as unknown as Ctx;
  const haze = r.world.sky.haze.density;
  const shadows = (r.world.sky.lighting.csm?.lights ?? []).map((l) => l.shadow!).filter(Boolean);
  const keep = {
    pos: cam.position.clone(), quat: cam.quaternion.clone(), up: cam.up.clone(),
    rt: gpu.getRenderTarget(), mrt: gpu.getMRT(), ctx: g.contextNode, bias: lods.bias, autoClear: gpu.autoClear, haze: haze.value,
    shadows: shadows.map((s) => ({ intensity: s.intensity, auto: s.autoUpdate, needs: s.needsUpdate })),
  };
  const hidden: THREE.Object3D[] = [];
  const cx = (rect.minX + rect.maxX) / 2, cz = (rect.minZ + rect.maxZ) / 2;
  const webgl = gpu.coordinateSystem === THREE.WebGLCoordinateSystem;
  try {
    for (const top of scene.children) {
      if (KEEP.has(top.name) || !top.visible) continue;
      top.traverseVisible((o) => {
        const d = o as THREE.Mesh & { isSprite?: boolean; isPoints?: boolean; isLine?: boolean };
        if (d.isMesh || d.isSprite || d.isPoints || d.isLine) { o.visible = false; hidden.push(o); }
      });
    }
    haze.value = 0;
    for (const s of shadows) { s.intensity = 0; s.autoUpdate = false; s.needsUpdate = false; }
    // One camera pose for every tile (each tile is a sub-rect of one projection, so view-dependent shading stays seamless).
    cam.position.set(cx, EYE_Y, cz);
    cam.up.set(0, 0, -1); // image right = +x, image down = +z (the 2D minimap's frame)
    cam.lookAt(cx, 0, cz);
    cam.updateMatrixWorld();
    // every LOD at full detail for the whole map (the game camera's LODs drop far islands to impostors or nothing)
    lods.bias = 1e4;
    for (let i = 0; i < 4; i++) lods.update(cam.position); // staggered targets refresh within 4 updates
    gpu.autoClear = true;
    for (let t = from; t < to; t++) {
      const ix = t % nx, iz = Math.floor(t / nx);
      // view space: +x = world +x, +y = world -z
      const l = rect.minX + ix * tm - cx, top = cz - (rect.minZ + iz * tm);
      cam.projectionMatrix.makeOrthographic(l, l + tm, top, top - tm, NEAR, FAR, cam.coordinateSystem);
      cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
      gpu.setRenderTarget(rt);
      gpu.setMRT(pass.getMRT());
      if ((pass as unknown as PassCtx).contextNode) g.contextNode = (pass as unknown as PassCtx)._getContextNode(gpu);
      g._callDepth++;
      try { gpu.render(scene, cam); } finally { g._callDepth--; }
      gpu.setMRT(keep.mrt);
      g.contextNode = keep.ctx;
      // into the full-size colour + height target at this tile's place (WebGL viewports count from the bottom)
      acc.viewport.set(ix * TILE, (webgl ? nz - 1 - iz : iz) * TILE, TILE, TILE);
      gpu.setRenderTarget(acc);
      gpu.autoClear = false;
      tileQuad.render(gpu);
      gpu.autoClear = true;
    }
  } finally {
    acc.viewport.set(0, 0, acc.width, acc.height);
    for (const o of hidden) o.visible = true;
    haze.value = keep.haze;
    shadows.forEach((s, i) => { s.intensity = keep.shadows[i].intensity; s.autoUpdate = keep.shadows[i].auto; s.needsUpdate = keep.shadows[i].needs; });
    cam.position.copy(keep.pos); cam.quaternion.copy(keep.quat); cam.up.copy(keep.up);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    lods.bias = keep.bias;
    for (let i = 0; i < 4; i++) lods.update(cam.position);
    gpu.setMRT(keep.mrt);
    g.contextNode = keep.ctx;
    gpu.setRenderTarget(keep.rt);
    gpu.autoClear = keep.autoClear;
    // (the static render bundle needs nothing: it holds only map-wide, never-toggled meshes and culls nothing: islands.ts)
  }
}
