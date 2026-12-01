# Plan: vault inside the bunker

Spec: docs/superpowers/specs/2026-11-29-vault-inside-bunker-design.md. Branch vault-inside (on origin/main afa0eec5).

- [x] 1. Map/physics: `vault` on the bunker floor at the back wall (map.ts), `yardSpot()` = old spot; PROP_HALF.vault
      0.5/0.35/0.35; vaultZone matches; client vaultProp scaled for a low safe, door toward the front.
- [x] 2. Sim rules: `atOwnVault(p, isl)` (vault.ts) used by match.ts; remote deposit cash-only; respawn loadout unchanged on a
      sealed respawn (coordinator; lifecycle.ts).
- [x] 3. Bots: bank/stash trips inside, off while sealed (cash remote ok); stash a charge + medkit (Hard/PRO, params);
      trapped → withdraw stored charge, then escape; heal walk + econ cover at the yard spot; BunkerGrid knows the safe.
- [x] 4. UI: HUD prompt/near check uses atOwnVault; remote quick-bank cash only; trapped hint "Vault: 1 charge — grab it
      and blow the seal"; howTo text.
- [ ] 5. NET bump (steward's number).
- [x] 6. Tests: position inside on every map + reachable from spawn; withdraw only at the vault; remote cash deposit;
      trapped-breach scenario; bots stash and use a charge.
- [ ] 7. Gates: tsc, vitest, e2e (vault/shop/smoke/practice/howTo + trapped breach), measures vs main, CI.
- [ ] 8. Push ci/vault-inside, preview at :3001, report to coordinator.
- [x] 9. Round 4 (replay 7430d6): stash charge priority + lower stashAt; upgrade after the charge; no medkit churn; panel $25 step + note.
