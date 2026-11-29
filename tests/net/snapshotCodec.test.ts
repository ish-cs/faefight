import { describe, expect, test } from 'vitest';
import { SnapshotDecoder, SnapshotEncoder } from '../../src/net/snapshotCodec';
import { WireDecoder, WireEncoder } from '../../src/net/wire';
import { emptyInventory } from '../../src/sim/economy';
import { newPlayer } from '../../src/sim/player';
import type { PieceState, Snapshot } from '../../src/sim/types';
import { v3 } from '../../src/sim/vec';

function snap(tick: number, pieces: PieceState[], events: Snapshot['events'] = []): Snapshot {
  const a = newPlayer(1, 'a', false, 0, v3(1.23456, 2, 3.98765));
  const b = newPlayer(2, 'b', false, 1, v3(40, 2, 0));
  b.vault.cash = 999;
  b.shield = 37.4;
  b.inv.potions.shieldBig = 3;
  return {
    time: tick / 30, tick, players: [a, b], pieces, loot: [], generators: [{ island: 0, stored: 12.3456 }, { island: 1, stored: 0 }],
    genLevels: [2, 1], sealed: [false, false], waterY: 0, suddenDeath: false, winner: null, potionShops: [{ id: 0, pos: v3(0, 2, 0) }], events, projectiles: [],
  };
}
const steel = (hp = 1200): PieceState => ({ id: 5, kind: 'steel', owner: 1, pos: v3(1, 2, 3), rotY: 0.5, hp });
const shot = (t: number) => ({ t, type: 'shot' as const, data: { by: 1 } });

describe('snapshot codec', () => {
  test('round-trips the latest state', () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    enc.push(snap(1, [steel()]));
    const out = dec.decode(enc.take(1));
    expect(out.tick).toBe(1);
    expect(out.pieces).toEqual([steel()]);
    expect(out.players[0].pos.x).toBeCloseTo(1.23456, 2);
  });
  test("everyone's shield is sent (it is shown on name tags); others' potions are not", () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    enc.push(snap(1, []));
    const forA = dec.decode(enc.take(1));
    expect(forA.players[1].shield).toBe(38);
    expect(forA.players[1].inv.potions).toEqual({});
    expect(forA.potionShops).toEqual([{ id: 0, pos: v3(0, 2, 0) }]);
    const forB = new SnapshotDecoder().decode(enc.take(2));
    expect(forB.players[1].inv.potions).toEqual({ shieldBig: 3 });
  });
  test('events from ticks between sends are merged, not lost', () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    enc.push(snap(1, [], [shot(1)]));
    enc.push(snap(2, [], [shot(2)]));
    expect(dec.decode(enc.take(1)).events.map((e) => e.t)).toEqual([1, 2]);
    enc.push(snap(3, [], [shot(3)]));
    expect(dec.decode(enc.take(1)).events.map((e) => e.t)).toEqual([3]);
  });
  test('each client gets every event even if they take at different times', () => {
    const enc = new SnapshotEncoder();
    enc.push(snap(1, [], [shot(1)]));
    enc.take(1);
    enc.push(snap(2, [], [shot(2)]));
    expect(enc.take(2).events.map((e) => e.t)).toEqual([1, 2]);
  });
  test('pieces are only sent when they change, per client', () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    enc.push(snap(1, [steel()]));
    expect(enc.take(1).pieces).toBeDefined();
    enc.push(snap(2, [steel()]));
    const n = enc.take(1);
    expect(n.pieces).toBeUndefined();
    dec.decode({ ...enc.take(3) });
    enc.push(snap(3, [steel(1100)]));
    expect(enc.take(1).pieces).toEqual([steel(1100)]);
  });
  test('decoder keeps the last pieces list when omitted', () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    enc.push(snap(1, [steel()]));
    dec.decode(enc.take(1));
    enc.push(snap(2, [steel()]));
    expect(dec.decode(enc.take(1)).pieces).toEqual([steel()]);
  });
  test("other players' vaults are hidden, your own is kept", () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    enc.push(snap(1, []));
    expect(enc.take(1).players[1].vault).toBeUndefined(); // not even sent
    const forA = dec.decode(enc.take(1));
    expect(forA.players[1].vault).toEqual(emptyInventory());
    expect(forA.players[1].inv).toEqual(emptyInventory());
    const forB = enc.take(2);
    expect(forB.players[1].vault!.cash).toBe(999);
  });
  test("other players' hotbars are hidden but their equipped gun is sent", () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    const s = snap(1, []);
    for (const p of s.players) { p.hotbar[2] = 'rifle'; p.selected = 2; p.equipped = 'rifle'; }
    enc.push(s);
    const forA = dec.decode(enc.take(1));
    expect(forA.players[0].hotbar[2]).toBe('rifle');
    expect(forA.players[1].hotbar).toEqual(Array(9).fill(null));
    expect(forA.players[1].equipped).toBe('rifle');
  });
  test('in-flight projectiles are sent every update, rounded', () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    const s = snap(1, []);
    s.projectiles = [{ id: 7, kind: 'rocket', pos: v3(1.23456, 5.55555, -3.33333), vel: v3(34.567, -0.123, 1.99) }];
    enc.push(s);
    expect(dec.decode(enc.take(1)).projectiles).toEqual([{ id: 7, kind: 'rocket', pos: v3(1.23, 5.56, -3.33), vel: v3(34.6, -0.1, 2) }]);
    enc.push({ ...s, tick: 2, projectiles: [] });
    expect(dec.decode(enc.take(1)).projectiles).toEqual([]);
  });
  test('generator levels reach every client; gun locks only reach their owner', () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    const s = snap(1, []);
    s.players[0].locked = ['pistol'];
    s.players[1].locked = ['rifle', 'smg'];
    enc.push(s);
    const forA = dec.decode(enc.take(1));
    expect(forA.genLevels).toEqual([2, 1]);
    expect(forA.players[0].locked).toEqual(['pistol']);
    expect(forA.players[1].locked).toEqual([]);
    expect(enc.take(1).players[1].locked).toBeUndefined(); // not even sent
    expect(dec.decode(enc.take(2)).players[1].locked).toEqual(['rifle', 'smg']);
  });
  test('an 8-player mid-match update fits the 60 KB/s budget at 15 Hz', () => {
    const enc = new SnapshotEncoder();
    const s = snap(1, Array.from({ length: 60 }, (_, i) => ({ ...steel(), id: i })));
    // A busy moment: rockets and grenades in the air.
    s.projectiles = Array.from({ length: 8 }, (_, i) => ({ id: 500 + i, kind: i % 2 ? 'rocket' : 'grenade', pos: v3(i * 3.33333, 9.87654, 1.11111), vel: v3(30.123, -1.5, 4.444) }));
    s.players = Array.from({ length: 8 }, (_, i) => newPlayer(i + 1, 'p' + i, true, i, v3(i * 10.123456, 2, 3.333333)));
    // Sudden death: the storm ring and a burst of telegraphed lightning.
    s.storm = { x: 0, z: 0, r: 63.27, rf: 18, strikes: Array.from({ length: 4 }, (_, i) => ({ x: 40.12 + i, z: -12.34 * i, at: 1023.433 + i * 0.7 })) };
    enc.push(s);
    enc.take(1);
    enc.push({ ...s, tick: 2 });
    expect(JSON.stringify(enc.take(1)).length).toBeLessThan((60 * 1024) / 15);
  });
  test('on the binary delta wire, 8 players all moving fit 20 KB/s at 30 Hz (full snapshot under 6 KB)', () => {
    const enc = new SnapshotEncoder(), wire = new WireEncoder(), dec = new WireDecoder();
    const s = snap(1, Array.from({ length: 60 }, (_, i) => ({ ...steel(), id: i })));
    s.projectiles = Array.from({ length: 8 }, (_, i) => ({ id: 500 + i, kind: i % 2 ? 'rocket' : 'grenade', pos: v3(i * 3.33333, 9.87654, 1.11111), vel: v3(30.123, -1.5, 4.444) }));
    s.players = Array.from({ length: 8 }, (_, i) => newPlayer(i + 1, 'p' + i, true, i, v3(i * 10.123456, 2, 3.333333)));
    s.storm = { x: 0, z: 0, r: 63.27, rf: 18, strikes: Array.from({ length: 4 }, (_, i) => ({ x: 40.12 + i, z: -12.34 * i, at: 1023.433 + i * 0.7 })) };
    enc.push(s);
    const full = wire.encode(1, enc.take(1, true));
    expect(full.byteLength).toBeLessThan(6 * 1024);
    dec.decode(full);
    wire.ack(dec.ack);
    for (const p of s.players) { p.pos = v3(p.pos.x + 0.17, p.pos.y, p.pos.z - 0.11); p.vel = v3(5.1, 0, -3.3); p.yaw += 0.05; p.pitch = 0.1; }
    for (const pr of s.projectiles) pr.pos = v3(pr.pos.x + 1, pr.pos.y - 0.05, pr.pos.z + 0.15);
    s.storm = { ...s.storm!, r: 63.25, strikes: [...s.storm!.strikes.slice(1), { x: -55.5, z: 20.25, at: 1026.233 }] };
    s.events = [{ t: 2 / 30, type: 'lightning', data: { pos: v3(40.12, 2, 0) } }];
    enc.push({ ...s, tick: 2, time: 2 / 30 });
    const delta = wire.encode(2, enc.take(1, true));
    expect(delta.byteLength).toBeLessThan((20 * 1024) / 30);
    expect(dec.decode(delta)).toBeTruthy();
  });
  test('a base on fire (20 burning pieces, 16 ground fires) still fits both budgets, and burning reaches clients', () => {
    const burningBase = () => {
      const s = snap(1, Array.from({ length: 60 }, (_, i): PieceState => ({ ...steel(), id: i, kind: i < 20 ? 'wood' : 'steel', hp: i < 20 ? 123.456 : 960, ...(i < 20 ? { burning: true as const } : {}) })));
      s.players = Array.from({ length: 8 }, (_, i) => newPlayer(i + 1, 'p' + i, true, i, v3(i * 10.123456, 2, 3.333333)));
      s.fires = Array.from({ length: 16 }, (_, i) => ({ id: 900 + i, kind: i % 3 ? 'grass' as const : 'palm' as const, pos: v3(i * 1.23456, 2, -7.654321) }));
      return s;
    };
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    const s = burningBase();
    enc.push(s);
    const first = dec.decode(enc.take(1));
    expect(first.pieces.filter((p) => p.burning).length).toBe(20);
    expect(first.fires?.[1]).toEqual({ id: 901, kind: 'grass', pos: v3(1.23, 2, -7.65) });
    // Between burn steps (pieces unchanged) the burning flags and fires fit the JSON budget. (Live play uses the
    // binary wire below, which also carries the 2 Hz burn steps as small per-piece deltas.)
    enc.push({ ...s, tick: 2 });
    expect(JSON.stringify(enc.take(1)).length).toBeLessThan((60 * 1024) / 15);
    // Binary delta wire: a burn step (20 hp changes, a fire going out) stays far under 20 KB/s at 30 Hz.
    const enc2 = new SnapshotEncoder(), wire = new WireEncoder(), wdec = new WireDecoder();
    const w = burningBase();
    enc2.push(w);
    const full = wire.encode(1, enc2.take(1, true));
    expect(full.byteLength).toBeLessThan(6 * 1024);
    wdec.decode(full);
    wire.ack(wdec.ack);
    for (const p of w.pieces) if (p.burning) p.hp -= 6.5;
    w.fires = w.fires!.slice(1);
    delete w.pieces[0].burning;
    enc2.push({ ...w, tick: 2, time: 2 / 30 });
    const delta = wire.encode(2, enc2.take(1, true));
    expect(delta.byteLength).toBeLessThan((20 * 1024) / 30);
    const got = new SnapshotDecoder().decode(wdec.decode(delta)!);
    expect(got.fires?.length).toBe(15);
    expect(got.pieces?.[0].burning).toBeUndefined();
    expect(got.pieces?.[1].burning).toBe(true);
  });
  test("every player's kills and deaths reach every client", () => {
    const enc = new SnapshotEncoder(), dec = new SnapshotDecoder();
    const s = snap(1, []);
    s.players[0].kills = 3; s.players[0].deaths = 1;
    s.players[1].kills = 0; s.players[1].deaths = 4;
    enc.push(s);
    for (const viewer of [1, 2]) {
      const out = dec.decode(enc.take(viewer));
      expect(out.players.map((p) => [p.kills, p.deaths])).toEqual([[3, 1], [0, 4]]);
    }
  });
  test("others' held grenade / smoke / flash / hook launcher is sent as `held` (hotbar stays private), only when it changes", () => {
    const enc = new SnapshotEncoder(), wire = new WireEncoder(), wdec = new WireDecoder(), dec = new SnapshotDecoder();
    const s = snap(1, []);
    const [a, b] = s.players;
    a.hotbar[4] = 'grenade'; a.selected = 4; a.equipped = 'fists';
    b.hotbar[3] = 'smoke'; b.selected = 3; b.equipped = 'fists';
    enc.push(s);
    const forA = dec.decode(wdec.decode(wire.encode(1, enc.take(1, true)))!);
    wire.ack(wdec.ack);
    expect(forA.players[1].held).toBe('smoke');
    expect(forA.players[1].hotbar.every((x) => x === null)).toBe(true); // still private
    expect(forA.players[0].held).toBeUndefined(); // own: the real hotbar is sent
    expect(forA.players[0].hotbar[4]).toBe('grenade');
    // Unchanged: the delta frame is the same size as one where nobody holds anything (nothing re-sent).
    const steady = () => { const t = snap(2, []); t.players[0].hotbar[4] = 'grenade'; t.players[0].selected = 4; t.players[1].hotbar[3] = 'smoke'; t.players[1].selected = 3; t.players[1].equipped = 'fists'; return t; };
    enc.push(steady());
    const same = wire.encode(2, enc.take(1, true));
    const ctl = new SnapshotEncoder(), cw = new WireEncoder(), cd = new WireDecoder();
    ctl.push(snap(1, [])); cd.decode(cw.encode(1, ctl.take(1, true))); cw.ack(cd.ack);
    ctl.push(snap(2, []));
    expect(same.byteLength).toBe(cw.encode(2, ctl.take(1, true)).byteLength);
    expect(dec.decode(wdec.decode(same)!).players[1].held).toBe('smoke');
    wire.ack(wdec.ack);
    // Switch to flash, then to a gun / a deck (no model of its own): `held` follows, then goes away.
    const t3 = snap(3, []); t3.players[1].hotbar[5] = 'flash'; t3.players[1].selected = 5; t3.players[1].equipped = 'fists';
    enc.push(t3);
    expect(dec.decode(wdec.decode(wire.encode(3, enc.take(1, true)))!).players[1].held).toBe('flash');
    wire.ack(wdec.ack);
    const t4 = snap(4, []); t4.players[1].hotbar[6] = 'grapple'; t4.players[1].selected = 6; t4.players[1].equipped = 'fists';
    enc.push(t4);
    expect(dec.decode(wdec.decode(wire.encode(4, enc.take(1, true)))!).players[1].held).toBe('grapple');
    wire.ack(wdec.ack);
    const t5 = snap(5, []); t5.players[1].hotbar[7] = 'wood'; t5.players[1].selected = 7; t5.players[1].equipped = 'fists';
    enc.push(t5);
    expect(dec.decode(wdec.decode(wire.encode(5, enc.take(1, true)))!).players[1].held).toBeUndefined();
    wire.ack(wdec.ack);
    const t6 = snap(6, []); t6.players[1].hotbar[0] = 'pistol'; t6.players[1].selected = 0; t6.players[1].equipped = 'pistol';
    enc.push(t6);
    const back = dec.decode(wdec.decode(wire.encode(6, enc.take(1, true)))!).players[1];
    expect(back.held).toBeUndefined();
    expect(back.equipped).toBe('pistol');
  });
});
