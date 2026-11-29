/** ?rw=1 page ↔ render worker messages (rw/proxy.ts ↔ rw/renderWorker.ts). Times ending in E are epoch ms. */
import type { Vec3 } from '../../sim/types';

export type RwFrame = {
  id: number;
  cam: { p: number[]; q: number[]; fov: number; aspect: number; near: number; far: number };
  playT: number | null;
  local: { pos: Vec3; vel: Vec3 } | null;
  yaw: number;
  blur: Record<string, unknown>;
  saver: boolean;
  grassK: number;
  lodBias: number;
  hiddenId: number;
  debug: [number[], number[]] | null;
  /** epoch ms of the oldest look input this frame consumed (input → photon), else null */
  lookT: number | null;
  mainE: number;
};

export type RwIn =
  | { t: 'call'; path: string; m: string; a: unknown[] }
  | { t: 'frame'; f: RwFrame }
  | { t: 'size'; w: number; h: number; dpr: number }
  | { t: 'warmup' } | { t: 'recompile' } | { t: 'probe' };

export type RwOut =
  | { t: 'ready'; backend: string }
  | { t: 'progress'; f: number; label: string }
  | { t: 'warmed' } | { t: 'recompiled' }
  | { t: 'ack'; id: number; lookT: number | null; mainE: number; submitE: number; doneE: number; cpuMs: number; info: { backend: string; drawCalls: number; triangles: number } }
  | { t: 'probe'; stats: unknown; gpu: unknown }
  | { t: 'error'; msg: string; fatal?: boolean };
