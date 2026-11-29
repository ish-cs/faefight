import type { Slot } from '../net/protocol';
import { CHAT_MAX_LEN, MAX_PLAYERS } from '../net/protocol';
import type { Difficulty } from '../sim/types';
import { MAP_NAMES, MAP_TEMPLATES, type MapChoice } from '../sim/map';
import { ISLAND_COLORS, ISLAND_NAMES } from './colors';
import { seatSlider, slotToStop, stopToSlot } from './seatSlider';
import { seatColors, seatTeams } from '../net/lobby';
import { TEAM_COLORS, TEAM_MODES, isTeamMode } from '../sim/teams';
import { DEFAULT_SETTINGS, type GameSettings } from '../sim/settings';
import { GameSettingsPanel } from './gameSettingsUi';
import { isMuted, toggleMute } from './chatMute';

export type LobbyActions = {
  setSeat(i: number, slot: Slot): void;
  addSeat(): void;
  removeSeat(i: number): void;
  kick(i: number): void;
  setMap(choice: MapChoice): void;
  /** The host's own colour (seat 0). */
  setColor(color: number): void;
  /** The host's own team (seat 0, teams mode). */
  setTeam(team: number): void;
  setSettings(s: GameSettings): void;
  start(): void;
  back(): void;
};

const hex = (n: number) => `#${n.toString(16).padStart(6, '0')}`;
const LOBBY_CHAT_LINES = 3;
/** Lobby tag: "easy", "medium", "hard", "PRO". */
const diffTag = (d: Difficulty) => (d === 'pro' ? 'PRO' : d);

const choiceName = (c: MapChoice) => (c === 'random' ? 'Random' : MAP_NAMES[c]);

/** A joined guest's lobby controls. */
export type GuestActions = { setReady(ready: boolean): void; setColor(color: number): void; setTeam(team: number): void };

/** Offline-rendered map thumbnail (public/maps, made by tests/visual/mapThumbs.mjs); Random has none. */
export const mapThumbUrl = (c: MapChoice): string | null => (c === 'random' ? null : `${import.meta.env.BASE_URL}maps/${c}.jpg`);

/** Start button text: everyone ready → "Start match"; else "Start anyway (2 not ready)". */
export const startLabel = (notReady: number) => (notReady > 0 ? `Start anyway (${notReady} not ready)` : 'Start match');

/** Colours another human seat picked (greyed out in your swatch row). */
export function takenColors(slots: Slot[], you: number): Set<number> {
  return new Set(slots.flatMap((s, i) => (i !== you && s.kind === 'human' && s.color !== undefined ? [s.color] : [])));
}

/**
 * Map picker: a segmented control [Harbor] [Container Yard] [Random], the chosen one highlighted (no dropdowns).
 * Random plays a different map than last time, each match. Buttons are `${testid}-${choice}`.
 */
export class MapPicker {
  readonly root = el('div', 'map-picker');
  private buttons = new Map<MapChoice, HTMLButtonElement>();
  private current: MapChoice;

  constructor(value: MapChoice, testid: string, private onChange: (c: MapChoice) => void) {
    this.current = value;
    this.root.setAttribute('role', 'radiogroup');
    this.root.setAttribute('aria-label', 'Map');
    this.root.dataset.testid = testid;
    for (const c of [...MAP_TEMPLATES, 'random'] as MapChoice[]) {
      const b = el('button', 'map-opt', choiceName(c));
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.dataset.testid = `${testid}-${c}`;
      b.dataset.value = c;
      b.onclick = () => { if (c !== this.current) { this.value = c; this.onChange(c); } };
      this.buttons.set(c, b);
      this.root.append(b);
    }
    this.value = value;
  }

  get value(): MapChoice { return this.current; }
  set value(c: MapChoice) {
    this.current = c;
    this.root.dataset.value = c;
    for (const [k, b] of this.buttons) { b.classList.toggle('selected', k === c); b.setAttribute('aria-checked', String(k === c)); }
  }
  set disabled(d: boolean) { for (const b of this.buttons.values()) b.disabled = d; }
}

/** Fill a .map-thumb box with the map's thumbnail (Random: a "?" tile). Same image is kept on re-render. */
export function renderMapThumb(box: HTMLElement, map: MapChoice) {
  const url = mapThumbUrl(map);
  box.dataset.map = map;
  box.classList.toggle('random', !url);
  if (!url) { box.replaceChildren(el('span', '', '?')); box.title = 'Random: a different map each match'; return; }
  const prev = box.querySelector('img');
  if (prev?.dataset.src === url) return;
  const img = el('img');
  img.alt = choiceName(map);
  img.src = url;
  img.dataset.src = url;
  img.decoding = 'async';
  img.onerror = () => { console.warn(`[lobby] map thumbnail missing: ${url}`); img.remove(); };
  box.title = choiceName(map);
  box.replaceChildren(img);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/**
 * Lobby screen. Host (actions given) can edit non-host seats; joiners (actions = null) see a read-only list.
 * Names come from the network: always rendered with textContent.
 */
export class LobbyUi {
  readonly root = el('div', 'menu lobby');
  private card = el('div', 'menu-card glass lobby-card');
  private list = el('div', 'seats');
  private footer = el('div', 'lobby-footer');
  private status = el('div', 'lobby-status');
  private startBtn: HTMLButtonElement | null = null;
  private mapRow = el('div', 'lobby-map');
  private mapSel: MapPicker | null = null;
  private mapText = el('span', 'lobby-map-name');
  private feed = el('div', 'lobby-feed');
  private thumb = el('div', 'map-thumb');
  private swatches = el('div', 'swatches');
  private colorRow = el('div', 'color-row');
  private teamRow = el('div', 'color-row team-row');
  private teamBtns = el('div', 'map-picker');
  private readyBtn: HTMLButtonElement | null = null;
  private seatCount = el('span', 'seat-count');
  private ready = false;
  private settingsPanel: GameSettingsPanel;
  /** Slider stop per seat at the last render, so a re-render slides the thumb from where it was. */
  private stops = new Map<number, number>();

  /** send: a line typed in the lobby's chat box (chat or a /command); omitted = no chat box. */
  constructor(parent: HTMLElement, code: string, private actions: LobbyActions | null, back: () => void, send?: (text: string) => void,
    private guest: GuestActions | null = null) {
    const title = el('div', 'label', 'Invite code');
    const codeRow = el('div', 'code-row');
    const codeEl = el('div', 'invite-code', code);
    codeEl.dataset.testid = 'lobby-code';
    const copy = el('button', 'btn small', 'Copy');
    copy.onclick = () => {
      navigator.clipboard?.writeText(code).then(() => { copy.textContent = 'Copied'; }, () => { copy.textContent = 'Copy failed'; });
      setTimeout(() => (copy.textContent = 'Copy'), 1500);
    };
    codeRow.append(codeEl, copy);
    const hint = el('div', 'lobby-hint', actions ? 'Share the code. Friends pick Join game and type it in.' : 'The host picks the seats and starts the match.');
    this.status.setAttribute('role', 'status');
    this.status.setAttribute('aria-live', 'polite');
    const backBtn = el('button', 'btn small', actions ? 'Close lobby' : 'Leave');
    backBtn.onclick = back;
    backBtn.dataset.testid = 'lobby-back';
    if (actions) {
      const add = el('button', 'btn small', '+ Add seat');
      add.dataset.testid = 'add-seat';
      add.onclick = () => actions.addSeat();
      this.startBtn = el('button', 'btn primary', 'Start match');
      this.startBtn.dataset.testid = 'start-match';
      this.startBtn.onclick = () => { this.startBtn!.disabled = true; actions.start(); };
      this.footer.append(backBtn, add, this.startBtn);
    } else {
      this.status.textContent = 'Waiting for host…';
      this.footer.append(backBtn);
      if (guest) {
        const r = this.readyBtn = el('button', 'btn primary toggle', 'Ready');
        r.type = 'button';
        r.dataset.testid = 'ready-toggle';
        r.setAttribute('aria-pressed', 'false');
        r.onclick = () => guest.setReady(!this.ready);
        this.footer.append(r);
      }
    }
    this.thumb.dataset.testid = 'map-thumb';
    this.mapRow.append(this.thumb, el('span', 'label', 'Map'));
    if (actions) {
      this.mapSel = new MapPicker('harbor', 'lobby-map', (c) => actions.setMap(c));
      this.mapRow.append(this.mapSel.root);
    } else {
      this.mapText.dataset.testid = 'lobby-map-name';
      this.mapRow.append(this.mapText);
    }
    this.settingsPanel = new GameSettingsPanel(DEFAULT_SETTINGS, actions ? (st) => actions.setSettings(st) : null, 'lobby-settings');
    this.swatches.dataset.testid = 'color-swatches';
    const colorRow = this.colorRow;
    colorRow.append(el('span', 'label', 'Your colour'), this.swatches);
    // Teams mode: pick a team instead of a colour (team colours are fixed).
    this.teamBtns.dataset.testid = 'team-picker';
    this.teamRow.append(el('span', 'label', 'Your team'), this.teamBtns);
    this.teamRow.style.display = 'none';
    // Wide screens: seats on the left, map / colour / game settings on the right (the card stays as tall as before).
    const side = el('div', 'lobby-side');
    side.append(this.mapRow, colorRow, this.teamRow, this.settingsPanel.root);
    const body = el('div', 'lobby-body');
    body.append(this.list, side);
    // Header: who you are here + title + hint on the left, the invite code on the right.
    const head = el('header', 'lobby-head');
    const titles = el('div', 'lobby-titles');
    titles.append(el('span', 'lobby-kicker', actions ? 'Hosting' : 'Joined'), el('h1', '', 'Lobby'), hint);
    const invite = el('div', 'lobby-invite');
    invite.append(title, codeRow);
    head.append(titles, invite);
    // Seats with a header (count), then map / colour / settings.
    const seatsHead = el('div', 'seats-head');
    this.seatCount.dataset.testid = 'seat-count';
    seatsHead.append(el('span', 'label', 'Players'), this.seatCount);
    const seatsCol = el('div', 'lobby-seats');
    seatsCol.append(seatsHead, this.list);
    body.replaceChildren(seatsCol, side);
    // Footer bar: status on the left (explains the Start button), actions on the right.
    const bar = el('div', 'lobby-bar');
    bar.append(this.status, this.footer);
    this.card.append(head, body, bar);
    if (send) {
      // Below the buttons, fixed height: lines arriving never move anything.
      const box = el('div', 'lobby-chat');
      this.feed.dataset.testid = 'lobby-feed';
      const input = el('input', 'text-in lobby-chat-in');
      input.dataset.testid = 'lobby-chat-input';
      input.maxLength = CHAT_MAX_LEN;
      input.placeholder = actions ? 'Chat, or /help for commands (/spectate)' : 'Chat, or /help for commands';
      input.onkeydown = (e) => {
        if (e.key !== 'Enter') return;
        const text = input.value.trim();
        input.value = '';
        if (text) send(text);
      };
      box.append(this.feed, input);
      this.card.append(box);
    }
    this.root.append(this.card);
    parent.append(this.root);
  }

  render(slots: Slot[], you: number, map: MapChoice = 'harbor', settings: GameSettings = DEFAULT_SETTINGS) {
    const a = this.actions;
    if (this.mapSel) { this.mapSel.value = map; this.mapSel.disabled = false; }
    this.card.classList.remove('is-loading'); // back in the lobby (Back to lobby after a match): controls live again
    this.mapText.textContent = choiceName(map);
    this.renderThumb(map);
    this.settingsPanel.value = settings;
    this.settingsPanel.disabled = false;
    const teamMode = isTeamMode(settings.teamMode);
    const teams = seatTeams(slots, settings.teamMode);
    // Teams: every seat shows its team's colour.
    const colors = teamMode ? teams.map((t) => (t === null ? null : TEAM_COLORS[t])) : seatColors(slots);
    this.renderSwatches(slots, you, colors[you] ?? null);
    this.colorRow.style.display = teamMode ? 'none' : '';
    this.teamRow.style.display = teamMode ? '' : 'none';
    if (teamMode) this.renderTeams(TEAM_MODES[settings.teamMode].teams, teams[you] ?? null);
    const me = slots[you];
    this.ready = me?.kind === 'human' && !!me.ready;
    if (this.readyBtn) {
      this.readyBtn.textContent = this.ready ? 'Ready ✓' : 'Ready';
      this.readyBtn.classList.toggle('selected', this.ready);
      this.readyBtn.setAttribute('aria-pressed', String(this.ready));
    }
    if (!this.startBtn) { this.status.textContent = 'Waiting for host…'; this.status.dataset.tone = this.ready ? 'ok' : 'info'; delete this.status.dataset.testid; }
    const playing = slots.filter((s) => s.kind !== 'open' && !(s.kind === 'human' && s.spectator)).length;
    this.seatCount.textContent = `${playing} / ${slots.length}${slots.length >= MAX_PLAYERS ? ' · full' : ''}`;
    // Seats are rebuilt on every change: keep keyboard focus on the same control.
    const focused = this.list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.testid : undefined;
    const prevStops = this.stops;
    this.stops = new Map();
    // A spectating host has no colour; everyone else plays in seatColors' colour (picked, or the lowest free).
    this.list.replaceChildren(...slots.map((s, i) => {
      const row = el('div', 'seat');
      row.dataset.testid = `seat-${i}`;
      const spectator = s.kind === 'human' && !!s.spectator;
      const dot = el('span', spectator ? 'dot spectator' : 'dot');
      const k = colors[i];
      if (spectator || k === null) dot.title = 'Spectating: no island';
      else {
        dot.style.background = hex(ISLAND_COLORS[k]);
        dot.title = ISLAND_NAMES[k];
        dot.dataset.color = String(k);
      }
      dot.dataset.testid = `seat-color-${i}`;
      row.classList.toggle('spectating', spectator);
      row.classList.toggle('me', i === you);
      row.classList.toggle('open', s.kind === 'open');
      if (k !== null && !spectator) row.style.setProperty('--seat', hex(ISLAND_COLORS[k]));
      const name = el('span', 'seat-name');
      if (s.kind === 'human') {
        name.append(Object.assign(el('span', 'nick', s.name), { title: s.name }));
        if (s.isHost) name.append(el('span', 'tagpill', 'host'));
        if (spectator) name.append(Object.assign(el('span', 'tagpill spectator', 'spectator'), { title: 'Hosts the match without playing' }));
        if (i === you) name.append(el('span', 'tagpill you', 'you'));
        if (teamMode && teams[i] !== null) name.append(Object.assign(el('span', 'tagpill team', `team ${teams[i]! + 1}`), { title: ISLAND_NAMES[TEAM_COLORS[teams[i]!]] }));
        if (!s.isHost) {
          const pill = el('span', s.ready ? 'tagpill ready' : 'tagpill not-ready', s.ready ? 'ready' : 'not ready');
          pill.dataset.testid = `seat-ready-${i}`;
          name.append(pill);
        }
      } else if (s.kind === 'bot') {
        name.append(Object.assign(el('span', 'nick', s.name ?? 'Bot'), { title: s.name ?? 'Bot' }));
        if (teamMode && teams[i] !== null) name.append(el('span', 'tagpill team', `team ${teams[i]! + 1}`));
        // The host's slider already shows the difficulty; with a team pill too, the slider alone marks the bot
        // (only bot and open seats have one), so the name keeps its room.
        if (!a) name.append(el('span', 'tagpill', `bot · ${diffTag(s.difficulty)}`));
        else if (!(teamMode && teams[i] !== null)) name.append(el('span', 'tagpill', 'bot'));
      }
      else { name.textContent = teamMode && teams[i] !== null ? `Open · team ${teams[i]! + 1}` : 'Open'; name.classList.add('open'); }
      row.append(dot, name);
      if (a && i > 0 && s.kind !== 'human') {
        const stop = slotToStop(s);
        this.stops.set(i, stop);
        const slider = seatSlider(stop, (k) => a.setSeat(i, stopToSlot(k)), prevStops.get(i) ?? stop);
        slider.dataset.testid = `seat-slider-${i}`;
        const rm = el('button', 'btn small icon', '✕');
        rm.title = 'Remove seat';
        rm.dataset.testid = `remove-seat-${i}`;
        rm.disabled = slots.length <= 2;
        rm.onclick = () => a.removeSeat(i);
        row.append(slider, rm);
      }
      if (s.kind === 'human' && i !== you) {
        // Local mute (this browser only): hides their chat lines here.
        const muted = isMuted(s.name);
        const mute = el('button', muted ? 'btn small toggle selected' : 'btn small toggle', muted ? 'Muted' : 'Mute');
        mute.type = 'button';
        mute.title = muted ? 'Show their chat again' : 'Hide their chat (only for you)';
        mute.setAttribute('aria-pressed', String(muted));
        mute.dataset.testid = `mute-${i}`;
        mute.onclick = () => {
          const on = toggleMute(s.name);
          mute.textContent = on ? 'Muted' : 'Mute';
          mute.classList.toggle('selected', on);
          mute.setAttribute('aria-pressed', String(on));
        };
        row.append(mute);
      }
      if (a && i > 0 && s.kind === 'human') {
        const kick = el('button', 'btn small', 'Kick');
        kick.dataset.testid = `kick-${i}`;
        kick.onclick = () => a.kick(i);
        row.append(kick);
      }
      return row;
    }));
    if (focused) this.list.querySelector<HTMLElement>(`[data-testid="${focused}"]`)?.focus();
    const add = this.footer.querySelector<HTMLButtonElement>('[data-testid="add-seat"]');
    if (add) add.disabled = slots.length >= MAX_PLAYERS;
    if (this.startBtn) {
      const open = slots.filter((s) => s.kind === 'open').length;
      const players = slots.filter((s) => !(s.kind === 'human' && s.spectator)).length;
      const notReady = slots.filter((s) => s.kind === 'human' && !s.isHost && !s.ready).length;
      // Teams mode: open seats are fine, bots take them at start.
      this.startBtn.disabled = players < 2 || (open > 0 && !teamMode);
      this.startBtn.textContent = startLabel(notReady);
      this.status.dataset.tone = open > 0 && !teamMode ? 'warn' : players < 2 ? 'warn' : notReady > 0 ? 'warn' : 'ok';
      this.status.textContent = open > 0 && teamMode ? `${open} open seat${open > 1 ? 's' : ''} — bots fill them at start`
        : open > 0 ? `${open} open seat${open > 1 ? 's' : ''} — wait for friends or fill with bots`
        : players < 2 ? 'Add a seat: you are spectating, so at least 2 other players are needed'
        : notReady > 0 ? `${notReady} not ready${players < slots.length ? ' · you are spectating' : ''}`
        : `${players} players ready${players < slots.length ? ' · you are spectating' : ''}`;
    }
  }

  /** The host started: show which map is loading. */
  loading(mapName: string) {
    this.status.textContent = `Loading ${mapName}…`;
    this.status.dataset.testid = 'lobby-loading';
    this.status.dataset.tone = 'busy';
    this.card.classList.add('is-loading');
    if (this.mapSel) this.mapSel.disabled = true;
    this.settingsPanel.disabled = true;
    this.mapText.textContent = mapName;
  }

  private renderThumb(map: MapChoice) {
    renderMapThumb(this.thumb, map);
  }

  /** Teams mode: Team 1…k buttons, yours highlighted. */
  private renderTeams(k: number, mine: number | null) {
    const pick = this.actions ? this.actions.setTeam : this.guest?.setTeam;
    this.teamBtns.replaceChildren(...Array.from({ length: k }, (_, t) => {
      const b = el('button', 'map-opt', `Team ${t + 1}`);
      b.type = 'button';
      b.style.borderColor = hex(ISLAND_COLORS[TEAM_COLORS[t]]);
      b.dataset.testid = `team-${t}`;
      b.classList.toggle('selected', t === mine);
      b.setAttribute('aria-pressed', String(t === mine));
      b.disabled = !pick;
      if (pick) b.onclick = () => { if (t !== mine) pick(t); };
      return b;
    }));
  }

  /** Your colour: 8 swatches; ones another human picked are greyed out. `mine` = the colour you play now. */
  private renderSwatches(slots: Slot[], you: number, mine: number | null) {
    const pick = this.actions ? this.actions.setColor : this.guest?.setColor;
    const taken = takenColors(slots, you);
    this.swatches.replaceChildren(...ISLAND_COLORS.map((c, k) => {
      const b = el('button', 'swatch');
      b.type = 'button';
      b.style.background = hex(c);
      b.title = taken.has(k) ? `${ISLAND_NAMES[k]} (taken)` : ISLAND_NAMES[k];
      b.dataset.testid = `swatch-${k}`;
      b.setAttribute('aria-pressed', String(k === mine));
      b.classList.toggle('selected', k === mine);
      b.classList.toggle('taken', taken.has(k));
      b.disabled = !pick || taken.has(k);
      if (pick) b.onclick = () => { if (k !== mine) pick(k); };
      return b;
    }));
  }

  /** A chat line in the lobby's chat box (from = '' → system line). Text only, never HTML. */
  addChat(from: string, text: string) {
    if (isMuted(from)) return;
    const line = el('div', from ? 'lobby-line' : 'lobby-line system');
    if (from) line.append(el('span', 'chat-from', `${from}: `));
    line.append(el('span', '', text));
    this.feed.append(line);
    while (this.feed.childElementCount > LOBBY_CHAT_LINES) this.feed.firstElementChild!.remove();
  }

  /** Replace the lobby with an error card (title + reason) and a Back button. */
  error(message: string, title = "Couldn't join") {
    const icon = el('div', 'lobby-error-icon', '!');
    icon.setAttribute('aria-hidden', 'true');
    const msg = Object.assign(el('div', 'lobby-error', message), { title: message });
    msg.dataset.testid = 'lobby-error';
    msg.setAttribute('role', 'alert');
    const back = el('button', 'btn primary', 'Back to menu');
    back.dataset.testid = 'lobby-error-back';
    back.onclick = () => { back.disabled = true; back.classList.add('is-busy'); location.reload(); };
    this.card.classList.add('lobby-error-card');
    this.card.replaceChildren(icon, el('h1', '', title), msg, back);
    queueMicrotask(() => back.focus({ preventScroll: true }));
  }

  remove() {
    this.root.remove();
  }
}
