import * as THREE from 'three/webgpu';
import { cameraPosition, cos, dot, float, floor, fract, hash, length, max, min, mix, normalize, positionWorld, pow, renderGroup, sin, smoothstep, step, time, uniform, vec3, vec4 } from 'three/tsl';
import type { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { MAP } from '../../sim/constants';
import type { IslandLayout } from '../../sim/map';
import { activeKeymap, bindingLabel, isAction } from '../keymap';
import { settings } from '../settings/store';
import { Lighting, type ShadowPreset, SUN_DIR as LIGHT_SUN_DIR } from './lighting';
import { SHADOW_ONLY_FIRST_LAYER, SHADOW_ONLY_LAYER, SMALL_CASTER_LAYER, TINY_CASTER_LAYER } from './lod';
import { cascadeToRefresh, type CascadeCacheState, nearCascadeDue, newCacheState, SHADOW_CACHE } from './shadowCache';
import { buildPipeline, grade, type PostOptions, sunScreen, upscaleInput } from './post';
import { lightU } from './lightUniforms';
import { beginBatchCullFrame } from './batchCull';
import { setRevealPixelRatio } from '../characters/revealOutline';

export type Quality = 'low' | 'high' | 'ultra';
const QUALITIES: Quality[] = ['low', 'high', 'ultra'];

/** Persisted in Settings → Video. */
export function loadQuality(): Quality {
  return settings.get().video.quality;
}
function saveQuality(q: Quality) {
  settings.update((s) => { s.video.quality = q; });
}

export { SUN_DIR } from './lighting';

type Preset = {
  pixelRatio: number;
  /** cascaded shadow maps: count, size², shadow distance (m) */
  shadow: ShadowPreset;
  post: PostOptions;
};
/** Competitive mode's post chain overrides (see setCompetitive). */
const COMPETITIVE_POST: Partial<PostOptions> = { samples: 2, bloom: false, ao: false, flare: false, upscale: undefined, motionBlur: false };

/**
 * Ultra's upscaler (A/B, debug): `?upscale=0` off (native MSAA), `?upscale=taau` / `?upscale=fsr` picks the mode,
 * `?upscaleScale=0.7` sets the input scale.
 */
const Q = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
const UP_MODE = Q?.get('upscale') ?? 'cas';
const UP_SCALE = Math.min(1, Math.max(0.4, Number(Q?.get('upscaleScale')) || (UP_MODE === 'taau' ? 0.6 : 0.7)));
const UPSCALE_ULTRA: PostOptions['upscale'] = UP_MODE === '0' ? undefined
  : { mode: UP_MODE === 'taau' || UP_MODE === 'fsr' ? UP_MODE : 'cas', scale: UP_SCALE, sharpen: UP_MODE === 'cas' ? 0.5 : 0.25 };

// low: 2 small cascades over a short range; high: 3 cascades (crisp near, shorter reach than ultra);
// ultra: 4 cascades with a long reach. GTAO + bloom on high/ultra (AO at half resolution).
const PRESETS: Record<Quality, Preset> = {
  low: { pixelRatio: 1, shadow: { cascades: 2, mapSize: 1024, far: 90 }, post: { samples: 4, bloom: false, ao: false } },
  high: { pixelRatio: 1.25, shadow: { cascades: 3, mapSize: 2048, far: 180 }, post: { samples: 4, bloom: true, ao: { resolution: 0.5, samples: 8 }, flare: true, motionBlur: true } },
  // ultra: native Retina output, scene rendered at 0.7× (MSAA ×4) and upscaled bilinear + contrast-adaptive sharpen in the grade pass
  ultra: { pixelRatio: 2, shadow: { cascades: 4, mapSize: 2048, far: 300 }, post: { samples: 4, bloom: true, ao: { resolution: 0.5, samples: 12 }, flare: true, upscale: UPSCALE_ULTRA, motionBlur: true } },
};

/** Far-cascade caster mask: layer 0 only (+ unused bit 31, see cascadeLayers). */
const FAR_CASCADE_MASK = 1 | (1 << 31);

/**
 * Night sky on top of the (by then black) Preetham dome, scaled by lightU.night: a deep blue gradient that is
 * lighter at the horizon, hashed twinkling stars, and the moon (disc + glow) toward the moon light. One extra
 * hash per sky pixel; nothing when night = 0 beyond the multiply.
 */
function addNightSky(sky: SkyMesh) {
  const mat = sky.material as THREE.NodeMaterial;
  const base = mat.colorNode as THREE.Node<'vec4'>;
  const dir = normalize(positionWorld.sub(cameraPosition));
  const up = max(dir.y, 0);
  const grad = mix(vec3(0.03, 0.045, 0.085), vec3(0.006, 0.011, 0.028), pow(up, 0.45));
  const d = dir.mul(240), cell = floor(d), f = fract(d).sub(0.5);
  const h = hash(cell.x.add(cell.y.mul(57.13)).add(cell.z.mul(113.71)));
  const twinkle = sin(time.mul(h.mul(4).add(1.5)).add(h.mul(90))).mul(0.3).add(0.7);
  const stars = step(0.993, h).mul(smoothstep(0.3, 0.05, length(f))).mul(h.sub(0.993).mul(260).add(0.6)).mul(twinkle)
    .mul(smoothstep(0.04, 0.3, dir.y));
  const md = dot(dir, lightU.moonDir);
  const moon = smoothstep(0.99992, 0.99996, md).mul(5).add(pow(max(md, 0), 900).mul(0.25)).add(pow(max(md, 0), 24).mul(0.025));
  const night = grad.add(vec3(0.85, 0.9, 1).mul(stars.mul(1.4).add(moon))).mul(lightU.night);
  // blue hour: lilac at the horizon → deep blue overhead, while the sunset glow (Preetham) fades
  const blue = mix(vec3(0.2, 0.15, 0.24), vec3(0.035, 0.07, 0.19), pow(up, 0.5)).mul(lightU.twilight);
  mat.colorNode = vec4(base.rgb.add(night).add(blue), 1);
}

/**
 * Sky dome, image-based lighting, warm cascaded-shadow sun, aerial-perspective haze, Neutral tone mapping, colour
 * grade, and (high/ultra) GTAO + bloom. Owns the frame's final draw so the post chain follows the quality preset.
 */
export class SkyLighting {
  /** the lighting rig (sun, hemisphere bounce, sky, env map, haze, weather): world/lighting.ts */
  readonly lighting: Lighting;
  readonly sun: THREE.DirectionalLight;
  /** live-tweakable grade uniforms (debug) */
  readonly grade = grade;
  /** haze uniforms (debug) */
  readonly haze: { color: Lighting['u']['hazeColor']; sunColor: Lighting['u']['hazeSunColor']; density: Lighting['u']['hazeDensity']; heightFalloff: Lighting['u']['hazeHeightFalloff'] };
  /** bunker interiors (x, groundY, z, yaw) - up to 8; parked far away until setMap */
  private interiors = Array.from({ length: 8 }, () => uniform(new THREE.Vector4(1e6, 0, 1e6, 0)).setGroup(renderGroup));
  private interiorAO = this.buildInteriorAO();
  quality: Quality;
  /** Settings / Video resolution scale: multiplies the preset's pixel ratio (result clamped to 0.5-2). */
  private resScale = settings.get().video.resolutionScale;
  private pipeline: THREE.RenderPipeline | null = null;
  /** Main lit-scene pass of the post chain (render target + MRT + context every world material compiles for). */
  scenePass: THREE.PassNode | null = null;
  /** The sudden-death outline's mask pass (characters/revealOutline.ts). */
  revealMask: THREE.PassNode | null = null;
  private sunTmp = new THREE.Vector3();
  private dome: SkyMesh;

  constructor(private gpu: THREE.WebGPURenderer, private scene: THREE.Scene, readonly camera: THREE.PerspectiveCamera) {
    this.quality = loadQuality();
    camera.layers.enable(SMALL_CASTER_LAYER); // small props: drawn by the camera, cast into the near cascades only
    camera.layers.enable(TINY_CASTER_LAYER); // tiny moving props: first cascade only
    lightU.sunDir.value.copy(LIGHT_SUN_DIR);
    lightU.keyDir.value.copy(LIGHT_SUN_DIR);
    this.lighting = new Lighting(gpu, scene);
    this.sun = this.lighting.sun;
    const u = this.lighting.u;
    this.haze = { color: u.hazeColor, sunColor: u.hazeSunColor, density: u.hazeDensity, heightFalloff: u.hazeHeightFalloff };
    this.dome = this.lighting.sky;
    addNightSky(this.dome);
    this.apply();
  }

  /** Rebuild the IBL map (debug: after tweaking `lighting.u.envGround`). */
  buildEnvironment() { this.lighting.buildEnvironment(); }

  /** Blend clear (0) to storm (1); see world/lighting.ts. */
  setWeather(t: number) { this.lighting.setWeather(t); }

  /**
   * Ambient occlusion for the roofed bunkers: the environment map has no idea a point is under a concrete slab, so
   * without this the interior glows with full sky light. Fades in across the wall thickness to 30 % ambient.
   */
  private buildInteriorAO(): THREE.Node<'float'> {
    const half = MAP.bunker.interior / 2, roof = MAP.bunker.height + 0.05;
    let inside: THREE.Node<'float'> = float(0);
    for (const u of this.interiors) {
      const d = positionWorld.sub(u.xyz);
      const c = cos(u.w), s = sin(u.w);
      const lx = d.x.mul(c).sub(d.z.mul(s)).abs(), lz = d.x.mul(s).add(d.z.mul(c)).abs();
      const edge = min(float(half).sub(lx), float(half).sub(lz));
      const k = smoothstep(-0.2, 0.35, edge).mul(step(d.y, roof)).mul(step(-0.5, d.y));
      inside = max(inside, k);
    }
    return mix(float(1), float(0.3), inside);
  }

  /** All bunkers; more than the 8 slots (big maps): the 8 nearest the camera take them (followInteriors). */
  private allInteriors: IslandLayout[] = [];
  private interiorAt = { x: 1e9, z: 1e9 };
  setInteriors(map: IslandLayout[]) {
    this.allInteriors = map;
    this.interiorAt = { x: 1e9, z: 1e9 };
    this.fillInteriors(map.slice(0, this.interiors.length));
  }
  private fillInteriors(list: IslandLayout[]) {
    this.interiors.forEach((u, i) => {
      const isl = list[i];
      if (isl) u.value.set(isl.bunker.center.x, isl.groundY, isl.bunker.center.z, isl.bunker.facingYaw);
      else u.value.set(1e6, 0, 1e6, 0);
    });
  }
  /** Big maps: give the interior-AO slots to the bunkers nearest (x, z); re-sorted after the camera moves 10 m. */
  followInteriors(x: number, z: number) {
    if (this.allInteriors.length <= this.interiors.length) return;
    if (Math.hypot(x - this.interiorAt.x, z - this.interiorAt.z) < 10) return;
    this.interiorAt = { x, z };
    const d = (i: IslandLayout) => (i.bunker.center.x - x) ** 2 + (i.bunker.center.z - z) ** 2;
    this.fillInteriors([...this.allInteriors].sort((a, b) => d(a) - d(b)).slice(0, this.interiors.length));
  }

  setQuality(q: Quality) {
    if (q === this.quality) return;
    this.quality = q;
    saveQuality(q);
    this.apply();
    console.info(`[world/sky] quality → ${q}`);
  }

  setResolutionScale(s: number) {
    if (s === this.resScale) return;
    this.resScale = s;
    this.applyPixelRatio();
  }

  /** Dynamic resolution (dynRes.ts): a further multiplier, changed by the frame loop to hold the frame rate. */
  setDynamicScale(s: number) {
    if (s === this.dynScale) return;
    this.dynScale = s;
    this.applyPixelRatio();
  }
  private dynScale = 1;

  /**
   * Competitive mode (Settings → Video): readable but fast on top of any preset: 1× render scale, no GTAO, bloom
   * or lens flare, MSAA ×2. Changing it rebuilds the post chain (settings change, never mid-frame-loop governance).
   */
  private competitive = settings.get().video.competitive;
  setCompetitive(on: boolean) {
    if (on === this.competitive) return;
    this.competitive = on;
    this.apply();
  }

  /** The built post chain's upscaler (null: scene renders at output resolution). */
  private upscale: PostOptions['upscale'] | null = null;

  private applyPixelRatio() {
    const base = Math.min(window.devicePixelRatio, this.competitive ? 1 : PRESETS[this.quality].pixelRatio);
    const t = this.upscale;
    // upscaling: dynamic resolution scales the scene's input resolution only; the output (and TAAU's history) keep
    // their size, so a governor step never reallocates output targets or restarts accumulation
    this.gpu.setPixelRatio(Math.min(2, Math.max(0.5, base * this.resScale * (t ? 1 : this.dynScale))));
    setRevealPixelRatio(this.gpu.getPixelRatio()); // outline width: constant in CSS px
    if (t && this.scenePass) {
      const s = t.scale * this.dynScale;
      upscaleInput.value = s;
      this.scenePass.setResolutionScale(s);
      this.revealMask?.setResolutionScale(s);
      this.bloomPass?.setResolutionScale(0.5 * s);
      this.applyAoBudget();
    }
  }

  /** Effective pixel ratio the scene renders at (debug/perf). */
  get pixelRatio() { return this.gpu.getPixelRatio(); }

  /** Set while the game recompiles the scene after a preset change (main.ts): the quality key waits for it. */
  busy = false;

  toggleQuality(): Quality {
    if (this.busy) return this.quality;
    this.setQuality(QUALITIES[(QUALITIES.indexOf(this.quality) + 1) % QUALITIES.length]);
    return this.quality;
  }

  private apply() {
    const p = PRESETS[this.quality];
    this.applyPixelRatio();

    this.shadowCache = null; // new or resized cascades: render them all fresh
    if (this.lighting.applyShadows({ ...p.shadow, mapSize: Math.round(p.shadow.mapSize * this.govShadow) })) {
      // the shadow node is baked into every lit material's shader: rebuild them
      this.scene.traverse((o) => {
        const m = (o as THREE.Mesh).material;
        if (m) for (const x of Array.isArray(m) ? m : [m]) x.needsUpdate = true;
      });
    }

    this.pipeline?.dispose();
    const post = this.competitive ? { ...PRESETS[this.quality].post, ...COMPETITIVE_POST } : PRESETS[this.quality].post;
    const opts = { ...post, ...this.postOverride };
    const built = buildPipeline(this.gpu, this.scene, this.camera, opts, this.interiorAO);
    this.upscale = opts.upscale ?? null;
    this.pipeline = built.pipe;
    this.scenePass = built.scenePass;
    this.revealMask = built.revealMask;
    this.aoPass = built.aoPass;
    this.bloomPass = built.bloomPass;
    this.applyPixelRatio(); // TAAU input scale onto the new scene pass
    this.applyAoBudget();
  }
  private bloomPass: { setResolutionScale(s: number): unknown } | null = null;
  private aoPass: { resolutionScale: number } | null = null;
  /** Debug/profiling only (GPU cost bisect): post options over the preset's; rebuilds the chain (a full recompile). */
  private postOverride: Partial<PostOptions> = {};
  debugPost(o: Partial<PostOptions>) { this.postOverride = o; this.apply(); }
  /** GTAO budget: the governor's cheap / minimal levels render AO at 60 % / 30 % of the preset's resolution (live). */
  private applyAoBudget() {
    const ao = this.competitive ? false : PRESETS[this.quality].post.ao;
    // GTAO sizes itself off the drawing buffer: when upscaling keep it relative to the scene's input resolution
    const t = this.upscale;
    if (this.aoPass && ao) this.aoPass.resolutionScale = ao.resolution * [1, 0.6, 0.3][this.govAo] * (t ? t.scale * this.dynScale : 1);
  }

  private govAo: 0 | 1 | 2 = 0;
  private govShadow = 1;

  /**
   * Frame-time governor knobs (governor.ts): GTAO full / cheap (resolution, live) and a shadow-map size multiplier
   * (applied live to every cascade). Neither recompiles a shader.
   */
  setGovernor(k: { ao: 0 | 1 | 2; shadowScale: number }) {
    // never rebuild the post chain here (a mid-match shader compile is a 100+ ms hitch): AO only gets cheaper
    if (k.ao !== this.govAo) { this.govAo = k.ao; this.applyAoBudget(); }
    if (k.shadowScale !== this.govShadow) {
      this.govShadow = k.shadowScale;
      const size = Math.round(PRESETS[this.quality].shadow.mapSize * k.shadowScale);
      this.sun.shadow.mapSize.set(size, size);
      for (const l of this.lighting.csm?.lights ?? []) l.shadow!.mapSize.set(size, size);
      this.shadowCache = null; // cached far maps are the old size: redraw them
    }
  }

  get isCompetitive(): boolean { return this.competitive; }

  /** Sun position for the sky dome, the warm haze toward it and the lens flare (day/night cycle). Uniforms only. */
  setSunDir(dir: THREE.Vector3) {
    this.dome.sunPosition.value.copy(dir);
    lightU.sunDir.value.copy(dir);
  }

  /**
   * Move the key light (sun or moon: the shadow caster). Called in small steps every few seconds, never per frame:
   * the near cascades redraw every frame anyway; the cached far ones are marked stale and redraw one per frame
   * (shadowCache.ts), so a step costs no more than camera movement does.
   */
  setLightDir(dir: THREE.Vector3) {
    this.sun.position.copy(dir).multiplyScalar(200);
    lightU.keyDir.value.copy(dir);
    if (this.shadowCache) this.shadowCache.dirty.fill(true);
  }

  /** Whether the current preset has screen-space AO at all (the governor skips the AO rung when not). */
  get presetHasAo(): boolean { return !!PRESETS[this.quality].post.ao; }

  /** Draw the frame (cascades follow the camera on their own). */
  render() {
    if (PRESETS[this.quality].post.flare) {
      const sd = lightU.sunDir.value as THREE.Vector3;
      const v = this.sunTmp.copy(sd).multiplyScalar(1000).add(this.camera.position).project(this.camera);
      sunScreen.uv.value.set(v.x * 0.5 + 0.5, v.y * 0.5 + 0.5);
      // flare fades out as the sun sets (gone ~2° below the horizon)
      sunScreen.front.value = v.z < 1 ? THREE.MathUtils.smoothstep(sd.y, -0.035, 0.06) : 0;
      sunScreen.aspect.value = this.camera.aspect;
    }
    this.cascadeLayers();
    const lights = this.lighting.csm?.lights ?? [];
    const cams = this.cascadeCams;
    cams.length = 0;
    for (const l of lights) if (l.shadow) cams.push(l.shadow.camera);
    beginBatchCullFrame(this.camera, cams); // BatchedMeshes cull once per frame for all passes (batchCull.ts)
    this.pipeline!.render();
  }
  private cascadeCams: THREE.Camera[] = [];

  /**
   * Shadow-caster culling per cascade: the near cascades see every caster (camera's layers); the far ones skip the
   * SMALL_CASTER_LAYER (an extra unused layer bit keeps ShadowNode from copying the camera's mask over it).
   */
  private cascadeLayers() {
    const lights = this.lighting.csm?.lights;
    if (!lights?.length) return;
    const near = lights.length >= 3 ? 2 : 1;
    // cascade 0: everything; other near cascades: not the tiny casters; far cascades: neither tiny nor small
    const noTiny = this.camera.layers.mask & ~(1 << TINY_CASTER_LAYER);
    // + shadow-only stand-ins of map-wide static meshes (geo.ts): every cascade, small-part ones the first only
    // + shadow-only casters for the first cascade (gameProps.ts)
    const so1 = 1 << SHADOW_ONLY_FIRST_LAYER;
    // + shadow twins of the bundled static meshes (islands.ts): every cascade
    const so = 1 << SHADOW_ONLY_LAYER;
    for (let i = 0; i < lights.length; i++) lights[i].shadow!.camera.layers.mask = (i === 0 ? this.camera.layers.mask | so1 : i < near ? noTiny | (1 << 31) : FAR_CASCADE_MASK) | so;
    this.cacheFarCascades(lights, near);
  }

  /** Far cascades re-render only when the camera moved/turned enough or they got old (shadowCache.ts). */
  shadowCacheEnabled = true;
  private shadowCache: CascadeCacheState | null = null;
  private cacheAnchor = { pos: new THREE.Vector3(), dir: new THREE.Vector3(), tmp: new THREE.Vector3() };
  /** cascade schedule knobs (debug / A/B harnesses: tests/visual/ultraCost.mjs) */
  readonly shadowSchedule = SHADOW_CACHE;
  /** far-cascade renders skipped / done (debug) */
  readonly shadowCacheStats = { skipped: 0, rendered: 0 };
  private nearFrame = 0;
  private cacheFarCascades(lights: { shadow?: THREE.LightShadow | null }[], near: number) {
    if (!this.shadowCacheEnabled) { for (const l of lights) l.shadow!.autoUpdate = true; return; }
    if (!this.shadowCache || this.shadowCache.age.length !== lights.length) {
      // new / resized cascades: their maps hold nothing yet, so draw every one now (never sample an empty map)
      this.shadowCache = newCacheState(lights.length);
      for (const l of lights) { l.shadow!.autoUpdate = true; }
      for (let i = near; i < lights.length; i++) this.shadowCache.age[i] = 0, this.shadowCache.dirty[i] = false;
      this.cacheAnchor.pos.copy(this.camera.position);
      this.camera.getWorldDirection(this.cacheAnchor.dir);
      return;
    }
    const a = this.cacheAnchor, cam = this.camera;
    cam.getWorldDirection(a.tmp);
    const moved = cam.position.distanceTo(a.pos) > SHADOW_CACHE.moveM || a.tmp.angleTo(a.dir) > SHADOW_CACHE.turnRad;
    if (moved) { a.pos.copy(cam.position); a.dir.copy(a.tmp); }
    const pick = cascadeToRefresh(this.shadowCache, near, moved);
    const frame = this.nearFrame++;
    for (let i = 0; i < lights.length; i++) {
      const sh = lights[i].shadow!;
      if (i < near) { sh.autoUpdate = false; sh.needsUpdate = nearCascadeDue(i, frame); continue; }
      sh.autoUpdate = false;
      if (i === pick) { sh.needsUpdate = true; this.shadowCacheStats.rendered++; } else this.shadowCacheStats.skipped++;
    }
  }

  dispose() { this.pipeline?.dispose(); this.lighting.dispose(); }
}

/** 'P' cycles the preset low → high → ultra (ignored while typing in an input). */
export function installQualityToggle(sky: SkyLighting) {
  let toast: HTMLDivElement | null = null;
  let hideAt = 0;
  window.addEventListener('keydown', (e) => {
    if (!isAction('quality', e.code) || e.repeat) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const q = sky.toggleQuality();
    if (!toast) {
      toast = document.createElement('div');
      toast.dataset.testid = 'quality-toast';
      toast.style.cssText = 'position:fixed;left:50%;top:84px;transform:translateX(-50%);padding:6px 14px;border-radius:8px;'
        + 'background:rgba(15,20,26,.72);color:#fff;font:600 13px "Helvetica Neue",Arial,sans-serif;letter-spacing:.06em;z-index:50;pointer-events:none';
      document.body.append(toast);
    }
    toast.textContent = `GRAPHICS: ${q.toUpperCase()}  (${bindingLabel(activeKeymap(), 'quality')})`;
    toast.style.display = 'block';
    hideAt = performance.now() + 1500;
    setTimeout(() => { if (toast && performance.now() >= hideAt) toast.style.display = 'none'; }, 1600);
  });
}
