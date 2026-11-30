/**
 * Chat commands: a line starting with "/" is handled locally and never sent as chat.
 * Pure parsing (plus the /playas target check); main.ts / the lobby decide what each command does for this player.
 */

export type CommandName = 'help' | 'spectate' | 'playas' | 'endgame' | 'money' | 'flyspeed';

export type Command =
  | { kind: 'spectate' }
  | { kind: 'help' }
  /** amount null: missing or invalid argument (show MONEY_USAGE). */
  | { kind: 'money'; amount: number | null }
  | { kind: 'playas' }
  | { kind: 'endgame' }
  /** speed undefined: no argument (show the current speed); null: invalid argument (show FLY_USAGE). */
  | { kind: 'flyspeed'; speed: number | null | undefined }
  | { kind: 'unknown'; name: string };

/** Most cash one /money can grant. */
export const MONEY_MAX = 100_000;
/** Spectator free-fly speed (m/s): default (= SPECTATE.speed) and the range /flyspeed accepts. Sprint still multiplies it. */
export const FLY_SPEED = { def: 14, min: 2, max: 80 };

/** Every command, in /help order. "host only" = the host of an online match, or you in a vs-bot match. */
export const COMMANDS: readonly { name: CommandName; usage: string; help: string }[] = [
  { name: 'help', usage: '/help', help: 'list commands' },
  { name: 'spectate', usage: '/spectate', help: 'host only: watch instead of playing (a bot takes over your player mid-match)' },
  { name: 'playas', usage: '/playas', help: 'host only: while spectating a living bot, take it over and play as it' },
  { name: 'endgame', usage: '/endgame', help: 'host only: start sudden death (the storm) right now' },
  { name: 'money', usage: '/money <amount>', help: 'host only: give yourself cash in a match' },
  { name: 'flyspeed', usage: '/flyspeed [m/s]', help: `spectator free-fly camera speed (${FLY_SPEED.min}–${FLY_SPEED.max}, default ${FLY_SPEED.def}; no number shows it)` },
];

/** "500" → 500; anything but a whole number in 1..MONEY_MAX → null. */
export function parseMoney(arg: string | undefined): number | null {
  if (!arg || !/^\d+$/.test(arg)) return null;
  const n = Number(arg);
  return n >= 1 && n <= MONEY_MAX ? n : null;
}

/** "20" / "7.5" → that speed; anything else, or outside FLY_SPEED.min..max → null. */
export function parseFlySpeed(arg: string): number | null {
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(arg)) return null;
  const n = Number(arg);
  return n >= FLY_SPEED.min && n <= FLY_SPEED.max ? n : null;
}

/** "/spectate" → { kind: 'spectate' }; "/nope" → unknown; plain chat (or a lone "/") → null. Case-insensitive; /money and /flyspeed read an argument. */
export function parseCommand(text: string): Command | null {
  const m = /^\/(\S+)(?:\s+(.*))?$/.exec(text.trim());
  if (!m) return null;
  const name = m[1].toLowerCase();
  const arg = m[2]?.trim();
  if (name === 'money') return { kind: 'money', amount: arg?.includes(' ') ? null : parseMoney(arg) };
  if (name === 'flyspeed') return { kind: 'flyspeed', speed: arg ? parseFlySpeed(arg) : undefined };
  const known = COMMANDS.find((c) => c.name === name);
  return known ? ({ kind: known.name } as Command) : { kind: 'unknown', name };
}

export const HELP_TEXT = `Commands: ${COMMANDS.map((c) => `${c.usage} — ${c.help}`).join(' · ')}`;
export const HOST_ONLY = 'Only the host can use /spectate';
export const MONEY_HOST_ONLY = 'Only the host can use /money';
export const MONEY_USAGE = `Usage: /money <amount> (whole number, 1 to ${MONEY_MAX})`;
export const MONEY_NOT_IN_MATCH = '/money only works during a match';
export const PLAYAS_HOST_ONLY = 'Only the host (or you, in a vs-bot match) can use /playas';
export const ENDGAME_HOST_ONLY = 'Only the host (or you, in a vs-bot match) can use /endgame';
export const PLAYAS_NOT_IN_MATCH = '/playas only works during a match';
export const ENDGAME_NOT_IN_MATCH = '/endgame only works during a match';
export const NOT_IN_PRACTICE = 'Not on the practice range';
export const NOT_IN_REPLAY = 'Not while watching a recording';
export const ENDGAME_ALREADY = 'Sudden death has already started';
export const ENDGAME_OVER = 'The match is already decided';
export const ENDGAME_STARTED = 'Sudden death! The storm is closing in (host command)';
export const FLY_USAGE = `Usage: /flyspeed <m/s> (${FLY_SPEED.min} to ${FLY_SPEED.max}; default ${FLY_SPEED.def})`;
export const flySpeedIs = (v: number) => `Fly speed: ${v} m/s (default ${FLY_SPEED.def}). /flyspeed <${FLY_SPEED.min}-${FLY_SPEED.max}> to change it`;
export const flySpeedSet = (v: number) => `Fly speed set to ${v} m/s`;
export const moneyGiven = (amount: number) => `+$${amount} (host command)`;
export const playingAs = (name: string) => `You are now playing as ${name}`;
export const unknownCommand = (name: string) => `Unknown command /${name}. Type /help for commands.`;

/** What /playas needs from the newest snapshot. */
export type PlayAsPlayer = { id: number; name: string; alive: boolean; isBot: boolean; eliminated?: boolean };

/**
 * /playas target check (the host's / vs-bot side; the worker checks again). You must be spectating: no player of
 * your own (after /spectate, or a spectating host) or yours is out for good; following a living bot.
 */
export function playAsTarget(ownId: number, following: number | null, players: readonly PlayAsPlayer[]): { ok: true; id: number; name: string } | { ok: false; text: string } {
  const own = ownId ? players.find((p) => p.id === ownId) : undefined;
  if (own && !own.eliminated) return { ok: false, text: '/playas works while spectating: /spectate first' };
  if (following === null) return { ok: false, text: '/playas: follow a player first (spectator camera), then /playas' };
  const t = players.find((p) => p.id === following);
  if (!t) return { ok: false, text: '/playas: that player is gone' };
  if (!t.alive) return { ok: false, text: `/playas: ${t.name} is not alive` };
  if (!t.isBot) return { ok: false, text: `/playas: ${t.name} is a person, not a bot` };
  return { ok: true, id: t.id, name: t.name };
}
