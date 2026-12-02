import { PIECES } from '../constants';
import type { Difficulty } from '../types';
import { UTIL, UTIL_RANGES, type UtilParams } from './utilParams';
import type { CognitionParams } from './intent';

/**
 * Tunable bot strategy (drive to win, building, the elimination pipeline), in one record so self-play training can
 * search over it. A Bot takes a BotParams (default DEFAULT_BOT_PARAMS); `flattenParams` / `withParams` give the
 * trainer flat numeric keys like `drive.push.pro`, `buildSkill.hard.coverChance` or `buildTuning.coverScore`.
 * Execution skill (reaction, aim error, decision speed) is not here: it stays in aim.ts / bot.ts. How the view hand
 * moves (AimFeel), how long a bot commits to the enemy it aims at (`aim.*`) and gun handling against recoil
 * (compensation, burst discipline: `gunSkill.*`) are here so the trainer can tune them.
 */

const D = <T>(easy: T, medium: T, hard: T, pro: T): Record<Difficulty, T> => ({ easy, medium, hard, pro });

/**
 * Drive to win (Medium/Hard/PRO; easy players stay calmer).
 * - offenseAt / offenseCash: from this time, or once this much money (carried + banked) is in hand with a gun,
 *   the bot is on an offensive plan: buy bridge + walls, cross, fight to the bunker, seal.
 * - push: added to bridge/attack/seal scores while on offense; shopForPush: shop score when the plan buys push gear.
 * - plinkRange: past this a fight across water isn't worth a goal (shots still go out in passing); on the same
 *   island the bot closes in instead (maxRange caps its preferred range, sprinting while the gap is > sprintGap).
 * - reengageSec: a retreat (disengage/heal) lasts at most this long unless I'm still being hit or very low.
 * - guardFreshSec: guarding home only for an intruder seen on my island this recently.
 * - collectCarried: once carrying what the push needs, the generator only matters past this much cash.
 * Elimination pipeline:
 * - steelRich: cash (carried + banked) from which Hard/PRO carry a steel seal kit (a respawn pistol can't break it).
 * - sealAway: seal bonus for a rival seen away from home, or not seen on their island for emptyHomeSec while I'm
 *   on it (their bunker is empty); sealAwayTarget: rival-choice
 *   bonus for such a rival while I carry a full kit and can walk to their island.
 * - Respawn window (LIFECYCLE.respawnSec, read live from the rival's respawnAt): a dead rival whose bunker is within sealRaceM m and that I can sprint to before they're
 *   back (+ windowSlackSec) gets pushed: seal it with a kit (windowPush added to seal), else hold their door
 *   (half of it added to attack). respawnCautionSec: right after my own respawn no pushes or offense (re-gear).
 * - siegeDist: camping a sealed bunker this far out from its weakest doorway; siegeAfterDeath: how long after the
 *   owner's death the camp holds without seeing them; siegeScore: attack score while camping.
 * - huntSeenSec: a rival whose bunker is sealed (no respawn there to wait for) seen this recently on an island I
 *   can't walk to gets hunted there (bridge or hook over), not waited for at their plugged door. Replay a.faereplay:
 *   two PROs, each on the other's island with both bunkers sealed, stood still 10.7 min until sudden death.
 * - strandedSec: cut off from home (no walk, too few decks, no hook that reaches home from any shore here, none to
 *   buy) this long, the last resort: swim home (a death; the respawn puts me there). On the center it never swims:
 *   it holds it and farms the gold station. It no longer doubles for a hook in hand: one that reaches home gets walked to its
 *   launch spot and fired, and two that couldn't held a PRO 178 s on the center (ffa8-pro seed 5).
 * - fireRangeMult: Medium+ hold fire past this × the gun's falloff end (damage floor) unless that enemy is hitting me.
 * - crossFire: hold fire at an enemy farther than this (m) who isn't on the island I stand on (across the water, or
 *   either of us on a bridge) unless that enemy is hitting me or is my last rival: no plinking in passing, the
 *   fights happen up close.
 * - sealBonus: added to the seal goal (seals win games); sealedHunt: added to attack/fight against a rival whose
 *   bunker is sealed (each death of theirs eliminates them); sealedFocus: among visible enemies, one with a sealed
 *   bunker counts as this many times closer when choosing whom to shoot.
 * - kitlessAttack: taken off the attack goal while short of a seal kit (that I can afford) for an unsealed rival:
 *   shop for it first, so a kill at their bunker turns into a seal (by tier).
 * - hardKit: a seal kit of metal/steel plugs, not wood or sandbags: with fewer hard plugs than doors to seal, buy metal
 *   once the cash is this many metal prices (0 = never: Easy). A respawn pistol shoots a wood plug out in ~7 s.
 * - reinforceHp: camping a sealed bunker with a wall in my pocket, add a second layer outside the softest doorway
 *   while its plugs total less than this hp (0 = never: Easy).
 * - sealedCaution: added to the disengage hp line while my own bunker is sealed (by tier).
 * - sealedHome: added to defend (clear my plugged doorway) while my own bunker is sealed and no enemy is within
 *   SEALED_HOME_CLEAR m: dying sealed is an instant elimination, so unseal before picking fights.
 * Wooden piers (sim/docks.ts):
 * - dockShot: odds, per roll (every dockRollSec while it's on), of blowing out the pier section an enemy stands on
 *   (or the one under the piece they hide behind) with a rocket or grenade instead of shooting them;
 *   dockDefend: added when it's my own island's pier (an attacker crossing toward me);
 *   dockMinRange: never closer than this to the section (my own blast).
 *   Pushing over a pier with a broken section needs nothing extra: the bridge lane runs along the pier, so the gap
 *   is where the bridge's next scaffold goes.
 * - stallSec / stallDist / stallBanSec: goal watchdog (a goal with no progress for stallSec is dropped for
 *   stallBanSec; progress = something built/bought/shot, or getting stallDist m further from where the goal started
 *   than ever before, so pacing back and forth over the same ground doesn't count).
 */
export type DriveParams = {
  offenseAt: Record<Difficulty, number>;
  offenseCash: Record<Difficulty, number>;
  push: Record<Difficulty, number>;
  shopForPush: number;
  plinkRange: number;
  maxRange: Record<Difficulty, number>;
  sprintGap: number;
  reengageSec: number;
  reengageHp: number;
  guardFreshSec: number;
  collectCarried: number;
  steelRich: number;
  sealAway: number;
  sealAwayTarget: number;
  emptyHomeSec: number;
  sealRaceM: number;
  windowSlackSec: number;
  windowPush: number;
  respawnCautionSec: number;
  siegeDist: number;
  siegeAfterDeath: number;
  siegeScore: number;
  huntSeenSec: number;
  strandedSec: number;
  stallSec: number;
  stallDist: number;
  stallBanSec: number;
  fireRangeMult: number;
  crossFire: Record<Difficulty, number>;
  sealBonus: number;
  sealedHunt: number;
  sealedHome: Record<Difficulty, number>;
  sealedCaution: Record<Difficulty, number>;
  sealedFocus: number;
  kitlessAttack: Record<Difficulty, number>;
  hardKit: Record<Difficulty, number>;
  reinforceHp: Record<Difficulty, number>;
  /**
   * Spoils of war: rival-choice bonus per $1000 of bounty on a sealed / trapped rival (skilled players only: an easy or
   * medium bot picking a PRO for the money was what flipped the botBuild seed-2 game); finishTrapped: one trapped in reach.
   */
  spoilsTarget: Record<Difficulty, number>;
  finishTrapped: number;
  dockShot: Record<Difficulty, number>;
  dockDefend: number;
  dockMinRange: number;
  dockRollSec: number;
  /**
   * Sudden death: leave for the center island (where the ring ends) once the ring will reach me less than this many
   * seconds after I'd get there walking (a route round by other islands counts in full). By skill.
   */
  stormLead: Record<Difficulty, number>;
  /**
   * Sudden death, no walk onto the center island, and the decks I carry plus all I can buy fall short of the bridge
   * there (generators are off: it never finishes): the storm goal holds a defensive spot instead (cover from whoever I
   * saw last, else the lee of my bunker away from the centre) at this score, and the dead-end bridge scores 0 (replay
   * 711c27: a broke Hard paced a bridge with 1 of 14 decks for a minute in the open). 0 = the old bridging.
   */
  sdHold: Record<Difficulty, number>;
  /**
   * Judgement (replay da08b5, the user: "they should use pro judgement"): how much of the expected-value read goes into
   * the seal, home-run and recover choices: 0 = the crude fixed scores, 1 = the full EV (can I get there and plug
   * before they respawn, what does dying cost me now, can I get home before the next threat). Tiers differ in the
   * quality of the read, not in access to the choice.
   */
  judgement: Record<Difficulty, number>;
  /**
   * Out on a bridge (off every island) with no decks, nobody in sight and my goal standing still this long (s): walk
   * back to the island it hangs off (no walk back: swim home unless a death there would be final). 0 = off.
   */
  tipSec: number;
  /**
   * Sudden death drops unbreakable concrete slabs over every bunker doorway (barriers.ts): whoever is inside then stays
   * inside until the storm gets them. From this many seconds before sudden death, get out of any bunker and don't step
   * into one. By skill (0 = unaware).
   */
  barrierLead: Record<Difficulty, number>;
  /**
   * Sudden death: an enemy shut in a bunker behind the slabs can't be reached and the storm will finish them. Past
   * this many metres I leave them be (no walking up to wait at a slab) and play the ring; closer, I still answer them
   * (they can shoot out through the slits). By skill (0 = unaware: chase them like anyone else).
   */
  shutInRange: Record<Difficulty, number>;
  /**
   * Firing slits (slit.ts): a rival trapped in their sealed bunker can be shot through the window slits. Odds that I
   * take a slit angle on them this trap (rolled once per rival per trap; 0 = just wait at the door). By skill.
   */
  slitShoot: Record<Difficulty, number>;
  /** Only walk to a slit angle this many metres away or nearer (else keep camping the door). */
  slitSearchM: number;
  /** Widest line through a slit I'll shoot along, radians off square on (the 0.3 m wall eats the rest). */
  slitMaxAngle: number;
  /**
   * Trapped myself with the sieger in sight through a slit: odds (per trap) I shoot it out of the slit instead of
   * working on the plug, while more than slitOutReserve seconds are left on the breakout clock. By skill.
   */
  slitOut: Record<Difficulty, number>;
  slitOutReserve: number;
};

/**
 * How well a player of each skill builds. Same moves for everyone; better players see the need sooner, do it more
 * often, place cleaner and chain pieces with less dithering.
 * - coverChance: odds of throwing down a wall when shot at in the open (before personality).
 * - coverDelay: seconds from the first hit to starting the wall (noticing + choosing the piece).
 * - gap: extra pause between two pieces of a sequence (PRO chains them back to back).
 * - misplace: odds a piece goes somewhere silly (off to the side, skewed).
 * - fort: share of the home fortification plan this player bothers with (before personality).
 * - peekHide / peekOut: seconds behind cover and out shooting when peeking.
 * - pieceSec: fastest a hand can throw combat pieces one after another (s, human cap; on top of the sim's placeSec).
 * - ramp: odds a fight calls for a ramp (high ground, or up to a rival standing higher); 0 = never.
 * - rampChain: ramps chained forward and up toward the rival from a perch (0 = one ramp only).
 * - reinforce: odds of answering a cracked cover wall with a fresh (stronger) one beside it instead of soaking it.
 */
export type BuildSkill = {
  coverChance: number; coverDelay: number; gap: number; misplace: number; fort: number;
  peekHide: number; peekOut: number; highGround: boolean; bridgeCover: boolean; altRoute: boolean;
  pieceSec: number; ramp: number; rampChain: number; reinforce: number;
};

/** Every building tunable outside the per-skill table. */
export type BuildTuning = {
  /** Never build anything within this of my own bunker without checking the way out stays open. */
  ownBunkerCheck: number;
  /** The way out of my bunker must stay ≥ 1.3 m wide: pieces grown by this per side on top of the player radius. */
  clearanceMargin: number;
  /** Keep doorways themselves (where a plug would sit) completely free. */
  doorKeepOut: number;
  /** Cash (carried + banked) kept back before buying fortification pieces: fortReserve × (1 − builder). */
  fortReserve: number;
  /** Builders at least this keen fortify before carrying a seal kit and even when a rival is in reach. */
  fortEarlyBuilder: number;
  /** Everyone else fortifies only with at least this many rivals left, carrying a kit, and no rival in walking reach. */
  fortMinRivals: number;
  /**
   * Fortify-builder threshold by tier: a strong player whose builder trait is at least this fortifies like a keen
   * builder (dying with my bunker sealed is final, so keeping sealers off my doorways pays). 1 = never.
   */
  fortSealedRule: Record<Difficulty, number>;
  /** Combat cover walls carried (× (0.4 + builder), rounded) by skill. */
  coverCarry: Record<Difficulty, number>;
  /** Rich enough (carried + banked) for metal instead of wood cover. */
  metalCoverAt: number;
  /** Carry a ramp for high ground in fights (skills with highGround) from this much cash. */
  rampAt: number;
  /** Bridge side walls: one per this many scaffolds of a bridge (× min(1, 0.3 + builder)). */
  scaffoldsPerBridgeWall: number;
  /** Bridge side walls go up once the deck is this far out over the water, and at least this far apart. */
  bridgeWallFrom: number; bridgeWallEvery: number;
  /** Shot at: build only when there's no cover spot within this, and stop covering after this long without contact. */
  coverNearSpot: number; coverForgetSec: number;
  /** Walls (or bags) one cover episode may use before giving up on it; a failed roll waits this long. */
  coverMaxPieces: number; coverRetrySec: number;
  /** Distance from me to the cover wall I throw down. */
  coverDist: [number, number, number];
  /** High ground: fight on the same island at this range, for this long, before throwing a ramp down. */
  highGroundRange: readonly [number, number]; highGroundAfter: number; perchSec: number;
  /** A fortification slot that won't place is left alone this long (repair waits for calm anyway). */
  slotBackoffSec: number;
  /** Ahead by this much health+shield on the shooter: fight instead of building/hiding. */
  pushLead: number;
  /**
   * A bridge tip where no deck fits: retry this often; after this long go round (alt lane) or leave it this long.
   * laneBanSec: a center bridge that stuck is no longer the way to a rival for this long (bridge to them directly).
   */
  bridgeRetrySec: number; bridgeStuckSec: number; bridgeHoldSec: number; laneBanSec: number;
  /** Hotbar slots building never takes (guns, medkits, grenades, potions need room too). */
  freeSlots: number;
  /** Goal weights: covering under fire beats fighting in the open; fortifying is a calm-time job. */
  coverScore: number; fortifyScore: number;
  /** A cover wall below this share of its hp counts as cracked (reinforce or move). */
  crackedAt: number;
  /** Holding the same cover this long (s), or at home, a fresh wall is the strongest I carry (else the fastest, cheapest). */
  holdSec: number;
  /** Wall set this far (m) to the side away from where I peek, so the peek step is short. */
  coverOffset: number;
  /** Peek step past the wall's edge (m). */
  peekStep: number;
  /** Spare ramps carried by skill (skills with ramp > 0), and metal walls carried beside wood by skilled players once rich. */
  rampCarry: Record<Difficulty, number>; metalCarry: Record<Difficulty, number>;
  /** Ramp toward a rival standing at least this much higher (m), within highGroundRange. */
  rampUpTo: number;
  /** Ramps bought right after the gun (before bridging gear) by skill, if the cash is there. */
  rampFirst: Record<Difficulty, number>;
  /** Masters (reinforce > 0.8) throw a plug piece down as cover when the rival's bunker is further than this (m). */
  kitCoverM: number;
};

/**
 * Teams play (teams matches only; free-for-all never reads these).
 * - focus: rival-choice bonus per teammate already going after that rival, and for whoever just hurt a teammate near
 *   me (focus one target: the team converges on one enemy island).
 * - groupPush: bridge/attack/seal bonus per teammate already on my target's island (half for one going after the same
 *   rival): the team pushes one island together.
 * - assistM / assistSec / assistScore: go help a teammate an enemy hurt within assistSec, if they're within assistM.
 * - regroupM / regroupScore: on offense, a pusher more than regroupM behind a teammate who goes after the same rival
 *   (and is nearer their island) catches up first (goal 'regroup'), so the team arrives together.
 * - defendMin: from this many players left on my team, one bot (the lowest id) stays home as the defender.
 * - defendBias: the defender's guard/fortify/cut/defend bonus, also taken off its bridge/attack/seal.
 * - follow: rival-choice bonus for the push lead's rival (the lead: the non-defender bot whose home is nearest an
 *   enemy island, lowest id on ties); the rest of the team goes for the same island instead of each its own neighbour.
 * - assistLowHp: extra assist score for a teammate in trouble, × their missing health (0..1).
 * - focusFire: in teams, an enemy who is hurting a teammate counts as this many times closer when picking whom to
 *   shoot (focus one target).
 * - waitM / waitSec: the push lead, about to step onto the rival island, waits up to waitSec at the bridge head for
 *   a pusher still more than waitM behind (so the team hits together; never in sight of an enemy).
 */
export type TeamParams = {
  focus: number; groupPush: number;
  assistM: number; assistSec: number; assistScore: number;
  regroupM: number; regroupScore: number;
  defendMin: number; defendBias: number;
  follow: number; assistLowHp: number; focusFire: number; waitM: number; waitSec: number;
};

/**
 * Grappling hook (sim/grapple.ts): when to buy one and when to use it.
 * - buyAt: cash (carried + banked) from which this skill carries a hook (Infinity = never).
 * - crossBuyAt: with a crossing to make (a bridge I'd otherwise build), a hook comes before scaffolds from this much cash.
 * - crossMax: hook over to an island I want but can't walk to once its near edge is this close to my eye (the hook
 *   reaches 26 m, the islands are 36 m apart: a few decks out first). Also what counts a rival as hook-reachable.
 * - crossInset: aim this far in from that island's edge (so I land on it, not on the cliff face).
 * - escapeHp: hp + shield under this with an enemy in sight within escapeNear: hook away (at least escapeMin m).
 * - yankMin / yankMax: yank an enemy in this distance band when it pays: open water between us (they drop in), they
 *   hold high ground (yankHigh m above me), or my gun wants them closer (past yankFalloff × its falloff start).
 * - yankRate: yank tries per second while one would pay (seeded rng: not every chance).
 * - keepForTravel: uses held back for crossing while my target island is out of walking reach.
 * - releaseDist: on my own rope, let go this close to the anchor when the fling lands me on solid ground at its level
 *   (keeps the speed instead of the arrival stop; 0 = always ride it in). No stick input on a rope: strafe would nudge
 *   the pull sideways.
 */
export type HookParams = {
  buyAt: Record<Difficulty, number>;
  crossBuyAt: Record<Difficulty, number>;
  crossMax: number; crossInset: number;
  escapeHp: number; escapeNear: number; escapeMin: number;
  yankMin: number; yankMax: number; yankHigh: number; yankFalloff: number; yankRate: number;
  keepForTravel: number;
  releaseDist: number;
};

/**
 * Spike traps (sim/traps.ts).
 * - carry: traps to own (standing + carried) by skill, once `rich` cash (carried + banked) is in hand.
 * - setScore: goal score for setting one at home (doorways first, then the wall beside the front door) in calm times.
 * - avoidPad: keep this far (m) beyond an enemy trap's reach when walking.
 * - shootRange: an enemy trap this close in my way (or at where I'm going), with nobody in sight: shoot it first.
 */
export type TrapTuning = { carry: Record<Difficulty, number>; rich: number; setScore: number; avoidPad: number; shootRange: number };

/**
 * Sentry turrets (sim/turrets.ts). Every tier buys and places them; the tiers differ in judgement, not access.
 * - carry: turrets to have standing (plus carried) at home, once `rich` cash (carried + banked) is in hand, no enemy
 *   near; a standing one under renewHp counts as gone (renewHp 0: only once it's broken). Easy and Medium count as rich
 *   lower (any cash spare past the turret and its change): their poor judgement is buying one, not never seeing one.
 * - odds: chance (rolled every 90 s, a hash: no rng draw) that the urge to buy one is on for that spell: Easy rarely.
 * - place: 0 = a random spot on my island, 1 = beside my bunker, 2 = with a clear line on my front door's approach,
 *   3 = covering the doors and bridge landings no turret of mine covers yet.
 * - setScore: the 'trap' (home defence) goal's score for setting one. threatened: ≥ 0.5 = also set one with an
 *   intruder on my island while nobody is on me (PRO: when home is threatened).
 * - counter: 0 = blunder (ignore it; easyShoot = odds per turret of shooting back once it fires at me), 1 = shoot it when
 *   it's in range, 2 = shoot it from outside its range (long gun) or blow it up (rocket / grenade), and route around it.
 * - engageM: an enemy turret this close (and in a clear line) is dealt with. routeRisk: extra metres a route pays per
 *   bridge it covers (counter 2). giveUpSec: shooting at one this long without killing it, leave it for a while.
 * - guardM: a turret guarding what I'm going for (on the island I'm sealing, attacking or camping, with a line on two
 *   or more of its open doors) is dealt with from this far, even off my way. One covering a single door doesn't stop a
 *   seal (sealThrough: odds per turret, hashed, of plugging that door anyway, the uncovered doors first).
 * - boom: what I blow one up with: 0 = guns only, 1 = a rocket, 2 = a grenade too, 3 = a charge set at its foot too.
 * - sneak: odds per turret (hashed) of walking up to it by a spot out of its line (a wall or cover between us).
 * - Endgame (endLeft or fewer players left of more, me included): a new turret is turtling, not pressing the attack (the last
 *   two sat on theirs past sudden death: ffa8-mixed decided 172 vs main 182 over seeds 1-400). endBuy: odds (rolled per
 *   90 s spell, hashed) that I still buy or set one then (good judgement: none; from 4 left, Hard too: decided 179 vs
 *   170 with 3 left and Hard 0.15, main 182). endPush: how much harder I go at enemy
 *   turrets then: guard/engage range × (1 + endPush / 2), sealThrough and sneak at least endPush, one boom level up from
 *   0.5 (a rocket, grenade, charge sooner).
 */
export type TurretTuning = {
  carry: Record<Difficulty, number>; rich: Record<Difficulty, number>; odds: Record<Difficulty, number>;
  place: Record<Difficulty, number>; renewHp: Record<Difficulty, number>; setScore: number; threatened: Record<Difficulty, number>;
  counter: Record<Difficulty, number>; easyShoot: number; engageM: Record<Difficulty, number>; routeRisk: number; giveUpSec: number;
  guardM: Record<Difficulty, number>; sealThrough: Record<Difficulty, number>; boom: Record<Difficulty, number>; sneak: Record<Difficulty, number>;
  endLeft: number; endBuy: Record<Difficulty, number>; endPush: Record<Difficulty, number>;
};

/**
 * How a bot's view moves (aim.ts Aim.look): a damped spring on yaw/pitch, capped by the skill's turn speed.
 * - spring: natural frequency (rad/s): how fast a flick closes. Tracking lag behind a moving target ≈ 2·damping/spring s.
 * - damping: < 1 overshoots a flick slightly and settles (PRO ≈ 5%), 1 eases in with no overshoot.
 * - maxAccel: angular acceleration cap (rad/s²): no instant starts/stops.
 * - driftHz: how fast the aim error wanders (OU mean reversion, 1/s): low = slow hand drift, never tick-to-tick noise.
 * - holdSec: after losing sight of the enemy, keep looking at where they were this long before turning back to the walk.
 */
export type AimFeel = { spring: number; damping: number; maxAccel: number; driftHz: number; holdSec: number };

/**
 * Aim at one enemy at a time: feel per skill, plus target hysteresis.
 * - commitSec: stay on the enemy I'm aiming at at least this long while I can still see them.
 * - switchRatio: after that, switch only to an enemy closer than this × the current one's distance.
 * - hurtSec: whoever hit me in the last hurtSec s, while in sight and within reach of a gun I have rounds for, is the
 *   enemy my gun goes to, past the nearest / sealed / kill-leader pick and the commitSec stickiness (replay 711c27: a
 *   Hard kept its rifle on a human 150 m off, a shot it wouldn't take, while a PRO sniped it from 88 m). The gun only:
 *   the pick that drives where I walk stays. Out of reach they get no pull. 0 = off.
 */
export type AimParams = { feel: Record<Difficulty, AimFeel>; commitSec: number; switchRatio: number; hurtSec: number };

/**
 * Where a bot looks when it isn't shooting (gaze.ts): like a person, along the way it walks, drifting a little, with
 * the odd glance at a threat or around; eyes on an enemy only to shoot, when threatened, or a short look on first
 * sighting. Per skill:
 * - firstLookSec: look at a newly sighted enemy this long (× 0.6–1.4), then back to the path.
 * - glanceRate: calm glances per second (look at an enemy in sight / where one was last seen, or around).
 * - glanceSec: how long a glance lasts (× 0.6–1.4).
 * - threatShare: share of glances that check an enemy (in sight or last seen) rather than just looking around.
 * - driftDeg: how far the calm view wanders off the path (SD, degrees).
 * - turnRate: calm turn speed cap (rad/s); engaging uses the aim hand's full speed.
 * - engageLeadM: eyes go on an enemy this many metres before they come into shooting distance (about to shoot), so the
 *   turn is done by the time they're worth a shot, like main's always-on tracking. 0 cost the fight tempo: ffa8-mixed
 *   x60 decisive 9/60 vs main 26/60, PRO wins 36 vs 45; 15 m all tiers: 20/60, PRO 44. Easy notices late (6 m) and
 *   checks on enemies less (first look 0.6 s, threatShare 0.2): its long looks pre-aimed it level with Medium.
 */
export type GazeSkill = { firstLookSec: number; glanceRate: number; glanceSec: number; threatShare: number; driftDeg: number; turnRate: number; engageLeadM: number };
/**
 * - engageHoldSec: keep my eyes on the enemy I engaged this long after I'd stop shooting (no flicking away mid-fight).
 * - threatSec: an enemy who hit me within this long is a threat: eyes on them (or where they were).
 * - aimedAtDeg / aimedAtM: an armed enemy within aimedAtM whose view points within aimedAtDeg of me is a threat (someone
 *   lining me up gets looked back at, so a fight is a trade, not a free first kill on a bot looking down its path).
 * - resightSec / firstLookM: an enemy unseen this long gets a fresh first look when they show up again within firstLookM.
 */
export type GazeParams = { skill: Record<Difficulty, GazeSkill>; engageHoldSec: number; threatSec: number; aimedAtDeg: number; aimedAtM: number; resightSec: number; firstLookM: number };

/**
 * Gun handling against recoil (the sim's recoil climbs the shooter's real aim, gunplay.recoilKick), per skill. Like a
 * strong human: pull the climb back down, tap/burst at range so recoil and bloom settle, spray up close.
 * - recoilComp: share of each kick pulled back down on the next tick (0 = rides the climb, 1 = perfect).
 * - burstShots: past sprayRange, an automatic gun (rifle / SMG) fires at most this many shots in a row, then
 * - burstPause: waits this long (s) before the next burst. Within sprayRange: full auto.
 */
export type GunSkill = { recoilComp: number; burstShots: number; burstPause: number; sprayRange: number };

/**
 * Healing (heal.ts): what a strong player keeps stocked and when they use it, mid-fight included.
 * - stock / stockAt / stockPer / stockMax: carry `stock` heals (medkits + heal potions) once `stockAt` cash (carried +
 *   banked) is in hand, one more per `stockPer` above that, at most `stockMax`.
 * - safeHp: out of a fight (no enemy in sight, unhurt for quietSec s), patch hp up at or below this.
 * - midFight: >= 0.5 heals mid-fight too; below that only between fights (Easy: a weak player forgets the medkit
 *   until the fight is over; with mid-fight heals Easy out-placed Medium in mixed FFAs, 5.01 vs 5.06).
 * - fightHp: in a fight, hp + shield at or below this wants a heal; a burst of `burst` damage (about a second) wants one
 *   up to fightHp + burstHp.
 *   PRO 35 (was 45): a 2 s medkit at 45 handed the other side free hits and dragged fights out (botBuild seeds 2-7
 *   PRO/Easy 1.49 -> 2.24; holdout seeds 8-15 2.03 -> 2.16). PRO still heals mid-fight, just later and smarter.
 * - pressHp: the enemy in front of me at or under this hp + shield (and not above me): press the kill, no heal.
 * - openDist: an enemy in sight this far off or more: heal where I stand.
 * - reloadWeight: chance (per incident) to use an enemy's reload as the heal window (an item that finishes within their
 *   reload + reloadSlack s).
 * - coverFirst: chance (per incident) to break line of sight before healing; hideSec: give up hiding after this long
 *   and heal in the open. Below PRO 0: measured, hiding to heal dragged hard-vs-hard duels out (decisive 29/40 vs 37/40
 *   on main, ×40) while healing where I stand kept them decisive (39/40). PRO too on the post-seal-fix main (pro-vs-hard decisive).
 * - hideM: cover this close (or a wall I can throw) is worth breaking line of sight for; farther, heal where I stand.
 * - reHealSec: after a mid-fight heal, no other one for this long unless a burst lands (one heal per exchange: fights end).
 * - pressLead: mid-fight, my hp + shield this far above the enemy in front of me: push the kill instead of healing.
 * - punishHp: an enemy in sight healing (medkit or drink) while my hp + shield is at least this: rush them.
 * - detourM: a potion seller this close on my island, short of heals and no enemy in sight: go buy heal potions.
 * - restock: >= 0.5: retreating on low hp with no heal held, the cash for a medkit and my shop in reach: run to the shop,
 *   buy one and heal instead of backing off for minutes (PRO; a strong player's reflex).
 * - slotValue / keep: a full hotbar drops its least-wanted item (keep weight under slotValue) to make room for a heal.
 * - fightShield: mid-fight, shield at or under this with a shield potion held and nobody close (none in sight, behind
 *   cover, or the one in sight openDist+ off): drink it (replay 711c27: a PRO traded sniper shots with 6 big shield
 *   potions undrunk). -1 = off.
 */
export type HealParams = {
  stock: Record<Difficulty, number>; stockAt: Record<Difficulty, number>; stockPer: number; stockMax: number;
  safeHp: Record<Difficulty, number>; quietSec: number; midFight: Record<Difficulty, number>;
  fightHp: Record<Difficulty, number>; burst: number; burstHp: number; pressHp: number; openDist: number;
  reloadWeight: Record<Difficulty, number>; reloadSlack: number;
  coverFirst: Record<Difficulty, number>; hideSec: number;
  reHealSec: number; pressLead: number; punishHp: number; hideM: number;
  detourM: number; restock: Record<Difficulty, number>;
  slotValue: number; fightShield: Record<Difficulty, number>;
  keep: { pistol: number; trap: number; ramp: number; speedPotion: number; grapple: number; sandbags: number; grenade: number };
};

/**
 * Weapon in hand (like a strong human: commit to a weapon, finish a reload, never thrash; a switch cancels a reload).
 * - holdSec: after a switch, keep the new weapon at least this long (unless it's out of ammo, or empty in a close fight);
 *   rocketHoldSec for the rocket launcher (drawn for a shot, it gets fired) unless an enemy is a threat.
 * - threatM: an enemy in sight this close (or hitting me within hurtSec) is a real threat: the only reason to drop a
 *   rocket reload for a loaded gun, and no time to pick up an empty launcher.
 * - shotgunHyst: holding the shotgun, keep it until the target is this far past the shotgun range (no flip-flop at 8 m).
 */
export type WeaponParams = { holdSec: number; rocketHoldSec: number; threatM: number; hurtSec: number; shotgunHyst: number };

/**
 * The vault (sim/vault.ts), used like a strong player: shops pay from it anywhere, so cash is banked rather than
 * carried (it drops on death), and a restock loadout refills the hotbar on every respawn.
 * - medkits / scaffolds: restock loadout counts by skill (0 = not in the loadout).
 * - keep: carried cash the loadout tops up on respawn (pocket money for a potion seller off-island).
 * - buy: >= 0.5 lets the vault buy what it lacks for the loadout with vault cash.
 * - carry: carried cash a bank trip leaves on me, by skill (a weak player carries too much); bankMin: carried excess worth a trip to the vault.
 * - upgradeAt: cash (carried + banked) to have to spare beyond the next vault level's price before buying it.
 * - upgradeScore: goal score of the trip to the vault to buy that level; upgradeNear: added when the vault is within
 *   UPGRADE_NEAR_M (at the shop next door: buy it on the same trip, before a geared bot's seal/attack takes over).
 * - healSlot: hotbar slots of the building reserve (buildTuning.freeSlots) a medkit on the hotbar already fills.
 * - stashCharge / stashMed: chance (rolled once per life) of thinking ahead: keep one charge / one medkit stored in the
 *   vault on the bunker floor for a trapped respawn (grab the charge, blow the seal), bought from the cash left over
 *   once this trip's needs are bought (no fixed sum: user, 2026-11-30); stashScore: goal score of the trip into the
 *   bunker to put it in. Every tier may; Easy rarely, Medium sometimes, Hard usually, PRO always (user, 2026-11-29).
 * - stashJudge: how well the tier judges what it needs (bots/plans.ts nextPurchase). A good judge stashes the surplus
 *   right after this trip's needs (ammo, the first heal, a first smoke, the seal kit, the crossing's decks); a weaker one
 *   counts its wants as needs too (the whole heal stock, more smoke and a flash, building pieces) and stashes only what
 *   is left after those.
 * - grabSec: reaction time on a trapped respawn before going for the stored charge (PRO at once, Easy slow).
 */
export type VaultParams = {
  medkits: Record<Difficulty, number>; scaffolds: Record<Difficulty, number>; keep: Record<Difficulty, number>;
  buy: Record<Difficulty, number>; carry: Record<Difficulty, number>; bankMin: number; upgradeAt: Record<Difficulty, number>; upgradeScore: number; upgradeNear: number;
  healSlot: number;
  stashCharge: Record<Difficulty, number>; stashMed: Record<Difficulty, number>; stashJudge: Record<Difficulty, boolean>; stashScore: number;
  grabSec: Record<Difficulty, number>;
};

/**
 * Strength against a strong human (user replay 8a2134, 2026-11-28: a rifle user at ~45 m beat 7 Hard bots that
 * carried SMGs at 25-30 m, dropped $2651 on a death, and never sealed him in a 3 min 1v1 endgame).
 * - rifleAt: cash I could spend (carried + banked above the insurance) from which the rifle is bought right after the
 *   gun's ammo, before bridging gear (30 dmg to 25 m, still ~22 at 45 m; an SMG is down at its 6 dmg floor past 35 m).
 *   Infinity = the old late buy. longGun: >= 0.5 skips the SMG for the rifle (without saving up for it: rifleAt buys it).
 * - outranged: a rifle hitting me from past outrangedM (in the last outrangedSec) while my best gun at that range isn't
 *   a rifle: score of breaking line of sight when I can't close on them (not on the same ground), and for
 *   outrangedMemSec afterwards the rifle buy needs only its price (and the shop trip for it counts as urgent). 0 = unaware.
 * - bankAway / richCarry: carrying at least richCarry away from home with a walk home and nobody near: the trip home
 *   to the vault scores this (carried cash drops on death; the shops pay from the vault anywhere).
 * - endgameSeal / endgameLeft: with this many players or fewer still in, added to seal on the rival's open bunker and to
 *   the shop trip for a seal kit: the endgame is won by seal → kill → out, not by trading shots.
 * - leaderFocus: the rival leading in kills (at least 2, and more than mine) gets this rival-choice bonus, and counts
 *   (1 + this) times closer when choosing whom to shoot.
 */
export type StrengthParams = {
  rifleAt: Record<Difficulty, number>; longGun: Record<Difficulty, number>; outranged: Record<Difficulty, number>; outrangedM: number; outrangedSec: number; outrangedMemSec: number;
  bankAway: Record<Difficulty, number>; richCarry: number; endgameSeal: Record<Difficulty, number>; endgameLeft: number;
  leaderFocus: Record<Difficulty, number>;
};

/**
 * Sniper rifle (2026-11-27). A bolt gun for long sight lines, bought only when rich; the close fight is the SMG's/pistol's.
 * - taste: buy it only when the personality's range trait is at least this (Sniper archetype ~0.95; > 1 = never).
 * - buyAt: cash I could spend (carried + banked) before it's bought (after the seal kit and heals, never saved up for).
 *   Raised with the price (650 -> 800, 2026-11-28) so the same ~$250 is left for a heal after it.
 * - longM: and only when the rival's island centre is at least this far (a long sight line to hold).
 * - useM: draw it for a target at least this far; holding it, keep it down to useM - hystM (no flip-flop).
 * - steadySec: scoped and on target this long before the shot (wait for a steady shot); the aim cone is scaled by
 *   scopeAim while scoped (a scope steadies the hand); while steadying the bot stands still when nothing is chasing it.
 * - settleDeg: and hold the shot until the gun's scoped cone (base + the last shot's bloom, gunplay.spreadDeg) is down
 *   to this (deg): a patient shooter lets the crosshair settle after the bolt instead of firing into the bloom.
 * - crossShots: >= 0.5 lets it take the across-the-water shots other guns hold back (drive.crossFire).
 * - glint: score of breaking line of sight when a rival's scope glints at me from past strength.outrangedM (before the
 *   shot lands), via the same strength.outranged break-LOS goal; 0 = ignores glints.
 * - restock: >= 0.5: a dry sniper (no rounds at all) gets a box at the shop like the gun in hand: drawn at the counter so
 *   the box goes into it (replay 711c27: a PRO carried $9.7k and a 0/0 sniper).
 */
export type SniperParams = {
  taste: Record<Difficulty, number>; buyAt: Record<Difficulty, number>; longM: number; useM: number; hystM: number;
  steadySec: Record<Difficulty, number>; scopeAim: Record<Difficulty, number>; settleDeg: Record<Difficulty, number>; crossShots: Record<Difficulty, number>; glint: Record<Difficulty, number>;
  restock: Record<Difficulty, number>;
};

/**
 * Discipline (PRO match analysis, 2026-11-27: seed 1, 1 PRO + 7 Hard on harbor; the PRO lived ~8 min with plugged
 * doorways, re-sealed a rival with its own bunker sealed and was eliminated carrying $7,923). By tier; 0 = off.
 * - homeFirst: a plug in my own doorway is a debt. While I can clear it (or buy the charge that does) and can walk
 *   home, offence (seal / attack / raid / contest, bridging to a rival) is capped at debtCap, unless an enemy is
 *   within SEALED_HOME_CLEAR m (then fight). debtDefend: defend's floor in that state (unsealed home).
 *   debtSec: the cap is time-boxed: a debt with no plug cleared for this long lifts the cap for as long again (clear,
 *   then go; a plug it can't get through in time no longer pins it home). Camping a dead rival's respawn window is
 *   never capped (the kill ends their game).
 * - chargeShop: defend score when nothing I carry gets through the plug but I can pay for a charge: defend then
 *   walks to the shop and buys it (it used to score 0 and the plug dropped out of the bot's thinking).
 * - bankRisk / bankTripAt: carrying at least bankTripAt, banking scores bankRisk (never halved by the push) on my
 *   island before heading out, and from anywhere while my own bunker is plugged or sealed (a death then may be the
 *   end of the cash). The ungated walk home to bank is strength.bankAway.
 * - sticky: score bonus for the goal I'm on (was STICKY 0.1 for everyone); commitSec / commitBonus: for this long
 *   after a switch the new goal gets commitBonus on top (fight/defend/heal and bridge/shop were re-chosen every
 *   tick), out of combat only (no enemy in sight, no hit in the last 1.5 s) and never against disengage / storm / cover.
 * - sealAbortSec: a seal attempt that neither closes a doorway nor gets nearer the bunker for this long is dropped
 *   (goal ban of drive.stallBanSec).
 * - bridgeShort: short of decks for the gap by more than this, buy them first instead of laying a partial bridge
 *   (seen: bridging with 1 of 10 decks, then a trip back for the rest). 5, not 2: at 2 the PRO saved for decks and
 *   skipped the rifle (botStrength rifleAt test 1/6 seats).
 * - cheapKit: short of a full kit and the cash doesn't cover it in metal, buy wood plugs (hardKit never blocks a
 *   seal). kitShop: shop score for a seal kit while camping a rival's respawn window without one.
 */
export type DisciplineParams = {
  homeFirst: Record<Difficulty, number>;
  debtCap: number;
  debtDefend: number;
  debtSec: Record<Difficulty, number>;
  chargeShop: Record<Difficulty, number>;
  bankTripAt: number;
  bankRisk: Record<Difficulty, number>;
  sticky: Record<Difficulty, number>;
  commitSec: Record<Difficulty, number>;
  commitBonus: number;
  sealAbortSec: Record<Difficulty, number>;
  bridgeShort: Record<Difficulty, number>;
  cheapKit: Record<Difficulty, number>;
  kitShop: Record<Difficulty, number>;
};

export type BotParams = { drive: DriveParams; buildSkill: Record<Difficulty, BuildSkill>; buildTuning: BuildTuning; hook: HookParams; trap: TrapTuning; turret: TurretTuning; aim: AimParams; gaze: GazeParams; gunSkill: Record<Difficulty, GunSkill>; team: TeamParams; weapon: WeaponParams; heal: HealParams; vault: VaultParams; strength: StrengthParams; util: UtilParams; sniper: SniperParams; discipline: DisciplineParams; cognition: CognitionParams };

export const DRIVE: DriveParams = {
  offenseAt: D(Infinity, 330, 300, 180),
  offenseCash: D(Infinity, 3 * PIECES.wood.price, 3 * PIECES.metal.price, 3 * PIECES.wood.price),
  // PRO 0.35 → 0.2 with the 10 s respawn and the final sealed death: every lost push now costs 10 s and the carried
  // cash, and a PRO re-pushing its Hard neighbour died up to 12 times a game (botBuild seeds 2-7 PRO/Easy 2.30 → 3.19,
  // decisive 6/6; mixed ×60 PRO 3.29 → 3.17, tiers in order).
  push: D(0, 0.25, 0.25, 0.2),
  shopForPush: 0.75,
  plinkRange: 30,
  maxRange: D(Infinity, 20, 20, 24),
  sprintGap: 8,
  reengageSec: 20,
  reengageHp: 0.3,
  guardFreshSec: 4,
  collectCarried: 200,
  steelRich: 550,
  // 0.25 → 0.6 and 0.6 → 1.0: a bunker sealed while its owner is out ends in an elimination ~75% of the time (a
  // respawn-window seal ~35%: the trapped owner shoots a plug out), so the empty bunker is the one to go for.
  sealAway: 0.6,
  sealAwayTarget: 1.0,
  emptyHomeSec: 8,
  sealRaceM: 60,
  windowSlackSec: 2,
  windowPush: 0.6,
  respawnCautionSec: 8,
  siegeDist: 6.5,
  siegeAfterDeath: 16,
  siegeScore: 0.75,
  huntSeenSec: 30,
  strandedSec: 90,
  stallSec: 10,
  stallDist: 2.5,
  stallBanSec: 20,
  fireRangeMult: 2,
  // PRO only (measured: ~80% of 8-PRO FFA hits were drive-by shots across water at ~40 m while bridging/sealing).
  crossFire: D(Infinity, Infinity, Infinity, 25),
  sealBonus: 0.35,
  sealedHunt: 0.6,
  // Easy doesn't think that far ahead (it fights sealed like any other time); 1v1 Medium vs Easy 40 seeds: 78% with
  // 0.4 for everyone (main 90%), the one-death-and-out races went Easy's way too often.
  sealedHome: D(0, 0.4, 0.4, 0.4),
  // Raised bail-out hp line (0-1) while my own bunker is sealed: back off sooner when a death would be final.
  sealedCaution: D(0, 0.1, 0.2, 0.25),
  sealedFocus: 1.6,
  // Off attack while short of a seal kit I can afford (shop first): kills at their door should become seals.
  kitlessAttack: D(0, 0.25, 0.25, 0.25),
  // Mixed ×60 on main: respawn-window seals with a wood/sandbag plug ended in a breakout 75% of the time (owner's
  // pistol, ~7 s), all-metal/steel ones 3%. Hard/PRO buy metal plugs at once. Medium
  // off: at 2× the price it ranked below Easy in mixed ×120 (5.29 vs 5.19); its siege second layer is enough.
  hardKit: D(0, 0, 1, 1),
  // Same data: breakouts went through a lone wood plug (338/449) or a sandbag pair (99) with the sieger within 10 m
  // (90%) but the escapee spawn-protected: a second layer is what stops it (wood + wood ~14 s > the 10 s window).
  reinforceHp: D(0, 400, 400, 400),
  spoilsTarget: D(0, 0, 0.5, 0.5),
  finishTrapped: 0.8,
  dockShot: D(0.15, 0.45, 0.65, 0.85),
  dockDefend: 0.3,
  dockMinRange: 6,
  dockRollSec: 1,
  stormLead: D(0, 8, 12, 15),
  sdHold: D(0, 0.6, 0.6, 0.6),
  judgement: D(0.3, 0.6, 0.85, 1),
  tipSec: 8,
  barrierLead: D(0, 12, 20, 25),
  shutInRange: D(0, 14, 10, 8),
  // User replay 8e57e4: a Hard sealed the user three times and only ever hit them after they broke out at the door.
  slitShoot: D(0, 0.5, 1, 1),
  slitSearchM: 14,
  slitMaxAngle: 0.8,
  slitOut: D(0, 0, 1, 1),
  slitOutReserve: 4,
};

export const BUILD_SKILL: Record<Difficulty, BuildSkill> = {
  easy: { coverChance: 0.25, coverDelay: 1.4, gap: 1.6, misplace: 0.35, fort: 0.3, peekHide: 2.0, peekOut: 1.6, highGround: false, bridgeCover: false, altRoute: false, pieceSec: 1.2, ramp: 0, rampChain: 0, reinforce: 0 },
  medium: { coverChance: 0.55, coverDelay: 0.8, gap: 0.8, misplace: 0.12, fort: 0.55, peekHide: 1.4, peekOut: 1.3, highGround: false, bridgeCover: true, altRoute: false, pieceSec: 0.7, ramp: 0, rampChain: 0, reinforce: 0 },
  hard: { coverChance: 0.7, coverDelay: 0.5, gap: 0.3, misplace: 0.03, fort: 0.85, peekHide: 1.0, peekOut: 1.2, highGround: true, bridgeCover: true, altRoute: true, pieceSec: 0.45, ramp: 0, rampChain: 0, reinforce: 0.65 },
  pro: { coverChance: 0.95, coverDelay: 0.22, gap: 0.05, misplace: 0, fort: 1, peekHide: 0.6, peekOut: 0.9, highGround: true, bridgeCover: true, altRoute: true, pieceSec: 0.3, ramp: 0, rampChain: 1, reinforce: 1 },
};

export const BUILD_TUNING: BuildTuning = {
  ownBunkerCheck: 8,
  clearanceMargin: 0.3,
  doorKeepOut: 2.6,
  fortReserve: 200,
  fortEarlyBuilder: 0.7,
  fortMinRivals: 2,
  fortSealedRule: D(1, 1, 0.3, 0.3),
  coverCarry: D(1, 1, 2, 2),
  metalCoverAt: 500,
  rampAt: 300,
  scaffoldsPerBridgeWall: 4,
  bridgeWallFrom: 8, bridgeWallEvery: 7.5,
  coverNearSpot: 3, coverForgetSec: 6,
  coverMaxPieces: 3, coverRetrySec: 5,
  coverDist: [1.3, 1.6, 1.05],
  highGroundRange: [5, 35] as const, highGroundAfter: 1.2, perchSec: 12,
  slotBackoffSec: 30,
  pushLead: 30,
  bridgeRetrySec: 0.5, bridgeStuckSec: 4, bridgeHoldSec: 20, laneBanSec: 90,
  freeSlots: 2,
  coverScore: 1.05, fortifyScore: 0.5,
  crackedAt: 0.45, holdSec: 4, coverOffset: 0.45, peekStep: 0.7,
  rampCarry: D(0, 0, 1, 2), metalCarry: D(0, 0, 1, 1), rampUpTo: 1.2,
  rampFirst: D(0, 0, 0, 0), kitCoverM: 80,
};

export const TEAM: TeamParams = {
  focus: 0.45, groupPush: 0.3,
  assistM: 75, assistSec: 6, assistScore: 0.9,
  regroupM: 12, regroupScore: 1.1,
  defendMin: 3, defendBias: 0.45,
  follow: 0.9, assistLowHp: 0.4, focusFire: 1.4, waitM: 25, waitSec: 8,
};

export const HOOK: HookParams = {
  buyAt: D(1200, 450, 350, 300),
  crossBuyAt: D(Infinity, 160, 600, 110),
  crossMax: 25.5, crossInset: 2.5,
  escapeHp: 45, escapeNear: 20, escapeMin: 12,
  yankMin: 8, yankMax: 30, yankHigh: 2.5, yankFalloff: 1.2, yankRate: 0.6,
  keepForTravel: 1, releaseDist: 4,
};

export const TRAP_TUNING: TrapTuning = { carry: D(0, 1, 2, 3), rich: 350, setScore: 0.45, avoidPad: 0.35, shootRange: 9 };

export const TURRET_TUNING: TurretTuning = {
  carry: D(1, 1, 1, 1), rich: D(400, 500, 700, 650), odds: D(0.35, 0.5, 0.75, 1), place: D(0, 1, 2, 3),
  renewHp: D(0, 0, 0, 60), setScore: 0.5, threatened: D(0, 0, 0, 1),
  counter: D(0, 1, 2, 2), easyShoot: 0.35, engageM: D(30, 32, 90, 90), routeRisk: 80, giveUpSec: 30,
  guardM: D(30, 45, 90, 90), sealThrough: D(1, 0.5, 1, 1), boom: D(1, 2, 3, 3), sneak: D(0, 0.3, 0.7, 1),
  endLeft: 4, endBuy: D(1, 0.5, 0, 0), endPush: D(0, 0.5, 1, 1),
};

export const AIM_PARAMS: AimParams = {
  feel: {
    easy: { spring: 8, damping: 0.95, maxAccel: 70, driftHz: 2, holdSec: 0.5 },
    medium: { spring: 12, damping: 0.85, maxAccel: 120, driftHz: 2.5, holdSec: 0.6 },
    hard: { spring: 22, damping: 0.75, maxAccel: 220, driftHz: 3, holdSec: 0.7 },
    pro: { spring: 32, damping: 0.7, maxAccel: 320, driftHz: 3, holdSec: 0.8 },
  },
  commitSec: 0.6,
  switchRatio: 0.6,
  hurtSec: 3,
};

export const GAZE: GazeParams = {
  skill: {
    easy: { firstLookSec: 0.6, glanceRate: 0.06, glanceSec: 1.1, threatShare: 0.2, driftDeg: 12, turnRate: 4, engageLeadM: 0 },
    medium: { firstLookSec: 1, glanceRate: 0.045, glanceSec: 0.9, threatShare: 0.5, driftDeg: 8, turnRate: 5, engageLeadM: 20 },
    hard: { firstLookSec: 0.7, glanceRate: 0.035, glanceSec: 0.8, threatShare: 0.65, driftDeg: 6, turnRate: 6, engageLeadM: 15 },
    pro: { firstLookSec: 0.5, glanceRate: 0.03, glanceSec: 0.7, threatShare: 0.8, driftDeg: 4, turnRate: 7, engageLeadM: 15 },
  },
  engageHoldSec: 1.2, threatSec: 4, aimedAtDeg: 12, aimedAtM: 60, resightSec: 10, firstLookM: 50,
};

/** Easy sprays at any range (sprayRange Infinity: not tunable); better players compensate harder and burst at range. */
export const GUN_SKILL: Record<Difficulty, GunSkill> = {
  easy: { recoilComp: 0.25, burstShots: 30, burstPause: 0.3, sprayRange: Infinity },
  medium: { recoilComp: 0.6, burstShots: 6, burstPause: 0.35, sprayRange: 12 },
  hard: { recoilComp: 0.85, burstShots: 5, burstPause: 0.3, sprayRange: 14 },
  pro: { recoilComp: 0.95, burstShots: 4, burstPause: 0.22, sprayRange: 15 },
};

export const HEAL: HealParams = {
  stock: D(0, 1, 1, 2), stockAt: D(1200, 350, 220, 200), stockPer: 350, stockMax: 3,
  safeHp: D(30, 55, 65, 70), quietSec: 2.5, midFight: D(0, 1, 1, 1),
  fightHp: D(25, 35, 40, 35), burst: 35, burstHp: 20, pressHp: 35, openDist: 35,
  reloadWeight: D(0, 0.3, 0.5, 1), reloadSlack: 0.3,
  coverFirst: D(0, 0, 0, 0.5), hideSec: 2.5,
  reHealSec: 8, pressLead: 25, punishHp: 40, hideM: 4,
  detourM: 18, restock: D(0, 0, 0, 1),
  slotValue: 0.5, fightShield: D(-1, -1, 25, 25),
  keep: { pistol: 0.25, trap: 0.3, ramp: 0.35, speedPotion: 0.15, grapple: 0.8, sandbags: 0.4, grenade: 0.6 },
};

export const WEAPON: WeaponParams = { holdSec: 0.6, rocketHoldSec: 2.5, threatM: 12, hurtSec: 1, shotgunHyst: 2 };

export const VAULT: VaultParams = {
  medkits: D(0, 1, 2, 2), scaffolds: D(0, 0, 0, 0), keep: D(0, 0, 40, 40), buy: D(0, 0, 1, 1), carry: D(400, 400, 25, 25), bankMin: 80,
  upgradeAt: D(Infinity, 500, 200, 100), upgradeScore: 0.75, upgradeNear: 0.3, healSlot: 1,
  stashCharge: D(0.15, 0.45, 0.85, 1), stashMed: D(0.1, 0.35, 0.8, 1), stashJudge: D(false, false, true, true), stashScore: 0.8,
  grabSec: D(2.5, 1.2, 0.4, 0),
};

// Knob A/B 2026-11-27 (ffa8-mixed ×60, same seeds as main): only `outranged` holds every gate. The early rifle cut
// decisive-before-SD 24 → 15 and pushed Hard's placement to 4.5; bankAway took decisive to 5–20 and frozen to 477 s;
// leaderFocus cost PRO placement (3.18 → 3.4–3.5); endgameSeal showed no gain and pulls a 1v1 bot off cover. Those
// stay as tunable knobs (PARAM_RANGES) at 0 for the ES trainer.
export const STRENGTH: StrengthParams = {
  rifleAt: D(Infinity, Infinity, Infinity, Infinity), longGun: D(0, 0, 0, 0), outranged: D(0, 0, 0.9, 1), outrangedM: 30, outrangedSec: 2.5, outrangedMemSec: 90,
  bankAway: D(0, 0, 0, 0), richCarry: 700, endgameSeal: D(0, 0, 0, 0), endgameLeft: 3,
  leaderFocus: D(0, 0, 0, 0),
};

export const SNIPER: SniperParams = {
  taste: D(1.05, 0.9, 0.7, 0.6), buyAt: D(1350, 1250, 1100, 1050), longM: 70, useM: 40, hystM: 8,
  steadySec: D(0.9, 0.7, 0.7, 0.55), scopeAim: D(0.8, 0.6, 0.5, 0.4), settleDeg: D(9, 1.5, 0.5, 0.25), crossShots: D(0, 0, 1, 1), glint: D(0, 0, 0.8, 0.9), restock: D(0, 0, 1, 1),
};

// PRO only by default: on Hard too, the 1v1 PRO > Hard step fell to 70-90% (main 100%) and Hard sat at home up to
// 114 s in mixed ×60 (tests/fixtures/discipline-ab/hard-too.json turns Hard on for A/B).
export const DISCIPLINE: DisciplineParams = {
  homeFirst: D(0, 0, 0, 1),
  debtCap: 0.4,
  debtDefend: 0.95,
  debtSec: D(Infinity, Infinity, Infinity, 45),
  chargeShop: D(0, 0, 0, 1.1),
  bankTripAt: 500,
  bankRisk: D(0, 0, 0, 0.9),
  sticky: D(0.1, 0.1, 0.1, 0.1),
  // Off by default (mixed ×120 A/B, 2026-11-28): with commitment / seal abort / no-partial-bridge on, the longest home
  // sit was 64 s (off 49.5) and a PRO froze 730 s (off 288); commitment alone off was worse still (decisive 29).
  commitSec: D(0, 0, 0, 0),
  commitBonus: 0.25,
  sealAbortSec: D(0, 0, 0, 0),
  bridgeShort: D(Infinity, Infinity, Infinity, Infinity),
  cheapKit: D(0, 0, 0, 1),
  kitShop: D(0, 0, 0, 0.95),
};

// Strategic intent (intent.ts, bot-cognition P2). Shadow on every tier by default: the commander decides and shows its
// plan in the brain panel, play is bit-identical to the brain without it. live ≥ 0.5 lets the plan bias the goal pick.
export const COGNITION: CognitionParams = {
  live: D(0, 0, 0, 0),
  commitSec: D(8, 6, 4, 3),
  bias: {
    push: { bridge: 0.1, attack: 0.1, seal: 0.1 },
    sealNow: { seal: 0.35, attack: 0.2, bridge: 0.15 },
    bankThenPush: { bank: 0.3, shop: 0.1 },
    disengageHeal: { heal: 0.3, disengage: 0.2 },
    flank: { bridge: 0.2, attack: 0.1 },
    rotate: { storm: 0.3, contest: 0.1 },
    regear: { shop: 0.3 },
    hold: { defend: 0.15 },
    hunt: { attack: 0.3, bridge: 0.15, fight: 0.1 },
    thirdParty: { attack: 0.2, fight: 0.1 },
  },
  // Learned macro policy (policy.ts, bot-cognition P4): shadow on every tier by default (picked, never followed).
  policy: D(0, 0, 0, 0),
  policySec: D(8, 8, 8, 8),
};

export const DEFAULT_BOT_PARAMS: Readonly<BotParams> = Object.freeze({ drive: DRIVE, buildSkill: BUILD_SKILL, buildTuning: BUILD_TUNING, hook: HOOK, trap: TRAP_TUNING, turret: TURRET_TUNING, aim: AIM_PARAMS, gaze: GAZE, gunSkill: GUN_SKILL, team: TEAM, weapon: WEAPON, heal: HEAL, vault: VAULT, strength: STRENGTH, util: UTIL, sniper: SNIPER, discipline: DISCIPLINE, cognition: COGNITION });

/**
 * The hand params with every strength.* knob off: bot behaviour exactly as before 2026-11-28 (same code path). The
 * human-proxy benchmark (scripts/replays/proxy.ts) re-runs recorded games with it bit-exactly up to a mined moment, and
 * uses it for the fixed "human-style" opponent so before/after compare against the same player.
 */
/** Every discipline.* knob off: the goal brain as before 2026-11-27 (STICKY 0.1, no caps, commitment or gates). */
export const DISCIPLINE_OFF: DisciplineParams = {
  ...DISCIPLINE, homeFirst: D(0, 0, 0, 0), chargeShop: D(0, 0, 0, 0), bankRisk: D(0, 0, 0, 0), sticky: D(0.1, 0.1, 0.1, 0.1),
  commitSec: D(0, 0, 0, 0), sealAbortSec: D(0, 0, 0, 0), bridgeShort: D(Infinity, Infinity, Infinity, Infinity), cheapKit: D(0, 0, 0, 0), kitShop: D(0, 0, 0, 0),
};
export const PRE_DISCIPLINE_PARAMS: Readonly<BotParams> = Object.freeze({ ...DEFAULT_BOT_PARAMS, discipline: DISCIPLINE_OFF });

export const PRE_STRENGTH_PARAMS: Readonly<BotParams> = Object.freeze({
  ...DEFAULT_BOT_PARAMS,
  discipline: DISCIPLINE_OFF,
  strength: {
    ...STRENGTH, rifleAt: D(Infinity, Infinity, Infinity, Infinity), longGun: D(0, 0, 0, 0), outranged: D(0, 0, 0, 0),
    bankAway: D(0, 0, 0, 0), endgameSeal: D(0, 0, 0, 0), leaderFocus: D(0, 0, 0, 0),
  },
  // (No sniper then: never bought, glints ignored.)
  sniper: { ...SNIPER, taste: D(Infinity, Infinity, Infinity, Infinity), glint: D(0, 0, 0, 0) },
});

/** Every numeric leaf as `path.to.key` → value (booleans and Infinity are left out: not tunable). */
export function flattenParams(p: BotParams = DEFAULT_BOT_PARAMS): Record<string, number> {
  const out: Record<string, number> = {};
  const walk = (o: unknown, path: string) => {
    if (typeof o === 'number') { if (Number.isFinite(o)) out[path] = o; return; }
    if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(p, '');
  return out;
}

/** A copy of `base` with flat overrides applied; an unknown or non-numeric key is an error (typos fail loudly). */
export function withParams(over: Record<string, number>, base: BotParams = DEFAULT_BOT_PARAMS): BotParams {
  const out = structuredClone(base) as BotParams;
  for (const [path, v] of Object.entries(over)) {
    if (!Number.isFinite(v)) throw new Error(`withParams: ${path} = ${v} is not a finite number`);
    const keys = path.split('.');
    let o = out as unknown as Record<string, unknown>;
    for (const k of keys.slice(0, -1)) {
      if (!o[k] || typeof o[k] !== 'object') throw new Error(`withParams: unknown param ${path}`);
      o = o[k] as Record<string, unknown>;
    }
    const last = keys[keys.length - 1];
    if (typeof o[last] !== 'number') throw new Error(`withParams: unknown or non-numeric param ${path}`);
    o[last] = v;
  }
  return out;
}

/**
 * Search box for the trainer, per flat key (`flattenParams`). The first matching pattern wins; `*` stands for one
 * path segment. Keys with no entry (safety geometry: ownBunkerCheck, clearanceMargin, doorKeepOut) aren't tuned.
 */
const RANGE_RULES: [string, [number, number]][] = [
  ['drive.offenseAt.*', [60, 600]], ['drive.offenseCash.*', [50, 400]], ['drive.push.*', [0, 0.8]],
  ['drive.maxRange.*', [8, 35]], ['drive.shopForPush', [0.4, 1.1]], ['drive.plinkRange', [15, 50]],
  ['drive.sprintGap', [3, 15]], ['drive.reengageSec', [5, 40]], ['drive.reengageHp', [0.1, 0.6]],
  ['drive.guardFreshSec', [1, 10]], ['drive.collectCarried', [50, 500]], ['drive.steelRich', [450, 1500]],
  ['drive.sealAway', [0, 0.8]], ['drive.sealAwayTarget', [0, 1.5]], ['drive.emptyHomeSec', [3, 20]],
  ['drive.sealRaceM', [10, 120]], ['drive.windowSlackSec', [0, 6]], ['drive.windowPush', [0, 1.5]],
  ['drive.respawnCautionSec', [0, 30]], ['drive.siegeDist', [4, 12]], ['drive.siegeAfterDeath', [5, 30]],
  ['drive.siegeScore', [0.3, 1.2]], ['drive.huntSeenSec', [5, 90]], ['drive.strandedSec', [10, 120]], ['drive.stallSec', [5, 25]], ['drive.stallDist', [1, 5]], ['drive.stallBanSec', [5, 60]], ['drive.fireRangeMult', [0.5, 2]], ['drive.crossFire.*', [15, 60]],
  ['drive.sealBonus', [0, 1.2]], ['drive.sealedHunt', [0, 1.5]], ['drive.sealedHome.*', [0, 1.2]], ['drive.sealedCaution.*', [0, 0.5]], ['drive.sealedFocus', [1, 3]], ['drive.kitlessAttack.*', [0, 0.8]], ['drive.hardKit.*', [0, 4]], ['drive.reinforceHp.*', [0, 1000]],
  ['drive.spoilsTarget.*', [0, 1.5]], ['drive.finishTrapped', [0, 2]],
  ['drive.dockShot.*', [0, 1]], ['drive.dockDefend', [0, 0.8]], ['drive.dockMinRange', [4.5, 12]], ['drive.dockRollSec', [0.3, 4]], ['drive.stormLead.*', [0, 40]], ['drive.sdHold.*', [0, 1.5]], ['drive.tipSec', [0, 60]], ['drive.barrierLead.*', [0, 60]], ['drive.shutInRange.*', [0, 40]],
  ['drive.slitShoot.*', [0, 1]], ['drive.slitSearchM', [4, 30]], ['drive.slitMaxAngle', [0.3, 1]], ['drive.slitOut.*', [0, 1]], ['drive.slitOutReserve', [0, 9]],
  ['buildSkill.*.coverChance', [0, 1]], ['buildSkill.*.coverDelay', [0.1, 2]], ['buildSkill.*.gap', [0, 2]],
  ['buildSkill.*.misplace', [0, 0.5]], ['buildSkill.*.fort', [0, 1]], ['buildSkill.*.peekHide', [0.3, 3]],
  ['buildSkill.*.peekOut', [0.3, 3]], ['buildSkill.*.pieceSec', [0.25, 2]], ['buildSkill.*.ramp', [0, 1]],
  ['buildSkill.*.rampChain', [0, 3]], ['buildSkill.*.reinforce', [0, 1]],
  ['buildTuning.crackedAt', [0.15, 0.8]], ['buildTuning.holdSec', [1, 15]], ['buildTuning.coverOffset', [0, 0.9]],
  ['buildTuning.peekStep', [0.4, 1.4]], ['buildTuning.rampCarry.*', [0, 3]], ['buildTuning.metalCarry.*', [0, 3]],
  ['buildTuning.rampUpTo', [0.6, 4]], ['buildTuning.rampFirst.*', [0, 2]], ['buildTuning.kitCoverM', [0, 80]],
  ['buildTuning.fortReserve', [0, 600]], ['buildTuning.fortEarlyBuilder', [0.3, 1]], ['buildTuning.fortMinRivals', [1, 6]], ['buildTuning.fortSealedRule.*', [0, 1]],
  ['buildTuning.coverCarry.*', [0, 4]], ['buildTuning.metalCoverAt', [100, 1500]], ['buildTuning.rampAt', [100, 1000]],
  ['buildTuning.scaffoldsPerBridgeWall', [2, 10]], ['buildTuning.bridgeWallFrom', [3, 20]], ['buildTuning.bridgeWallEvery', [4, 15]],
  ['buildTuning.coverNearSpot', [1, 6]], ['buildTuning.coverForgetSec', [2, 15]], ['buildTuning.coverMaxPieces', [1, 6]],
  ['buildTuning.coverRetrySec', [1, 15]], ['buildTuning.coverDist.*', [0.9, 2.5]], ['buildTuning.highGroundRange.0', [4, 15]],
  ['buildTuning.highGroundRange.1', [20, 50]], ['buildTuning.highGroundAfter', [0.5, 6]], ['buildTuning.perchSec', [4, 25]],
  ['buildTuning.slotBackoffSec', [10, 90]], ['buildTuning.pushLead', [0, 80]], ['buildTuning.bridgeRetrySec', [0.2, 2]],
  ['buildTuning.bridgeStuckSec', [1, 10]], ['buildTuning.bridgeHoldSec', [5, 60]], ['buildTuning.laneBanSec', [20, 240]], ['buildTuning.freeSlots', [1, 4]],
  ['buildTuning.coverScore', [0.5, 1.5]], ['buildTuning.fortifyScore', [0.1, 1]],
  ['hook.buyAt.*', [150, 1500]], ['hook.crossBuyAt.*', [90, 600]], ['hook.crossMax', [15, 26]], ['hook.crossInset', [1, 6]],
  ['hook.escapeHp', [0, 120]], ['hook.escapeNear', [8, 35]], ['hook.escapeMin', [6, 30]],
  ['hook.yankMin', [3, 15]], ['hook.yankMax', [15, 40]], ['hook.yankHigh', [1, 6]], ['hook.yankFalloff', [0.5, 3]],
  ['hook.yankRate', [0, 3]], ['hook.keepForTravel', [0, 2]], ['hook.releaseDist', [0, 8]],
  ['trap.carry.*', [0, 3]], ['trap.rich', [100, 1200]], ['trap.setScore', [0.1, 1]], ['trap.avoidPad', [0, 1.5]], ['trap.shootRange', [3, 20]],
  ['turret.carry.*', [0, 3]], ['turret.rich.*', [300, 2000]], ['turret.odds.*', [0, 1]], ['turret.setScore', [0.1, 1]],
  ['turret.renewHp.*', [0, 150]], ['turret.easyShoot', [0, 1]], ['turret.engageM.*', [20, 90]], ['turret.routeRisk', [0, 200]], ['turret.giveUpSec', [4, 40]],
  ['turret.guardM.*', [20, 90]], ['turret.sealThrough.*', [0, 1]], ['turret.boom.*', [0, 3]], ['turret.sneak.*', [0, 1]],
  ['turret.endLeft', [2, 8]], ['turret.endBuy.*', [0, 1]], ['turret.endPush.*', [0, 1]],
  ['aim.feel.*.spring', [6, 45]], ['aim.feel.*.damping', [0.55, 1.2]], ['aim.feel.*.maxAccel', [40, 600]],
  ['aim.feel.*.driftHz', [0.5, 8]], ['aim.feel.*.holdSec', [0, 2]], ['aim.commitSec', [0, 2]], ['aim.switchRatio', [0.3, 1]], ['aim.hurtSec', [0, 6]],
  ['gaze.skill.*.firstLookSec', [0.1, 2.5]], ['gaze.skill.*.glanceRate', [0, 0.6]], ['gaze.skill.*.glanceSec', [0.2, 2.5]], ['gaze.skill.*.threatShare', [0, 1]],
  ['gaze.skill.*.driftDeg', [0, 25]], ['gaze.skill.*.turnRate', [2, 12]], ['gaze.skill.*.engageLeadM', [0, 25]], ['gaze.engageHoldSec', [0.2, 4]], ['gaze.threatSec', [0.5, 6]], ['gaze.aimedAtDeg', [0, 20]], ['gaze.aimedAtM', [0, 80]], ['gaze.resightSec', [1, 30]], ['gaze.firstLookM', [10, 120]],
  ['gunSkill.*.recoilComp', [0, 1]], ['gunSkill.*.burstShots', [2, 30]], ['gunSkill.*.burstPause', [0.1, 0.8]], ['gunSkill.*.sprayRange', [5, 40]],
  ['team.focus', [0, 1.5]], ['team.groupPush', [0, 1]], ['team.assistM', [15, 90]], ['team.assistSec', [1, 10]],
  ['team.assistScore', [0.3, 1.5]], ['team.regroupM', [6, 30]], ['team.regroupScore', [0.3, 1.6]], ['team.defendMin', [2, 5]], ['team.defendBias', [0, 1]],
  ['heal.stock.*', [0, 3]], ['heal.stockAt.*', [100, 1200]], ['heal.stockPer', [150, 1000]], ['heal.stockMax', [1, 4]],
  ['heal.safeHp.*', [30, 95]], ['heal.quietSec', [0.5, 6]], ['heal.midFight.*', [0, 1]], ['heal.fightHp.*', [15, 90]], ['heal.burst', [15, 80]],
  ['heal.burstHp', [0, 50]], ['heal.pressHp', [0, 80]], ['heal.openDist', [15, 70]], ['heal.fightShield.*', [-1, 60]], ['heal.reloadWeight.*', [0, 1]],
  ['heal.reloadSlack', [-0.5, 1]], ['heal.coverFirst.*', [0, 1]], ['heal.hideSec', [0.5, 6]], ['heal.reHealSec', [0, 20]], ['heal.pressLead', [0, 80]], ['heal.punishHp', [0, 100]], ['heal.hideM', [1, 10]], ['heal.detourM', [0, 40]], ['heal.restock.*', [0, 1]],
  ['heal.slotValue', [0, 1]], ['heal.keep.*', [0, 1]],
  ['weapon.holdSec', [0, 2]], ['weapon.rocketHoldSec', [0.5, 5]], ['weapon.threatM', [4, 30]], ['weapon.hurtSec', [0, 3]], ['weapon.shotgunHyst', [0, 5]],
  ['vault.medkits.*', [0, 4]], ['vault.scaffolds.*', [0, 15]], ['vault.keep.*', [0, 150]], ['vault.buy.*', [0, 1]],
  ['vault.carry.*', [0, 400]], ['vault.bankMin', [30, 300]], ['vault.upgradeAt.*', [100, 2000]], ['vault.upgradeScore', [0.1, 1]], ['vault.upgradeNear', [0, 1]], ['vault.healSlot', [0, 1]],
  ['vault.stashCharge.*', [0, 1]], ['vault.stashMed.*', [0, 1]], ['vault.stashScore', [0.1, 1]], ['vault.grabSec.*', [0, 5]],
  ['discipline.homeFirst.*', [0, 1]], ['discipline.debtCap', [0, 0.8]], ['discipline.debtDefend', [0.5, 1.5]], ['discipline.debtSec.*', [10, 120]], ['discipline.chargeShop.*', [0, 1.5]],
  ['discipline.bankTripAt', [200, 2000]], ['discipline.bankRisk.*', [0, 1.3]], ['discipline.sticky.*', [0, 0.4]],
  ['discipline.commitSec.*', [0, 6]], ['discipline.commitBonus', [0, 0.6]], ['discipline.sealAbortSec.*', [0, 60]], ['discipline.bridgeShort.*', [0, 10]],
  ['discipline.cheapKit.*', [0, 1]], ['discipline.kitShop.*', [0, 1.3]],
  ['cognition.commitSec.*', [1, 12]], ['cognition.policySec.*', [2, 15]], ['cognition.bias.*.*', [0, 1]],
  ['strength.rifleAt.*', [300, 1500]], ['strength.longGun.*', [0, 1]], ['strength.outranged.*', [0, 1.5]], ['strength.outrangedM', [20, 50]], ['strength.outrangedSec', [1, 6]],
  ['strength.outrangedMemSec', [10, 240]], ['strength.bankAway.*', [0, 1.5]], ['strength.richCarry', [200, 1500]], ['strength.endgameSeal.*', [0, 1.5]],
  ['strength.endgameLeft', [2, 4]], ['strength.leaderFocus.*', [0, 1.5]],
  ...UTIL_RANGES,
  ['sniper.taste.*', [0.3, 1.1]], ['sniper.buyAt.*', [700, 2500]], ['sniper.longM', [30, 150]], ['sniper.useM', [25, 80]], ['sniper.hystM', [0, 20]],
  ['sniper.steadySec.*', [0, 2]], ['sniper.scopeAim.*', [0.1, 1]], ['sniper.settleDeg.*', [0.1, 9]], ['sniper.crossShots.*', [0, 1]], ['sniper.glint.*', [0, 1.5]], ['sniper.restock.*', [0, 1]],
  ['team.follow', [0, 2]], ['team.assistLowHp', [0, 1]], ['team.focusFire', [1, 3]], ['team.waitM', [8, 60]], ['team.waitSec', [0, 20]],
];
const ruleMatch = (pattern: string, key: string) => {
  const a = pattern.split('.'), b = key.split('.');
  return a.length === b.length && a.every((s, i) => s === '*' || s === b[i]);
};

/** [min, max] per tunable flat key; every default lies inside its box (tests/sim/botParams.test.ts checks). */
export const PARAM_RANGES: Readonly<Record<string, [number, number]>> = Object.freeze(Object.fromEntries(
  Object.keys(flattenParams()).flatMap((k) => {
    const r = RANGE_RULES.find(([p]) => ruleMatch(p, k));
    return r ? [[k, r[1]] as const] : [];
  }),
));
