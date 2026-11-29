/// <reference types="node" />
/** Re-sim recorded duel replays and check their state hashes: `npx tsx scripts/rl-duel/verify-replay.ts <file...>`. */
import fs from 'node:fs';
import { decodeReplay } from '../../src/sim/replay/codec';
import { ReplayRunner } from '../../src/sim/replay/runner';

let bad = 0;
for (const f of process.argv.slice(2)) {
  const r = await decodeReplay(new Uint8Array(fs.readFileSync(f)));
  const run = await ReplayRunner.create(r, { checkpointEvery: 0 });
  let last = null;
  while (!run.done) last = run.step();
  const alive = last?.players.map((p) => `${p.id}:${p.alive ? Math.round(p.hp) : 'dead'}`).join(' ');
  console.log(`${f.split('/').pop()}: ${run.length} ticks, hashes ${r.hashes.length}, diverged ${run.divergedAt ?? 'never'}, end ${alive}`);
  if (run.divergedAt !== null) bad++;
  run.match.dispose();
}
if (bad) { console.error(`verify-replay: ${bad} replay(s) diverged`); process.exit(1); }
