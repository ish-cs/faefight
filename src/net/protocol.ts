import type { MoveCmd } from '../sim/movement';
import type { Placement } from '../sim/building';
import type { MapChoice, MapDef } from '../sim/map';
import type { GameSettings } from '../sim/settings';
import type { BuildRequest, Difficulty, PieceKind, PlayerInput, ShopItem } from '../sim/types';
import type { BrainDigest } from '../sim/bots/introspect';
import type { WheelId } from '../sim/emotes';

/**
 * A lobby seat. Seat index = island index = player id - 1 once the match starts, except that a spectating
 * host (spectator: true, seat 0 only) gets no player and every later seat moves down one.
 */
export type Slot =
  | { kind: 'open' }
  /** ready: a guest's Ready toggle (the host is always ready). color: palette index they picked (unique per lobby). */
  /** team: the side they picked for a teams match (lobby.ts seatTeams balances everyone else). */
  | { kind: 'human'; name: string; peerId: string; isHost: boolean; spectator?: boolean; ready?: boolean; color?: number; team?: number }
  | { kind: 'bot'; difficulty: Difficulty; name?: string };

export const MAX_PLAYERS = 8;

/**
 * What a human player sees that the sim doesn't know: their build ghost, the shop/vault panel they have open
 * and the item they hover. Sent to the host ~4 Hz while it changes; the host forwards it only to a dead
 * friend spectating that player (read-only mirror), never into snapshots or replays.
 */
export type ViewExtras = {
  ghost: { kind: PieceKind; x: number; y: number; z: number; rotY: number; ok: boolean } | null;
  panel: 'shop' | 'potions' | 'vault' | null;
  hover: ShopItem | null;
};
export const CHAT_MAX_LEN = 200;

/** Remote client → host. */
export type ClientMsg =
  /** `rejoin`: the token the host gave this browser for its seat (reconnect grace). */
  | { t: 'hello'; name: string; version: number; rejoin?: string; mkey?: string }
  /** Answer to the host's ping (round-trip time for the scoreboard). */
  | { t: 'pong'; n: number }
  /** `ack`: newest snapshot seq decoded (wire.ts delta baseline). */
  | { t: 'input'; input: PlayerInput; cmds: MoveCmd[]; ack?: number }
  | { t: 'preview'; req: BuildRequest; key: number }
  | { t: 'chat'; text: string }
  /** Spectating (dead/eliminated): the player followed, null = free fly. The host only honours it while you're dead. */
  | { t: 'follow'; id: number | null }
  /** Lobby: the guest's Ready toggle. */
  | { t: 'ready'; ready: boolean }
  /** Lobby: the palette colour the guest wants (host refuses one another player picked). */
  | { t: 'color'; color: number }
  /** Lobby, teams mode: the team the guest wants (kept while it has room). */
  | { t: 'team'; team: number }
  /** My ghost / open panel (ViewExtras), for friends spectating me. */
  | { t: 'view'; v: ViewExtras }
  /** Emote / quick-chat wheel pick (sim/emotes.ts); the host rate-limits it to one per 2 s. */
  | { t: 'wheel'; id: WheelId };

/** Host → remote client. */
export type HostMsg =
  /** settings: the host's game settings (read-only for guests). */
  | { t: 'lobby'; slots: Slot[]; you: number; map: MapChoice; settings: GameSettings }
  | { t: 'start'; map: MapDef; playerId: number; island: number }
  /** A NetSnapshot, binary + delta-compressed (wire.ts). */
  | { t: 'snap'; b: ArrayBuffer }
  | { t: 'preview'; result: Placement; key: number }
  | { t: 'chat'; from: string; text: string }
  | { t: 'ping'; n: number }
  /** Brain digest of the bot you're spectating (only while you're dead and following it), ~4 Hz. */
  | { t: 'brain'; d: BrainDigest }
  /** What the human you spectate sees beyond the snapshot (ghost, open panel), ~4 Hz, only while you're dead and following them. */
  | { t: 'view'; id: number; v: ViewExtras }
  /** Connection quality: round-trip ms by seat (null = unknown; the host's own seat is 0) and the host's sim health. */
  | { t: 'net'; rtt: (number | null)[]; host: 'ok' | 'strained' }
  /** Your seat's rejoin token: hello with it after a drop to reclaim the seat from the bot (within the grace period). */
  | { t: 'rejoin'; token: string }
  /**
   * Host migration plan (migration.ts): if the host is lost, seat `seat`'s player takes over and opens room
   * `code`. `key` (the checkpoint key) goes to every guest but the backup, unless the backup is the only guest.
   */
  | { t: 'mplan'; epoch: number; seat: number; code: string; key?: string }
  /** To the backup only: the latest encrypted match checkpoint (checkpoint.ts). */
  | { t: 'ckpt'; epoch: number; b: ArrayBuffer }
  | { t: 'ended'; reason: 'host-left' | 'full' | 'started' | 'version' | 'kicked' | 'flood' };

/** Bump when ClientMsg/HostMsg change shape; host rejects mismatched clients with {t:'ended', reason:'version'}. */
export const NET_VERSION = 68; // 68 (placeholder, steward assigns): bots in the storm on many-cluster maps bridge toward the middle centre a hop at a time (bot behaviour, so replays of older builds re-simulate differently). 67: the vault moves inside the bunker, onto its floor (user design: a low safe at the back wall; item deposits and withdrawals only standing at it inside, remote deposits cash only; the respawn loadout is unchanged, anything stored beyond it stays in the vault to grab by hand; bots of every tier (tier-scaled chance of thinking ahead, vault.stashCharge/stashMed) keep a charge (+ a medkit when the restock won't cover it) stored, bought from the surplus left after the trip's needs (how well a tier judges those needs: vault.stashJudge), and grab it to blow their seal on a trapped respawn; bots off a bridge tip held short of the shore come from fix/bot-deck-end-strand; map + sim rules + bot sim behaviour; placeholder number, the steward sets it in ship order). 60: sudden-death reveal (in sudden death every living rival is in the bot view's `revealed` and remembered as seen, and interest management reveals every living player to every client; bot sim behaviour). 59: host chat commands /playas (take over a living bot seat: recorded op setHuman; the host's lobby seat swaps player ids with that seat) and /endgame (sudden death now: replay op {k:'suddenDeath'}, REPLAY_FORMAT 4; Match.startSuddenDeath; bot view suddenDeathAt = storm start once it began, identical for an ordinary match; no sim change when unused). 58: host-migration checkpoints FFC2 (ids on shared values only, map rebuilt from its seed, alive bots' last views left out: ~23% smaller gzipped; FFC1 still read; no sim change). 57: a rope pull on the floor no longer presses down into it (Rapier refused such steps now and then, read as a wall stall: ground pulls fell short; sim rule), bots sprint a bridge gap wider than nav WALK_GAP (sights down) instead of walking into it (bot sim behaviour). 56: replay 4146f0 fixes (a breakout that runs out credits its kill to the eliminator, via 'seal', so the feed and killcam name them; sim rule. A bot short a needed charge with a full hotbar gives up its least-wanted slot at the shop and holds the buy until it is free; bot sim behaviour). 55: decks are never placed floating (replay de3d3d: a scaffold slides flush onto the support its near-end probe found, any piece support.ts wouldn't count as supported is refused) and a collapse credits a fall only to the breaker whose broken piece held that structure up (sim rules). 54: remote held item (snapshot player `held`: a remote player's selected grenade / smoke / flash / hook launcher, derived from their private hotbar so third-person avatars draw it on every client; wire dict keys held/smoke/flash appended; no sim change). 53: replay 711c27 bot fixes (out-ranged/glint break-LOS in sudden death too, aim.hurtSec answers whoever just hit me, the bot view leaves out loot bags it can take nothing from (lifecycle.canPickUp), drive.sdHold holds cover instead of a dead-end centre bridge in sudden death, sniper.restock buys a box for a dry sniper, heal.fightShield drinks shields mid-fight, drive.tipSec walks back off a bridge tip, a loot bag walked at with no gain is given up a while, a full hotbar gives up its least-wanted slot at the shop for the decks home, the tip walk-back counts a safeDir-held goal walk as idle (rivals in sight out of danger, decks in hand off a bridge goal), safeDir weighs the hurtful drop before calling a dead end; bot sim behaviour). 52: grapple rework (sim rules: hook tip 160 m/s; the pull is direct with arrival braking, eased short hooks, a mild swing, no hold-to-pin, a wall stall lets go, a ledge hop on arrival, release capped at GRAPPLE.flingMax 12; snap event when the bitten piece breaks; shared aim rule grappleAim.ts: lock-on near the crosshair, ledge tops, just-over-the-edge rays, also the bots' castHook); bots time a jump release near the anchor only onto a ledge top with ground to slide out on. 51: grenades go off on first contact (frag / smoke / flash: floor, wall, piece, player, sea; THROW.fuseSec 5 s fallback) + hold-to-charge throws (input throwPower 0..1 → THROW.minSpeed..maxSpeed, maxSpeed 25 m/s: full charge ~41 m aimed 10° up on flat ground); bots throw charged lobs (util.lobPitch), per-fight smoke/flash cap (util.capN/capSec), no crossing smoke onto open water (util.seaSmoke), frag lobs never clip cover near the thrower (util.nadeSafeM). Sim rules + bot sim behaviour (renumbered 49/50 → 51 in ship order). 50: sniper balance ($800, 0.6 rps, scoped 0.10° / walking ~1.8°, bloom perShot 7 at 3.5°/s, 6° kick, glint 4°/15°; bots: scopeAim/steadySec retune + sniper.settleDeg waits for the crosshair to settle; sim rules + bot sim behaviour). 49: bot strategic intent (bots/intent.ts: rule commander in shadow mode by default, BrainDigest.intent "Plan:" line on the brain wire; replay op {k:"intent"}, REPLAY_FORMAT 3; no sim behaviour change; renumbered 51 → 49 in ship order). 48: bot discipline (PRO: own plugged/sealed doorway caps offence, time-boxed (discipline.debtSec); charge trip; bank before risk; cheap seal kit while camping; no walking into a bridge gap (discipline.gapCheck); bot sim behaviour). 47: bots look where they walk when not engaging (gaze.ts: path view with drift and glances; eyes on an enemy before it is in gun range, on a fight goal, when threatened, or a short first look; bot sim behaviour). 46: sniper rifle (WeaponKind 'sniper' appended to the wire dict and replay codec, SNIPER_AMMO, scope glint rule; bots buy/scope/steady/react to glints; sim rules + bot sim behaviour; renumbered 47 → 46 in ship order). 45: bots unstick (bot sim behaviour): low hp at home ignores only a foe across the water out of gun range, a live barrel's berth only in danger and a side-step round it, a center-marooned bot walks to its hook launch spot / holds and farms the center gold (drive.strandedSec), nav walks a bridge end up to HOP_UP and bots hop a low piece in the way, lane pick follows the deck underfoot, a bot up on a stack steps off to reach its vault, and a bot shoots out a wall standing across its finished bridge's start (renumbered 44 → 45 in ship order). 44: bots shoot through a trapped rival's bunker firing slits and a trapped Hard/PRO shoots a sieger out through its own slit (bots/slit.ts, drive.slitShoot/slitOut; bot sim behaviour). 43: smoke grenades + flashbangs (inventory smokes/flashes, input throwUtil, projectile kinds 3/4, snapshot `smokes`, player `blind`, events 'smoke'/'flash'; sim rules) and bots that buy/throw/react to them (bots/utilityPlan.ts; renumbered 45 → 43 in ship order). 42: bots break line of sight when a rifle out-ranges them across water and buy a rifle after it (strength.outranged, Hard/PRO; bot sim behaviour; 42 and 43 are taken by other branches). 41: bots hunt a sealed-out rival they can't walk to (drive.huntSeenSec; bridge/hook to where they stand), skip 'defend' when sealed out with no walk home, and blow a soft plug with a charge when gunless (bot sim behaviour). 40: breakout clock only inside the bunker walls (escaped only past exitRadius or when the seal breaks) + final-circle centre sweep (sim rules); bots stop jittering in place (held flee threat/fight foe/cover, radial hysteresis, held goal noise, deck lane fixes) and keep the rocket out between torch shots (bot sim behaviour). 39: bots carry a metal seal kit (drive.hardKit: Hard/PRO) and siegers add a second wall to a soft plug (drive.reinforceHp: Medium+), rich bots buy the vault level on the shop trip (vault.upgradeNear); bot sim behaviour. 38: bots shop for a seal kit before attacking an unsealed rival (drive.kitlessAttack), goal bans hold through storm prep except bridge/shop (bot sim behaviour). 37: sudden-death doorway barriers (snapshot `barrierAt`, event `allSealed`, no per-bunker sealed events in sudden death); bots fight from inside instead of pushing into a slab. 36: storm endgame bots (leave for the center by drive.stormLead, bridge from any island, buy decks at any reachable shop; bot sim behaviour); 35: respawn 5 → 10 s, dying with your bunker sealed (or in sudden death) eliminates on the spot (eliminated event reason); 34: bot heals r6 (Easy heals later and never mid-fight, PRO restocks a medkit when low, PRO mid-fight heal line 35; bot sim behaviour); 33: vault overhaul (shops pay from the vault, restock loadout on respawn, VaultAction.loadout; sim rules); 32: grapple reach per map = min(26, narrowest island gap - 8) (harbor 26 m, yard 18 m; was 40: lay a few decks before hooking over), bridge gaps <= 1.5 m walkable for bots (sim rules); 31: rocket jump (own rocket max 25 dmg + launch impulse, soft landing; sim rules); 30: elimination rewards (spoils of war, victory surge, 'elimination' event; player surgeUntil/bounty; stats elims/assists/spoils). 29: environmental kill credit (drown/fall/storm soon after a player hurt you or broke your floor is their kill; sim rule); 28: grapple cooldown 0.5 s (miss 0.2 s), rockets x1.5 player damage (sim rules); 27: ramps are thin sloped slabs, open underneath (collider change) + builds carry the move seq they were checked after (fall-through fix); 26: everyone starts with a pistol in hand (sim rule); 25: gameplay props (snapshot `props`, wire keys pr/p/q appended) on top of 24 (main: stranded bots)
