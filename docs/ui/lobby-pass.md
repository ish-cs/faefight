# Out-of-match UI pass: menu, lobby, join, end screen

Branch `ui/lobby-pass`, client only (no sim/NET changes). The look stays "Harbor Ops" (docs/ui-style.md):
navy steel panels, condensed uppercase display type, crane-orange primary, teal for "you"/online, yellow for cash and focus.
Tokens live in `src/client/ui/tokens.css`, shared with the in-match HUD. Screens: `tests/visual/lobbyShots.mjs`.

## Audit (origin/main 2fab1da7, 1440x900 / 1280x720 / 390x844)

| Screen | Problem |
|---|---|
| Main menu | At 1280x720 the card is taller than the window: the wordmark is cut off at the top and Settings / Replays / key help are below the fold. One long centred column with eleven stacked rows and no grouping, so "vs bots", "online" and "other modes" read as one list. The difficulty buttons start the match, but nothing says so. The Watch-bots selects are native dropdowns, unstyled and full width. |
| Menu states | Loading, joining and errors all share one small yellow line. Errors don't look like errors, nothing marks the invalid field, and nothing shows which button you pressed. |
| Lobby | The header (title, "Invite code" label, code, hint) takes about 190px. At 720px tall the game settings sit below the fold of the side column. The chat area is an empty 70px band with no empty state. "Ready" pills are orange (warning colour) and the guest's Ready button is an off-palette green. The status line is tiny and centred, far from the Start button it explains. There's no player count. |
| Join error | The card is titled "Lobby" and shows a pink line with a full-width secondary button. It doesn't say what failed. |
| End screen | Solid, but the buttons appear all at once and none has focus, so keyboard players have to Tab first. |
| Keyboard / pad | Tab works, but arrow keys do nothing and there's no gamepad support. Focus rings exist (yellow). |
| Sound | Menus are silent. |

## Plan

1. [x] Tokens moved to their own file (`ui/tokens.css`) with z-order, layout and motion additions. The HUD agent consumes them.
2. [x] Main menu as a "command deck" (`showMenu`, `ui/menus.css`):
   - Header: wordmark on the left, How to play / Settings / Replays on the right.
   - Panels: **Solo** (map with thumbnail, bots, difficulty tiles that start the match with a one-line hint each, game settings), **Online** (name, Host, "or join with a code", Join), **Modes** (Practice, Watch bots).
   - Fits 1280x720 with no scrolling and stacks into one column on narrow windows.
   - Styled selects.
3. [x] Status strip with tones: a busy spinner, a red error with an icon, and `aria-live`. The pressed button keeps a spinner while everything else dims. Invalid fields get a red ring (`aria-invalid`). Enter in the name field hosts, or joins when a code is filled.
4. [x] Lobby:
   - Compact header: "Hosting"/"Joined" kicker + title on the left, the invite code block with Copy / Copy link on the right.
   - A seats header with a player count (n / 8). Seat rows get colour bars and a teal "you" edge. Ready pills turn teal, not orange.
   - Footer: status on the left (toned, with a spinner while loading), actions on the right, Start the biggest.
   - Map thumbnail shrunk so the game settings are in view at 720. Chat gets an empty state.
5. [x] Join error card: "Couldn't join" plus the reason and a primary Back button.
6. [x] End screen: staggered entry, the main action biggest, and a spinner on "Waiting for host…". The main action is deliberately not auto-focused: a player still mashing Space or Enter would trigger it. The first arrow key or gamepad press focuses it instead.
7. [x] Navigation (`ui/menuNav.ts`, unit-tested):
   - Arrow keys move focus spatially on every out-of-match screen. Text fields, sliders and the seat slider keep their arrows.
   - Gamepad: d-pad or stick moves, A presses, B goes back.
   - Quiet interface sounds through the existing `click` sfx (hover/move tick, confirm, back).
8. [x] The painted menu backdrop sits on a fading `::before` layer, so the title-scene agent's 3D backdrop can cross-fade in.

## Not changed (on purpose)

- Flows and test ids. Every `data-testid` is kept, and the difficulty tiles still start a match in one click.
- The watch-bots controls stay `<select>`. `cinematic.spec.ts` reads their values; they're restyled instead.
- In-match HUD (`hud.ts`, `ui/hud.css`) belongs to the HUD agent. The end-screen CSS stays in `skin.css` / `menus.css`.

## Verify

- Screens: `node tests/visual/lobbyShots.mjs http://localhost:<port> <dir>` (desktop 1440x900, laptop 1280x720, 390x844 window, phone card).
- Before/after sheet: `node tests/visual/lobbyCompare.mjs <beforeDir> <afterDir> out.png`.
- Specs: `tests/e2e/menuNav.spec.ts` (new: arrow nav, error/busy states, Enter hosts, join error card, 720p fit, phone width) plus the existing lobbyLayout, lobbySlider, lobbySettings, teamsLobby, menuExtras, nextMatch, endOfMatch, online, settings, cinematic, qol and smoke specs.
