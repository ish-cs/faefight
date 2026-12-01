import { Match } from '../sim/match';
import { Physics, type PhysicsSave } from '../sim/physics';
import { MatchStats } from '../sim/stats';
import { Cosmetics } from '../sim/cosmetics';
import { Docks } from '../sim/docks';
import { HitboxHistory } from '../sim/lagComp';
import { Bot } from '../sim/bots/bot';
import { DEFAULT_BOT_PARAMS } from '../sim/bots/params';
import { Aim } from '../sim/bots/aim';
import { Nav, WalkGrid } from '../sim/bots/nav';
import { Beliefs } from '../sim/bots/belief';
import { Memory } from '../sim/bots/mind';
import { Gaze } from '../sim/bots/gaze';
import { BunkerGrid } from '../sim/bots/escape';
import { BrainProbe } from '../sim/bots/introspect';
import { DoorwayTracker } from '../sim/seal';
import { Fire } from '../sim/fire';
import { PropSim, type PropSimSave } from '../sim/props';
import { Hazards } from '../sim/hazards';
import { Traps } from '../sim/traps';
import { Turrets } from '../sim/turrets';
import { WheelLimiter } from '../sim/emotes';
import { Banter } from '../sim/bots/banter';
import { mulberry32, isRng, type Rng } from '../sim/rng';
import { buildMapDef, type MapTemplate } from '../sim/map';
import { gunzip, gzip } from './checkpoint';

/**
 * Host migration checkpoints: the whole authoritative match (state, bots' minds, seeded rng, Rapier
 * world) as bytes, so a guest can take over as host and continue it exactly (it ticks identically to
 * the original from there on: tests/net/checkpoint.test.ts).
 *
 * Format (before gzip): "FFC2" | u32 json length | u32 Rapier snapshot length | json | Rapier bytes | typed-array bytes.
 * The json is the match's object graph with shared references and cycles kept (a value reached twice
 * is written once and referenced by id). Class instances are tagged by a fixed name (CLASSES below,
 * not constructor.name, so minified builds agree); an unknown class or closure throws: add it here.
 *
 * FFC2 (vs FFC1, which loadMatch still reads): two passes, so only values reached more than once carry
 * an id (unique ids defeated gzip on every repeated small object) and a plain object reached once is
 * a bare json object; the map (Match.def) is rebuilt from its seed (buildMapDef) wherever it still
 * equals a fresh build, with only the changed fields written; an alive bot's last BotView is left
 * out (its next think() replaces it before anything reads it). About 20% smaller gzipped.
 *
 * Worker-side only (it pulls in the whole sim). The compressed/encrypted envelope the network carries is
 * in checkpoint.ts.
 */

const MAGIC = 0x32434646; // "FFC2" little-endian
const MAGIC_V1 = 0x31434646; // "FFC1": every object carried an id, the map was written out in full
const CLASSES: Record<string, { prototype: object }> = { Match, MatchStats, Cosmetics, HitboxHistory, Bot, Aim, Gaze, Nav, WalkGrid, Memory, Beliefs, BunkerGrid, DoorwayTracker, Fire, BrainProbe, WheelLimiter, Banter, Hazards, Traps, Turrets, Docks };
const TAG_OF = new Map<object, string>(Object.entries(CLASSES).map(([k, c]) => [c.prototype, k]));
const TYPED: Record<string, new (b: ArrayBuffer) => ArrayBufferView> = { Float64Array, Float32Array, Int32Array, Uint32Array, Int16Array, Uint16Array, Int8Array, Uint8Array };
/**
 * Pure caches rebuilt from their constructor arguments instead of saved (most of a checkpoint's bytes
 * otherwise): bot walk grids (from the island and its cover) and bunker escape grids (bunker + pieces).
 */
const REBUILT: Record<string, (o: Record<string, unknown>) => unknown[]> = {
  WalkGrid: (g) => [g.node, g.boxes],
  BunkerGrid: (g) => [g.bunker, g.blockers],
};
/** Closures the bots keep from their last BotView (Nav.view): replaced on the next think(), never called before. */
const STALE_FNS = new Set(['groundAt', 'canPlace', 'canTrap', 'canTurret', 'nextId', 'clearShot', 'castHook', 'props']);
/** Match fields rebuilt on restore instead of saved: combat callbacks bound to the instance, the native world, the bot factory. */
const SKIP = new Set(['ctx', 'fireCtx', 'hazardHost', 'grappleCtx', 'physics', 'makeBot']);

type J = null | boolean | number | string | J[] | { [k: string]: J };

// ---------------------------------------------------------------- the map, rebuilt from its seed

/** buildMapDef's arguments as a checkpoint carries them: player islands, template, seed. */
type DefArgs = [number, string, number];
/** Per Match.def field, in order: [name, rebuilt from the seed?, checksum of the rebuilt value]. */
type DefPlan = { args: DefArgs; keys: [string, boolean, number][] };

const freshDef = (a: DefArgs) => buildMapDef(a[0], a[1] as MapTemplate, a[2]) as unknown as Record<string, unknown>;

/** The last seed's fresh build as the encoder compares against it (never handed out, so never changed): saves are every few seconds. */
type FreshField = { canon: string | null; hash: number; objs: object[] };
let freshCache: { key: string; fields: Map<string, FreshField> | null } | null = null;
function freshFor(args: DefArgs): { fields: Map<string, FreshField> } | null {
  const key = JSON.stringify(args);
  if (freshCache?.key !== key) {
    let fields: Map<string, FreshField> | null = null;
    try {
      const fresh = freshDef(args);
      fields = new Map();
      for (const k of Object.keys(fresh)) {
        let c: string | null = null;
        try { c = canon(fresh[k]); } catch { /* not plain data: always written */ }
        fields.set(k, { canon: c, hash: c === null ? 0 : fnv(c), objs: objsOf(fresh[k]) });
      }
    } catch { fields = null; }
    freshCache = { key, fields };
  }
  return freshCache.fields ? { fields: freshCache.fields } : null;
}

/** Pre-order walk over the objects under v (each once); the encoder and decoder number them the same way. */
function forEachObj(v: unknown, f: (o: object) => void, seen = new Set<unknown>()): void {
  if (v === null || typeof v !== 'object' || seen.has(v)) return;
  seen.add(v);
  f(v);
  if (Array.isArray(v)) for (let i = 0; i < v.length; i++) forEachObj(v[i], f, seen);
  else if (v instanceof Map) for (const [k, x] of v) { forEachObj(k, f, seen); forEachObj(x, f, seen); }
  else if (v instanceof Set) for (const x of v) forEachObj(x, f, seen);
  else if (!ArrayBuffer.isView(v)) for (const k of Object.keys(v)) forEachObj((v as Record<string, unknown>)[k], f, seen);
}
const objsOf = (v: unknown) => { const out: object[] = []; forEachObj(v, (o) => out.push(o)); return out; };

/** Exact structural text of plain data (every double, -0, key order, which objects are the same object). Throws on anything else. */
function canon(v: unknown, ids = new Map<unknown, number>()): string {
  if (v === undefined) return 'u';
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') return Object.is(v, -0) ? '-0' : String(v);
  if (typeof v !== 'object') throw new Error(`checkpoint: map def holds a ${typeof v}`);
  const seen = ids.get(v);
  if (seen !== undefined) return `#${seen}`;
  ids.set(v, ids.size);
  if (Array.isArray(v)) { const p: string[] = []; for (let i = 0; i < v.length; i++) p.push(i in v ? canon(v[i], ids) : '_'); return `[${p.join(',')}]`; }
  if (v instanceof Map) { const p: string[] = []; for (const [k, x] of v) p.push(`${canon(k, ids)}=>${canon(x, ids)}`); return `M[${p.join(',')}]`; }
  if (v instanceof Set) { const p: string[] = []; for (const x of v) p.push(canon(x, ids)); return `S[${p.join(',')}]`; }
  if (ArrayBuffer.isView(v)) return `T${v.constructor.name}:${new Uint8Array(v.buffer, v.byteOffset, v.byteLength).join('.')}`;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) throw new Error('checkpoint: map def holds a class instance');
  return `{${Object.keys(v).map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k], ids)}`).join(',')}}`;
}

function fnv(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * Which Match.def fields a fresh buildMapDef reproduces exactly (value and sharing), so the checkpoint names
 * the seed instead of writing them. A field is written out when it differs (the match changed it: settings,
 * colors), when the fresh build lacks it, or when it shares an object with an earlier field. Null: write
 * the whole def (not a seeded map, or nothing matches).
 */
function planDef(def: unknown): DefPlan | null {
  if (def === null || typeof def !== 'object' || Object.getPrototypeOf(def) !== Object.prototype) return null;
  const d = def as Record<string, unknown>;
  if (!Array.isArray(d.islands) || typeof d.template !== 'string' || typeof d.seed !== 'number') return null;
  const args: DefArgs = [d.islands.length, d.template, d.seed];
  const fresh = freshFor(args);
  if (!fresh) return null; // not a buildMapDef map (a hand-made test map): written in full
  const seen = new Set<object>();
  const asReal = new Map<object, object>(); // fresh object → the real one it stands for
  const keys: DefPlan['keys'] = [];
  for (const k of Object.keys(d)) {
    const f = fresh.fields.get(k);
    let same = f !== undefined && f.canon !== null, h = 0;
    if (same) {
      try { same = canon(d[k]) === f!.canon; } catch { same = false; }
      h = f!.hash;
    }
    const real = objsOf(d[k]);
    if (same) {
      const fr = f!.objs;
      same = fr.length === real.length && real.every((r, i) => !seen.has(r) && (asReal.get(fr[i]) ?? r) === r);
      if (same) fr.forEach((f, i) => asReal.set(f, real[i]));
    }
    for (const r of real) seen.add(r);
    keys.push([k, same, same ? h : 0]);
  }
  return keys.some((k) => k[1]) ? { args, keys } : null;
}

// ---------------------------------------------------------------- encoder / decoder

class Encoder {
  /** 1: walk the graph to find the values reached more than once; 2: write it, ids on those values only. */
  private pass: 1 | 2 = 1;
  private visited = new Set<unknown>();
  private shared = new Set<unknown>();
  private ids = new Map<unknown, number>();
  private chunks: Uint8Array[] = [];
  private binLen = 0;
  private propSaves = new Map<PropSim, PropSimSave>();
  private defPlan: DefPlan | null | undefined;
  private hits = new Map<unknown, number>();
  private drop = new Set<unknown>();
  /** `views`: the alive bots' last BotViews, left out when nothing but Bot.view and Nav.view holds them. */
  constructor(private physics: Physics, private views: Set<unknown>) {}

  encode(root: unknown): J {
    this.value(root, 'match');
    for (const [v, n] of this.hits) if (n === 2) this.drop.add(v);
    this.pass = 2;
    this.visited.clear();
    return this.value(root, 'match');
  }

  bin(): Uint8Array {
    const out = new Uint8Array(this.binLen);
    let o = 0;
    for (const c of this.chunks) { out.set(c, o); o += c.byteLength; }
    return out;
  }

  /** First visit of an object: the id it is written with (only if reached again), else null. */
  private first(v: unknown): number | null {
    this.visited.add(v);
    if (this.pass === 1 || !this.shared.has(v)) return null;
    const id = this.ids.size;
    this.ids.set(v, id);
    return id;
  }

  value(v: unknown, path: string): J {
    if (v === undefined) return ['u'];
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'number') {
      if (Number.isNaN(v)) return ['n', 'NaN'];
      if (v === Infinity) return ['n', 'Inf'];
      if (v === -Infinity) return ['n', '-Inf'];
      if (Object.is(v, -0)) return ['n', '-0'];
      return v;
    }
    if (v === this.physics) return ['p'];
    // The default bot params (a frozen constant every default bot shares): a tag, not ~10 KB of tables.
    if (v === DEFAULT_BOT_PARAMS) return ['B'];
    if (this.views.has(v)) {
      if (this.pass === 1) this.hits.set(v, (this.hits.get(v) ?? 0) + 1);
      else if (this.drop.has(v)) return ['u'];
    }
    if (this.visited.has(v)) {
      if (this.pass === 1) { this.shared.add(v); return null; }
      const id = this.ids.get(v);
      if (id === undefined) throw new Error(`checkpoint: ${path} changed between the two passes`);
      return ['r', id];
    }
    if (typeof v === 'function') {
      if (isRng(v)) { const id = this.first(v); return id === null ? ['g', v.state.a] : ['g', id, v.state.a]; }
      const key = path.slice(path.lastIndexOf('.') + 1);
      if (STALE_FNS.has(key)) return ['f'];
      throw new Error(`checkpoint: can't save the function at ${path}`);
    }
    if (typeof v !== 'object') throw new Error(`checkpoint: can't save a ${typeof v} at ${path}`);
    // gameplay props: their own Rapier world, saved as a snapshot + plain data (PropSim.save, once for both passes)
    if (v instanceof PropSim) {
      let save = this.propSaves.get(v);
      if (!save) { save = v.save(); this.propSaves.set(v, save); }
      const id = this.first(v);
      const s = this.value(save, `${path}.save()`);
      return id === null ? ['P', s] : ['P', id, s];
    }
    if (Array.isArray(v)) {
      const id = this.first(v);
      const items: J[] = new Array(v.length);
      for (let i = 0; i < v.length; i++) items[i] = this.value(v[i], `${path}[${i}]`);
      return id === null ? ['a', items] : ['a', id, items];
    }
    if (v instanceof Map) {
      const id = this.first(v);
      const entries: J[] = [];
      for (const [k, x] of v) entries.push([this.value(k, `${path}.<key>`), this.value(x, `${path}.${String(k)}`)]);
      return id === null ? ['m', entries] : ['m', id, entries];
    }
    if (v instanceof Set) {
      const id = this.first(v);
      const items: J[] = [];
      for (const x of v) items.push(this.value(x, `${path}.<item>`));
      return id === null ? ['s', items] : ['s', id, items];
    }
    if (ArrayBuffer.isView(v)) {
      const kind = v.constructor.name;
      if (!TYPED[kind]) throw new Error(`checkpoint: can't save a ${kind} at ${path}`);
      const id = this.first(v);
      const off = this.binLen;
      if (this.pass === 2) {
        this.chunks.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice());
        this.binLen += v.byteLength;
      }
      return id === null ? ['t', kind, off, v.byteLength] : ['t', id, kind, off, v.byteLength];
    }
    const proto = Object.getPrototypeOf(v);
    const tag = proto === Object.prototype || proto === null ? '' : TAG_OF.get(proto);
    if (tag === undefined) throw new Error(`checkpoint: can't save a ${proto?.constructor?.name ?? 'native'} object at ${path} (add its class to CLASSES)`);
    const rebuild = tag ? REBUILT[tag] : undefined;
    if (rebuild) {
      const id = this.first(v);
      const args = rebuild(v as Record<string, unknown>).map((a, i) => this.value(a, `${path}(arg ${i})`));
      return id === null ? ['c', tag!, args] : ['c', id, tag!, args];
    }
    const id = this.first(v);
    const fields: Record<string, J> = {};
    for (const k of Object.keys(v)) {
      if (tag === 'Match' && SKIP.has(k)) continue;
      const x = (v as Record<string, unknown>)[k];
      const seeded = tag === 'Match' && k === 'def' ? this.mapDef(x) : null;
      fields[k] = seeded ?? this.value(x, `${path}.${k}`);
    }
    if (tag === '' && id === null) return fields;
    return id === null ? ['o', tag, fields] : ['o', id, tag, fields];
  }

  /** Match.def as its seed plus the fields a fresh build doesn't reproduce (planDef); null: write it in full. */
  private mapDef(def: unknown): J | null {
    // Only while nothing but the Match has been visited (def is its first field): no def object is referenced from before.
    if (this.defPlan === undefined) this.defPlan = this.visited.size === 1 && !this.visited.has(def) ? planDef(def) : null;
    const plan = this.defPlan;
    if (!plan) return null;
    const d = def as Record<string, unknown>;
    const id = this.first(d);
    const entries: J[] = [];
    for (const [k, same, h] of plan.keys) {
      if (!same) { entries.push([k, 0, this.value(d[k], `match.def.${k}`)]); continue; }
      // Rebuilt on load: number its objects in the walk order the decoder repeats; the ones reached again get ids.
      const regs: number[] = [];
      let ord = 0;
      forEachObj(d[k], (o) => { const oid = this.first(o); if (oid !== null) regs.push(ord, oid); ord++; });
      entries.push([k, regs, h]);
    }
    return id === null ? ['D', plan.args, entries] : ['D', id, plan.args, entries];
  }
}

class Decoder {
  private refs: unknown[] = [];
  constructor(private bin: Uint8Array, private physics: Physics) {}

  /** Ids are optional (FFC2: only values referenced again have one): j[1] is a number when there is one. */
  private reg(j: J[], out: unknown): number {
    if (typeof j[1] !== 'number') return 1;
    this.refs[j[1]] = out;
    return 2;
  }

  value(j: J): unknown {
    if (j === null || typeof j !== 'object') return j;
    if (!Array.isArray(j)) { // FFC2: a plain object reached once
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(j)) out[k] = this.value(j[k]);
      return out;
    }
    switch (j[0]) {
      case 'u': return undefined;
      case 'n': return j[1] === 'NaN' ? NaN : j[1] === 'Inf' ? Infinity : j[1] === '-Inf' ? -Infinity : -0;
      case 'r': {
        const id = j[1] as number;
        if (!(id in this.refs)) throw new Error(`checkpoint: dangling reference ${id}`);
        return this.refs[id];
      }
      case 'g': {
        const r: Rng = mulberry32(0);
        r.state.a = j[j.length - 1] as number;
        if (j.length === 3) this.refs[j[1] as number] = r;
        return r;
      }
      case 'f': return staleViewFn;
      case 'p': return this.physics;
      case 'B': return DEFAULT_BOT_PARAMS;
      case 'P': {
        if (j.length === 3) {
          const out = PropSim.load(this.physics, this.value(j[2]) as PropSimSave);
          this.refs[j[1] as number] = out;
          return out;
        }
        return PropSim.load(this.physics, this.value(j[1]) as PropSimSave);
      }
      case 'a': {
        const out: unknown[] = [];
        const at = this.reg(j, out);
        for (const x of j[at] as J[]) out.push(this.value(x));
        return out;
      }
      case 'm': {
        const out = new Map();
        const at = this.reg(j, out);
        for (const e of j[at] as J[][]) out.set(this.value(e[0]), this.value(e[1]));
        return out;
      }
      case 's': {
        const out = new Set();
        const at = this.reg(j, out);
        for (const x of j[at] as J[]) out.add(this.value(x));
        return out;
      }
      case 't': {
        const at = typeof j[1] === 'number' ? 2 : 1;
        const [kind, off, len] = j.slice(at) as [string, number, number];
        const Ctor = TYPED[kind];
        if (!Ctor) throw new Error(`checkpoint: unknown typed array ${kind}`);
        const out = new Ctor(this.bin.slice(off, off + len).buffer);
        if (at === 2) this.refs[j[1] as number] = out;
        return out;
      }
      case 'o': {
        const at = typeof j[1] === 'number' ? 2 : 1;
        const [tag, fields] = j.slice(at) as [string, Record<string, J>];
        const cls = tag === '' ? null : CLASSES[tag];
        if (tag !== '' && !cls) throw new Error(`checkpoint: unknown class ${tag}`);
        const out = Object.create(cls ? cls.prototype : Object.prototype) as Record<string, unknown>;
        if (at === 2) this.refs[j[1] as number] = out;
        for (const k of Object.keys(fields)) out[k] = this.value(fields[k]);
        return out;
      }
      case 'c': {
        const at = typeof j[1] === 'number' ? 2 : 1;
        const [tag, args] = j.slice(at) as [string, J[]];
        const cls = CLASSES[tag] as unknown as (new (...a: unknown[]) => object) | undefined;
        if (!cls || !REBUILT[tag]) throw new Error(`checkpoint: ${tag} is not rebuildable`);
        const out = new cls(...args.map((a) => this.value(a)));
        if (at === 2) this.refs[j[1] as number] = out;
        return out;
      }
      case 'D': {
        const at = typeof j[1] === 'number' ? 2 : 1;
        const [args, entries] = j.slice(at) as [DefArgs, J[][]];
        const fresh = freshDef(args);
        const out: Record<string, unknown> = {};
        if (at === 2) this.refs[j[1] as number] = out;
        for (const e of entries) {
          const k = e[0] as string;
          if (!Array.isArray(e[1])) { out[k] = this.value(e[2]); continue; }
          const v = fresh[k];
          if (fnv(canon(v)) !== e[2]) throw new Error(`checkpoint: the map rebuilt from seed ${args[2]} differs in ${k} (saved by other code?)`);
          const regs = e[1] as number[];
          let ord = 0, r = 0;
          forEachObj(v, (o) => { if (regs[r] === ord) { this.refs[regs[r + 1]] = o; r += 2; } ord++; });
          if (r !== regs.length) throw new Error(`checkpoint: map field ${k} has fewer objects than saved`);
          out[k] = v;
        }
        return out;
      }
      default: throw new Error(`checkpoint: bad tag ${String(j[0])}`);
    }
  }
}

function staleViewFn(): never {
  throw new Error('checkpoint: a bot used its previous tick\'s view after a restore');
}

type MatchInternals = { physics: Physics; makeBot?: unknown; makeCtx(): unknown; ctx: unknown; bots: Map<number, unknown> };

/** The match as raw (uncompressed) checkpoint bytes. Synchronous: call it between ticks. */
export function saveMatch(m: Match): Uint8Array {
  const mi = m as unknown as MatchInternals;
  const phys: PhysicsSave = mi.physics.save();
  const views = new Set<unknown>();
  for (const b of mi.bots.values()) {
    const bi = b as unknown as { view?: { self?: { alive?: boolean } }; nav?: { view?: unknown } };
    if (bi.view?.self?.alive && bi.nav?.view === bi.view) views.add(bi.view);
  }
  const enc = new Encoder(mi.physics, views);
  const root = enc.encode(m);
  const { world, ...physRest } = phys;
  const json = new TextEncoder().encode(JSON.stringify({ root, physics: physRest }));
  const bin = enc.bin();
  const out = new Uint8Array(12 + json.byteLength + world.byteLength + bin.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, json.byteLength, true);
  dv.setUint32(8, world.byteLength, true);
  out.set(json, 12);
  out.set(world, 12 + json.byteLength);
  out.set(bin, 12 + json.byteLength + world.byteLength);
  return out;
}

/** Inverse of saveMatch: a live Match (with its own Rapier world) that continues exactly where the saved one was. */
export async function loadMatch(bytes: Uint8Array): Promise<Match> {
  if (bytes.byteLength < 12) throw new Error('checkpoint: truncated');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== MAGIC && magic !== MAGIC_V1) throw new Error('checkpoint: not a match checkpoint (bad magic)');
  const jsonLen = dv.getUint32(4, true), worldLen = dv.getUint32(8, true);
  if (12 + jsonLen + worldLen > bytes.byteLength) throw new Error('checkpoint: truncated');
  const { root, physics } = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + jsonLen))) as { root: J; physics: Omit<PhysicsSave, 'world'> };
  const world = bytes.slice(12 + jsonLen, 12 + jsonLen + worldLen);
  const ph = await Physics.load({ ...physics, world });
  const m = new Decoder(bytes.subarray(12 + jsonLen + worldLen), ph).value(root) as Match;
  if (!(m instanceof Match)) throw new Error('checkpoint: root is not a Match');
  const mi = m as unknown as MatchInternals;
  mi.physics = ph;
  // Checkpoints from before sentry turrets (FFC1 fixtures, old replay segments) carry none: start with an empty list.
  const mt = m as unknown as { turrets?: Turrets };
  if (!mt.turrets) mt.turrets = new Turrets();
  // ...and bots saved then lack the fields added since (turret memory etc.): take them from a fresh bot's defaults
  // (a throwaway rng: the match's own stream is untouched). Only for checkpoints from before turrets (FFC1, or FFC2
  // up to NET 60): a current bot has every field.
  for (const b of mi.bots.values()) {
    const bot = b as Record<string, unknown> & Pick<Bot, 'id' | 'difficulty'>;
    if ('ownTurrets' in bot) continue;
    const fresh = new Bot(bot.id, bot.difficulty, () => 0.5) as unknown as Record<string, unknown>;
    for (const k of Object.keys(fresh)) if (!(k in bot)) bot[k] = fresh[k];
  }
  mi.makeBot = (id: number, difficulty: ConstructorParameters<typeof Bot>[1], rng: () => number) => new Bot(id, difficulty, rng);
  m.rebind(); // combat + fire callbacks, fire's piece-id source
  return m;
}

/** saveMatch + gzip: what the host's worker hands the session every few seconds. */
export const packMatch = (m: Match) => gzip(saveMatch(m));
/** gunzip + loadMatch. */
export const unpackMatch = async (b: Uint8Array) => loadMatch(await gunzip(b));
