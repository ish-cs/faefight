import type { CenterIsland, DockDef, IslandLayout, StaticBox } from '../map';
import type { Placement } from '../building';
import type { PieceKind, PieceState, PlayerState, SmokeCloud, StormSnap, TrapNet, TrapRequest, TurretNet, TurretRequest, Vec3 } from '../types';
import type { TrapPlacement } from '../traps';
import type { TurretPlacement } from '../turrets';

/** Public status of every other player (what a human would know from the HUD). */
export type OtherStatus = {
  id: number; island: number; alive: boolean; eliminated: boolean; respawnAt: number | null;
  /** Kills so far (scoreboard). */
  kills: number;
  /** Trapped in their sealed bunker, the breakout clock running (scoreboard status). */
  trapped?: boolean;
  /** What eliminating them would pay right now (scoreboard bounty, sim/elimination.ts bountyOf). */
  bounty?: number;
};

/**
 * A teammate (teams match): shared team info, like the through-walls teammate markers a human sees. `hurtAt`/`hurtBy`:
 * the last time an enemy hurt them and who (-Infinity / null: not lately). `target`: the rival their bot is going after
 * (null for a human or none); `defender`: their bot is the team's home defender.
 */
export type AllyStatus = {
  id: number; island: number; isBot: boolean; alive: boolean; eliminated: boolean; pos: Vec3; hp: number;
  hurtAt: number; hurtBy: number | null; target: number | null; defender: boolean;
};
/** An enemy a teammate can see right now (shared sighting: remembered, never shot at through walls). */
export type TeamSighting = { id: number; pos: Vec3; hp: number; armed: boolean };

/** A hit I took: the damage indicator says how much, the kill cam / direction says who. */
export type HurtEvent = { t: number; by: number | null; amount: number };
/** A shot whose tracer I could see (fired within sight range of me). */
export type ShotSeen = { t: number; by: number; from: Vec3; to: Vec3 };
/** Kill feed line. */
export type FeedLine = { t: number; killer: number | null; victim: number };

/**
 * Everything a bot may know when deciding its next input. Built by Match each tick.
 * `enemies` holds only enemies the bot can currently see (alive, line of sight from its eye).
 */
/**
 * Big maps: bridge scans every bot's Nav shares (they depend only on the lane and the world, not on who asks), kept
 * by the Match so checkpoints carry it. `bridges` is this tick's (tick = the Match's tickNo).
 */
export type NavShare = {
  tick: number;
  frontiers: Map<string, { at: number; f: { s: number; complete: boolean } }>;
  bridges: Map<number, { from: number; to: number; origin: Vec3; dir: Vec3; length: number } | null>;
};

export type BotView = {
  /** Big maps: the shared bridge-scan cache (absent ≤8 players: each bot scans for itself, as before). */
  navShare?: NavShare;
  now: number;
  /** Smoke clouds hanging now (public: anyone sees them; utility.ts). Absent when none. */
  smokes?: SmokeCloud[];
  /** I'm flashbanged right now (utility.ts isBlind): `enemies` is empty, I can't make anyone out. */
  blind?: true;
  self: PlayerState;
  enemies: PlayerState[];
  /** Every other player not on my team (free-for-all: everyone else). */
  others: OtherStatus[];
  /** Teams match only: my teammates (absent in free-for-all). */
  allies?: AllyStatus[];
  /** Teams match only: enemies my teammates see right now. */
  teamSeen?: TeamSighting[];
  /**
   * Sudden death only: every living rival, wherever they are (the sudden-death reveal: everyone is outlined through
   * walls on every screen, so bots know it too). Remembered like a sighting, never shot at through walls.
   */
  revealed?: TeamSighting[];
  map: IslandLayout[];
  /** Neutral center island and what its bonus stations hold (absent in hand-made test views). */
  center?: { island: CenterIsland; gold: number; bags: number; steel: number };
  /** Many-cluster maps: every centre island (MapDef.centers); `center` is my own cluster's. Walk graph nodes. */
  centers?: CenterIsland[];
  /** Built-in indestructible cover (obstacles for walking). */
  statics?: StaticBox[];
  pieces: PieceState[];
  /** Uncollected cash sitting at each island's generator, indexed by island. */
  generators: number[];
  /** Generator level (1-4) of each island, indexed by island (public: shown on each generator). */
  genLevels?: number[];
  /** Whether each island's bunker is currently sealed, indexed by island. */
  sealed: boolean[];
  /** Hits against me in the last few seconds. */
  hurt: HurtEvent[];
  /** Tracers seen in the last few seconds (my own shots excluded). */
  shots: ShotSeen[];
  /** Kill feed, last ~30 s. */
  feed: FeedLine[];
  /**
   * Standing barrels / propane tanks / supply crates (map props, public: everyone sees them). `fusing`: about to
   * blow. `radius`: blast radius (0 for crates). Absent in hand-made test views.
   */
  hazards?: { id: number; kind: 'barrel' | 'propane' | 'crate'; pos: Vec3; center: Vec3; radius: number; fusing: boolean }[];
  /**
   * Gameplay props (crates, drums, IBC tanks, reels, tyres; props.ts) where they are now, as footprints: centre,
   * radius, and the top's height. Too tall to step over ones are walked round (Nav), not shoved along the way.
   * A function (worked out when asked; kept out of match checkpoints). Absent in hand-made views.
   */
  props?(): { pos: Vec3; r: number; top: number }[];
  /** Enemies (ids, in `enemies`) whose body is hidden behind a prop but whose head shows over it. */
  peeking?: number[];
  /** Wooden pier sections still standing (public: anyone sees them); explosions break them. Absent in hand-made views. */
  docks?: readonly DockDef[];
  /** Clear line of fire from my eye to this point (bullets pass firing slits)? */
  clearShot?(to: Vec3): boolean;
  /**
   * A grappling hook's ray from my eye along `dir` (unit): where it would catch (GRAPPLE.range max; firing slits
   * block it), and the player it would hit, if any. Absent in hand-made test views.
   */
  castHook?(dir: Vec3): { point: Vec3; dist: number; player: number | null } | null;
  /** This map's hook reach (map.ts grappleRange); absent: GRAPPLE.range. */
  hookRange?: number;
  /** Positions of loot bags within sight range. */
  loot: Vec3[];
  waterY: number;
  /** Burning pieces and ground fires as circles to stay out of (absent in hand-made test views). */
  fires?: { pos: Vec3; r: number }[];
  suddenDeath: boolean;
  /**
   * Sudden-death storm as anyone sees it on screen: ring centre/radius, how fast it closes (m/s), and the
   * telegraphed lightning strikes. Absent/null before sudden death.
   */
  storm?: (StormSnap & { rate: number }) | null;
  /** Match time sudden death begins (host setting; default LIFECYCLE.suddenDeathAt). */
  suddenDeathAt?: number;
  /** Potion seller positions (anyone may buy there). */
  potionShops?: Vec3[];
  /** Top surface y under (x, z) (land, piece or scaffold), or null over open water. */
  groundAt(x: number, z: number): number | null;
  /** Would this build request succeed for this bot right now (snap applied by caller)? */
  canPlace(kind: PieceKind, pos: Vec3, rotY: number): Placement;
  /** Spike traps within sight range (they're in plain view). Absent in hand-made test views. */
  traps?: TrapNet[];
  /** Would this spike trap go here for this bot right now (from `from`, default where it stands)? Absent in hand-made test views. */
  canTrap?(req: TrapRequest, from?: Vec3): TrapPlacement;
  /** Sentry turrets within sight range (TurretNet; hp rounded up). Absent in hand-made test views. */
  turrets?: TurretNet[];
  /** Would a turret go here (on this bot's own island)? `from`: where the bot would stand (default: here). */
  canTurret?(req: TurretRequest, from?: Vec3): TurretPlacement;
};
