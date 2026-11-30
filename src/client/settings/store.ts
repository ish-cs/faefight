import type { Quality } from '../world/sky';
import { BLUR_LEVELS, type BlurLevel, SPECTATE_BLUR_LEVELS, type SpectateBlurLevel } from '../world/motionBlur';
import { AIM_MODES, type AimMode, ctrlAimDefault, platformNav } from '../aimInput';
import { type Keymap, sanitizeKeymap, setActiveKeymap } from '../keymap';
import { POWER_MODES, type PowerMode } from '../power';

/**
 * Every user setting, persisted under one versioned localStorage key. On first run the old scattered
 * keys (sensitivity, quality, volume, muted, cameraMode) are migrated in. Listeners apply changes live.
 * No DOM / three.js here, so the menu can load it without the heavy game chunks.
 */

/** Minimap sizes (minimap/minimap.ts MINIMAP_PX). */
export type MinimapSize = 'small' | 'medium' | 'large';
export const MINIMAP_SIZES = ['small', 'medium', 'large'] as const;
export const SETTINGS_KEY = 'faefight.settings.v1';
export const LEGACY_KEYS = {
  sensitivity: 'faefight.sensitivity',
  quality: 'faefight.quality',
  volume: 'faefight.volume',
  muted: 'faefight.muted',
  cameraMode: 'faefight.cameraMode',
} as const;

/** Exhaustive over the world's Quality type: adding a preset there fails typecheck until it's listed here. */
const QUALITY_SET: Record<Quality, true> = { low: true, high: true, ultra: true };
export const QUALITIES = Object.keys(QUALITY_SET) as Quality[];

export const CROSSHAIRS = ['cross', 'dot', 'circle', 'cross-dot'] as const;
export type Crosshair = (typeof CROSSHAIRS)[number];
export const CROSSHAIR_COLORS = ['#ffffff', '#3ddc84', '#ffd166', '#4dd2ff', '#ff5fd2', '#ff4d4d'] as const;
export const FRAME_CAPS = [0, 30, 60, 120] as const;
export type FrameCap = (typeof FRAME_CAPS)[number];
export type CameraMode = 'third' | 'first';
export const VOICE_ENGINES = ['neural', 'browser'] as const;
export type VoiceEngine = (typeof VOICE_ENGINES)[number];

/**
 * Stored-format version. v2: the FPS counter became a visible-by-default feature, so loading anything
 * older turns it on (only a choice made after this change can hide it).
 */
export const SETTINGS_VERSION = 2;

/** Home generator alert: when it reaches this % of its cap (100 = only when full, 0 = never). */
export const GEN_ALERT_PCTS = [100, 90, 75, 50, 0] as const;
export type GenAlertPct = typeof GEN_ALERT_PCTS[number];

export type Settings = {
  v: typeof SETTINGS_VERSION;
  controls: { sensitivity: number; invertY: boolean; keys: Keymap; /** Aim keys (right mouse, Ctrl): hold to aim, or press to toggle. */ aimMode: AimMode;
    /** Either Ctrl key aims too (trackpads). Default on macOS only (aimInput.ctrlAimDefault). */ ctrlAim: boolean };
  video: { quality: Quality; fovThird: number; fovFirst: number; showFps: boolean; perfDetail: boolean; resolutionScale: number; frameCap: FrameCap; dynamicResolution: boolean; competitive: boolean;
    /** Camera motion blur (world/motionBlur.ts) while playing (default off) and while spectating (default auto: by preset). */ motionBlur: BlurLevel; motionBlurSpectate: SpectateBlurLevel;
    /** Power mode (power.ts): auto = save on battery / sustained slow frames; performance = always; quality = never. */ power: PowerMode };
  /** Mixer buses: effects (world SFX), ui (interface + stingers), ambience, music (+ an on/off switch). */
  audio: { master: number; effects: number; ui: number; ambience: number; music: number; musicOn: boolean; muted: boolean;
    /** Sportscaster commentary (cinematic mode): on/off, its volume, captions, and whether it also talks while you spectate. */
    commentaryOn: boolean; commentary: number; captions: boolean; commentarySpectate: boolean;
    /** Browser voice names for play-by-play and colour ('' = pick the best installed automatically). */
    voicePbp: string; voiceColour: string;
    /** 'browser' (default): speechSynthesis. 'neural' (opt-in, Settings → Neural voice): the free Kokoro voice on WebGPU, downloaded once (~160 MB); the browser voice until it's ready or without WebGPU. */
    voiceEngine: VoiceEngine;
    /** Kokoro voice ids per commentator ('' = default pair). */
    neuralPbp: string; neuralColour: string };
  gameplay: { crosshair: Crosshair; crosshairColor: string; damageNumbers: boolean; cameraMode: CameraMode; genAlertPct: GenAlertPct;
    /** Screen shake + hit-stop strength, 0 (off) .. 1 (full). Accessibility. */ screenShake: number;
    /** First-person camera bob while walking / sprinting. */ cameraBob: boolean;
    /** Light beams in each living player's colour over their bunker (world/beacons.ts). */ islandBeacons: boolean;
    /** Flashbangs dim the screen grey instead of pure white (screenFx.ts). Accessibility. */ reducedFlash: boolean;
    /** In-match HUD size multiplier (ui/hud.css --hud-scale). */ hudScale: number;
    /** Corner minimap (minimap/minimap.ts): shown, its size, and whether it turns with your view (else north-up). */
    minimap: boolean; minimapSize: MinimapSize; minimapRotate: boolean };
  /** One-time things: the How to play card shows by itself until it has been seen once. */
  onboarding: { howToSeen: boolean };
};

export const LIMITS = {
  sensitivity: [0.2, 3],
  fovThird: [55, 100],
  fovFirst: [60, 110],
  resolutionScale: [0.5, 2],
  hudScale: [0.75, 1.25],
} as const;

export function defaultSettings(): Settings {
  return {
    v: SETTINGS_VERSION,
    controls: { sensitivity: 1, invertY: false, keys: sanitizeKeymap(null), aimMode: 'hold', ctrlAim: ctrlAimDefault(platformNav()) },
    video: { quality: 'high', fovThird: 70, fovFirst: 75, showFps: true, perfDetail: false, resolutionScale: 1, frameCap: 0, dynamicResolution: true, competitive: false, motionBlur: 'off', motionBlurSpectate: 'auto', power: 'auto' },
    audio: { master: 0.8, effects: 1, ui: 0.8, ambience: 1, music: 0.4, musicOn: true, muted: false, commentaryOn: true, commentary: 0.9, captions: true, commentarySpectate: false, voicePbp: '', voiceColour: '', voiceEngine: 'browser', neuralPbp: '', neuralColour: '' },
    gameplay: { crosshair: 'cross', crosshairColor: '#ffffff', damageNumbers: true, cameraMode: 'third', genAlertPct: 100, screenShake: 1, cameraBob: true, islandBeacons: true, reducedFlash: false, hudScale: 1, minimap: true, minimapSize: 'medium', minimapRotate: true },
    onboarding: { howToSeen: false },
  };
}

type KV = Pick<Storage, 'getItem' | 'setItem'>;
const defaultStore = (): KV | null => {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
};

const num = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
const bool = (v: unknown, dflt: boolean) => (typeof v === 'boolean' ? v : dflt);
const oneOf = <T>(v: unknown, list: readonly T[], dflt: T): T => (list.includes(v as T) ? (v as T) : dflt);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const HEX = /^#[0-9a-f]{6}$/i;

/** Anything (parsed JSON, partial, wrong types) → a complete valid Settings. */
/** A stored voice name: any short string ('' = automatic). */
const voiceName = (v: unknown) => (typeof v === 'string' ? v.slice(0, 120) : '');

export function sanitizeSettings(raw: unknown): Settings {
  const d = defaultSettings();
  const r = obj(raw), c = obj(r.controls), v = obj(r.video), a = obj(r.audio), g = obj(r.gameplay), o = obj(r.onboarding);
  return {
    v: SETTINGS_VERSION,
    controls: {
      sensitivity: num(c.sensitivity, LIMITS.sensitivity[0], LIMITS.sensitivity[1], d.controls.sensitivity),
      invertY: bool(c.invertY, d.controls.invertY),
      keys: sanitizeKeymap(c.keys),
      aimMode: oneOf(c.aimMode, AIM_MODES, d.controls.aimMode),
      ctrlAim: bool(c.ctrlAim, d.controls.ctrlAim),
    },
    video: {
      quality: oneOf(v.quality, QUALITIES, d.video.quality),
      fovThird: Math.round(num(v.fovThird, LIMITS.fovThird[0], LIMITS.fovThird[1], d.video.fovThird)),
      fovFirst: Math.round(num(v.fovFirst, LIMITS.fovFirst[0], LIMITS.fovFirst[1], d.video.fovFirst)),
      showFps: bool(v.showFps, d.video.showFps),
      perfDetail: bool(v.perfDetail, d.video.perfDetail),
      resolutionScale: num(v.resolutionScale, LIMITS.resolutionScale[0], LIMITS.resolutionScale[1], d.video.resolutionScale),
      frameCap: oneOf(v.frameCap, FRAME_CAPS, d.video.frameCap),
      dynamicResolution: bool(v.dynamicResolution, d.video.dynamicResolution),
      competitive: bool(v.competitive, d.video.competitive),
      motionBlur: oneOf(v.motionBlur, BLUR_LEVELS, d.video.motionBlur),
      motionBlurSpectate: oneOf(v.motionBlurSpectate, SPECTATE_BLUR_LEVELS, d.video.motionBlurSpectate),
      power: oneOf(v.power, POWER_MODES, d.video.power),
    },
    audio: {
      master: num(a.master, 0, 1, d.audio.master),
      effects: num(a.effects, 0, 1, d.audio.effects),
      ui: num(a.ui, 0, 1, d.audio.ui),
      ambience: num(a.ambience, 0, 1, d.audio.ambience),
      music: num(a.music, 0, 1, d.audio.music),
      musicOn: bool(a.musicOn, d.audio.musicOn),
      muted: bool(a.muted, d.audio.muted),
      commentaryOn: bool(a.commentaryOn, d.audio.commentaryOn),
      commentary: num(a.commentary, 0, 1, d.audio.commentary),
      captions: bool(a.captions, d.audio.captions),
      commentarySpectate: bool(a.commentarySpectate, d.audio.commentarySpectate),
      voicePbp: voiceName(a.voicePbp),
      voiceColour: voiceName(a.voiceColour),
      voiceEngine: oneOf(a.voiceEngine, VOICE_ENGINES, d.audio.voiceEngine),
      neuralPbp: voiceName(a.neuralPbp),
      neuralColour: voiceName(a.neuralColour),
    },
    gameplay: {
      crosshair: oneOf(g.crosshair, CROSSHAIRS, d.gameplay.crosshair),
      crosshairColor: typeof g.crosshairColor === 'string' && HEX.test(g.crosshairColor) ? g.crosshairColor.toLowerCase() : d.gameplay.crosshairColor,
      damageNumbers: bool(g.damageNumbers, d.gameplay.damageNumbers),
      cameraMode: oneOf(g.cameraMode, ['third', 'first'] as const, d.gameplay.cameraMode),
      genAlertPct: oneOf(g.genAlertPct, GEN_ALERT_PCTS, d.gameplay.genAlertPct),
      screenShake: num(g.screenShake, 0, 1, d.gameplay.screenShake),
      cameraBob: bool(g.cameraBob, d.gameplay.cameraBob),
      islandBeacons: bool(g.islandBeacons, d.gameplay.islandBeacons),
      reducedFlash: bool(g.reducedFlash, d.gameplay.reducedFlash),
      hudScale: num(g.hudScale, LIMITS.hudScale[0], LIMITS.hudScale[1], d.gameplay.hudScale),
      minimap: bool(g.minimap, d.gameplay.minimap),
      minimapSize: oneOf(g.minimapSize, MINIMAP_SIZES, d.gameplay.minimapSize),
      minimapRotate: bool(g.minimapRotate, d.gameplay.minimapRotate),
    },
    onboarding: { howToSeen: bool(o.howToSeen, d.onboarding.howToSeen) },
  };
}

/** Settings from the pre-v1 scattered keys (only the ones present override defaults). */
export function migrateLegacy(store: KV): Settings {
  const get = (k: string) => { try { return store.getItem(k); } catch { return null; } };
  const s = defaultSettings();
  const sens = get(LEGACY_KEYS.sensitivity), q = get(LEGACY_KEYS.quality), vol = get(LEGACY_KEYS.volume);
  const muted = get(LEGACY_KEYS.muted), cam = get(LEGACY_KEYS.cameraMode);
  if (sens !== null && Number(sens) > 0) s.controls.sensitivity = Number(sens);
  if (q !== null) s.video.quality = q as Quality;
  if (vol !== null) s.audio.master = Number(vol);
  if (muted !== null) s.audio.muted = muted === '1';
  if (cam !== null) s.gameplay.cameraMode = cam as CameraMode;
  return sanitizeSettings(s);
}

export function loadSettings(store: KV | null = defaultStore()): Settings {
  if (!store) return defaultSettings();
  let raw: string | null = null;
  try { raw = store.getItem(SETTINGS_KEY); } catch { return defaultSettings(); }
  if (raw === null) {
    const migrated = migrateLegacy(store);
    saveSettings(migrated, store);
    return migrated;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const s = sanitizeSettings(parsed);
    if (obj(parsed).v !== SETTINGS_VERSION) {
      s.video.showFps = true; // v1 → v2
      console.info(`[settings] migrated stored settings v${String(obj(parsed).v)} → v${SETTINGS_VERSION} (FPS counter on)`);
      saveSettings(s, store);
    }
    return s;
  } catch (err) {
    console.warn('[settings] stored settings are corrupt; using defaults', err);
    return defaultSettings();
  }
}

export function saveSettings(s: Settings, store: KV | null = defaultStore()) {
  try { store?.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (err) { console.warn('[settings] could not persist settings', err); }
}

/** Live settings: get(), update(mutator) → sanitize, persist, notify. */
export class SettingsStore {
  private s: Settings;
  private listeners = new Set<(s: Settings, prev: Settings) => void>();

  constructor(private store: KV | null = defaultStore()) {
    this.s = loadSettings(store);
    setActiveKeymap(this.s.controls.keys);
  }

  get(): Settings { return this.s; }

  update(mutate: (draft: Settings) => void) {
    const prev = this.s;
    const draft = structuredClone(prev);
    mutate(draft);
    const next = sanitizeSettings(draft);
    if (JSON.stringify(next) === JSON.stringify(prev)) return;
    this.s = next;
    setActiveKeymap(next.controls.keys);
    saveSettings(next, this.store);
    for (const fn of [...this.listeners]) {
      try { fn(next, prev); } catch (err) { console.error('[settings] listener failed', err); }
    }
  }

  /** Reset one section (or everything) to defaults. */
  reset(section?: Exclude<keyof Settings, 'v'>) {
    const d = defaultSettings();
    this.update((s) => { if (section) (s as Record<string, unknown>)[section] = d[section]; else Object.assign(s, d); });
  }

  subscribe(fn: (s: Settings, prev: Settings) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

/** The app-wide store. */
export const settings = new SettingsStore();
