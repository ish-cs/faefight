import { buyAt, collect, isHomeOnly, mergeInventory, emptyInventory, grantStartPistol, startMedkit, tickGenerator, tickHealing, vaultTransfer } from './economy';
import { damagePiece, snapPlacement, validatePlacement, type Placement } from './building';
import { applyPlayerDamage, placeCharge, projectiles, throwGrenade, throwUtility, tickExplosives, tickReload, tryFire, tryReload, eyePos, type CombatCtx, type Explosive } from './combat';
import { BUILD, DT, ECONOMY, TICK_HZ, VAULT_INTEREST_SEC, GRAPPLE, LIFECYCLE, MAP, PIECES, PLAYER, POTIONS, SHIELD_MAX, SEAL, STORM, WEAPONS } from './constants';
import { equippedFor, isGunItem, swapSlots, syncFromInventory, takeOut, validSlot } from './hotbar';
import { payInterest, sanitizeLoadout, upgradeVault, vaultMove, vaultSpec } from './vault';
import { dropBarriers } from './barriers';
import { canPickUp, envKiller, islandSealed, killPlayer, sealPieces, newMatchState, tickLifecycle, type MatchStateCore, enterSuddenDeath } from './lifecycle';
import { MAX_MAP_PLAYERS, buildMapDef, clusterOf, grappleRange, mapCenters, spawnYaw, type IslandLayout, type MapDef, type DockDef } from './map';
import { collectGold, collectSupply, inShieldWell, newCenterState, refillShield, tickCenter, type CenterState } from './center';
import { Cosmetics } from './cosmetics';
import { Docks, overDock } from './docks';
import { Hazards, isExplosive, type HazardHost } from './hazards';
import { HAZARD, HEAD } from './constants';
import { Fire, fireZones, type FireCtx } from './fire';
import { Traps, validateTrap } from './traps';
import { Turrets, validateTurret } from './turrets';
import { DoorwayTracker } from './seal';
import { bountyOf, newElimLedger, resolveEliminations, type ElimLedger } from './elimination';
import { potionShopsAt, speedMult, startDrink, tickPotions } from './potions';
import { clearGrapple, fireGrapple, tickGrapple, type GrappleCtx } from './grapple';
import { grappleAim } from './grappleAim';
import type { MatchApi, MatchSetup } from './matchApi';
import { Physics, type RayHit } from './physics';
import { PropSim } from './props';
import { HitboxHistory, LAG_COMP, rayPlayer } from './lagComp';
import { newMoveState, stepMove, type MoveCmd } from './movement';
import { adsMoveCmd, adsSpeed } from './gunplay';
import { unsupportedPieces, TOUCH_EPS } from './support';
import { addStrike, inZonePhase, localStorm, newStorm, stormCenterOf, stormShrinkSec, stormRate, stormSnap, tickStorm } from './storm';
import { newPlayer } from './player';
import { MatchStats } from './stats';
import { PracticeRange, practiceMapDef, type PracticeCmd } from './practice';
import { isPlaceholderBotName, nickname } from './names';
import type { AllyStatus, BotView, FeedLine, NavShare, HurtEvent, ShotSeen, TeamSighting } from './bots/view';
import { Bot } from './bots/bot';
import { Banter } from './bots/banter';
import { QUIP_SHOW_SEC, WheelLimiter, emoteEnd, isEmoteId, isQuipId, isWheelId, type WheelId } from './emotes';
import type { BotBrainInfo, BuildRequest, Difficulty, Inventory, MatchEvent, PieceKind, PieceState, PlayerInput, PlayerState, PotionShop, SmokeCloud, Snapshot, Vec3, WeaponKind } from './types';
import { isBlind, smokeBlocks, tickBlind, tickSmokes } from './utility';
import { NO_INPUT } from './types';
import { clampSettings, resolveColors, type GameSettings } from './settings';
import { TEAM_COLORS, isAlly, islandOrder, resolveTeams, sealBlocker } from './teams';
import { clone, dist, dist2D, forward, norm, rotateY, sub, v3 } from './vec';
import { mulberry32, type Rng } from './rng';
import { deepClone } from './replay/clone';
import { isStrategicIntent, type StrategicIntent } from './bots/intent';

/** currentTarget / teamDefender: what a bot tells its teammates (teams match; bots/bot.ts). */
export type BotBrain = { think(view: BotView): PlayerInput; readonly currentTarget?: number | null; readonly teamDefender?: boolean; setIntent?(i: StrategicIntent): void };
export type MatchOptions = { makeBot?: (id: number, difficulty: Difficulty, rng: () => number) => BotBrain };

const MAX_PITCH = 1.4;
/** Big maps: bots farther than this (m) from every human think every BOT_LOD_EVERY ticks. */
const BOT_LOD_FAR = 120;
const BOT_LOD_EVERY = 8;
const BOT_LOD_FIGHT = 2;
const SIGHT_RANGE = 120;
/** How long hits/tracers stay in a bot's short-term memory, and how long the kill feed is. */
const RECENT_SEC = 4;
const FEED_SEC = 30;

const add3 = (o: Vec3, d: Vec3, t: number): Vec3 => v3(o.x + d.x * t, o.y + d.y * t, o.z + d.z * t);

export class Match implements MatchApi {
  private s: MatchStateCore;
  private tickNo = 0;
  private events: MatchEvent[] = [];
  private explosives: Explosive[] = [];
  /** Smoke clouds hanging now (utility.ts). */
  private smokes: SmokeCloud[] = [];
  /** End-screen totals (damage, seals, pieces, cash, longest life). */
  private stats = new MatchStats();

  private bots = new Map<number, BotBrain>();
  /** Big maps: what each far bot keeps doing between its thinks (tick, BOT_LOD_EVERY). */
  private botHeld = new Map<number, PlayerInput>();
  /** Far bots (big maps): the tick each next thinks on (plain data: fork() and checkpoints carry it). */
  private botNext = new Map<number, number>();
  /** Events from debug actions taken between ticks, emitted with the next tick. */
  private debugEvents: MatchEvent[] = [];
  private rng: Rng;
  private makeBot?: MatchOptions['makeBot'];
  private sealed: boolean[];
  /** Elimination credit bookkeeping (elimination.ts): plain data, so fork() and checkpoints carry it. */
  private elim: ElimLedger;
  private sealDirty = true;
  /** Sim time the sudden-death doorway barriers dropped (barriers.ts); null before. */
  private barrierAt: number | null = null;
  private doors: DoorwayTracker;
  private supportDirty = false;
  /**
   * Pieces players broke since the last collapse pass, with the pieces that touched each one: whatever collapses in a
   * structure one of them held up is that breaker's too (kill credit); a collapse they didn't cause is nobody's.
   */
  private broken: { by: number; touching: number[] }[] = [];
  private kills: { victim: number; killer: number | null }[] = [];
  private ctx: CombatCtx;
  /** Grappling hooks' view of this match (grapple.ts); bound like ctx. */
  private grappleCtx!: GrappleCtx;
  /** This map's grappling hook reach (map.ts grappleRange). */
  readonly hookRange: number;
  /** Public recent history a human would have on screen: hits, tracers, kill feed, scoreboard. */
  private hits: (HurtEvent & { target: number })[] = [];
  private shots: ShotSeen[] = [];
  private feed: FeedLine[] = [];
  readonly map: IslandLayout[];
  private center: CenterState = newCenterState();
  /** Many-cluster maps: the stations of centres 1.. (centre 0's are `center`). */
  private moreCenters: CenterState[] = [];
  private cosmetics: Cosmetics;
  /** Explosive barrels / propane tanks and lootable crates (hazards.ts). */
  private hazards: Hazards;
  /** Wooden pier sections explosions break (docks.ts). */
  private docks: Docks;
  /** Every pier section of this map, standing or not (the invariant checker's support rule needs them). */
  get dockDefs(): readonly DockDef[] { return this.docks.defs; }
  /** Bound to ctx: rebuilt by rebind(), never saved. */
  private hazardHost!: HazardHost;
  private hazardSeed: number;
  /** Spike traps players placed (traps.ts). */
  private traps = new Traps();
  /** Sentry turrets players placed (turrets.ts). */
  private turrets = new Turrets();
  /** Burning pieces and ground fires (sim/fire.ts). */
  private fire: Fire;
  private fireCtx: FireCtx;
  /** Tier A gameplay props (dynamic bodies); null on a map without any. */
  private props: PropSim | null;
  /** Potion sellers: the NPC on the center island. */
  potionShops: PotionShop[];
  /** Recent player hitboxes, and the time the shot being resolved right now is rewound to (lagComp.ts). */
  private history = new HitboxHistory();
  private rewindT: number | null = null;
  /** Per player: a build request waiting for the busy time from the last placement to end (see applyInput). */
  private queuedBuild = new Map<number, { req: BuildRequest; until: number }>();
  /** Teams: enemy ids each bot saw on its last think (shared with its teammates, teamView). */
  private sightings = new Map<number, number[]>();
  /**
   * Snapshots are deep copies by default (callers may keep or mutate them). The worker turns this off:
   * postMessage copies the snapshot anyway, synchronously, so the extra copy is pure cost.
   */
  cloneSnapshots = true;
  /** Lag-compensated shots resolved so far, and the total rewind (tests/debug). */
  lagStats = { shots: 0, rewindSec: 0 };
  /** Emote / quick-chat wheel: requests waiting for the next tick, the per-player cooldown, bots' winner emote. */
  private wheelQueue: { id: number; what: WheelId }[] = [];
  private wheelLimit = new WheelLimiter();
  private banter: Banter;
  /** Practice range (MatchSetup.practice); null in every real match. */
  private practice: PracticeRange | null = null;

  /** Host's rules for this match (clamped; defaults = today's constants). */
  readonly settings: GameSettings;

  private constructor(readonly def: MapDef, private physics: Physics, setup: MatchSetup, opts: MatchOptions) {
    const map = def.islands;
    this.map = map;
    this.settings = clampSettings(setup.settings);
    def.settings = { ...this.settings };
    // Teams (teams.ts): sides resolved from the lobby picks; teammates get neighbouring islands and their team's colour.
    const teams = setup.practice ? setup.players.map(() => undefined) : resolveTeams(setup.players.map((p) => p.team), this.settings.teamMode);
    const islandOf = islandOrder(teams);
    const picked = resolveColors(setup.players.map((p) => p.color));
    def.colors = map.map(() => 0);
    islandOf.forEach((isl, i) => { def.colors![isl] = teams[i] === undefined ? picked[i] : TEAM_COLORS[teams[i]!]; });
    this.cosmetics = new Cosmetics(def.cosmetics);
    this.hazards = new Hazards(def.hazards);
    this.hookRange = grappleRange(map);
    this.docks = new Docks(def.docks ?? []);
    this.hazardSeed = setup.seed ?? 1;
    this.fire = new Fire(def, setup.seed ?? 1, () => this.s.nextId++);
    this.props = def.props?.length ? new PropSim(physics, map, def.center, def.props, DT, def.centers) : null;
    this.potionShops = potionShopsAt(mapCenters(def).map((c) => c.potionShop));
    this.moreCenters = mapCenters(def).slice(1).map(() => newCenterState());
    this.s = newMatchState(map, setup.seed ?? 1);
    this.s.waterY = def.waterY;
    // Many-cluster maps: the storm starts as a circle round each cluster (storm.ts), ending on centre 0 (the middle).
    const cs = mapCenters(def);
    this.s.stormCenter = cs.length > 1
      ? { ...stormCenterOf(def.center), zones: cs.map((c) => ({ x: c.center.x, z: c.center.z })),
        zoneR: Math.max(...map.map((i) => dist2D(i.center, cs[clusterOf(i)].center) + i.radius)),
        zoneIn: Math.max(...map.map((i) => dist2D(i.center, cs[clusterOf(i)].center))) }
      : stormCenterOf(def.center);
    // Many-cluster maps: the storm starts first (cluster circles, then the merge ring) with respawns still on, and
    // sudden death (no respawn, bunkers sealed) comes once the merge ring is STORM.clusterSdAt of the way closed, so
    // the cluster winners meet before the no-respawn finale. The default: storm at STORM.clusterStormAt; a sudden
    // death time the player picked is kept (the storm then starts that much earlier, not before STORM.clusterStormMin).
    if (cs.length > 1 && !setup.practice) {
      const st = newStorm(map, this.s.stormCenter, 0, setup.seed ?? 1);
      const lead = Math.round((st.zoneSec ?? 0) + STORM.clusterSdAt * stormShrinkSec(st));
      const picked = this.settings.suddenDeathSec !== LIFECYCLE.suddenDeathAt;
      this.stormAt = picked ? Math.max(STORM.clusterStormMin, this.settings.suddenDeathSec - lead) : STORM.clusterStormAt;
      this.settings = { ...this.settings, suddenDeathSec: this.stormAt + lead };
      def.settings = { ...this.settings };
    }
    this.sealed = map.map(() => false);
    this.elim = newElimLedger(map.length);
    this.doors = new DoorwayTracker(map.map((isl) => isl.bunker));
    const rng = mulberry32(setup.seed ?? 1);
    this.rng = rng;
    this.makeBot = opts.makeBot;
    this.banter = new Banter(mulberry32(((setup.seed ?? 1) * 40503) ^ 0x2c1b3c6d));
    // Bot seats with a placeholder name ("Bot (hard)") get a human-looking nickname; a separate stream so
    // names don't shift the bots' own random choices.
    const nameRng = mulberry32(((setup.seed ?? 1) * 2654435761) ^ 0x5bd1e995);
    const taken = new Set(setup.players.filter((c) => !(c.isBot && isPlaceholderBotName(c.name))).map((c) => c.name.toLowerCase()));
    setup.players.forEach((cfg, i) => {
      const id = i + 1;
      const name = cfg.isBot && isPlaceholderBotName(cfg.name) ? nickname(nameRng, taken) : cfg.name;
      const isl = islandOf[i];
      const p = newPlayer(id, name, cfg.isBot, isl, map[isl].spawn, this.settings.startCash);
      if (teams[i] !== undefined) p.team = teams[i];
      grantStartPistol(p);
      p.yaw = spawnYaw(map[isl].bunker, p.pos);
      p.pitch = 0;
      this.s.players.set(id, p);
      physics.addPlayer(id, p.pos);
      if (cfg.isBot && opts.makeBot) {
        this.bots.set(id, opts.makeBot(id, cfg.difficulty ?? 'medium', rng));
      }
    });
    this.ctx = this.makeCtx();
    this.fireCtx = { ...this.ctx, cosmetics: this.cosmetics };
    this.hazardHost = { ctx: this.ctx, loot: this.s.loot, seed: this.hazardSeed };
    this.grappleCtx = this.makeGrappleCtx();
    if (setup.practice) {
      this.s.practice = true;
      this.practice = new PracticeRange({ s: this.s, physics: this.physics, removePiece: (id) => this.ctx.onPieceDestroyed(id) }, 1);
    }
  }

  /**
   * Re-create everything bound to this instance (combat/fire callbacks, fire's piece-id source) after the
   * match was copied: fork() and checkpoint restore (net/matchCheckpoint.ts).
   */
  rebind(): void {
    // A checkpoint saved before the big-map fields existed restores without them (no constructor runs; ≤10-player maps
    // never need more than these defaults).
    this.botHeld ??= new Map();
    this.botNext ??= new Map();
    this.moreCenters ??= [];
    this.footCache ??= null;
    this.navShare ??= { tick: -1, frontiers: new Map(), bridges: new Map() };
    this.stormAt ??= null;
    this.viewPiecesKey ??= '';
    this.viewPiecesList ??= [];
    this.ctx = this.makeCtx();
    this.fireCtx = { ...this.ctx, cosmetics: this.cosmetics };
    this.hazardHost = { ctx: this.ctx, loot: this.s.loot, seed: this.hazardSeed };
    this.grappleCtx = this.makeGrappleCtx();
    this.fire.nextId = () => this.s.nextId++;
  }

  private makeGrappleCtx(): GrappleCtx {
    const s = this.s, physics = this.physics;
    return {
      players: s.players,
      pieces: s.pieces,
      get waterY() { return s.waterY; },
      range: this.hookRange,
      // The rope never threads a firing slit; aimed at players it is lag-compensated like a shot.
      cast: (o, d, max, shooter) => (this.rewindT === null ? physics.raycast(o, d, max, shooter, false) : this.rewoundRay(o, d, max, shooter, this.rewindT, false)),
      clear: (a, b) => {
        const d = sub(b, a), l = Math.hypot(d.x, d.y, d.z);
        return l < 1e-6 || physics.raycastStatic(a, norm(d), l, false) === null;
      },
      down: (x, y, z, maxDrop) => physics.probeDown(x, y, z, maxDrop, undefined, true),
      // Lock-on sees players where the shooter saw them (lag compensation, as the cast does).
      seen: (q) => (this.rewindT === null ? q.pos : this.history.at(this.rewindT, q.id, v3())),
    };
  }

  /** Combat's view of this match (callbacks bound to this instance: rebuilt by fork). */
  private makeCtx(): CombatCtx {
    const physics = this.physics;
    return {
      physics,
      players: this.s.players,
      pieces: this.s.pieces,
      explosives: this.explosives,
      smokes: this.smokes,
      nextId: () => this.s.nextId++,
      onPieceDestroyed: (id, by) => {
        const pc = this.s.pieces.get(id);
        if (pc && by !== null && by !== undefined) {
          this.creditFloor(by, this.s.time, (p) => onPiece(pc, p.pos));
          this.broken.push({ by, touching: touchingPieces(physics, pc) });
        }
        this.s.pieces.delete(id);
        physics.removePiece(id);
        this.sealDirty = true;
        this.supportDirty = true;
      },
      grounded: (id) => this.s.players.get(id)?.mv?.grounded ?? false,
      onKnockback: (id, dv, rocketJump) => {
        // The movement model keeps momentum (fully in the air, braking on the ground), so a blast is just a
        // velocity change; an upward one lifts you off the ground (rocket jump).
        const p = this.s.players.get(id);
        if (!p) return;
        p.vel.x += dv.x; p.vel.z += dv.z;
        p.vel.y = Math.max(p.vel.y, 0) + dv.y;
        if (dv.y > 0 && p.mv) { p.mv.grounded = false; p.mv.airTime = 1; }
        if (rocketJump && dv.y > 0) p.rocketJumpAt = this.s.time;
      },
      castShot: (o, d, max, shooter) => (this.rewindT === null ? physics.raycast(o, d, max, shooter, true) : this.rewoundRay(o, d, max, shooter, this.rewindT)),
      onKill: (victim, killer, cause) => {
        // A fatal fall or the storm soon after a player hurt them or broke their floor: that player's kill ("X via fall").
        const world = cause === 'fall' || cause === 'storm' || cause === 'lightning';
        const credit = killer === null && world ? envKiller(this.s, this.s.players.get(victim)!, this.s.time) : null;
        if (credit !== null) killer = credit;
        this.kills.push({ victim, killer });
        // Only environment causes go on the kill event (death recap / feed); weapon kills are told by the killer.
        const env = (killer === null || credit !== null) && (cause === 'storm' || cause === 'lightning') ? cause : undefined;
        // A barrel / tank someone set off: the feed says "X via barrel".
        const via = credit !== null ? cause : cause === 'barrel' || cause === 'propane' || cause === 'trap' || cause === 'turret' ? cause : undefined;
        this.events.push(...killPlayer(this.s, physics, victim, this.s.time, false, killer, env, via, this.map));
      },
      // Spike traps and sentry turrets ride the hazard hooks with negative ids (bullets and fists stop at the
      // nearest of them; entity ids are unique, so a negative id is one or the other).
      castHazard: (o, d, max) => {
        const h = this.hazards.ray(o, d, max);
        const t = this.traps.ray(o, d, h ? h.dist : max);
        const u = this.turrets.ray(o, d, t ? t.dist : h ? h.dist : max);
        return u ? { id: -u.id, dist: u.dist } : t ? { id: -t.id, dist: t.dist } : h;
      },
      hitHazard: (id, amount, source, by, now, at) => (id < 0
        ? this.turrets.list.some((u) => u.id === -id) ? this.turrets.damage(-id, amount, by, now) : this.traps.damage(-id, amount, by, now)
        : this.hazards.damage(this.hazardHost, id, amount, source, by, now, at)),
    };
  }

  static async create(
    setup: MatchSetup,
    opts: MatchOptions = { makeBot: (id, difficulty, rng) => new Bot(id, difficulty, rng) },
  ): Promise<Match> {
    const n = setup.players.length;
    if (setup.practice) {
      if (n !== 1 || setup.players[0].isBot) throw new Error(`Match.create: practice needs exactly one human player, got ${n}`);
      const def = practiceMapDef(setup.seed ?? 1);
      return new Match(def, await Physics.create(def), setup, opts);
    }
    if (n < 2 || n > MAX_MAP_PLAYERS) throw new Error(`Match.create: need 2..${MAX_MAP_PLAYERS} players, got ${n}`);
    const def = buildMapDef(n, setup.map ?? 'harbor', setup.seed ?? 1);
    return new Match(def, await Physics.create(def), setup, opts);
  }

  /** Ticks run so far (the next snapshot's tick is this + 1). */
  get tickCount(): number { return this.tickNo; }

  humanIds(): number[] {
    return [...this.s.players.values()].filter((p) => !p.isBot).map((p) => p.id);
  }

  /**
   * An independent copy of the whole match as of now (state, bots' minds, rng, collision world): ticking
   * both with the same inputs gives the same snapshots. Replay checkpoints for fast seeking.
   */
  fork(): Match {
    const physics = this.physics.clone();
    const m = Object.create(Match.prototype) as Match;
    const memo = new Map<unknown, unknown>([[this, m], [this.physics, physics]]);
    if (this.props) memo.set(this.props, this.props.clone(physics));
    const self = this as unknown as Record<string, unknown>, copy = m as unknown as Record<string, unknown>;
    for (const k of Object.keys(self)) if (k !== 'ctx' && k !== 'fireCtx' && k !== 'hazardHost' && k !== 'grappleCtx') copy[k] = deepClone(self[k], memo); // rebind() rebuilds them
    m.rebind();
    return m;
  }

  /** Free the native collision world (headless/replay matches; never garbage collected otherwise). */
  dispose(): void {
    this.physics.dispose();
  }

  /**
   * moves: per human player, the movement commands to apply this tick (client-numbered, for
   * prediction/reconciliation). A player without an entry moves one step from its PlayerInput.
   */
  tick(inputs: Map<number, PlayerInput>, moves?: Map<number, MoveCmd[]>): Snapshot {
    const now = this.s.time + DT;
    this.s.time = now;
    this.tickNo++;
    // Debug kills between ticks land in this tick's events (kill feed, killcam), not lost.
    this.events = this.debugEvents;
    this.debugEvents = [];
    this.applyWheel(now);
    this.practice?.before();

    // Big maps (more than 8 players): a bot far from every human thinks every BOT_LOD_EVERY ticks (staggered by id)
    // and holds its last move/aim/fire in between. ≤8 players: every bot thinks every tick, as before.
    const lod = this.map.length > 8;
    const humans = lod ? [...this.s.players.values()].filter((o) => o.alive && !this.bots.has(o.id)) : [];
    for (const p of this.s.players.values()) {
      const cmds = this.bots.has(p.id) ? undefined : moves?.get(p.id);
      if (!p.alive) {
        // Dead: commands are consumed (acked) but do nothing.
        if (cmds?.length) (p.mv ??= newMoveState()).ack = cmds[cmds.length - 1].seq;
        if (p.emote) delete p.emote;
        // The restock loadout is edited on the death screen too (it acts on the coming respawn).
        const di = inputs.get(p.id);
        if (di) this.setLoadout(p, di);
        if (p.hook || p.mv?.pull) clearGrapple(this.grappleCtx, p, now);
        continue;
      }
      const bot = this.bots.get(p.id);
      // No input from a human (none sent yet, e.g. right after spawning): do nothing, but keep looking where
      // they look (the spawn facing), not at yaw 0.
      const held = bot && lod ? this.botHeld.get(p.id) : undefined;
      const skip = held !== undefined && this.tickNo < (this.botNext.get(p.id) ?? 0)
        && humans.every((h) => Math.hypot(h.pos.x - p.pos.x, h.pos.z - p.pos.z) > BOT_LOD_FAR);
      let input = skip ? held! : bot ? bot.think(this.botView(p)) : this.practice?.isDummy(p.id) ? this.practice.inputFor(p, now) : inputs.get(p.id) ?? { ...NO_INPUT, yaw: p.yaw, pitch: p.pitch };
      // Bots only emote once the match is decided (Banter): then one stands still for it unless it wants to
      // shoot (which ends the emote, as for anyone). Mid-match bot play is never changed by emotes.
      if (bot && p.emote && this.s.winner !== null && !input.fire) input = { ...input, moveX: 0, moveZ: 0, jump: false, sprint: false, build: null, throwGrenade: false, throwUtil: undefined, placeCharge: false };
      if (p.emote && emoteEnd(p, input, cmds, now)) delete p.emote;
      // Doing something besides walking and shooting (building, a jump, the shop, a hook...): think again next tick (a
      // held step overshoots a bridge tip). Shooting: every BOT_LOD_FIGHT ticks (a held trigger never re-pulls a semi-auto).
      const busy = !!(input.build || input.jump || input.interact || input.shop || input.vault || input.grapple || input.throwGrenade || input.placeCharge || input.trap || input.throwUtil);
      if (bot && lod && !skip) {
        if (busy) this.botHeld.delete(p.id);
        else this.botHeld.set(p.id, { ...NO_INPUT, moveX: input.moveX, moveZ: input.moveZ, yaw: input.yaw, pitch: input.pitch, sprint: input.sprint, fire: input.fire, ads: input.ads });
        // In a fight: every BOT_LOD_FIGHT ticks; else every BOT_LOD_EVERY (staggered by id on the first think).
        this.botNext.set(p.id, this.tickNo + (input.fire || input.ads ? BOT_LOD_FIGHT : this.botNext.has(p.id) ? BOT_LOD_EVERY : 1 + (p.id % BOT_LOD_EVERY)));
      }
      this.applyInput(p, input, now, cmds);
    }

    this.events.push(...tickExplosives(this.ctx, now));
    tickSmokes(this.smokes, now);
    tickBlind(this.s.players.values(), now);
    this.events.push(...this.hazards.onExplosions(this.hazardHost, this.events, now));
    this.events.push(...this.hazards.tick(this.hazardHost, now));
    this.events.push(...this.traps.onExplosions(this.events, now));
    this.events.push(...this.traps.tick(this.ctx, now));
    this.events.push(...this.turrets.onExplosions(this.events, now));
    this.events.push(...this.turrets.tick(this.ctx, { islands: this.map }, now));
    this.breakDocks(now);
    this.fire.onEvents(this.events, now, this.fireCtx);
    this.events.push(...this.fire.tick(now, this.s.waterY, this.fireCtx, !!this.s.storm));
    this.collapseUnsupported(now);
    if (this.s.storm) this.events.push(...tickStorm(this.ctx, this.s.storm, now));
    this.props?.tick(now, this.s.players.values(), this.s.pieces, this.events, this.s.waterY);
    for (const g of this.s.generators) g.stored = tickGenerator(g.stored, DT * this.settings.genMult, !this.s.suddenDeath, this.s.genLevels[g.island] ?? 1);
    tickCenter(this.center, DT * this.settings.genMult, !this.s.suddenDeath);
    for (const c of this.moreCenters) tickCenter(c, DT * this.settings.genMult, !this.s.suddenDeath);
    // Vault interest (sim/vault.ts): every VAULT_INTEREST_SEC, like the generators none in sudden death.
    if (!this.s.suddenDeath && this.tickNo > 0 && this.tickNo % (VAULT_INTEREST_SEC * TICK_HZ) === 0)
      for (const p of this.s.players.values()) if (!p.eliminated) payInterest(p, this.settings.genMult);
    for (const p of this.s.players.values()) if (p.alive && mapCenters(this.def).some((c) => inShieldWell(c, p.pos))) refillShield(p, DT);
    this.events.push(...this.cosmetics.onEvents(this.events, now));
    this.events.push(...tickLifecycle(this.s, this.physics, this.map, now, DT, this.settings.suddenDeathSec, this.stormAt ?? this.settings.suddenDeathSec));
    if (this.s.forcedSeal && this.barrierAt === null) this.dropBarriers(now);
    this.practice?.after(now);
    // Items used up, picked up or lost this tick: keep every hotbar (and the hand) in step with inv.
    for (const p of this.s.players.values()) { tickHealing(p, now); tickPotions(p, now, DT); this.syncHand(p); }
    this.updateSeals(now);
    this.events.push(...resolveEliminations(this.s, this.elim, this.events, now, (i) => this.sealed[i]));
    for (const p of this.s.players.values()) p.bounty = bountyOf(this.s, p);
    this.remember(now);
    this.stats.onTick(this.events, this.s.players.values(), now);
    for (const b of this.banter.onTick(this.events, this.s.players, now)) if (this.bots.has(b.id)) this.wheel(b.id, b.what);
    for (const p of this.s.players.values()) {
      if (p.emote && (!p.alive || p.lastDamagedAt >= p.emote.at)) delete p.emote; // hit or killed later this tick
      if (p.quip && now - p.quip.at >= QUIP_SHOW_SEC) delete p.quip;
    }
    this.history.record(now, this.s.players.values());
    return this.snapshot();
  }

  /**
   * Emote / quick-chat wheel request (humans; bots only emote via Banter, they never chat). Applied at the start of the next tick,
   * at most one per player per WHEEL_COOLDOWN_SEC; emotes need the player alive. Unknown ids throw (callers sanitize).
   */
  wheel(playerId: number, what: WheelId): void {
    if (!isWheelId(what)) throw new Error(`Match.wheel: unknown wheel id ${String(what)}`);
    this.mustPlayer(playerId);
    this.wheelQueue.push({ id: playerId, what });
  }

  private applyWheel(now: number) {
    if (!this.wheelQueue.length) return;
    const q = this.wheelQueue;
    this.wheelQueue = [];
    for (const { id, what } of q) {
      const p = this.s.players.get(id);
      if (!p || (isEmoteId(what) && !p.alive) || !this.wheelLimit.allow(id, now)) continue;
      if (isEmoteId(what)) p.emote = { id: what, at: now };
      else if (isQuipId(what)) p.quip = { id: what, at: now };
      this.events.push({ t: now, type: 'wheel', data: { by: id, id: what } });
    }
  }

  previewBuild(playerId: number, req: BuildRequest): Placement {
    const p = this.mustPlayer(playerId);
    const snapped = snapPlacement(req.pos, req.rotY, req.free);
    return validatePlacement(this.physics, req.kind, snapped.pos, snapped.rotY, p.pos);
  }

  /** A seat's bot brain (null for humans), for read-only spectator introspection (bots/introspect.ts). */
  botBrain(id: number): BotBrain | null { return this.bots.get(id) ?? null; }
  /** Practice panel commands (reset, clear pieces, dummy toggles). Throws outside practice. */
  practiceCommand(cmd: PracticeCmd): void {
    if (!this.practice) throw new Error('Match.practiceCommand: not a practice match');
    this.practice.command(cmd);
  }

  /** Hand a seat to a bot (e.g. a friend disconnected). */
  setBot(playerId: number, difficulty: Difficulty): void {
    const p = this.mustPlayer(playerId);
    if (!this.makeBot) throw new Error('Match.setBot: no bot factory configured');
    p.isBot = true;
    this.bots.set(playerId, this.makeBot(playerId, difficulty, this.rng));
  }

  /**
   * A strategic intent from outside the sim (later the LLM commander / planner; bots/intent.ts) for a bot seat. Recorded
   * as the replay op {k:'intent'} and applied between ticks, so replays re-run it exactly. A seat that's human again by
   * now (or a brain without intents) ignores it; a malformed intent throws.
   */
  setIntent(playerId: number, intent: StrategicIntent): void {
    this.mustPlayer(playerId);
    if (!isStrategicIntent(intent)) throw new Error(`Match.setIntent: malformed intent for player ${playerId}: ${JSON.stringify(intent)}`);
    const b = this.bots.get(playerId);
    if (!b?.setIntent) { console.warn(`[match] intent for player ${playerId} ignored: not a bot seat`); return; }
    b.setIntent(intent);
  }

  /**
   * Host /endgame: sudden death now instead of at settings.suddenDeathSec (the storm starts at the current time).
   * Recorded as the replay op {k:'suddenDeath'} and applied between ticks; its event lands in the next tick's
   * events. False (nothing done) on the practice range, once sudden death has begun, or after the result.
   */
  startSuddenDeath(): boolean {
    if (this.s.practice || this.s.suddenDeath || this.s.winner !== null) return false;
    this.debugEvents.push(enterSuddenDeath(this.s, this.map, this.s.time, this.s.time));
    return true;
  }

  /**
   * /playas: a person takes over a living bot seat (same player: inventory, hp, position; its bot stops). Returns the
   * seat's island, or null (nothing done) if it isn't a living bot. Replays record it as {k:'setHuman'}.
   */
  takeOver(playerId: number): number | null {
    const p = this.mustPlayer(playerId);
    if (!p.alive || p.eliminated || !this.bots.has(playerId)) return null;
    this.setHuman(playerId);
    return p.island;
  }

  /** A seat's human came back (reconnect grace): drop the bot; their movement numbering starts over. */
  setHuman(playerId: number): void {
    const p = this.mustPlayer(playerId);
    this.bots.delete(playerId);
    p.isBot = false;
    if (p.mv) p.mv.ack = 0;
  }

  /**
   * Player `by` broke the floor under everyone `on` picks (a piece, a pier section, or what collapsed with it):
   * a drowning or fatal fall soon after is their kill (lifecycle envKiller). Not themselves or teammates.
   */
  private creditFloor(by: number, now: number, on: (p: PlayerState) => boolean) {
    const breaker = this.s.players.get(by);
    if (!breaker) return;
    for (const p of this.s.players.values())
      if (p.alive && p.id !== by && !isAlly(breaker, p) && on(p)) p.hurtBy = { by, at: now };
  }

  /** Pieces left with nothing holding them up fall apart (no floating bridges or walls). */
  /** Pier sections this tick's explosions broke: open water there, anything built on them falls, loot sinks. */
  private breakDocks(now: number) {
    const out = this.docks.onEvents(this.events, now);
    for (const e of out) {
      const d = this.docks.defs.find((x) => x.id === e.data.id)!;
      this.physics.removeDock(d.id);
      this.supportDirty = true;
      const by = e.data.by, top = d.center.y + d.half.y;
      if (typeof by === 'number') this.creditFloor(by, now, (p) => overDock(d, p.pos, PLAYER.radius) && p.pos.y - top > -0.3 && p.pos.y - top < 1.5);
      for (const [id, b] of this.s.loot) if (overDock(d, b.pos, 0.3) && Math.abs(b.pos.y - (d.center.y + d.half.y)) < 0.6) this.s.loot.delete(id);
    }
    this.events.push(...out);
  }

  private collapseUnsupported(now: number) {
    const broken = this.broken;
    this.broken = [];
    if (!this.supportDirty) return;
    this.supportDirty = false;
    const falling = unsupportedPieces(this.physics, this.s.pieces);
    // Who caused each falling piece: a breaker whose broken piece touched its structure (the falling pieces it is
    // connected to by touch). The later breaker wins a structure two of them held up, as the last hurt does.
    const fallen = new Set(falling);
    const cause = new Map<number, number>();
    for (const b of broken) {
      const seen = new Set<number>();
      const queue = b.touching.filter((id) => fallen.has(id));
      for (const id of queue) seen.add(id);
      while (queue.length) {
        const id = queue.pop()!;
        cause.set(id, b.by);
        for (const t of touchingPieces(this.physics, this.s.pieces.get(id)!))
          if (fallen.has(t) && !seen.has(t)) { seen.add(t); queue.push(t); }
      }
    }
    for (const id of falling) {
      const p = this.s.pieces.get(id)!;
      const by = cause.get(id);
      if (by !== undefined) this.creditFloor(by, now, (q) => onPiece(p, q.pos));
      this.s.pieces.delete(id);
      this.physics.removePiece(id);
      this.sealDirty = true;
      const pos = v3(p.pos.x, p.pos.y + PIECES[p.kind].h / 2, p.pos.z);
      this.events.push({ t: now, type: 'destroyed', data: { piece: id, kind: p.kind, pos, rotY: p.rotY, collapse: true } });
    }
  }

  debugDamagePlayer(playerId: number, amount: number): void {
    this.events.push(...applyPlayerDamage(this.ctx, this.mustPlayer(playerId), amount, null, this.s.time));
  }

  /** Top surface under (x, z), or null over open water (tests/debug). */
  debugGroundAt(x: number, z: number): number | null {
    return this.physics.isGroundAt(x, z);
  }

  /** Hazard state (tests/debug/e2e). */
  debugHazards() {
    return this.hazards.list.map((h) => ({ id: h.def.id, kind: h.def.kind, pos: clone(h.pos), hp: h.hp, st: h.st, by: h.by }));
  }

  /** Damage a hazard as if `by` shot it (tests/e2e). */
  debugDamageHazard(id: number, amount: number, by: number | null = null, source: 'bullet' | 'explosive' = 'bullet'): void {
    this.events.push(...this.hazards.damage(this.hazardHost, id, amount, source, by, this.s.time, undefined));
  }

  /** Spike traps standing (tests/debug). */
  debugTraps() {
    return this.traps.list.map((t) => ({ ...t, pos: clone(t.pos) }));
  }

  /** Sentry turrets standing (tests/debug). */
  debugTurrets() {
    return this.turrets.list.map((t) => ({ ...t, pos: clone(t.pos) }));
  }

  /** Turret shots / scans / sight rays so far (perf measures). */
  get turretStats() { return { ...this.turrets.stats }; }

  /** Damage a sentry turret as if `by` shot it (tests/e2e). */
  debugDamageTurret(id: number, amount: number, by: number | null = null): void {
    this.events.push(...this.turrets.damage(id, amount, by, this.s.time));
  }

  /** Damage a spike trap as if `by` shot it (tests/e2e). */
  debugDamageTrap(id: number, amount: number, by: number | null = null): void {
    this.events.push(...this.traps.damage(id, amount, by, this.s.time));
  }

  /** Every kill so far (tests/debug). */
  debugKills(): { victim: number; killer: number | null }[] {
    return this.kills;
  }

  /** Detonate a rocket / grenade / charge right here on the next tick (tests/e2e). */
  debugExplode(kind: Explosive['kind'], pos: Vec3, owner = 0): void {
    this.explosives.push({ id: this.s.nextId++, kind, owner, pos: clone(pos), vel: v3(0, -0.01, 0), explodeAt: this.s.time });
  }

  /** Set a piece on fire as if an explosion had (tests/e2e). Returns false if it can't burn. */
  debugIgnite(pieceId: number, by: number | null = null): boolean {
    const p = this.s.pieces.get(pieceId);
    if (!p) throw new Error(`Match.debugIgnite: no piece ${pieceId}`);
    return this.fire.ignite(p, this.s.time, by);
  }

  /** Fire state (tests/debug): ids of burning pieces and the ground fire count. */
  debugFire(): { burning: number[]; patches: number } {
    return { burning: [...this.s.pieces.values()].filter((p) => this.fire.isBurning(p.id)).map((p) => p.id), patches: this.fire.patchCount };
  }

  debugDamagePiece(pieceId: number, amount: number): void {
    const p = this.s.pieces.get(pieceId);
    if (!p) throw new Error(`Match.debugDamagePiece: no piece ${pieceId}`);
    if (damagePiece(p, amount, 'explosive')) this.ctx.onPieceDestroyed(pieceId);
  }

  /** Put a piece exactly here, skipping placement rules (tests). */
  debugPlacePiece(kind: PieceKind, pos: Vec3, rotY: number, owner = 0): number {
    const id = this.s.nextId++;
    const piece = { id, kind, owner, pos: clone(pos), rotY, hp: PIECES[kind].hp };
    this.s.pieces.set(id, piece);
    this.physics.addPiece(piece);
    this.sealDirty = true;
    return id;
  }

  /** Tests/debug: the prop simulation (poses, debugPlace). */
  debugProps(): PropSim | null { return this.props; }

  /** Jump the match clock (tests/e2e: e.g. straight to sudden death). Nothing in between is simulated. */
  debugSetTime(t: number): void {
    if (!Number.isFinite(t) || t < 0) throw new Error(`debugSetTime: bad time ${t}`);
    this.s.time = t;
  }

  /** Announce a lightning strike at (x, z), landing STORM.telegraphSec from now (needs the storm running). */
  debugStrike(x: number, z: number): void {
    if (!this.s.storm) throw new Error('debugStrike: no storm before sudden death');
    addStrike(this.s.storm, x, z, this.s.time + STORM.telegraphSec);
  }

  /** A steel plate standing just outside doorway `door` of `island`'s bunker, placed by `owner`. Returns its id. */
  debugPlugDoor(island: number, door: number, owner: number): number {
    const d = this.map[island]?.bunker.doorways[door];
    if (!d) throw new Error(`debugPlugDoor: no doorway ${door} on island ${island}`);
    const out = forward(d.yaw), off = MAP.bunker.wall / 2 + PIECES.steel.d / 2 + 0.05;
    const x = d.center.x + out.x * off, z = d.center.z + out.z * off;
    // Sunk 1 cm so the support probe meets the ground before the plate's own bottom face (exact ties are float noise).
    const y = (this.physics.surfaceBelow(x, d.center.y + 1, z, 2) ?? d.center.y) - 0.01;
    return this.debugPlacePiece('steel', v3(x, y, z), d.yaw, owner);
  }

  debugRemovePiece(id: number): void {
    if (!this.s.pieces.has(id)) throw new Error(`debugRemovePiece: no piece ${id}`);
    this.ctx.onPieceDestroyed(id);
  }

  debugSetGenerator(island: number, stored: number): void {
    const g = this.s.generators.find((x) => x.island === island);
    if (!g || !Number.isFinite(stored) || stored < 0) throw new Error(`debugSetGenerator: bad island ${island} / amount ${stored}`);
    g.stored = stored;
  }

  debugTeleport(playerId: number, pos: Vec3): void {
    const p = this.mustPlayer(playerId);
    p.pos = clone(pos);
    p.vel = v3();
    this.physics.setPlayerPos(playerId, pos);
  }

  debugGive(playerId: number, inv: Partial<Inventory>): void {
    const p = this.mustPlayer(playerId);
    // Reject unknown kinds here: merged in, they would only blow up later (e.g. the death-drop loot pile rendering
    // PIECES[kind] on every snapshot), far from the bad call.
    const bad = (what: string, keys: object | undefined, known: object) => {
      const k = Object.keys(keys ?? {}).find((x) => !(x in known));
      if (k !== undefined) throw new Error(`debugGive: unknown ${what} kind '${k}' (known: ${Object.keys(known).join(', ')})`);
    };
    bad('piece', inv.pieces, PIECES); bad('potion', inv.potions, POTIONS); bad('weapon', inv.weapons, WEAPONS);
    mergeInventory(p.inv, { ...emptyInventory(), ...inv });
    const overflow = syncFromInventory(p.hotbar, p.inv);
    if (overflow.length) console.warn(`debugGive: hotbar full, ${overflow.join(', ')} carried without a slot`);
  }

  debugSetHp(playerId: number, hp: number): void {
    if (!Number.isFinite(hp) || hp <= 0) throw new Error(`debugSetHp: hp must be > 0, got ${hp}`);
    this.mustPlayer(playerId).hp = Math.min(PLAYER.hp, hp);
  }

  debugSetShield(playerId: number, shield: number): void {
    if (!Number.isFinite(shield) || shield < 0) throw new Error(`debugSetShield: shield must be >= 0, got ${shield}`);
    this.mustPlayer(playerId).shield = Math.min(SHIELD_MAX, shield);
  }

  /** Move the potion sellers (tests/e2e, and until the map places the real one). */
  debugSetPotionShops(positions: Vec3[]): void {
    this.potionShops = potionShopsAt(positions);
    this.physics.setPotionShops(positions);
  }

  /** Debug: kill a player, optionally credited to `killer` (e2e: killcam / kill feed). */
  debugKill(playerId: number, killer: number | null = null): void {
    this.debugEvents.push(...killPlayer(this.s, this.physics, playerId, this.s.time, false, killer, undefined, undefined, this.map));
  }

  /** Kill (if alive) and eliminate for good: no respawn. The win check runs on the next tick. */
  debugEliminate(playerId: number): void {
    const p = this.mustPlayer(playerId);
    this.debugEvents.push(...killPlayer(this.s, this.physics, playerId, this.s.time, false));
    if (p.eliminated) return;
    p.eliminated = true;
    p.respawnAt = null;
    p.breakoutUntil = null;
    // With the kill, in the next tick's events (credited there: elimination.ts), not the tick already returned.
    this.debugEvents.push({ t: this.s.time, type: 'eliminated', data: { player: playerId } });
  }

  /** A restock loadout (sim/vault.ts) can be set from anywhere, busy, dead or alive: it only acts on respawn. */
  private setLoadout(p: PlayerState, input: PlayerInput) {
    if (!input.vault?.loadout) return;
    const l = sanitizeLoadout(input.vault.loadout, vaultSpec(p).kinds);
    if (l) p.loadout = l; else console.warn(`match: player ${p.id} sent a bad loadout, ignored`);
  }

  private applyInput(p: PlayerState, input: PlayerInput, now: number, cmds?: MoveCmd[]) {
    p.yaw = input.yaw;
    p.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, input.pitch));

    if (input.moveSlot) swapSlots(p.hotbar, input.moveSlot.from, input.moveSlot.to);
    if (validSlot(input.select)) p.selected = input.select;
    if (input.slot) this.selectWeapon(p, input.slot);
    this.syncHand(p);
    // Sights need a gun in hand and no reload; aiming rules out sprinting (see move).
    p.ads = input.ads && p.alive && p.equipped !== 'fists' && p.reloadUntil === 0;
    if (input.view !== undefined) p.view = input.view === 1 ? 1 : 0;
    this.setLoadout(p, input);
    if (p.hook) this.events.push(...tickGrapple(this.grappleCtx, p, now));

    // A build sent while still busy (a held-place stream arriving a little bunched) waits for the busy time
    // to end instead of being dropped; it expires after BUILD.queueSec. The newest request wins.
    if (input.build) this.queuedBuild.set(p.id, { req: input.build, until: now + (input.build.seq !== undefined ? BUILD.seqWaitSec : BUILD.queueSec) });
    // This tick's other actions see the busy state from before a build placed mid-batch (below), as when it went last.
    let busyBefore: number | null = null;
    if (cmds) {
      for (const c of cmds) {
        // A build tied to command `seq` goes in right after it, before the next one moves us: where the client's
        // predicted player stood when it validated the spot and showed the piece.
        const q = this.queuedBuild.get(p.id);
        if (q?.req.seq !== undefined && c.seq > q.req.seq && p.alive && now >= p.busyUntil) {
          this.queuedBuild.delete(p.id);
          busyBefore ??= p.busyUntil;
          if (now <= q.until) this.build(p, q.req, now);
        }
        if (p.alive) this.move(p, c); // a hard landing can kill mid-batch
        else p.mv!.ack = c.seq;
      }
    }
    else this.move(p, { seq: p.mv?.ack ?? 0, moveX: input.moveX, moveZ: input.moveZ, yaw: input.yaw, jump: input.jump, sprint: input.sprint });
    if (input.drop) this.drop(p, input.drop, now);

    tickReload(p, now);
    // Vault moves aren't held up by the busy time (they set it: hands full at the vault for a second), so the vault
    // panel's drags go through back to back; they're only accepted at your own vault.
    if (input.vault?.deposit || input.vault?.withdraw || input.vault?.upgrade) {
      const home = this.map[p.island], v = home.vault;
      const atVault = dist2D(v, p.pos) <= ECONOMY.interactRadius && Math.abs(v.y - p.pos.y) < 2;
      const { deposit, withdraw, upgrade } = input.vault;
      if ((deposit || withdraw) && vaultMove(p, home, atVault, { deposit, withdraw }).ok) p.busyUntil = Math.max(p.busyUntil, now + ECONOMY.vaultSec);
      if (upgrade && atVault) {
        const r = upgradeVault(p);
        if (r.ok) this.events.push({ t: now, type: 'vaultUpgrade', data: { player: p.id, level: p.vaultLevel } });
      }
    }
    if (now < (busyBefore ?? p.busyUntil)) return;
    const isl = this.map[p.island];
    const near = (pt: Vec3) => dist2D(p.pos, pt) <= ECONOMY.interactRadius && Math.abs(p.pos.y - pt.y) < 2;

    if (input.interact) {
      for (const g of this.s.generators) if (near(this.map[g.island].generator)) {
        const before = p.inv.cash;
        collect(p, g);
        this.stats.earned(p.id, p.inv.cash - before);
      }
      mapCenters(this.def).forEach((c, k) => {
      const st = this.centerState(k);
      if (near(c.goldGen)) {
        const cash = collectGold(p, st);
        if (cash > 0) {
          this.stats.earned(p.id, cash);
          this.events.push({ t: now, type: 'centerCollect', data: { by: p.id, station: 'gold', cash } });
        }
      }
      if (near(c.supplyGen)) {
        const got = collectSupply(p, st);
        if (got.sandbags + got.steel > 0) this.events.push({ t: now, type: 'centerCollect', data: { by: p.id, station: 'supply', ...got } });
      }
      });
    }
    // Shop NPCs serve anyone standing at them, on any island (vaults stay owner-only); potions only at the
    // potion seller; generator upgrades and gun locks only at your own island's shop.
    if (input.shop) {
      // Practice: your own shop serves you anywhere on the range.
      if (near(isl.shop) || this.practice) buyAt(p, 'home', input.shop, this.s.genLevels);
      else if (this.map.some((i) => near(i.shop))) { if (!isHomeOnly(input.shop.buy)) buyAt(p, 'home', input.shop); }
      else if (this.potionShops.some((sh) => near(sh.pos))) buyAt(p, 'potion', input.shop);
    }
    if (input.reload) tryReload(p, now);
    // Attacking ends spawn protection at once.
    if ((input.fire || input.throwGrenade || input.throwUtil || input.placeCharge) && (p.spawnProtected || p.invulnUntil > now)) {
      p.invulnUntil = Math.min(p.invulnUntil, now);
      p.spawnProtected = false;
    }
    if (input.fire) {
      this.rewindT = this.rewindTime(p, input, now);
      try { this.events.push(...tryFire(this.ctx, p, now)); } finally { this.rewindT = null; }
    }
    if (input.throwGrenade) throwGrenade(this.ctx, p, now, input.throwPower);
    if (input.throwUtil) throwUtility(this.ctx, p, input.throwUtil, now, input.throwPower);
    if (input.placeCharge) placeCharge(this.ctx, p, now);
    if (input.trap) this.events.push(...this.traps.place(this.physics, p, input.trap, now, () => this.s.nextId++));
    if (input.turret) this.events.push(...this.turrets.place(this.physics, p, input.turret, this.map[p.island], now, () => this.s.nextId++));
    if (input.useMedkit) startMedkit(p, now);
    if (input.drink) startDrink(p, now);
    if (input.grapple) {
      this.rewindT = this.rewindTime(p, input, now);
      try { this.events.push(...fireGrapple(this.grappleCtx, p, now)); } finally { this.rewindT = null; }
    }
    const queued = this.queuedBuild.get(p.id);
    // One tied to a command waits for the command after it (placed in the move loop). If we were still busy when
    // that command came (ack past seq), it goes in now that we aren't, as an untied one would; or it expires.
    if (queued && (queued.req.seq === undefined || queued.req.seq < (p.mv?.ack ?? 0) || now > queued.until)) {
      this.queuedBuild.delete(p.id);
      if (now <= queued.until) this.build(p, queued.req, now);
    }
    this.syncHand(p);
  }

  /**
   * When a human fires, what time to resolve the shot at: the time of the world they were looking at
   * (input.viewT), never more than LAG_COMP.maxRewindSec back and never past the last finished tick
   * (no client has seen anything newer); null = now (bots, no viewT).
   */
  private rewindTime(p: PlayerState, input: PlayerInput, now: number): number | null {
    const vt = input.viewT;
    const newest = this.history.newest;
    if (this.bots.has(p.id) || typeof vt !== 'number' || !Number.isFinite(vt) || newest === null) return null;
    const t = Math.min(newest, Math.max(vt, now - LAG_COMP.maxRewindSec));
    this.lagStats.shots++;
    this.lagStats.rewindSec += now - t;
    return t;
  }

  /** A shot ray against the world as it is now and every other player where they were at time t. */
  private rewoundRay(o: Vec3, d: Vec3, maxDist: number, shooter: number, t: number, throughSlits = true): RayHit | null {
    let best = this.physics.raycastStatic(o, d, maxDist, throughSlits);
    let lim = best ? best.dist : maxDist;
    const feet = v3();
    for (const q of this.s.players.values()) {
      if (q.id === shooter || !q.alive || !this.history.at(t, q.id, feet)) continue;
      const h = rayPlayer(o, d, feet, lim);
      if (!h) continue;
      lim = h.dist;
      best = { dist: h.dist, point: v3(o.x + d.x * h.dist, o.y + d.y * h.dist, o.z + d.z * h.dist), hit: { type: 'player', id: q.id }, part: h.part };
    }
    return best;
  }

  /** Legacy weapon pick (bots): select the slot holding that gun, or a non-gun slot for fists. */
  private selectWeapon(p: PlayerState, w: WeaponKind) {
    if (w === 'fists') {
      if (!isGunItem(p.hotbar[p.selected])) return;
      const free = p.hotbar.indexOf(null);
      const at = free >= 0 ? free : p.hotbar.findIndex((k) => !isGunItem(k));
      if (at >= 0) p.selected = at;
      return;
    }
    const at = p.hotbar.indexOf(w);
    if (at >= 0) p.selected = at;
  }

  /** Hotbar follows the inventory; the hand follows the selected slot. */
  private syncHand(p: PlayerState) {
    syncFromInventory(p.hotbar, p.inv);
    const e = equippedFor(p.hotbar, p.selected);
    if (e !== p.equipped) {
      p.equipped = e;
      p.reloadUntil = 0;
      p.reloadSec = 0;
      p.reloadMag = 0;
      p.ads = false;
      p.burst = 0;
      p.bloom = 0;
    }
  }

  /** Drops from the selected slot as a loot bag just in front of the player (on the ground there, else at their feet). */
  private drop(p: PlayerState, amount: 'one' | 'stack', now: number) {
    const kind = p.hotbar[p.selected];
    if (!kind) return;
    const inv = takeOut(p.inv, kind, amount);
    if (!inv) return;
    this.syncHand(p);
    const f = forward(p.yaw);
    const ax = p.pos.x + f.x * LIFECYCLE.dropAhead, az = p.pos.z + f.z * LIFECYCLE.dropAhead;
    const ground = this.physics.isGroundAt(ax, az);
    const pos = ground !== null && Math.abs(ground - p.pos.y) <= 1 ? v3(ax, ground, az) : clone(p.pos);
    const id = this.s.nextId++;
    this.s.loot.set(id, { id, pos, inv, noPickup: { id: p.id, until: now + LIFECYCLE.dropPickupDelaySec } });
  }

  private move(p: PlayerState, cmd: MoveCmd) {
    const mv = (p.mv ??= newMoveState());
    // Sights up: slower, and no sprinting (the client's prediction applies the same rule: adsMoveCmd).
    const { landingSpeed } = stepMove(p as PlayerState & { mv: typeof mv }, adsMoveCmd(p, cmd), DT, { movePlayer: (d) => this.physics.movePlayer(p.id, d) },
      speedMult(p, this.s.time) * adsSpeed(p));
    mv.ack = cmd.seq;
    p.stamina = mv.stamina;
    // The landing after your own rocket jump never hurts; the flag is spent on touchdown (or after 6 s).
    const rocketJump = p.rocketJumpAt !== undefined && this.s.time - p.rocketJumpAt < 6;
    if (landingSpeed > 0 || !rocketJump) delete p.rocketJumpAt;
    if (landingSpeed > LIFECYCLE.safeFallSpeed && !rocketJump)
      this.events.push(...applyPlayerDamage(this.ctx, p, (landingSpeed - LIFECYCLE.safeFallSpeed) * LIFECYCLE.fallDmgPerSpeed, null, this.s.time, { bypassShield: true, weapon: 'fall' }));
  }

  private build(p: PlayerState, req: BuildRequest, now: number) {
    if ((p.inv.pieces[req.kind] ?? 0) <= 0) return;
    const snapped = snapPlacement(req.pos, req.rotY, req.free);
    const r = validatePlacement(this.physics, req.kind, snapped.pos, snapped.rotY, p.pos);
    if (!r.ok) return;
    const id = this.s.nextId++;
    const piece = { id, kind: req.kind, owner: p.id, pos: r.pos, rotY: snapped.rotY, hp: PIECES[req.kind].hp };
    this.s.pieces.set(id, piece);
    this.physics.addPiece(piece);
    p.inv.pieces[req.kind]! -= 1;
    if (p.inv.pieces[req.kind] === 0) delete p.inv.pieces[req.kind];
    p.busyUntil = now + PIECES[req.kind].placeSec;
    this.sealDirty = true;
    this.events.push({ t: now, type: 'placed', data: { piece: id, kind: req.kind, by: p.id } });
  }

  /** Sudden death sealed every bunker: concrete slabs drop over every doorway (one 'allSealed' event for all of them). */
  private dropBarriers(now: number) {
    this.barrierAt = now;
    this.events.push(...dropBarriers(this.physics, this.map, this.s.players.values(), this.s.pieces, (id) => this.ctx.onPieceDestroyed(id), now));
  }

  private updateSeals(now: number) {
    if (!this.sealDirty && !this.s.forcedSeal) return;
    this.sealDirty = false;
    this.map.forEach((isl, i) => {
      const sealed = islandSealed(this.s, this.map, i);
      if (sealed !== this.sealed[i]) {
        const owner = [...this.s.players.values()].find((p) => p.island === i)?.id ?? null;
        // Credit the seal to whoever placed the newest piece around that bunker (null in sudden death).
        let by: number | null = null, newest = -1;
        const placers = new Set<number>();
        if (sealed && !this.s.forcedSeal)
          for (const pc of sealPieces(this.s, i))
            if (dist2D(pc.pos, isl.bunker.center) <= SEAL.half) {
              if (pc.owner !== owner) placers.add(pc.owner);
              if (pc.id > newest) { newest = pc.id; by = pc.owner; }
            }
        // Elimination credit: the closing plug's owner, other players with pieces in the seal assist. Sudden death's
        // forced seal keeps whatever physical seal was there.
        if (!sealed) this.elim.seal[i] = null;
        else if (by !== null) { placers.delete(by); this.elim.seal[i] = { by, placers: [...placers].sort((a, b) => a - b) }; }
        // Sudden death seals every bunker at once: that is the single 'allSealed' event (dropBarriers), not one per bunker.
        if (!this.s.forcedSeal) this.events.push({ t: now, type: sealed ? 'sealed' : 'unsealed', data: { island: i, owner, by } });
      }
      this.sealed[i] = sealed;
    });
    // Per-doorway threat for each owner's HUD: cached per bunker, recomputed only when blockers near it change.
    // Sealed always reads 3/3 (sudden death's forced seal too); short of that at most 2/3.
    const owners = this.map.map((_, i) => [...this.s.players.values()].find((p) => p.island === i));
    const doors = this.doors.update(this.s.pieces.values(), (i, pc) => sealBlocker(owners[i], this.s.players.get(pc.owner)));
    for (const p of this.s.players.values())
      p.doorsBlocked = this.sealed[p.island] ? 3 : Math.min(2, doors[p.island] ?? 0);
  }

  private remember(now: number) {
    for (const e of this.events) {
      const d = e.data;
      if (e.type === 'hit') this.hits.push({ t: e.t, target: d.target as number, by: (d.by as number | null) ?? null, amount: d.amount as number });
      else if (e.type === 'shot') this.shots.push({ t: e.t, by: d.by as number, from: d.from as Vec3, to: d.to as Vec3 });
      else if (e.type === 'kill') {
        const killer = (d.killer as number | null) ?? null, victim = d.victim as number;
        this.feed.push({ t: e.t, killer, victim });
      }
    }
    const keep = <T extends { t: number }>(xs: T[], sec: number) => (xs.length && xs[0].t < now - sec ? xs.filter((x) => x.t >= now - sec) : xs);
    this.hits = keep(this.hits, RECENT_SEC);
    this.shots = keep(this.shots, RECENT_SEC);
    this.feed = keep(this.feed, FEED_SEC);
  }

  /** Props' footprints for the bots, worked out once a tick (1400 props on a 100-island map; they move only in props.tick). */
  private footCache: { tick: number; list: ReturnType<PropSim['footprints']> } | null = null;
  private propFootprints() {
    if (this.footCache?.tick !== this.tickNo) this.footCache = { tick: this.tickNo, list: this.props!.footprints() };
    return this.footCache.list;
  }

  private centerState(k: number): CenterState {
    return k === 0 ? this.center : this.moreCenters[k - 1];
  }

  /** A bot's "centre": its own cluster's (many-cluster maps), plus every centre for its walk graph. */
  private botCenter(self: PlayerState): Pick<BotView, 'center' | 'centers'> {
    const all = mapCenters(this.def), storm = this.s.storm;
    // Once the storm is past its cluster phase, "the centre" is the middle one, where the ring ends.
    const k = all.length > 1 && !(storm && !inZonePhase(storm, this.s.time)) ? clusterOf(this.map[self.island]) : 0, st = this.centerState(k);
    return {
      center: { island: all[k], gold: st.gold, bags: st.bags, steel: st.steel },
      ...(all.length > 1 ? { centers: all } : {}),
    };
  }

  /**
   * The pieces list bot views share within a tick (bots only read it; bots/plans.ts indexes it once). Rebuilt when the
   * tick or the piece set changes (a bot earlier in the tick placed or broke one), so every bot still sees the
   * pieces as they are when it thinks.
   */
  /** Big maps: bridge scans shared by every bot's Nav (bots/view.ts NavShare); a Match field, so checkpoints carry it. */
  private navShare: NavShare = { tick: -1, frontiers: new Map(), bridges: new Map() };
  /** Many-cluster maps: when the storm starts (before sudden death; see the constructor). null: at sudden death. */
  private stormAt: number | null = null;
  private viewPiecesKey = '';
  private viewPiecesList: PieceState[] = [];
  private viewPieces(): PieceState[] {
    // New pieces take s.nextId (so it moves on any add); size catches a removal.
    const key = `${this.tickNo}:${this.s.pieces.size}:${this.s.nextId}`;
    if (key !== this.viewPiecesKey) { this.viewPiecesKey = key; this.viewPiecesList = [...this.s.pieces.values()]; }
    return this.viewPiecesList;
  }

  private sharedNav(): NavShare {
    const sh = this.navShare;
    if (sh.tick !== this.tickNo) { sh.tick = this.tickNo; sh.bridges.clear(); }
    return sh;
  }

  private botView(self: PlayerState): BotView {
    const eye = eyePos(self);
    const enemies: PlayerState[] = [];
    let peeking: number[] | undefined;
    const now = this.s.time, smokes = this.smokes;
    // Flashbanged: nobody to see (utility.ts isBlind).
    const blind = isBlind(self, now);
    for (const o of this.s.players.values()) {
      if (blind || o.id === self.id || !o.alive || isAlly(o, self)) continue;
      const chest = v3(o.pos.x, o.pos.y + 1.2, o.pos.z);
      const d = dist(eye, chest);
      if (d > SIGHT_RANGE) continue;
      const hit = this.physics.raycast(eye, norm(sub(chest, eye)), d + 0.5, self.id, true); // sight passes firing slits
      // Smoke between us hides them (head and body alike).
      if (smokes.length && smokeBlocks(smokes, eye, chest, now)) continue;
      if (hit?.hit.type === 'player' && hit.hit.id === o.id) { enemies.push(o); continue; }
      // Body behind a crate or a drum: the head above it is still in plain sight (and the one thing to shoot at).
      if (hit?.hit.type !== 'prop') continue;
      const head = v3(o.pos.x, o.pos.y + HEAD.y, o.pos.z), dh = dist(eye, head);
      const over = this.physics.raycast(eye, norm(sub(head, eye)), dh + 0.5, self.id, true);
      if (over?.hit.type === 'player' && over.hit.id === o.id) { enemies.push(o); (peeking ??= []).push(o.id); }
    }
    const team = self.team === undefined ? null : this.teamView(self, enemies);
    return {
      now: this.s.time,
      self,
      enemies,
      others: [...this.s.players.values()].filter((o) => !isAlly(o, self))
        .map((o) => ({ id: o.id, island: o.island, alive: o.alive, eliminated: o.eliminated, respawnAt: o.respawnAt, kills: o.kills, trapped: o.breakoutUntil !== null, bounty: o.bounty ?? 0 })),
      ...(team ? { allies: team.allies, teamSeen: team.seen } : {}),
      // Sudden-death reveal: every living rival is outlined through walls on every screen (client), so bots know too.
      ...(this.s.suddenDeath ? { revealed: [...this.s.players.values()].filter((o) => o.alive && o.id !== self.id && !isAlly(o, self))
        .map((o) => ({ id: o.id, pos: clone(o.pos), hp: o.hp, armed: o.equipped !== 'fists' })) } : {}),
      map: this.map,
      ...this.botCenter(self),
      statics: this.def.statics,
      pieces: this.viewPieces(),
      generators: this.s.generators.map((g) => g.stored),
      genLevels: [...this.s.genLevels],
      sealed: [...this.sealed],
      hurt: this.hits.filter((h) => h.target === self.id).map(({ t, by, amount }) => ({ t, by, amount })),
      shots: this.shots.filter((s) => s.by !== self.id && dist(s.from, eye) <= SIGHT_RANGE),
      feed: [...this.feed],
      // Only bags I'd take something from: crate ammo for a gun I own, nothing a full hotbar can't hold, not my own
      // drop while its pickup delay runs (canPickUp).
      loot: [...this.s.loot.values()].filter((b) => dist(b.pos, eye) <= SIGHT_RANGE && canPickUp(self, b, this.s.time))
        .map((b) => clone(b.pos)),
      hazards: this.hazards.list.filter((h) => h.st !== 2 && dist(h.pos, eye) <= SIGHT_RANGE).map((h) => ({
        id: h.def.id, kind: h.def.kind, pos: clone(h.pos), center: this.hazards.center(h), radius: isExplosive(h.def.kind) ? HAZARD[h.def.kind].radius : 0, fusing: h.st === 1,
      })),
      ...(this.props ? { props: () => this.propFootprints() } : {}),
      ...(peeking ? { peeking } : {}),
      ...(smokes.length ? { smokes: smokes.map((c) => ({ ...c, pos: clone(c.pos) })) } : {}),
      ...(blind ? { blind: true } : {}),
      docks: this.docks.standing(),
      clearShot: (to) => {
        const d = dist(eye, to);
        const dir = norm(sub(to, eye));
        if (this.physics.raycast(eye, dir, d, self.id, true)) return false;
        if (smokes.length && smokeBlocks(smokes, eye, to, now)) return false;
        const hz = this.hazards.ray(eye, dir, d + 0.5);
        return !hz || dist(add3(eye, dir, hz.dist), to) < 1;
      },
      hookRange: this.hookRange,
      castHook: (dir) => {
        // The same aim rule a human's hook uses (grappleAim.ts: lock-on, ledge tops, just over the edge).
        const h = grappleAim(this.grappleCtx, self, eye, dir, this.s.players.values(), now);
        return h ? { point: h.point, dist: h.dist, player: h.kind === 'player' ? h.id : null } : null;
      },
      waterY: this.s.waterY,
      suddenDeath: this.s.suddenDeath,
      fires: fireZones(this.s.pieces.values(), this.fire.snapshotFires()),
      storm: this.s.storm ? localStorm({ ...stormSnap(this.s.storm, this.s.time), rate: stormRate(this.s.storm, this.s.time) }, self.pos.x, self.pos.z) : null,
      // When it really began (/endgame can start it early); the setting until then. Equal for an ordinary match. Cluster
      // maps start the storm before sudden death, so there the storm's start is not sudden death's.
      suddenDeathAt: this.s.storm && this.stormAt === null ? this.s.storm.startAt : this.settings.suddenDeathSec,
      potionShops: this.potionShops.map((sh) => clone(sh.pos)),
      groundAt: (x, z) => this.physics.isGroundAt(x, z),
      ...(this.map.length > 8 ? { navShare: this.sharedNav() } : {}),
      canPlace: (kind, pos, rotY) => validatePlacement(this.physics, kind, pos, rotY, self.pos),
      traps: this.traps.list.filter((t) => dist(t.pos, eye) <= SIGHT_RANGE).map(({ on: _on, ...t }) => ({ ...t, pos: clone(t.pos) })),
      canTrap: (req, from) => validateTrap(this.physics, req, from ?? self.pos, this.traps.list),
      turrets: this.turrets.list.filter((t) => dist(t.pos, eye) <= SIGHT_RANGE).map((t) => ({ id: t.id, owner: t.owner, pos: clone(t.pos), yaw: t.yaw, hp: Math.ceil(t.hpF), tgt: t.tgt, fired: t.fired, arm: t.arm })),
      canTurret: (req, from) => validateTurret(this.physics, req, from ?? self.pos, this.map[self.island], this.turrets.list),
    };
  }

  /**
   * Teams: what a bot shares with its team. Each bot's sightings are kept (this tick for bots that already thought,
   * else last tick: same order every run, so deterministic), and teammates' sightings come back as `teamSeen`.
   */
  private teamView(self: PlayerState, enemies: PlayerState[]): { allies: AllyStatus[]; seen: TeamSighting[] } {
    this.sightings.set(self.id, enemies.map((e) => e.id));
    const allies: AllyStatus[] = [];
    const seen = new Map<number, TeamSighting>();
    for (const a of this.s.players.values()) {
      if (a.id === self.id || !isAlly(a, self)) continue;
      let hurtAt = -Infinity, hurtBy: number | null = null;
      for (const h of this.hits) if (h.target === a.id && h.by !== null && h.by !== a.id && h.t >= hurtAt) { hurtAt = h.t; hurtBy = h.by; }
      const brain = this.bots.get(a.id);
      allies.push({
        id: a.id, island: a.island, isBot: a.isBot, alive: a.alive, eliminated: a.eliminated, pos: clone(a.pos), hp: a.hp,
        hurtAt, hurtBy, target: brain?.currentTarget ?? null, defender: !!brain?.teamDefender,
      });
      if (!a.alive) continue;
      for (const id of this.sightings.get(a.id) ?? []) {
        const e = this.s.players.get(id);
        if (e && e.alive && !seen.has(id)) seen.set(id, { id, pos: clone(e.pos), hp: e.hp, armed: e.equipped !== 'fists' });
      }
    }
    return { allies, seen: [...seen.values()] };
  }

  private snapshot(): Snapshot {
    const hz = this.hazards.net();
    const traps = this.traps.net();
    const turrets = this.turrets.net();
    const s: Snapshot = {
      time: this.s.time,
      tick: this.tickNo,
      players: [...this.s.players.values()],
      pieces: [...this.s.pieces.values()],
      loot: [...this.s.loot.values()],
      projectiles: projectiles(this.explosives),
      ...(this.fire.patchCount ? { fires: this.fire.snapshotFires() } : {}),
      generators: this.s.generators,
      center: { gold: this.center.gold, bags: this.center.bags, steel: this.center.steel },
      ...(this.moreCenters.length ? { centers: [this.center, ...this.moreCenters].map((c) => ({ gold: c.gold, bags: c.bags, steel: c.steel })) } : {}),
      broken: this.cosmetics.broken,
      ...(this.props ? { props: this.props.poses() } : {}),
      ...(this.docks.broken.length ? { docks: this.docks.broken } : {}),
      ...(this.docks.hurt.length ? { dockHurt: this.docks.hurt } : {}),
      ...(hz ? { hz } : {}),
      ...(traps ? { traps } : {}),
      ...(turrets ? { turrets } : {}),
      ...(this.smokes.length ? { smokes: this.smokes } : {}),
      genLevels: this.s.genLevels,
      sealed: this.sealed,
      waterY: this.s.waterY,
      suddenDeath: this.s.suddenDeath,
      ...(this.barrierAt !== null ? { barrierAt: this.barrierAt } : {}),
      storm: this.s.storm ? stormSnap(this.s.storm, this.s.time) : null,
      winner: this.s.winner,
      potionShops: this.potionShops,
      brains: this.brainInfos(),
      events: this.events,
      // Totals only once there's a result: keeps the per-tick snapshot (and the network budget) unchanged.
      ...(this.s.winner !== null ? { stats: this.stats.totals(this.s.players.values(), this.s.time) } : {}),
    };
    return this.cloneSnapshots ? structuredClone(s) : s;
  }

  /** Each bot's thinking for spectators (whatever the bot exposes: the brain's debug view, else its current action). */
  private brainInfos(): BotBrainInfo[] {
    const out: BotBrainInfo[] = [];
    for (const [id, brain] of this.bots) {
      const b = brain as BotBrain & Partial<{
        personality: { archetype: string }; difficulty: Difficulty; currentGoal: string; currentTarget: number | null;
        planScores: { goal: string; score: number }[];
        debug: {
          action: string; goal: string | null; reason: string; fightOdds: number | null; thought: string; stepIndex: number; step: string;
          target: number | null; options?: { goal: string; score: number }[];
        };
        currentPlan: { steps: { label: string }[]; step: number } | null;
      }>;
      const d = b.debug;
      const plan = b.currentPlan ?? null;
      const action = d?.action ?? b.currentGoal ?? 'idle';
      out.push({
        id, personality: b.personality?.archetype ?? 'Bot', difficulty: b.difficulty ?? 'medium', action,
        goal: d?.goal ?? null, reason: d?.reason ?? '',
        steps: plan ? plan.steps.map((s) => s.label) : d?.step ? [d.step] : [],
        step: plan ? plan.step : d?.step ? 0 : -1,
        fightOdds: d?.fightOdds ?? null,
        target: d?.target ?? b.currentTarget ?? null,
        options: (d?.options ?? b.planScores ?? []).slice(0, 4).map((o) => ({ goal: o.goal, score: Math.round(o.score * 100) / 100 })),
        thought: d?.thought || `Doing: ${action}`,
      });
    }
    return out;
  }

  private mustPlayer(id: number) {
    const p = this.s.players.get(id);
    if (!p) throw new Error(`Match: no player ${id}`);
    return p;
  }
}

/** Feet at `pos` on (or just above) piece `pc`'s top: inside its footprint (plus body radius), up to 1.5 m above the deck. */
function onPiece(pc: PieceState, pos: Vec3): boolean {
  const s = PIECES[pc.kind];
  const l = rotateY(v3(pos.x - pc.pos.x, 0, pos.z - pc.pos.z), -pc.rotY);
  if (Math.abs(l.x) > s.w / 2 + PLAYER.radius || Math.abs(l.z) > s.d / 2 + PLAYER.radius) return false;
  // A ramp's deck rises from 0 at local z = -d/2 to h at +d/2.
  const top = pc.kind === 'ramp' ? s.h * Math.min(1, Math.max(0, l.z / s.d + 0.5)) : s.h;
  const dy = pos.y - (pc.pos.y + top);
  return dy > -0.3 && dy < 1.5;
}

/** Ids of the pieces touching `pc` by support.ts's rule (its box grown by TOUCH_EPS), itself left out. */
function touchingPieces(physics: Physics, pc: PieceState): number[] {
  const s = PIECES[pc.kind];
  const center = v3(pc.pos.x, pc.pos.y + s.h / 2, pc.pos.z);
  const half = v3(s.w / 2 + TOUCH_EPS, s.h / 2 + TOUCH_EPS, s.d / 2 + TOUCH_EPS);
  const out: number[] = [];
  for (const t of physics.overlapsBox(center, half, pc.rotY)) if (t.type === 'piece' && t.id !== pc.id) out.push(t.id);
  return out;
}
