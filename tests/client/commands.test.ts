import { describe, expect, it } from 'vitest';
import { COMMANDS, FLY_SPEED, FLY_USAGE, flySpeedIs, HELP_TEXT, MONEY_MAX, MONEY_USAGE, moneyGiven, parseCommand, playAsTarget } from '../../src/client/commands';
import { loadPrefs, sanitizePrefs, savePrefs } from '../../src/client/qol/prefs';

describe('chat commands', () => {
  it('plain chat is not a command', () => {
    expect(parseCommand('hello')).toBeNull();
    expect(parseCommand('gg / wp')).toBeNull();
    expect(parseCommand('/')).toBeNull();
    expect(parseCommand('/ spectate')).toBeNull();
  });

  it('parses known commands case-insensitively, ignoring args and padding', () => {
    expect(parseCommand('/spectate')).toEqual({ kind: 'spectate' });
    expect(parseCommand('  /SPECTATE  ')).toEqual({ kind: 'spectate' });
    expect(parseCommand('/spectate now please')).toEqual({ kind: 'spectate' });
    expect(parseCommand('/help')).toEqual({ kind: 'help' });
  });

  it('unknown commands are reported by name (and still never sent as chat)', () => {
    expect(parseCommand('/Dance')).toEqual({ kind: 'unknown', name: 'dance' });
  });

  it('help lists every command', () => {
    expect(HELP_TEXT).toContain('/spectate');
    expect(HELP_TEXT).toContain('/help');
  });

  it('/money parses a positive whole amount up to the cap', () => {
    expect(parseCommand('/money 500')).toEqual({ kind: 'money', amount: 500 });
    expect(parseCommand('  /MONEY   1 ')).toEqual({ kind: 'money', amount: 1 });
    expect(parseCommand(`/money ${MONEY_MAX}`)).toEqual({ kind: 'money', amount: MONEY_MAX });
  });

  it('/money with a missing or bad amount → amount null (usage)', () => {
    for (const bad of ['/money', '/money 0', '/money -5', '/money 1.5', '/money 1e3', '/money abc', '/money 0x10',
      `/money ${MONEY_MAX + 1}`, '/money 99999999999999999999', '/money 5 6', '/money Infinity']) {
      expect(parseCommand(bad), bad).toEqual({ kind: 'money', amount: null });
    }
    expect(MONEY_USAGE).toContain('/money <amount>');
  });

  it('/money confirmation and help', () => {
    expect(moneyGiven(500)).toBe('+$500 (host command)');
    expect(HELP_TEXT).toContain('/money');
  });

  it('/playas and /endgame parse (arguments ignored, any case)', () => {
    expect(parseCommand('/playas')).toEqual({ kind: 'playas' });
    expect(parseCommand(' /PlayAs  bob ')).toEqual({ kind: 'playas' });
    expect(parseCommand('/endgame')).toEqual({ kind: 'endgame' });
    expect(parseCommand('/ENDGAME now')).toEqual({ kind: 'endgame' });
  });

  it('/flyspeed: no argument shows it, a number in range sets it, anything else is usage', () => {
    expect(parseCommand('/flyspeed')).toEqual({ kind: 'flyspeed', speed: undefined });
    expect(parseCommand('/flyspeed   ')).toEqual({ kind: 'flyspeed', speed: undefined });
    expect(parseCommand('/flyspeed 30')).toEqual({ kind: 'flyspeed', speed: 30 });
    expect(parseCommand('/FLYSPEED 7.5')).toEqual({ kind: 'flyspeed', speed: 7.5 });
    expect(parseCommand(`/flyspeed ${FLY_SPEED.min}`)).toEqual({ kind: 'flyspeed', speed: FLY_SPEED.min });
    expect(parseCommand(`/flyspeed ${FLY_SPEED.max}`)).toEqual({ kind: 'flyspeed', speed: FLY_SPEED.max });
    for (const bad of ['/flyspeed 0', '/flyspeed 1', `/flyspeed ${FLY_SPEED.max + 1}`, '/flyspeed -5', '/flyspeed fast', '/flyspeed 1e2',
      '/flyspeed 20 30', '/flyspeed Infinity', '/flyspeed NaN', '/flyspeed 0x10', '/flyspeed 5.123']) {
      expect(parseCommand(bad), bad).toEqual({ kind: 'flyspeed', speed: null });
    }
    expect(FLY_USAGE).toContain('/flyspeed');
    expect(flySpeedIs(20)).toContain('20 m/s');
  });

  it('/help lists every command, each with its one-line description, and says which are host only', () => {
    expect(COMMANDS.map((c) => c.name).sort()).toEqual(['endgame', 'flyspeed', 'help', 'money', 'playas', 'spectate']);
    for (const c of COMMANDS) {
      expect(HELP_TEXT).toContain(`/${c.name}`);
      expect(HELP_TEXT).toContain(c.help);
      expect(c.help.length).toBeGreaterThan(5);
      expect(parseCommand(`/${c.name}`)?.kind, c.name).toBe(c.name);
    }
    for (const n of ['spectate', 'playas', 'endgame', 'money']) expect(COMMANDS.find((c) => c.name === n)!.help).toMatch(/^host only/);
    expect(COMMANDS.find((c) => c.name === 'flyspeed')!.help).not.toMatch(/host/);
  });

  it('/flyspeed persists in prefs (clamped to the range; junk falls back to the default)', () => {
    const mem = new Map<string, string>();
    const kv = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
    expect(loadPrefs(kv).flySpeed).toBe(FLY_SPEED.def);
    savePrefs({ flySpeed: 33 }, kv);
    expect(loadPrefs(kv).flySpeed).toBe(33);
    savePrefs({ bots: 3 }, kv); // other prefs keep it
    expect(loadPrefs(kv).flySpeed).toBe(33);
    for (const bad of [0, 1000, -3, 'x', null, Number.NaN]) expect(sanitizePrefs({ flySpeed: bad }).flySpeed).toBe(FLY_SPEED.def);
  });

  describe('/playas target check', () => {
    const P = (id: number, o: Partial<{ alive: boolean; isBot: boolean; eliminated: boolean }> = {}) => ({ id, name: `P${id}`, alive: true, isBot: true, eliminated: false, ...o });
    it('takes the living bot we follow when we have no player of our own (or ours is out for good)', () => {
      expect(playAsTarget(0, 3, [P(1), P(3)])).toEqual({ ok: true, id: 3, name: 'P3' });
      expect(playAsTarget(1, 3, [P(1, { alive: false, isBot: false, eliminated: true }), P(3)])).toEqual({ ok: true, id: 3, name: 'P3' });
      // Our own old player (now a bot after /spectate) can be taken back.
      expect(playAsTarget(0, 1, [P(1), P(3)])).toEqual({ ok: true, id: 1, name: 'P1' });
    });
    it('refuses: still playing, not following anyone, a dead / gone target, or a person', () => {
      expect(playAsTarget(1, 3, [P(1, { isBot: false }), P(3)])).toMatchObject({ ok: false, text: expect.stringContaining('/spectate first') });
      expect(playAsTarget(1, 3, [P(1, { isBot: false, alive: false }), P(3)])).toMatchObject({ ok: false }); // respawning, not spectating
      expect(playAsTarget(0, null, [P(3)])).toMatchObject({ ok: false, text: expect.stringContaining('follow a player') });
      expect(playAsTarget(0, 9, [P(3)])).toMatchObject({ ok: false, text: expect.stringContaining('gone') });
      expect(playAsTarget(0, 3, [P(3, { alive: false })])).toMatchObject({ ok: false, text: expect.stringContaining('not alive') });
      expect(playAsTarget(0, 3, [P(3, { isBot: false })])).toMatchObject({ ok: false, text: expect.stringContaining('person') });
    });
  });
});
