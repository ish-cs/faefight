/**
 * A packed regression forest (bot-cognition P4, policy.ts): parallel node arrays, trees rooted at `roots`.
 * `feat` −1 marks a leaf. Thresholds and leaves are float32 values (exact in float64). Decoded once at import from
 * little-endian base64 (deterministic: DataView reads, no float parsing differences).
 */
export type PolicyModel = {
  /** Feature count the model was fit with (must equal POLICY_FEATURES.length). */
  features: number;
  base: number;
  feat: Int16Array; thr: Float64Array; left: Int32Array; right: Int32Array; leaf: Float64Array; roots: Int32Array;
  /** Short id of the fit (data run, rows, settings), for the brain panel and replays' build tag. */
  tag: string;
};

function bytes(b64: string): Uint8Array {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const s = b64.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor(s.length * 3 / 4));
  let o = 0, acc = 0, bits = 0;
  for (let i = 0; i < s.length; i++) {
    const v = abc.indexOf(s[i]);
    if (v < 0) throw new Error(`forest: bad base64 at ${i}`);
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 0xff; }
  }
  return out;
}

/** Nodes as base64 of n × [i16 feat, i32 left, i32 right, f32 thr, f32 leaf] (little endian, 18 bytes each). */
export function decodeForest(features: number, base: number, nodesB64: string, rootsB64: string, tag: string): PolicyModel {
  const nb = bytes(nodesB64), rb = bytes(rootsB64);
  if (nb.length % 18 || rb.length % 4) throw new Error('forest: corrupt model');
  const n = nb.length / 18, dv = new DataView(nb.buffer), rv = new DataView(rb.buffer);
  const m: PolicyModel = {
    features, base, tag,
    feat: new Int16Array(n), left: new Int32Array(n), right: new Int32Array(n), thr: new Float64Array(n), leaf: new Float64Array(n),
    roots: new Int32Array(rb.length / 4),
  };
  for (let i = 0; i < n; i++) {
    const o = i * 18;
    m.feat[i] = dv.getInt16(o, true); m.left[i] = dv.getInt32(o + 2, true); m.right[i] = dv.getInt32(o + 6, true);
    m.thr[i] = dv.getFloat32(o + 10, true); m.leaf[i] = dv.getFloat32(o + 14, true);
    if (m.feat[i] >= features || (m.feat[i] >= 0 && (m.left[i] >= n || m.right[i] >= n || m.left[i] <= i || m.right[i] <= i))) throw new Error(`forest: bad node ${i}`);
  }
  for (let t = 0; t < m.roots.length; t++) m.roots[t] = rv.getInt32(t * 4, true);
  return m;
}
