# Vault inside the bunker (design, short)

**Intent (user's words):** "what if the vault was inside the bunker on the floor! so people would put stuff like meds and
charges in the vault so they can maybe escape if they are fast!" A player respawning into a sealed bunker stays a valid
loss, but a fast, prepared one can grab a stored charge and blow the seal inside the 10 s breakout window.

## User decisions (relayed by the coordinator)
1. The vault sits inside the bunker on the floor; you open it standing next to it inside. Remote cash quick-bank
   (vault Lv2+, anywhere on your island) stays. Item deposits / withdrawals need the physical vault.
2. On a sealed respawn you walk to the vault and take items by hand (no auto-loadout).
3. No raiding: owner-only. On elimination vault cash goes to the eliminator (as now).

## Calls made by the builder (correctable)
- **Shape/place:** a low floor safe 1.0 x 0.7 x 0.7 m (was a 1.2 x 2.0 x 1.0 m standing safe) against the back wall's
  centre, door facing the front door. It sits between the two back-wall slits (lateral 0.85..1.45 m) and under their
  sill (1.35 m), clear of the three doorways and of the spawn point (1.63 m from the bunker centre, inside the 2.5 m
  use radius: usable from the spawn spot itself).
- **"At the vault"** = within ECONOMY.interactRadius, within 2 m of its height, and within the bunker walls (no use
  through the back wall from outside).
- **Remote deposits** are cash only (they used to take items too).
- **Sealed respawn:** the restock loadout does not run when you respawn into a sealed bunker (decision 2 read
  literally); normal respawns restock as before.
- **Stored items on elimination:** they vanish with the player (simplest; the vault is never touched by a death, and an
  eliminated player's vault is never opened again). Cash spoils unchanged.
- **Seal rules unchanged:** the safe is not in the seal grid (it only covers dead-end floor at the back).
- **Old vault spot** (8 m in front of the island centre) becomes the "yard spot": the bots' heal walk and their econ
  sandbag cover keep using it, to keep bot behaviour drift small.
- **Bots (user correction 2026-11-29: all tiers):** every tier may keep one charge and one medkit stored when it can
  afford it; tiers differ in judgement: a per-life chance of thinking ahead (VaultParams.stashCharge Easy 0.15 /
  Medium 0.45 / Hard 0.85 / PRO 1; stashMed similar; stashAt by tier) and reaction time on a trapped respawn
  (grabSec 2.5 / 1.2 / 0.4 / 0 s); vault trips walk into the bunker; a bank/stash trip is off while the home bunker is sealed (cash
  only remotely); trapped with a stored charge and none carried → withdraw it (plus a medkit) at once, then the usual
  escape (blast the plug, hide on the far side).
- Old replays play back on their own build (the replay header carries `build`, same as every earlier map change).

## Approaches considered
- A. Move the existing standing safe into the bunker: blocks a back slit and a third of the floor. Rejected.
- B. Floor hatch with no collider: no physical object, unclear to read; bots/players walk over it. Rejected.
- C. Low floor safe at the back wall (chosen): readable, small footprint, no slit/door conflicts.
