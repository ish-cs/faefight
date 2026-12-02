import type { PieceKind, PotionKind, WeaponKind } from './types';

export const TICK_HZ = 30;
export const DT = 1 / TICK_HZ;

export const PLAYER = {
  hp: 100,
  radius: 0.35,
  height: 1.8,
  eyeHeight: 1.6,
  walk: 5,
  sprint: 7.5,
  jumpVelocity: 4.6,
  gravity: 9.81,
};

export type PieceSpec = { w: number; h: number; d: number; hp: number; price: number; placeSec: number };

// w = width along local X, h = height, d = depth along local Z. Ramp rises along local +Z.
// Piece HP was cut 20% (2026-11-20) so walls break a little faster.
// placeSec = the short busy time after placing, the authoritative build-rate cap. Cut 2026-11-20 so building
// feels instant (holding place builds ~5-7 light pieces/s); moving, looking and switching are never blocked.
export const PIECES: Record<PieceKind, PieceSpec> = {
  sandbags: { w: 2, h: 1.0, d: 0.8, hp: 120, price: 10, placeSec: 0.15 },
  wood: { w: 2, h: 2.0, d: 0.2, hp: 200, price: 25, placeSec: 0.2 },
  metal: { w: 2, h: 2.5, d: 0.1, hp: 400, price: 60, placeSec: 0.25 },
  steel: { w: 2, h: 2.5, d: 0.15, hp: 960, price: 150, placeSec: 0.4 },
  scaffold: { w: 2, h: 0.2, d: 4, hp: 160, price: 20, placeSec: 0.15 },
  ramp: { w: 2, h: 1.5, d: 3, hp: 160, price: 30, placeSec: 0.2 },
  container: { w: 6, h: 2.6, d: 2.4, hp: 2000, price: 300, placeSec: 1.0 },
};

/** A ramp is a thin sloped deck, open underneath (walk and shoot under it): the slab's vertical thickness (m). */
export const RAMP_SLAB = 0.2;

/**
 * The ramp's collider (sim, prediction, debris) and ghost: piece-local convex hull points (origin at the base centre).
 * Top face: the slope, y=0 at z=-d/2 up to y=h at z=+d/2. Bottom face: RAMP_SLAB lower, clipped at y=0 near the low
 * edge (so the slab never dips below its base). Profile (y,z): (−d/2,0) → (d/2,h) → (d/2,h−T) → (−d/2+run,0).
 */
export function rampHull(): Float32Array {
  const { w, h, d } = PIECES.ramp;
  const x = w / 2, z = d / 2, run = (RAMP_SLAB * d) / h;
  const pts: number[] = [];
  for (const sx of [-x, x]) pts.push(sx, 0, -z, sx, h, z, sx, h - RAMP_SLAB, z, sx, 0, -z + run);
  return new Float32Array(pts);
}

/** Spread cone half-angles in degrees. Bloom grows per shot and recovers at `recover` deg/s. */
export type SpreadSpec = {
  base: number; ads: number; perShot: number; max: number; recover: number;
  /** Added at full walk speed (scaled by speed), while sprinting, and while airborne. */
  move: number; sprint: number; air: number;
};
/** Recoil per shot in degrees: `up` climbs (growing by `upGrow` per shot of a burst, capped at 10 shots), `side` jitters around `sideBias`. */
export type RecoilSpec = { up: number; upGrow: number; side: number; sideBias: number };

export type WeaponSpec = {
  price: number; dmg: number; pellets: number; rps: number; mag: number;
  /** Tactical reload (rounds left); `reloadEmptySec` when empty (the bolt/slide has to be worked). Shotgun: per shell. */
  reloadSec: number; reloadEmptySec: number;
  /** A tactical reload keeps a round in the chamber: mag + 1. */
  chamber: boolean;
  range: number;
  /** Full damage to `start` m, linear down to `minMult` at `end` m and beyond. */
  falloff: { start: number; end: number; minMult: number };
  spread: SpreadSpec;
  recoil: RecoilSpec;
  /** Aim-down-sights: FOV zoom factor and move-speed multiplier. */
  adsZoom: number; adsMove: number;
};

const NO_SPREAD: SpreadSpec = { base: 0, ads: 0, perShot: 0, max: 0, recover: 1, move: 0, sprint: 0, air: 0 };
const NO_FALLOFF = { start: 1e9, end: 1e9 + 1, minMult: 1 };

// Range falloff (2026-11-20): long-range plinking stops paying; close fights win. Bullets keep full
// damage to `start`, fall linearly to `minMult` at `end`, and hold that floor beyond. Applies to players
// and pieces alike (gunplay.shotDamage); fists, rockets and grenades have none.
export const WEAPONS: Record<WeaponKind, WeaponSpec> = {
  fists: {
    price: 0, dmg: 10, pellets: 1, rps: 2, mag: Infinity, reloadSec: 0, reloadEmptySec: 0, chamber: false, range: 2,
    falloff: NO_FALLOFF, spread: NO_SPREAD, recoil: { up: 0, upGrow: 0, side: 0, sideBias: 0 }, adsZoom: 1, adsMove: 1,
  },
  pistol: {
    price: 50, dmg: 20, pellets: 1, rps: 4, mag: 12, reloadSec: 1.5, reloadEmptySec: 1.9, chamber: true, range: 60,
    falloff: { start: 15, end: 40, minMult: 0.5 },
    spread: { base: 0.8, ads: 0.3, perShot: 0.9, max: 4, recover: 9, move: 1.4, sprint: 3, air: 5 },
    recoil: { up: 1.3, upGrow: 0, side: 0.35, sideBias: 0 }, adsZoom: 1.3, adsMove: 0.75,
  },
  smg: {
    price: 150, dmg: 12, pellets: 1, rps: 11, mag: 30, reloadSec: 2.0, reloadEmptySec: 2.5, chamber: true, range: 45,
    falloff: { start: 10, end: 35, minMult: 0.5 },
    spread: { base: 1.5, ads: 0.7, perShot: 0.3, max: 4.5, recover: 10, move: 1.0, sprint: 2.5, air: 4 },
    recoil: { up: 0.42, upGrow: 0.04, side: 0.32, sideBias: -0.1 }, adsZoom: 1.35, adsMove: 0.8,
  },
  shotgun: {
    // Tube-fed: loads shell by shell (reloadTime), so no chamber bonus.
    price: 200, dmg: 9, pellets: 10, rps: 1.1, mag: 6, reloadSec: 0.45, reloadEmptySec: 0.45, chamber: false, range: 30,
    falloff: { start: 8, end: 25, minMult: 0.2 },
    spread: { base: 0.5, ads: 0.25, perShot: 1.0, max: 3, recover: 4, move: 0.8, sprint: 2, air: 3 },
    recoil: { up: 4.2, upGrow: 0, side: 1.0, sideBias: 0 }, adsZoom: 1.2, adsMove: 0.75,
  },
  rifle: {
    price: 300, dmg: 30, pellets: 1, rps: 6, mag: 25, reloadSec: 2.3, reloadEmptySec: 2.8, chamber: true, range: 150,
    falloff: { start: 25, end: 60, minMult: 0.55 },
    spread: { base: 2.2, ads: 0.12, perShot: 0.7, max: 5, recover: 7, move: 2.5, sprint: 5, air: 7 },
    recoil: { up: 0.75, upGrow: 0.05, side: 0.4, sideBias: 0.15 }, adsZoom: 2, adsMove: 0.6,
  },
  rocket: {
    // dmg = blast damage at the centre (see ROCKET); the projectile does the work.
    price: 500, dmg: 110, pellets: 1, rps: 1, mag: 1, reloadSec: 3, reloadEmptySec: 3, chamber: false, range: 150,
    falloff: NO_FALLOFF,
    spread: { base: 0.6, ads: 0.2, perShot: 0, max: 0, recover: 1, move: 1.5, sprint: 3, air: 4 },
    recoil: { up: 3.5, upGrow: 0, side: 0.6, sideBias: 0 }, adsZoom: 1.5, adsMove: 0.65,
  },
  sniper: {
    // Bolt-action (2026-11-27, "add sniper gun to game"): one aimed shot every 1.67 s. Body 85 (a second hit or any
    // follow-up kills), head x2 = 170 (kills from full health, and through a small shield). Falls off only past 90 m
    // and keeps 85% beyond 180 m. Hipfire is a guess (7 deg); scoped 0.10 deg standing still, ~1.8 deg walking.
    // Balance (2026-11-28, user: "more expensive, slightly higher delay, way more recoil"): $800, 0.6 rps, 6 deg kick,
    // and a shot's bloom (perShot 7 at 3.5 deg/s) is still ~1 deg scoped when the bolt is back, so spamming costs
    // accuracy and the patient shot (~2.1 s) is the pinpoint one.
    // Counterplay: scope glint toward whoever it points at (client), loud crack + tracer, $800, 5-round mags, thin ammo.
    price: 800, dmg: 85, pellets: 1, rps: 0.6, mag: 5, reloadSec: 3.0, reloadEmptySec: 3.6, chamber: true, range: 250,
    falloff: { start: 90, end: 180, minMult: 0.85 },
    spread: { base: 7, ads: 0.1, perShot: 7, max: 8, recover: 3.5, move: 8, sprint: 8, air: 10 },
    recoil: { up: 6, upGrow: 0, side: 0.8, sideBias: 0.2 }, adsZoom: 3.5, adsMove: 0.45,
  },
};
/** Sniper ammo is scarce: 2 spare mags on buy (others: SPARE_MAGS_ON_BUY), 1 mag per ammo box at a higher price. */
export const SNIPER_AMMO = { spareMags: 2, boxMags: 1, boxPrice: 40 };
export const SPARE_MAGS_ON_BUY = 3;
/** Ammo box: `mags` magazines for the gun in hand; rockets come `rockets` per box at `rocketPrice`. */
export const AMMO_BOX = { price: 20, mags: 2, rocketPrice: 75, rockets: 1 };
/** Shotgun pellet ring (deg) around the shot direction, hip / aimed. */
export const SHOTGUN_SPREAD_DEG = 4.5;
export const SHOTGUN_ADS_SPREAD_DEG = 3.2;
/** Head sphere: centre above the feet and radius (m). Headshots do `mult` damage. */
export const HEAD = { y: 1.62, r: 0.18, mult: 2 };
/** A burst (recoil climb) resets once this long has passed after the gun could fire again. */
export const BURST_RESET_SEC = 0.2;

/**
 * Thrown grenades (frag, smoke, flash; combat.ts throwGrenade / throwUtility / stepThrown): hold to charge, release to
 * throw. Launch speed along the aim goes from `minSpeed` (a tap) to `maxSpeed` at `chargeSec` held, then caps; `up`
 * m/s is added straight up. All three go off on first contact with anything solid (floor, wall, piece, player, the
 * sea surface); `fuseSec` is only the fallback for one that never touches anything. An input without a charge
 * (old replays, scripted tests) throws at the kind's legacy `throwSpeed`.
 */
export const THROW = { minSpeed: 6, maxSpeed: 25, chargeSec: 1.1, up: 3, fuseSec: 5 };
export const GRENADE = { price: 100, dmg: 100, radius: 4, fuseSec: THROW.fuseSec, throwSpeed: 14 };
/**
 * Smoke grenade (sim/utility.ts): thrown like a grenade (THROW), deploys where it first lands, then a cloud blooms over `bloomSec`
 * to `radius` (m, horizontal) and `height` (m above the ground), lasts `lifeSec`, thinning over the last `thinSec`.
 * A sight line is blocked once the smoke it crosses (chord length × density, summed over clouds) reaches `blockM`.
 * At most `maxClouds` at once on the map (the oldest goes). `maxCarry`: stack limit.
 */
export const SMOKE = { price: 60, maxCarry: 3, fuseSec: THROW.fuseSec, throwSpeed: 13, radius: 6.5, height: 4, bloomSec: 1.5, lifeSec: 15, thinSec: 3, blockM: 2.5, maxClouds: 6 };
/**
 * Flashbang (sim/utility.ts): thrown like a grenade (THROW), pops on first contact. Anyone but the thrower within `range` (m) with a clear
 * line to it is blinded with strength k = facing × distance (full inside `fullRange`, facing it within ~45°, a little
 * when looking away): white for `holdSec`×k, then fading over `fadeSec`×k. Below `minK` nothing happens.
 */
export const FLASH = { price: 50, maxCarry: 3, fuseSec: THROW.fuseSec, throwSpeed: 15, range: 15, fullRange: 4, holdSec: 2.5, fadeSec: 1.5, minK: 0.08 };
export const MEDKIT = { price: 75, heal: 50, useSec: 2 };
/**
 * Grappling hook (sim/grapple.ts, movement.ts). One buy = `uses` hooks; a use is spent only when the hook
 * latches. Range (m) from the eye; the hook flies at `tipSpeed` (160, was 90: a snappier throw, the user's call
 * 2026-11-27). Hooking the world pulls you straight at the point like the old hook (movement.ts stepPull), with a
 * light elastic layer: you speed up along the rope at up to `pullAccel` m/s² to `pullSpeed`, and brake on the way in
 * (the speed toward the point never exceeds sqrt(`arriveSpeed`² + 2·`pullBrake`·d) nor (d + `easeLead`) / `easeSec`,
 * d = metres still to go before `arriveDist`), so a short hook eases over a few frames instead of snapping and a long
 * one lands instead of sailing past. Sideways speed is kept and dies off at `swingDamp` /s (a mild swing), a
 * `sagGravity` share of gravity bows the path, strafe nudges it (`swingSteer` m/s²). Blocked by a wall, the rope's
 * `pullSec` clock runs `stallDrain`× faster, so a pull that can't get there lets go in a fraction of a second instead
 * of pinning you. Within `arriveDist` you let go keeping `arriveKeep` of your speed: below the point you get the hop
 * that clears it (at least `arrivePop`, at most `mantleMax` m/s up) and `arriveStep` m/s on toward it, so you land on the ledge.
 * Jump (or fire) lets go early keeping your velocity, capped at `flingMax` (the reach rule holds). Hooking a
 * player yanks them toward you at `yankSpeed` for at most `yankSec` (their own movement is off meanwhile),
 * stopping `yankStop` m short of you. `cooldownSec` after the hook comes back (a miss: `missCooldownSec`).
 * Cooldowns 0.5 s / 0.2 s (were 1.5 / 0.6): the user's call, 2026-11-22.
 */
export const GRAPPLE = {
  /** range: the most a hook ever reaches; a map's own reach is grappleRange(islands) (≤ this). gapMargin: see there. */
  price: 90, uses: 3, range: 26, gapMargin: 8, tipSpeed: 160,
  pullSec: 2.4, arriveDist: 1.6, arrivePop: 4.5, arriveKeep: 0.3, arriveStep: 2.5, mantleMax: 7.5,
  /** The pull (movement.ts stepPull): see the comment above. */
  pullSpeed: 26, pullAccel: 160, pullBrake: 65, arriveSpeed: 9, easeLead: 1.2, easeSec: 0.2,
  swingDamp: 4, sagGravity: 0.35, swingSteer: 5, stallDrain: 8, flingMax: 12,
  yankSpeed: 15, yankSec: 0.75, yankStop: 2.2, yankKeep: 0.3,
  cooldownSec: 0.5, missCooldownSec: 0.2, minDist: 2.5, yankCreditSec: 5,
};
/** Shield sits on top of health (blue bar). */
export const SHIELD_MAX = 100;
export const POTIONS: Record<PotionKind, { price: number; useSec: number }> = {
  shieldSmall: { price: 50, useSec: 1 },
  shieldBig: { price: 100, useSec: 2 },
  healPotion: { price: 60, useSec: 1 },
  speedPotion: { price: 120, useSec: 1 },
};
/** Small shields only top you up to 50; big ones go to 100 (the usual shooter rule). */
export const SHIELD_POTIONS = { shieldSmall: { amount: 25, cap: 50 }, shieldBig: { amount: 50, cap: 100 } } as const;
export const HEAL_POTION = { amount: 40, overSec: 4 };
export const SPEED_POTION = { mult: 1.3, sec: 15 };
export const CHARGE = { price: 250, pieceDmg: 1500, radius: 2, playerRadius: 1, playerDmg: 100, fuseSec: 3 };
/**
 * Rocket: slow projectile, explodes on contact or after `fuseSec`. Player damage falls off with distance
 * to the body (full inside `fullRadius`); pieces take heavy explosive damage measured to their surface (a direct
 * hit breaks steel). `knock`/`knockUp` = push (m/s) at the centre. `playerDmg` 165 (was 110, x1.5): the user's
 * call, 2026-11-22 ("rockets don't do enough"); `pieceDmg` unchanged.
 * Rocket jump (the user's call, 2026-11-22: "self-damage way lower like 20-30, push u further"): your own blast
 * costs at most `selfDmgMax` (falloff x `selfMult` below that) and launches you `selfKnockUp` m/s up plus
 * `selfKnock` m/s away from it, both scaled by the same falloff; the landing after it never hurts.
 */
export const ROCKET = {
  speed: 35, gravity: 2.5, fuseSec: 3, radius: 4.5, fullRadius: 0.5, playerDmg: 165, selfMult: 0.5,
  pieceDmg: 1300, knock: 9, knockUp: 3.5, selfDmgMax: 25, selfKnockUp: 9, selfKnock: 6,
};

export type DamageSource = 'bullet' | 'fist' | 'explosive';
export const PIECE_DMG_MULT: Record<PieceKind, { bullet: number; fist: number }> = {
  sandbags: { bullet: 0.5, fist: 0.5 },
  wood: { bullet: 0.7, fist: 0.7 },
  metal: { bullet: 0.3, fist: 0 },
  steel: { bullet: 0.1, fist: 0 },
  scaffold: { bullet: 0.5, fist: 0.5 },
  ramp: { bullet: 0.5, fist: 0.5 },
  container: { bullet: 0.1, fist: 0 },
};

export const ECONOMY = {
  generatorRate: 5,
  generatorCap: 500,
  startCash: 50,
  interactRadius: 2.5,
  vaultSec: 1,
};

/**
 * Vault levels (sim/vault.ts), index 0 = level 1. Price = cost to reach that level (bought at your own vault,
 * paid carried-first then vault). Interest: `rate` of banked cash per minute, on at most `base` dollars, so at most
 * rate·base $/min (paid every VAULT_INTEREST_SEC, scaled by the host's generator speed, none in sudden death).
 * `storage`: item units the vault holds (cash unlimited); `kinds`: restock loadout kinds; `remote`: deposits
 * (quick-bank) accepted anywhere on your own island, not just at the vault.
 */
export const VAULT_LEVELS = [
  { price: 0, rate: 0.02, base: 750, storage: 100, kinds: 4, remote: false },
  { price: 250, rate: 0.03, base: 1200, storage: 250, kinds: 6, remote: true },
  { price: 600, rate: 0.04, base: 1800, storage: 600, kinds: 8, remote: true },
] as const;
export const VAULT_MAX_LEVEL = VAULT_LEVELS.length;
export const VAULT_INTEREST_SEC = 10;

/** Generator upgrade levels (index 0 = level 1, the starting generator). Price = cost to reach that level. */
export const GENERATOR_LEVELS = [
  { price: 0, rate: ECONOMY.generatorRate, cap: ECONOMY.generatorCap },
  { price: 150, rate: 8, cap: 700 },
  { price: 400, rate: 12, cap: 1000 },
  { price: 900, rate: 18, cap: 1500 },
] as const;
export const GENERATOR_MAX_LEVEL = GENERATOR_LEVELS.length;
/** Locking a gun (respawn with it) costs this many times the gun. */
export const LOCK_PRICE_MULT = 4;

/**
 * Elimination rewards (elimination.ts), the user's ideas 1 + 3 + 6 (2026-11-22).
 * Spoils = the victim's vault cash + carriedShare of the cash in their death drop + their generator's stored cash.
 * The eliminator gets eliminatorShare of it, assists split the rest (alone: all of it); it lands in carried cash.
 * Victory surge (eliminator, if alive): full hp, +surgeShield (to SHIELD_MAX), move speed x surgeSpeed for surgeSec.
 * Assists get +assistShield. creditHitSec: a credit-less elimination (sudden death, no sealer) goes to whoever hit
 * the victim last within this long.
 */
export const ELIM = {
  eliminatorShare: 0.75, carriedShare: 0.5,
  surgeSec: 10, surgeShield: 50, surgeSpeed: 1.2, assistShield: 25,
  creditHitSec: 15,
};

/** queueSec: a build that arrives while still busy from the last one is held this long and placed the tick the
 *  busy time ends, so network jitter can't eat a held-place stream (still at most one piece per placeSec). */
/** seqWaitSec: a build tied to a movement command (BuildRequest.seq) waits at most this long for that command. */
export const BUILD = { gridStep: 0.5, rotStepDeg: 15, reach: 5, queueSec: 0.25, seqWaitSec: 0.5 };

export const LIFECYCLE = {
  /**
   * Death to respawn (2026-11-21: 3 → 5 s, the user's call). CI, 20 seeds: 8-bot FFAs about the same as 3 s,
   * Hard 1v1 decided before sudden death 14 → 19/20, PRO vs Hard 75 → 85 %. 10 s gave 1-2/20 more decided
   * FFAs but cut PRO-vs-Hard 1v1s to a 4.6 min average (16/20 under 5 min).
   * 2026-11-22: 5 → 10 s, the user's call ("when you die, respawn wait time 10 seconds").
   */
  respawnSec: 10,
  /**
   * Bunker sealed while you were dead: you respawn inside and must break out within this long or you're
   * eliminated. Sealed at the moment you die: eliminated on the spot (killPlayer).
   */
  breakoutSec: 10,
  invulnSec: 3,
  /** Spawn protection: lasts while inside your bunker (max this long), then invulnSec after leaving. */
  spawnProtectMaxSec: 15,
  /** Sudden death: generators stop, every bunker seals for good, and the storm closes in (STORM). */
  suddenDeathAt: 900,
  lootPickupRadius: 1.5,
  /** Dropped items land this far in front of you (just past pickup reach)... */
  dropAhead: 1.8,
  /** ...and you can't pick your own drop back up for this long. */
  dropPickupDelaySec: 1.5,
  regenDelaySec: 8,
  /**
   * Environmental kill credit window (s): drowning, a fatal fall or the storm this soon after a player hurt you
   * (or broke what you stood on) is their kill. 8 s = the regen delay: as long as their damage still "counts"
   * (no regen yet), so does the kill. Long enough for knocked off / bridge cut → fall → water (≈1-3 s) or a
   * wounded player fleeing into the storm; short enough that a later unforced misstep is nobody's kill.
   */
  envCreditSec: 8,
  regenPerSec: 1,
  /** Landing faster than this (m/s, ≈3 m drop) hurts; damage per m/s above it. */
  safeFallSpeed: 8,
  fallDmgPerSpeed: 8,
};

/**
 * Sudden-death storm: a ring that starts `startPad` m beyond the farthest island edge, closes linearly on the
 * map centre over `shrinkSec`, then holds `finalRadius`. Outside it you lose `dps0 + dpsRamp·t` hp each
 * second (t = seconds since sudden death, capped at dpsMax), straight to hp like falls. Lightning: one strike
 * every `strikeGap` s (shrinking to `strikeGapMin`), shown `telegraphSec` before it lands, hurting players
 * within `boltRadius` (boltDmg at the centre, linear falloff), straight to hp like the ring. Most land in the storm (`playerStrikeFrac`
 * of those near someone standing in it); `edgeStrikeFrac` land up to `edgeStrikeDepth` m inside the edge.
 * Neither the storm nor lightning touches building pieces.
 */
export const STORM = {
  startPad: 12,
  shrinkSec: 180,
  /** Big maps (>8 players): the ring never closes faster than this (m/s; about a jog), so shrinking takes longer. */
  maxSpeed: 3,
  /** Many-cluster maps: after the cluster phase the one ring closes at most this fast (m/s), across water and all. */
  clusterSpeed: 2,
  /** Many-cluster maps: each cluster's circle closes to this far past its farthest island centre in the cluster phase (shrinkSec). */
  zoneIslandPad: 4,
  /** Many-cluster maps: the storm starts at this match time (s) by default, with respawns still on... */
  clusterStormAt: 420,
  /** ...and never earlier than this when the player picked a sudden death time. */
  clusterStormMin: 180,
  /** ...and sudden death comes when the merge ring is this fraction of the way closed. */
  clusterSdAt: 0.6,
  finalRadius: 12,
  /** Big maps: the final circle holds at most this much of the centre island's land (an 8-player centre's). */
  bigFinalLand: 14,
  /** The final circle covers the centre island's land plus this margin. */
  finalPad: 4,
  dps0: 2,
  dpsRamp: 0.08,
  dpsMax: 20,
  telegraphSec: 1,
  strikeGap: 2.2,
  strikeGapMin: 0.9,
  boltRadius: 4,
  boltDmg: 55,
  edgeStrikeFrac: 0.25,
  edgeStrikeDepth: 6,
  playerStrikeFrac: 0.4,
  /** How far into the storm the random strikes reach past the ring. */
  zoneDepth: 35,
};

export const SEAL = { cell: 0.25, half: 8, blockHeight: 1.3, exitRadius: 4 };

export const MAP = {
  islandRadius: 22,
  groundY: 2,
  waterY: 0,
  gap: 36,
  bunker: {
    interior: 4, wall: 0.3, height: 2.6, doorWidth: 1.6, doorHeight: 2.2,
    /** Firing slits: horizontal gaps (width × y0..y1 above the floor) in each door wall segment and the back wall. */
    slit: { width: 0.6, y0: 1.35, y1: 1.53 },
  },
};

/**
 * Wooden piers (map.ts docks, sim/docks.ts). Each player island has one, running out from its front rim along
 * the bots' bridge lane toward the center island (2 players: toward the rival), `width` wide, in `chunk`-long
 * sections, at most `maxLen` long and always leaving `minWater` of open water to the far shore. The deck top
 * is level with the island ground (`lip` 0: a scaffold laid from the shore or off the pier sits flush on it; the
 * client lifts the boards a few cm so they never z-fight the coping). Explosions break sections: `blast` per
 * explosion kind = [damage at the section's surface, reach (m)], linear falloff to 0 at the reach. Bullets,
 * fists, fire and the storm never hurt a pier; the island core and bunkers are never touched.
 */
export const DOCK = {
  width: 3, chunk: 2, maxLen: 6, minLen: 4, minWater: 6, deck: 0.3, lip: 0, hp: 300,
  blast: {
    rocket: [420, 2.5], grenade: [320, 2.5], charge: [900, 1.4], barrel: [320, 3], propane: [280, 3],
  } as Record<string, [number, number]>,
};

/** Neutral center island stations (anyone may use them). */
export const CENTER = {
  /** Stations sit this far from the island middle. */
  stationRadius: 5,
  /** Gold generator: twice the home generator rate, much higher cap. */
  goldRate: ECONOMY.generatorRate * 2,
  goldCap: 1000,
  /** Supply generator: a free sandbag every bagSec (up to bagCap), a steel plate every steelSec (up to steelCap). */
  supplyBagSec: 8,
  supplyBagCap: 10,
  supplySteelSec: 60,
  supplySteelCap: 2,
  /** Shield well: standing within wellRadius refills shield by wellPerSec up to wellCap. */
  wellRadius: 1.6,
  wellPerSec: 4,
  wellCap: 50,
};

/**
 * Fire (sim/fire.ts). Explosions ignite flammable things inside their blast; burning pieces lose `dps` HP/s
 * (resolved every `stepSec`) until they burn out after `burnSec` (uniform in [min, max], seeded) or break.
 * Metal, steel and containers never burn: they are the counter to a rocket on a wooden base.
 * After `spreadAfterSec` a burning piece rolls `spreadChance` per step for every touching flammable piece.
 * Players touching flames take `playerDps` (shield first). Ground patches (grass, crates, palms) burn the same way.
 */
export const FIRE = {
  stepSec: 0.5,
  pieces: {
    wood: { dps: 13, burnSec: [14, 20] },
    scaffold: { dps: 10, burnSec: [12, 18] },
    ramp: { dps: 10, burnSec: [12, 18] },
    sandbags: { dps: 4, burnSec: [4, 6] },
  } as Partial<Record<PieceKind, { dps: number; burnSec: [number, number] }>>,
  spreadAfterSec: 3,
  spreadChance: 0.15,
  /** Pieces this close (m, box to box) count as touching for spread. */
  touchEps: 0.25,
  playerDps: 6,
  /** How close (m) to burning surfaces a player body has to be to catch the heat. */
  playerReach: 0.3,
  /** Radius (m) of each source's ignition: the whole blast. */
  igniteRadius: { rocket: ROCKET.radius, grenade: GRENADE.radius, charge: CHARGE.radius + 0.5 } as Record<'rocket' | 'grenade' | 'charge', number>,
  patch: {
    r: 1.4, grassSec: [8, 12] as [number, number], spreadAfterSec: 2, spreadChance: 0.12, spreadStep: 1.8, max: 40,
    /** A patch sets touching wooden pieces alight with this chance per step (after spreadAfterSec). */
    pieceChance: 0.12,
  },
  /** Storm rain (sudden death): burn timers run this many times faster, so fires go out sooner. */
  rainMult: 2.5,
  props: { crate: { dps: 6, sec: 10, r: 0.8 }, palm: { dps: 6, sec: 16, r: 0.7 } } as Record<'crate' | 'palm', { dps: number; sec: number; r: number }>,
};

/**
 * Explosive barrels / propane tanks and lootable supply crates (hazards.ts). Hit shape = upright cylinder
 * (r, h) standing on the map position. Bullets hurt barrels and tanks (fists don't); explosions set them
 * off at once. A shot-out one fuses for `fuseSec` (leaking, hissing, flashing) before it blows; one set off
 * by another hazard waits `chainSec` per link. The blast is grenade-like (GRENADE: 100 dmg, 4 m) with a
 * bigger radius; it respects shields, a solid wall in the way lets a quarter through.
 */
export const HAZARD = {
  barrel: { r: 0.32, h: 0.92, hp: 50, radius: 5, dmg: 100, pieceDmg: 160, respawnSec: 90 },
  propane: { r: 0.2, h: 1.15, hp: 35, radius: 4.6, dmg: 90, pieceDmg: 120, respawnSec: 90 },
  crate: { r: 0.5, h: 0.78, hp: 40, radius: 0, dmg: 0, pieceDmg: 0, respawnSec: 120 },
  fuseSec: 1,
  chainSec: 0.25,
  /** Nothing respawns while a live player is this close. */
  respawnClearM: 15,
  /** Blast push (m/s) at the centre, like a weaker rocket. */
  knock: 6, knockUp: 2.5,
} as const;

/**
 * Spike trap (sim/traps.ts): a steel plate set on a floor or wall. Anyone but its owner (and, with teams, the
 * owner's team) who steps on it / walks right past it takes `dmg` at once as the spikes spring out; it then
 * re-arms after `rearmSec`. A fresh one arms `armSec` after placing (no dropping it under someone's feet).
 * `half`: plate half-size; `zone`: how far out from the plate it reaches; `blastDmg`: what a grenade / rocket
 * / charge does to it at the centre (falls off to 0 at the blast radius).
 */
export const TRAP = {
  price: 75, maxPerPlayer: 3, hp: 150, dmg: 60, armSec: 1, rearmSec: 2.5, placeSec: 0.3,
  half: 0.5, thick: 0.08, zone: 0.5, minGap: 1.1, blastDmg: 300,
  /** Push (m/s) the spikes give whoever they hit. */
  knock: 2.5,
} as const;

/**
 * Sentry turret (sim/turrets.ts): area denial on your own island. Pistol-level hits (`dmg`, no headshots) at
 * `rps` out to `range` m, after a `warmSec` lock-on; `armSec` after placing. `hp` decays by `decayPerMin` (so it
 * stands ~10 min at most); bullets do full damage to it, blasts `blastDmg` at the centre falling off to the edge.
 * `turnDegPerSec`/`aimDeg`: how fast the head swings and how close it must be to shoot; `coneDeg` its spread.
 * `scanSec`: how often it looks for a new target; `muzzleY`/`half`/`height`: its shape; `minGap` between two.
 * No cap on how many: unlimited by design (measure before capping).
 */
export const TURRET = {
  price: 300, hp: 200, dmg: 10, rps: 2, range: 25, warmSec: 0.8, armSec: 1.5, decayPerMin: 20,
  blastDmg: 400, turnDegPerSec: 240, aimDeg: 8, coneDeg: 1.2, scanSec: 0.2, placeSec: 0.6,
  half: 0.4, height: 1.2, muzzleY: 1.05, minGap: 1.2,
} as const;

/**
 * Supply crate drop table (weights sum to 100). Expected value ≈ $39 per crate (ammo ≈ $10 a mag at the
 * ammo-box price, medkit $75, cash $50 mean, grenade $100, 2 sandbags $20): about 8 s of a level-1
 * generator, so a few crates per island respawning every 2 min add ~10-15% income for whoever farms them.
 * `ammo` falls back to cash when the breaker owns no gun.
 */
export const CRATE_LOOT = {
  weights: { ammo: 40, medkit: 15, cash: 30, grenade: 7, sandbags: 8 },
  cash: { min: 20, max: 80, step: 5 },
  sandbags: 2,
  /** Rockets per ammo drop (a magazine for every other gun). */
  rockets: 1,
} as const;
