# FAEFight

<p align="center">
  <img src="docs/media/hero.webp" width="100%" alt="Third-person view on a home island, in front of the spawn bunker">
</p>

**2–8 players, one island each.** Build bridges and walls, push across the water, and seal every enemy bunker before they seal yours. Fights play out on a realistic tropical harbor of cranes, containers and piers, against friends online or bots from Easy to PRO. Runs in Chrome, no install: **[faefight.vercel.app](https://faefight.vercel.app)**

<table>
  <tr>
    <td width="50%"><img src="docs/media/title.webp" alt="Title screen and main menu"><br><sub>The title screen: vs bots, play with friends, practice, watch bots.</sub></td>
    <td width="50%"><img src="docs/media/fight.webp" alt="Rifle behind a sheet-metal wall while a rocket blows apart a wood barricade"><br><sub>Rifle behind sheet metal; a rocket blows apart a wood barricade.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/media/harbor.webp" alt="Looking across the water to the other islands"><br><sub>Across the water to the other islands.</sub></td>
    <td width="50%"><img src="docs/media/shop.webp" alt="The home shop"><br><sub>The home shop: guns, building pieces, throwables, upgrades.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/media/cinematic.webp" alt="Cinematic camera on a PRO bot by a sandbagged bunker, with commentary captions"><br><sub>Watch bots: the cinematic camera, with live commentary.</sub></td>
    <td width="50%"><img src="docs/media/end.webp" alt="End-of-match screen"><br><sub>The end screen: match summary and awards.</sub></td>
  </tr>
</table>

Third-person island shooter in the browser. Each player starts on their own harbor island. Earn cash, buy guns and walls, bridge over to the enemy, and seal their spawn bunker. A sealed player who dies doesn't respawn. Last one standing wins.

## Run

```bash
pnpm i
pnpm dev        # http://localhost:5173
```

The title screen has **Vs bots** (pick a map and 1–7 bots, then click a difficulty to start; *Game settings* sets mode, starting cash, sudden-death time and generator speed), **Play with friends** (host or join with a code), **Practice** (targets, dummies, free shop and building), **Watch bots** (an all-bot match under the cinematic camera), plus **How to play**, **Settings** and **Replays**. Click the game to capture the mouse.

## Maps

- **Harbor**: the original ring of harbor islands, 36 m apart.
- **Container Yard**: smaller islands 26 m apart, with fixed container stacks as cover and high ground.
- **Random**: a different map than the last one, every match.

Every map has a neutral **center island**, reachable only by bridging to it. Anyone can use its stations: a gold generator (twice the normal rate, up to $1000, first come first served), a supply generator (free sandbags, and now and then a steel plate), a shield well (stand in it to refill shield up to 50) and the potion seller. Built-in cover (containers, concrete barriers) can't be destroyed; barrels, crates, fences, palms, lamps and bollards break when shot or blown up. Each player island has a wooden pier running out toward the island in front of it (a head start on that bridge); rockets, grenades, charges and exploding barrels blow its 2 m sections out, dropping whoever stands there into the sea. Bots do it too, and deck over a blown-out gap when they push.

Every bunker wall has narrow firing slits at chest height: you can shoot and see through them, but nobody (and no grenade or rocket) gets through, and they never count as a way out for sealing.

## Online

**Host** opens a lobby with a code; friends **Join** with it (or the lobby's *Copy invite link*, `…/?join=CODE`). Up to **8 players** per match; the host sets each free seat to open or to a bot of any difficulty. The host picks the map, the mode and the game settings, and starts when everyone is ready. Matches are peer-to-peer (PeerJS/WebRTC) and host-authoritative; if the host leaves mid-match, a guest takes over.

## Teams

The host picks the **Mode** in the game settings: Free-for-all, **2v2v2v2**, **3v3** or **4v4** (offline vs-bots too).

- **Lobby**: a team mode sizes the lobby (8, 6 or 8 seats). Players pick a team (kept while it has room); everyone else is auto-balanced. Open seats are filled with medium bots at start.
- **Islands**: everyone keeps their own island and bunker; teammates get neighbouring islands, so each team holds one arc of the ring. Each team plays in one colour (red, blue, green, gold) on name tags, the compass, the kill feed, the scoreboard and the islands.
- **Rules**: no friendly fire (bullets, explosions, fire, set-off barrels; blast knockback too). Your own rockets and grenades still hurt you. A teammate's pieces never count toward sealing your bunker, so teammates can't seal each other in. A team is out when all its players are eliminated; the last team standing wins. Storm and sudden death still finish the match.
- **Team info**: teammates are always known: their name tag shows through walls and the compass marks each one with distance.
- **Bots** never shoot teammates or go after their bunkers. They share sightings, focus the same rival (pushing one enemy island together), go help a teammate under fire nearby, and in teams of 3+ one bot stays home as the defender (knobs: `team.*` in `src/sim/bots/params.ts`).
- **Code**: `src/sim/teams.ts` (`isAlly(a, b)` is the one helper every friendly-fire rule uses; true for the same player too).

## Bots

Four tiers: **Easy**, **Medium**, **Hard** and **PRO**. Bots play by judgement, not by cheating: they only know what a player could (what they've seen, tracers, hits on them, the scoreboard), and they weigh what to do next from what they know: collect and bank cash, shop, build cover, bridge over, push, retreat to heal, seal a bunker, break out of their own. Higher tiers react faster, aim and handle recoil better, build better cover and push harder; bots use the full kit, including smoke, flashbangs, the sniper and the grappling hook, and shoot through bunker slits. Each bot has a personality and a nickname. Spectating a bot, **B** opens its brain inspector (what it believes and why it chose its goal; Shift+B draws it in the world). Code: `src/sim/bots/`.

## Controls

| Key | Action |
|---|---|
| WASD / Shift / Space | Move / sprint / jump |
| Mouse | Aim (click to capture) · LMB fire / place / throw · RMB aim down sights (zoom; rifle 2x scope, sniper scope; Ctrl too, on by default on Mac; hold or toggle in Settings) · R reload |
| 1–9 / wheel | Select hotbar slot: a gun, a piece to build (click places), a throwable (hold to charge, an arc shows where it lands, release throws), a breach charge or spike trap (click places), the grappling hook (click fires), a medkit (+50 HP after 2 s), a potion (click to drink), an empty slot for fists |
| Q / Ctrl+Q (or Shift+Q) | Drop one from the selected slot / drop the whole stack |
| I | Inventory: release the mouse and drag hotbar slots to reorder (I again or click the game to resume) |
| Hold Tab | Scoreboard: kills, deaths, status and bunker state for every player |
| Z / X | Rotate the held piece · hold Alt for free placement |
| E | Collect cash at a generator · open your shop or vault · buy potions at the potion seller |
| H | Quick-bank everything above your restock loadout (at the vault; vault level 2+: anywhere on your island) |
| Hold T | Emote / quick-chat wheel |
| V | Toggle first / third person |
| M | Mute / unmute sound |
| P | Cycle graphics quality (low / high / ultra) |
| F3 or \` | Show / hide the FPS counter (Shift: perf detail) |
| Enter | Chat (lines starting with `/` are commands, below) |

Every key can be rebound in **Settings → Controls** (main menu or the pause card); **How to play** shows the current bindings. Settings (controls, video, audio, gameplay, HUD size) are stored in `localStorage` under `faefight.settings.v1`.

**Chat commands**: `/help` lists them · `/spectate` (host only) toggles watching instead of playing (mid-match, a bot takes over your player) · `/money <amount>` (host only) gives you cash in a match.

### Items

| Item | Price | Notes |
|---|---|---|
| Pistol / SMG / Shotgun / Rifle | $50 / $150 / $200 / $300 | Rifle has a 2x scope and keeps most damage at range |
| Sniper rifle | $800 | 5-round mags, scarce ammo, a scope glint toward whoever it points at |
| Rocket launcher | $500 | Slow rocket, breaks steel close up, rocket jumps |
| Grenade / Smoke / Flashbang | $100 / $60 / $50 | Hold to charge the throw; all three go off on contact |
| Grappling hook | $90 | 3 uses, spans the last gap to an island: an elastic rope you can reel in and swing on |
| Breach charge | $250 | 1500 damage to pieces after a 3 s fuse |
| Spike trap | $75 | Set on a floor or wall, 60 damage to enemies who step in, max 3 |
| Medkit | $75 | +50 HP after 2 s |
| Pieces | $10–$300 | Sandbags, wood barricade, sheet metal, steel plate, scaffold, ramp, container |

Shield is the blue bar above health: it takes damage first (falls and water skip it), never regenerates, and is lost on death. Potions are sold only by the potion seller, never at your home shop:

| Potion | Price | Drink | Effect |
|---|---|---|---|
| Small shield | $50 | 1 s | +25 shield, only up to 50 |
| Big shield | $100 | 2 s | +50 shield, up to 100 |
| Heal | $60 | 1 s | +40 HP over 4 s |
| Speed | $120 | 1 s | 30% faster for 15 s (one at a time) |

You can't drink a potion that would do nothing.

Guns behave like guns: spread grows as you fire, move or jump and tightens when you aim down sights; recoil climbs your aim and you pull it back down; headshots do double damage; damage falls off with range (the rifle and sniper keep most of it). A reload with rounds left keeps one in the chamber and is quicker than an empty one; the shotgun loads shell by shell (fire to stop early). The rocket blows up on contact: it hurts everyone nearby (you too: a rocket jump costs at most 25 HP) and knocks people back.

Bought items go into the first free hotbar slot (9 slots, like Minecraft). With a full hotbar you can only buy more of what you already hold.

Shop **Upgrades** (home shop only, kept for the whole match): **Generator ↑** raises your generator through 4 levels ($150 / $400 / $900 → $8 / $12 / $18 per second, holding up to $700 / $1000 / $1500; raiders collect the bigger pile too). Once you own a gun, its **🔒 Lock** card (4× the gun's price) makes you respawn with that gun, a full mag and one spare mag.

**Vault**: bank cash and items at your vault (E). Banked cash earns interest, is spendable at any shop, and is never lost on death (carried cash and items drop as a loot bag). A restock loadout refills your hotbar from the vault when you respawn. Vault levels ($250 / $600) raise interest, storage and loadout size, and let you bank from anywhere on your island.

### Spectating and the end of a match

While you're dead (waiting to respawn, or eliminated) you're an invisible spectator — nobody sees you and the simulation ignores your input:

| Key | Action |
|---|---|
| WASD + mouse | Free-fly camera (no collision) |
| Space / C (or Ctrl) | Fly up / down · hold Shift to fly faster |
| 1–9 · click | Follow that living player · cycle to the next one |
| 0 · any move key | Back to free fly |
| N | Cinematic camera: an auto director that cuts between the most exciting fights |
| B | Spectating a bot: its brain inspector |

**Watch bots** on the title screen starts an all-bot match (2–8 bots, 8 PRO by default) under the cinematic camera, with a broadcast lower third and an optional live commentator (system voice, or a neural voice on WebGPU).

When the match ends (or you're eliminated) the end screen offers **Spectate** (Esc brings the end screen back). Vs bot: **Play again** restarts with the same difficulty. Online: the host gets **Rematch** (fresh match, same seats and lobby code; a friend who left becomes a bot) and **Back to lobby**; friends see *Waiting for host…* and follow along without rejoining.

### Replays

Every match you play is kept in your browser: **Replays** on the title screen lists them; watch any one with a timeline (seek, speed, free camera or follow a player), export or import `.faereplay` files. Recordings include the kill feed, builds and shop purchases.

### Quality of life

- **Invite link**: the lobby's *Copy invite link* gives `…/?join=CODE`; opening it fills the code and focuses your name (a remembered name makes it one click).
- **Reconnect**: if a friend's connection drops (or their tab reloads) mid-match, a bot plays their seat for 20 s; joining the same code from the same tab takes it back (the menu offers it).
- **Death recap and killcam**: who killed you, with what, from how far, headshot or not, the damage you took in the last 10 s by source, and what your killer had left.
- **Match summary** on the end screen: kills, eliminations, deaths, damage, seals, pieces built, cash collected, spoils and longest life per player, plus MVP / Builder / Sealer / Sharpshooter / Warlord.
- **Compass** over the timer: every island (owner's name, SEALED / OUT), your home bunker, the potion seller and the direction you were just shot from.
- **Connection**: online, the scoreboard has a Ping column and the host's tick health; a small warning shows when your link stalls.
- **Pause**: vs bots, Esc stops the simulation (online it only opens the menu).
- **Combat**: low-ammo warning under the crosshair, ammo counts on every gun slot (amber: no spare mags, red: empty), an empty gun reloads by itself; in the shop Shift+click buys 5 of a building piece and **B** / *↻* re-buys the last item.
- **Feel**: gunshots echo off the surroundings (slap-back from walls and containers, tails over open water), with hit, kill and low-HP feedback.
- **Remembered**: vs-bot difficulty and bot count (1–7), the host's lobby seat layout, the last shop item; camera mode lives in Settings.

## Graphics and performance

- Rendered with three.js `WebGPURenderer` (WebGPU in Chrome, WebGL2 fallback). Presets: **Low** (no bloom or AO, 2 shadow cascades), **High** (bloom, ambient occlusion, 3 cascades) and **Ultra** (High plus a sharper render and 4 cascades), with PBR-baked bunkers, containers and quay, and time-of-day lighting.
- **Settings → Video**: resolution scale, dynamic resolution, a **frame cap** (Vsync or a fixed cap), motion blur (separate for playing and spectating), field of view.
- **Power**: *Auto* (on battery or when frames run slow: dynamic resolution, lighter effects and a steady frame rate; on battery a Vsync or 120 fps cap is kept), *Performance* (always a steady 60 fps, longest battery life) or *Quality* (never trims).
- Frames are paced off a timer so they arrive evenly at the cap. Notes and measurements: `docs/perf.md`, `docs/frame-budget.md`.

## Develop

```bash
pnpm test           # unit tests: simulation, bots, net, client logic (Vitest)
pnpm e2e            # browser tests (Playwright; starts its own dev server)
pnpm e2e:changed    # only the e2e specs relevant to your changes
pnpm build          # typecheck + production build
```

- `src/sim/` is the pure TypeScript game simulation (Rapier physics, 30 Hz), with no DOM or Three.js. Bots live in `src/sim/bots/`.
- `src/client/` is the Three.js renderer, input, HUD and audio. The simulation runs in a Web Worker.
- `src/net/` is the online layer (PeerJS), `api/` the Vercel Functions.
- Run `pnpm e2e` locally with a real GPU: Chromium (`channel: 'chromium'`) keeps WebGPU in headless mode. CI (GitHub Actions, `docs/CI.md`) runs typecheck, build, Vitest and the e2e specs that don't need a GPU.
- Design: `docs/superpowers/specs/2026-11-19-faefight-design.md`

### Netcode and performance

- Online matches are host-authoritative: the host's worker runs the sim, friends get snapshots.
- Snapshots are binary and delta-compressed against the newest one each friend acknowledged (`src/net/wire.ts`), after the anti-cheat interest filter. A friend gets 30 Hz while their stream fits 32 KB/s, else 15 Hz (`src/net/snapRate.ts`).
- Your own movement is predicted and reconciled. Your own shots (flash, tracer, sound, hitmarker when the spread can't miss) show the frame you fire; the host's confirmation doesn't replay them (`src/client/shotPredict.ts`).
- Lag compensation: the host resolves your hitscan shots against where the targets were on your screen, rewinding at most 0.4 s (`src/sim/lagComp.ts`).
- Simulated network for testing: add `&rtt=120&jitter=20&loss=0.02` to a `?net=local` URL (`src/net/netSim.ts`).
- Measurements: `BENCH=1 npx vitest run tests/net --silent=false` (snapshot bytes, host cost, hit registration under latency). For client frame times, run `PERF=1 pnpm e2e tests/e2e/perf.spec.ts`.

## Data capture and auto-improve

Every match played on the deployed site is recorded and uploaded so the bots can learn from it. This is automatic, with no setting to turn it off. The machine running the simulation (the vs-bot player, or the host online) uploads the recording to `/api/replays` when the match ends, or after 60 s if the tab is hidden or the player leaves early. Recordings hold player names and gameplay only: the recorder never logs chat and strips anything chat-like before encoding (`withoutChat`, `src/sim/replay/format.ts`), and no IP or other personal data is stored. Uploads never get in the way of the game: the recording is encoded in the sim worker, the page never decodes it, each upload waits for an idle moment, uploads go one at a time, and anything over 4 MB is dropped. Client errors (uncaught errors, unhandled rejections, worker crashes, WebGPU device loss, sustained long frames) go to `/api/errors`. Both endpoints are Vercel Functions (`api/`) that write to a private Vercel Blob store (`faefight-replays-private`). They are rate limited per IP, capped at 4 MB per replay and 64 KB per error batch, and prune the oldest blobs beyond 800 MB. Local dev and e2e (`localhost`) never upload unless you add `?telemetry=1`.

Recordings use one deterministic recorder (`src/sim/replay/`): the recorder logs exactly what `Match.tick` was given plus out-of-band ops, a binary codec stores it, and `ReplayRunner` re-runs it with state-hash checks and `Match.fork` checkpoints for seeking. The local Replays screen, the uploader and the learning pipeline all read the same `.faereplay` format. If the host leaves mid-match and a guest takes over (host migration), the match is recorded in segments: the old host's recording uploads under the usual partial rules, and the new host records the rest from the checkpoint it restored (the replay carries that checkpoint) and uploads it like any host. Every segment's header has the same `matchId` (segment 0's id), its `segment` index and `startTick`; to stitch, take each segment up to the next one's `startTick`.

`pnpm auto-improve` runs the nightly loop on this Mac (`scripts/auto-improve.ts`). It never trains bots: training is run separately and reads the dataset this loop writes.

1. Downloads new replays and error reports with the admin key (`REPLAY_ADMIN_KEY` in the untracked `.env.local`).
2. Rebuilds the learning dataset from every downloaded replay in `.autoimprove/learning/` (`scripts/autoimprove/learning.ts`): `human-target.json` (the trainer's imitation target), `human-stats.json`, `scenarios.json` (states where a bot lost to a human) and `manifest.json`. It also re-simulates new replays with the sim invariant checker (`src/sim/invariants.ts`).
3. Auto-fix: for up to 3 new bug signatures it writes a failing reproduction test and runs headless Claude Code (`claude -p`) in a fresh git worktree. A fix is merged only if the reproduction test now passes, `pnpm test`, `tsc` and e2e are green, no existing test or auto-improve file is touched, and the diff is under 200 lines. If a fix merged and `main` still passes, it runs `vercel deploy --prod`.
4. Logs the run to `docs/auto-improve-log.md` and `docs/auto-health.md`. It never pushes to a git remote.

It refuses to run unless `main` is checked out with a clean tree, and holds a lock so runs never overlap. It runs at the lowest priority. Logs are in `.autoimprove/logs/`. Flags: `--dry-run` (download and analyze only, commit nothing), `--no-deploy`, `--no-autofix`, `--api <url>`, and `--source <dir>` (read a local folder laid out like the Blob store instead of the API).

**Schedule.** `scripts/launchd/install.sh` installs `~/Library/LaunchAgents/com.faefight.autoimprove.plist`. The job runs at 03:00, or on wake if the Mac was asleep then.

- Check it: `launchctl print gui/$(id -u)/com.faefight.autoimprove`
- Run it now: `launchctl kickstart gui/$(id -u)/com.faefight.autoimprove`
- Disable it: `launchctl bootout gui/$(id -u)/com.faefight.autoimprove && rm ~/Library/LaunchAgents/com.faefight.autoimprove.plist`
