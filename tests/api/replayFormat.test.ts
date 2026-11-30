import { describe, expect, it } from 'vitest';
import { REPLAY_MAGIC, REPLAY_VERSIONS, validateReplay } from '../../api/_lib/replayFormat';
import { READ_FORMATS, REPLAY_FORMAT } from '../../src/sim/replay/format';

// Guard: the upload endpoint keeps its own copy of the format list (it can't import client modules).
// When the client bumps REPLAY_FORMAT, uploads were silently rejected ('unsupported version 3') until this test.
describe('server replay format list', () => {
  it('accepts the format the client writes now', () => {
    expect(REPLAY_VERSIONS.has(REPLAY_FORMAT)).toBe(true);
    const b = new Uint8Array(64);
    b.set([...REPLAY_MAGIC].map((c) => c.charCodeAt(0)));
    b[REPLAY_MAGIC.length] = REPLAY_FORMAT;
    expect(validateReplay(b)).toBeNull();
  });

  it('accepts every format the client can still read', () => {
    for (const f of READ_FORMATS) expect(REPLAY_VERSIONS.has(f), `format ${f}`).toBe(true);
  });
});
