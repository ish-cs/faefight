import { displayRefresh, FrameQueue, frameBudgetMs, RafThrottle, THROTTLE } from './refresh';
import './style.css';
import type { Intersection, Object3D } from 'three/webgpu';
import { bundleOptions, bundleStats } from './bundleSubmit';
import type { HostMsg, Slot, ViewExtras } from '../net/protocol';
import { SnapshotDecoder, type NetSnapshot } from '../net/snapshotCodec';
import { WireDecoder } from '../net/wire';
import type { Link } from '../net/transport';
import { normalizeCode } from '../net/code';
import { pickTransport } from '../net/index';
import { snapPlacement, validatePlacement, type Placement } from '../sim/building';
import { BuildAim, CLIENT_REACH, type AimOutcome } from './buildAim';
import { GrappleMarker } from './grappleMarker';
import { trapAim, validateTrap } from '../sim/traps';
import { turretAim, validateTurret } from '../sim/turrets';
import { DT, HEAD, LIFECYCLE, PLAYER, TICK_HZ, TRAP, WEAPONS } from '../sim/constants';
import { spreadDeg } from '../sim/gunplay';
import type { MoveCmd } from '../sim/movement';
import { grappleRange, mapCenters, MAP_NAMES, MAP_TEMPLATES, resolveMapChoice, type IslandLayout, type MapChoice, type MapDef, type MapTemplate } from '../sim/map';
import { soloBotCount } from '../sim/teams';
import type { MatchSetup } from '../sim/matchApi';
import { NO_INPUT, type BuildRequest, type Difficulty, type Inventory, type PieceKind, type PieceState, type PlayerInput, type PlayerState, type ShopItem, type Snapshot } from '../sim/types';
import { flashAlpha } from '../sim/utility';
import { ScreenFx } from './screenFx';
import { BuildPredictor } from './buildPredict';
import type { BrainDigest } from '../sim/bots/introspect';
import { adoptSpawnLook, moveForAim } from './aim';
import { CamFeel } from './camFeel';
import { BodyCam, SpectatorCamera, viewedPlayer, KillerLock, followAfterDeath } from './viewed';
import { AudioSystem } from './audio/engine';
import { Commentary } from './cinematic/commentary';
import { errors, installErrorReporting } from './telemetry/errors';
import { telemetryEnabled } from './telemetry/config';
import { installReplayUploads, MIN_UNFINISHED_SEC, replayUploader } from './telemetry/replayUpload';
import { reloadClock } from './firstPerson';
import { ChatUi } from './chatUi';
import { loadGameModules, preloadGame } from './gameModules';
import { InputAccumulator } from './inputAccum';
import { InputController } from './input';
import { ScopeSway } from './scopeSway';
import { ACTIONS, activeKeymap, bindingLabel, isAction } from './keymap';
import { loadingScreen as loadingOverlay } from './loading';
import { releaseTitle, startTitle } from './title/backdrop';
import { LobbyUi, MapPicker, renderMapThumb } from './lobbyUi';
import { installMenuNav } from './ui/menuNav';
import { GameSettingsPanel, formatSetting } from './gameSettingsUi';
import { sanitizeSettings } from '../net/sanitize';
import type { GameSettings } from '../sim/settings';
import type { FromWorker, ToWorker } from './protocol';
import { PieceRestore } from './samePieces';
import { HostSession, JOIN_ERRORS, JoinError, joinRoom, type SpectateResult } from './session';
import { ENDGAME_ALREADY, ENDGAME_HOST_ONLY, ENDGAME_NOT_IN_MATCH, ENDGAME_OVER, ENDGAME_STARTED, FLY_SPEED, FLY_USAGE, flySpeedIs, flySpeedSet, HELP_TEXT, HOST_ONLY, MONEY_HOST_ONLY, MONEY_NOT_IN_MATCH, MONEY_USAGE, moneyGiven, NOT_IN_PRACTICE, NOT_IN_REPLAY, parseCommand, PLAYAS_HOST_ONLY, PLAYAS_NOT_IN_MATCH, playAsTarget, playingAs, unknownCommand, type Command } from './commands';
import { currentDevice, currentIsChromium, isMobileDevice, showComputerOnly } from './device';
import { openHowTo } from './howTo';
import { SnapshotBuffer } from './snapBuffer';
import { FrameGovernor } from './governor';
import { endButtons, GameScope, type EndRole } from './rematch';
import { Scoreboard } from './scoreboard';
import { applyDocumentSettings } from './settings/apply';
import { openSettings } from './settings/panel';
import { settings } from './settings/store';
import { LookSmoother, VerticalSmoother } from './interp';
import type { Predictor } from './predict';
import { MAX_CMDS_PER_MSG } from '../net/sanitize';
import { SealAnnouncer } from './announce';
import { BULK_PIECES, BuyQueue } from './qol/combatQol';
import { HoldTap, VaultQueue } from './vaultUi';
import { netStatus, QolHud } from './qol/hudExtras';
import { Killcam } from './qol/killcam';
import { addInviteButton } from './qol/invite';
import { botCountControl, prepareJoin, rememberDifficulty } from './qol/menu';
import { loadPrefs, savePrefs, seatPrefsOf } from './qol/prefs';
import { clearRejoin, loadRejoin, markAutoRejoin, saveRejoin, touchRejoin } from './qol/rejoin';
import { isPieceItem } from '../sim/hotbar';
import { aimDirection, predictedHit, ShotPredictor } from './shotPredict';
import { BUILD, saveReplay, savesSettled, trackSave } from './replay/save';
import { ReplayLink } from './replay/link';
import { matchSeed } from './matchSeed';
import { showReplays } from './replay/replaysUi';
import { ReplayControls } from './replay/viewerUi';
import { followNewHost, GuestMigration, hostReachable, takeOver, type HeldLink, type HostWorker } from './migration';
import type { PracticeCmd } from '../sim/practice';
import { PracticePanel } from './practicePanel';
import { director } from './cinematic/director';
import { CinematicOverlay } from './cinematic/overlay';
import { Minimap } from './minimap/minimap';
import { perfOff } from './world/perfFlags';
import { mapBounds } from './minimap/model';
import { InterestManager } from '../net/interest';
import { EmoteWheel } from './emoteWheel';
import { isWheelId, quipLines, type WheelId } from '../sim/emotes';
// UI theme last: its tokens and skin win over style.css / qol.css / settings.css (docs/ui-style.md).
import { setLeaveGuard } from './leaveGuard';
import { probe, S } from './perfHud';
import { fpsCapTag, PowerState, watchBattery, WindowFocus } from './power';
import { showFpsThrottleHint } from './fpsHint';
import './ui/theme.css';
import './ui/skin.css';
import './ui/hud.css';
import './ui/shop.css';
import './ui/menus.css';

const app = document.getElementById('app')!;
const DEBUG = new URLSearchParams(location.search).get('debug') === '1';
const AIM_RANGE = 120;
/** Already-sent movement commands repeated in each network input message. */
const REDUNDANT_CMDS = 2;
const NAME_KEY = 'faefight.name';
const NAME_MAX = 16;
const MAP_KEY = 'faefight.map';
/** Last map played vs bots this page session: Random never repeats it. */
let lastBotMap: MapTemplate | null = null;
/** Created at load so M-mute works from the menu; the AudioContext itself starts on the first click/key. */
const audio = new AudioSystem();
/** Sportscaster voice + captions (cinematic mode, or spectating if enabled in Settings). */
const commentary = new Commentary((on) => audio.duckForVoice(on));

function toast(msg: string) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), 8000);
}

const GEAR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';

/** "Settings" button (main menu + pause card). */
function settingsButton(onClose?: () => void) {
  const b = document.createElement('button');
  b.className = 'btn menu-settings';
  b.innerHTML = `${GEAR}<span>Settings</span>`;
  b.dataset.testid = 'open-settings';
  b.onclick = () => openSettings({ onClose });
  return b;
}

const PAUSE_ICONS = {
  help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5"/><path d="M9.3 9a2.8 2.8 0 0 1 5.4 1c0 1.9-2.7 2.4-2.7 4"/><circle cx="12" cy="17.6" r=".6" fill="currentColor"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4.5v15l12-7.5z" fill="currentColor"/></svg>',
  exit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h5v16h-5"/><path d="M10 8l-4 4 4 4"/><path d="M6 12h10"/></svg>',
};

/** Pause-card button: icon + label, same shape as the Settings button. */
function pauseButton(icon: string, label: string, cls: string) {
  const b = document.createElement('button');
  b.className = `${cls} pause-btn`;
  b.innerHTML = icon;
  const span = document.createElement('span');
  span.textContent = label;
  b.append(span);
  return b;
}

// ---------------------------------------------------------------------------------------------
// Backends: where snapshots come from and where input goes.
// ---------------------------------------------------------------------------------------------

type GameSink = {
  map(def: MapDef, humanId: number, island: number): void;
  snapshot(snap: Snapshot): void;
  preview(result: Placement, key: number): void;
  chat(from: string, text: string): void;
  /** The match can't continue (host left / worker died). */
  fatal(title: string, detail: string): void;
  /** Guest: the link dropped without the host ending the match; try to take the seat back. */
  reconnect?(): void;
  /** Brain digest of the bot being spectated (~4 Hz): worker directly, or the host for a guest. */
  brain?(d: BrainDigest): void;
  /** Sim time jumped (replay seek): forget interpolation history before the next snapshot. */
  reset?(): void;
};

type Backend = {
  /** Remote snapshots arrive at ~15 Hz with jitter: play them through a delay buffer. */
  readonly buffered: boolean;
  /** Input send rate: every frame for the local worker; 30 Hz over the network. */
  readonly inputHz: number | null;
  connect(sink: GameSink): void;
  /** Held/one-shot input plus the movement commands made since the last call (prediction). */
  input(i: PlayerInput, cmds: MoveCmd[]): void;
  preview(req: BuildRequest, key: number): void;
  chat(text: string): void;
  /** Emote / quick-chat wheel pick (the host rate-limits it; the sim applies it). */
  wheel?(id: WheelId): void;
  /** Spectating: the player followed (null = none). Remote only: the host then sends their HUD state. */
  follow?(id: number | null): void;
  /** Spectating a human: their ghost / open panel (host: from the session; guest: what the host relayed). */
  viewOf?(id: number): ViewExtras | null;
  /** My ghost / open panel, for whoever spectates me (online only). */
  sendView?(v: ViewExtras): void;
  /** Stop delivering to the sink (game torn down for a rematch / back to lobby). Remote: the link stays open. */
  close(): void;
  /** Vs bot only: stop / restart the simulation (pause card). */
  pause?(paused: boolean): void;
  /** Watching a recording (forced spectator camera, playback controls). */
  replay?: ReplayLink;
  /** Local worker only: practice range panel commands. */
  practice?(cmd: PracticeCmd): void;
  debug?: {
    teleport(x: number, z: number, id?: number): void; give(inv: Partial<Inventory>, id?: number): void; hp(hp: number): void;
    /** Damage a barrel / tank / crate (as the local player). */
    hazard(id: number, amount: number, source?: 'bullet' | 'explosive'): void;
    eliminate(playerId: number): void; kill(playerId: number, killer?: number): void;
    shield(shield: number, id?: number): void; potionShop(x: number, z: number): void;
    /** Jump the match clock (e.g. straight to sudden death), and call a lightning strike (storm running). */
    time(t: number): void; strike(x: number, z: number): void;
    pieces(x: number, z: number, n: number): void;
    /** Place one piece (rules skipped) on the ground at (x, z) + `up` m, owned by `owner` (default: nobody). */
    place(kind: PieceKind, x: number, z: number, rotY: number, up?: number, owner?: number): void;
    /** Detonate a rocket / grenade / charge, or pop a smoke / flash, at (x, ground + up, z), thrown by `owner` (default: me). */
    explode(kind: 'rocket' | 'grenade' | 'charge' | 'smoke' | 'flash', x: number, z: number, up?: number, owner?: number): void;
    plugDoor(door: number, owner: number): void; removePiece(id: number): void; genStored(stored: number): void;
  };
};

// Every match is recorded by the machine running its sim (vs bot, online host, or the guest that took over
// after a host migration: the next segment), always: kept locally (Replays screen) and, in deployed builds,
// uploaded so the bots learn from it. No setting turns this off.
function gotReplay(m: Extract<FromWorker, { type: 'replay' }>) {
  if (!m.partial) saveReplay(m.bytes, m.meta);
  void replayUploader?.share(m.bytes, { id: m.meta.id, unfinished: m.partial || m.meta.unfinished, duration: m.meta.duration });
}

/** Tab hidden mid-match (often the last chance before it's closed): upload what's recorded so far, once, after 60 s of play. */
function peekWhenHidden(worker: Worker, simTime: () => number): () => void {
  let peeked = false;
  const onHidden = () => {
    if (document.visibilityState !== 'hidden' || peeked || simTime() < MIN_UNFINISHED_SEC) return;
    peeked = true;
    worker.postMessage({ type: 'peekRecording' } satisfies ToWorker);
  };
  document.addEventListener('visibilitychange', onHidden);
  return () => document.removeEventListener('visibilitychange', onHidden);
}

/** Left before a result: keep what was recorded (the worker sends it, then says it's done), then stop the worker. */
function finishAndTerminate(worker: Worker) {
  worker.onerror = null;
  trackSave(new Promise<void>((resolve) => {
    const stop = () => { clearTimeout(timer); worker.onmessage = null; worker.terminate(); resolve(); };
    const timer = setTimeout(() => { console.warn('[replays] recording did not finish in time; dropped'); stop(); }, 5000);
    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      if (e.data.type === 'replay') gotReplay(e.data);
      else if (e.data.type === 'recordingDone') stop();
    };
    worker.postMessage({ type: 'finishRecording' } satisfies ToWorker);
  }));
}

/** Simulation in a local worker: vs-bot (session = null) or online host. */
function workerBackend(setupFor: (w: Worker) => { setup: MatchSetup; humanId: number }, session: HostSession | null): Backend & { handOff(): void; playAs(id: number): void; endgame(): void } {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  const send = (m: ToWorker) => worker.postMessage(m);
  let humanId = 0;
  let simTime = 0;
  let unpeek = () => {};
  let closed = false;
  // Bots whose brain digests the worker should make: the one our camera follows, plus friends' (host).
  let localWatch: number | null = null, watchSig = '';
  const syncWatch = () => {
    const ids = [...new Set([...(localWatch !== null ? [localWatch] : []), ...(session?.brainWants() ?? [])])];
    const sig = ids.join(',');
    if (sig !== watchSig) { watchSig = sig; send({ type: 'brainWatch', ids }); }
  };
  return {
    buffered: false,
    inputHz: null,
    follow: (id) => { localWatch = id; syncWatch(); },
    viewOf: (id) => session?.viewOf(id) ?? null,
    sendView: session ? (v) => session.setLocalView(v) : undefined,
    connect(sink) {
      const pieceRestore = new PieceRestore(); // the worker leaves unchanged piece lists out (samePieces.ts)
      worker.onerror = (e) => { console.error('[worker] crashed', e.message); errors?.report('worker', e.message, `at ${e.filename}:${e.lineno}:${e.colno}`); sink.fatal('Simulation crashed', e.message); };
      worker.onmessage = (e: MessageEvent<FromWorker>) => {
        const m = e.data;
        if (m.type === 'map') {
          sink.map(m.map, m.humanId, m.humanIsland);
          session?.onMap(m.map, m.islands);
        } else if (m.type === 'snapshot') {
          pieceRestore.apply(m);
          simTime = m.snap.time;
          sink.snapshot(m.snap);
          session?.onSnapshot(m.snap);
          if (session) syncWatch();
          // Vs bot: quick chat (ours; bots never chat) shows as chat lines here; online the host session relays it.
          if (!session) for (const l of quipLines(m.snap.events, m.snap.players)) sink.chat(l.from, l.text);
        } else if (m.type === 'brains') {
          const mine = localWatch === null ? undefined : m.digests.find((d) => d.id === localWatch);
          if (mine) sink.brain?.(mine);
          session?.onBrains(m.digests);
        } else if (m.type === 'preview') {
          if (m.playerId === humanId) sink.preview(m.result, m.key);
          else session?.onPreview(m.playerId, m.result, m.key);
        } else if (m.type === 'replay') {
          gotReplay(m);
        } else if (m.type === 'checkpoint') {
          session?.onCheckpoint(m.match, m.tick, m.rec);
        } else if (m.type === 'error') {
          console.error(`[worker] ${m.message}`);
          errors?.report('worker', m.message);
          toast(m.message);
        }
      };
      unpeek = peekWhenHidden(worker, () => simTime);
      const s = setupFor(worker);
      humanId = s.humanId;
      // A fresh seed every match (bot names, personalities, layout); practice keeps its fixed range layout.
      const setup = s.setup.practice || s.setup.seed !== undefined ? s.setup : { ...s.setup, seed: matchSeed(location.search, import.meta.env.VITE_MATCH_SEED) };
      console.info(`[main] match seed ${setup.seed ?? 1}`);
      send({ type: 'start', setup, humanId: s.humanId, record: { kind: session ? 'host' : 'solo', build: BUILD } });
    },
    input: (input, cmds) => send({ type: 'input', input, cmds }),
    preview: (req, key) => send({ type: 'preview', playerId: humanId, req, key }),
    chat: (text) => session?.localChat(text),
    wheel: (id) => {
      if (session) session.localWheel(id);
      else if (humanId !== 0) send({ type: 'wheel', playerId: humanId, id });
    },
    pause: session ? undefined : (paused) => send({ type: 'pause', paused }),
    practice: (cmd) => send({ type: 'practice', cmd }),
    /** Vs bot /spectate: a bot takes over the local player. */
    handOff: () => send({ type: 'botify', playerId: humanId }),
    /** /playas: the local player becomes this (living bot) seat; the caller checked it against the newest snapshot. */
    playAs: (id) => { humanId = id; send({ type: 'playAs', playerId: id }); },
    /** /endgame: sudden death now (vs bot; the online host goes through its session). */
    endgame: () => send({ type: 'endgame' }),
    debug: {
      teleport: (x, z, id) => send({ type: 'debug', cmd: 'teleport', x, z, id }),
      hazard: (id, amount, source) => send({ type: 'debug', cmd: 'hazard', id, amount, source }),
      give: (inv, id) => send({ type: 'debug', cmd: 'give', inv, id }),
      hp: (hp) => send({ type: 'debug', cmd: 'hp', hp }),
      shield: (shield, id) => send({ type: 'debug', cmd: 'shield', shield, id }),
      potionShop: (x, z) => send({ type: 'debug', cmd: 'potionShop', x, z }),
      time: (t) => send({ type: 'debug', cmd: 'time', t }),
      strike: (x, z) => send({ type: 'debug', cmd: 'strike', x, z }),
      pieces: (x, z, n) => send({ type: 'debug', cmd: 'pieces', x, z, n }),
      place: (kind, x, z, rotY, up = 0, owner = 0) => send({ type: 'debug', cmd: 'place', kind, x, z, rotY, up, owner }),
      explode: (kind, x, z, up = 0, owner) => send({ type: 'debug', cmd: 'explode', kind, x, z, up, owner }),
      plugDoor: (door, owner) => send({ type: 'debug', cmd: 'plugDoor', door, owner }),
      removePiece: (id) => send({ type: 'debug', cmd: 'removePiece', id }),
      genStored: (stored) => send({ type: 'debug', cmd: 'genStored', stored }),
      eliminate: (playerId) => send({ type: 'debug', cmd: 'eliminate', playerId }),
      kill: (playerId, killer) => send({ type: 'debug', cmd: 'kill', playerId, killer }),
    },
    close() {
      if (closed) return;
      closed = true;
      unpeek();
      finishAndTerminate(worker);
    },
  };
}

/** Host migration hooks for a guest's backend (migration.ts); joinLobby owns the lobby-level bookkeeping. */
type MigrationCtx = {
  gm: GuestMigration;
  name: string;
  /** Room code of the current host. */
  code(): string;
  /** Another guest took over: its link replaces the old one (flush() is called after the handlers attach). */
  relink(link: HeldLink, code: string): void;
  /** This guest now hosts the match. */
  promoted(): void;
};

/** A guest that took the match over (host migration): its restored worker and session. */
type Hosting = { worker: Worker; session: HostSession | null; humanId: number; simTime: number; unpeek: () => void };

/**
 * Remote client: no simulation; the host link is the source of truth. `early` = messages that arrived
 * before the game was ready. With `mig`, losing the host mid-match migrates it (migration.ts): either this
 * tab takes over (a restored worker + HostSession feed the same game) or it follows the guest who did.
 */
function remoteBackend(firstLink: Link, start: Extract<HostMsg, { t: 'start' }>, early: HostMsg[], mig?: MigrationCtx): Backend {
  let link = firstLink;
  let decoder = new SnapshotDecoder();
  let wire = new WireDecoder();
  const views = new Map<number, ViewExtras>();
  /** After taking over as host (migration): who our camera follows, and the bots the local worker digests. */
  let hostFollow: number | null = null, hostWatchSig = '';
  let closed = false;
  let disposed = false;
  /** Newest snapshot tick and when it arrived; whether the match already has a result. */
  let lastTick = 0, lastTickAt = 0, over = false;
  /** Set once this guest has taken over as host. */
  let hosting: Hosting | null = null;
  return {
    buffered: true,
    inputHz: TICK_HZ,
    connect(sink) {
      sink.map(start.map, start.playerId, start.island);
      const handle = (m: HostMsg) => {
        if (disposed) return;
        if (m.t === 'snap') {
          const n = wire.decode<NetSnapshot>(m.b);
          if (n) {
            const snap = decoder.decode(n);
            lastTick = snap.tick;
            lastTickAt = performance.now();
            if (snap.winner !== null) over = true;
            sink.snapshot(snap);
          }
        }
        else if (mig?.gm.onHostMsg(m)) return;
        else if (m.t === 'preview') sink.preview(m.result, m.key);
        else if (m.t === 'brain') sink.brain?.(m.d);
        else if (m.t === 'view') views.set(m.id, m.v);
        else if (m.t === 'chat') sink.chat(m.from, m.text);
        else if (m.t === 'ended') {
          closed = true;
          if (m.reason === 'host-left') { if (!migrate(false)) sink.fatal('Host left', 'Match over: the host left the game.'); }
          else sink.fatal('Disconnected', JOIN_ERRORS[m.reason] ?? `Disconnected by the host (${m.reason}).`);
        }
      };
      const attach = (l: Link) => {
        l.onMessage((raw) => { if (l === link) handle(raw as HostMsg); });
        l.onClose(() => {
          if (l !== link || closed || disposed) return;
          closed = true;
          if (migrate(true)) return;
          // No goodbye from the host: maybe just our connection. With a fresh rejoin token, try to take the seat back.
          if (sink.reconnect && loadRejoin()) sink.reconnect();
          else sink.fatal('Host left', 'Match over: lost the connection to the host.');
        });
      };
      /** Host lost mid-match: move the match to the backup. False if this guest can't (no plan/checkpoint yet, match over). */
      const migrate = (probe: boolean): boolean => {
        if (!mig || over || disposed || !mig.gm.ready) return false;
        const { gm, name } = mig;
        const transport = pickTransport(location.search);
        const run = async () => {
          // Our own connection may be what dropped: if the old host still answers, rejoin it as before.
          if (probe && await hostReachable(transport, mig.code())) {
            console.info('[migrate] old host still up; reconnecting to it instead');
            if (sink.reconnect && loadRejoin()) { sink.reconnect(); return; }
            throw new Error('lost the connection to the host');
          }
          toast('Host left: migrating…');
          const t0 = performance.now();
          if (gm.isBackup) {
            const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
            const h: Hosting = { worker: w, session: null, humanId: start.playerId, simTime: 0, unpeek: () => {} };
            h.unpeek = peekWhenHidden(w, () => h.simTime);
            hosting = h;
            const hostPieces = new PieceRestore(); // the worker leaves unchanged piece lists out (samePieces.ts)
            const ready = new Promise<HostWorker>((resolve, reject) => {
              w.onerror = (e) => { console.error('[worker] crashed', e.message); reject(new Error(e.message)); };
              w.onmessage = (e: MessageEvent<FromWorker>) => {
                const m = e.data;
                if (disposed) return;
                if (m.type === 'restored') resolve(w);
                else if (m.type === 'snapshot') {
                  hostPieces.apply(m);
                  h.simTime = m.snap.time; sink.snapshot(m.snap); h.session?.onSnapshot(m.snap);
                  // Brain digests for the bot we follow and the bots friends follow (as workerBackend does).
                  const ids = [...new Set([...(hostFollow !== null ? [hostFollow] : []), ...(h.session?.brainWants() ?? [])])];
                  const sig = ids.join(',');
                  if (sig !== hostWatchSig) { hostWatchSig = sig; w.postMessage({ type: 'brainWatch', ids } satisfies ToWorker); }
                } else if (m.type === 'brains') {
                  const mine = hostFollow === null ? undefined : m.digests.find((d) => d.id === hostFollow);
                  if (mine) sink.brain?.(mine);
                  h.session?.onBrains(m.digests);
                }
                else if (m.type === 'preview') { if (m.playerId === h.humanId) sink.preview(m.result, m.key); else h.session?.onPreview(m.playerId, m.result, m.key); }
                else if (m.type === 'replay') gotReplay(m);
                else if (m.type === 'checkpoint') h.session?.onCheckpoint(m.match, m.tick, m.rec);
                else if (m.type === 'error') { console.error(`[worker] ${m.message}`); reject(new Error(m.message)); toast(m.message); }
              };
            });
            const { session } = await takeOver({
              transport, gm, name, map: start.map, lastTick, lastTickAt,
              startWorker: (match, humanId, botify, toTick, link) => {
                w.postMessage({ type: 'restore', match, humanId, botify, toTick, record: { kind: 'host', build: BUILD, link } } satisfies ToWorker, [match.buffer]);
                return ready;
              },
              events: { lobby: () => {}, chat: (from, text) => sink.chat(from, text), net: (rtt, host) => { netStatus.rtt = rtt; netStatus.host = host; } },
            });
            h.session = session;
            mig.promoted();
            session.system(`${name} is now hosting`);
            toast('You are now hosting');
          } else {
            const token = loadRejoin()?.token;
            if (!token || !gm.plan) throw new Error('no seat token for the new host');
            const plan = gm.plan;
            const f = await followNewHost({ transport, plan, name, token });
            gm.plan = null;
            gm.sealed = null; // the new host sends its own plan
            link = f.link;
            decoder = new SnapshotDecoder();
            wire = new WireDecoder();
            closed = false;
            attach(f.link);
            mig.relink(f.link, plan.code);
            f.link.flush();
            toast(`${f.hostName || 'Another player'} is now hosting`);
          }
          console.info(`[migrate] done in ${Math.round(performance.now() - t0)} ms (${hosting ? 'now hosting' : 'following the new host'})`);
          if (DEBUG) (window as unknown as { __faefightMigrated?: string }).__faefightMigrated = hosting ? 'host' : 'guest';
        };
        run().catch((err) => {
          console.warn('[migrate] failed', err);
          if (hosting) { hosting.unpeek(); hosting.worker.terminate(); hosting = null; }
          sink.fatal('Host left', `Match over: the host left and the match could not move to another player (${err?.message ?? err}).`);
        });
        return true;
      };
      early.forEach(handle);
      attach(link);
    },
    input: (input, cmds) => {
      if (disposed) return;
      if (hosting) hosting.worker.postMessage({ type: 'input', input, cmds } satisfies ToWorker);
      else link.send({ t: 'input', input, cmds, ack: wire.ack || undefined });
    },
    preview: (req, key) => {
      if (disposed) return;
      if (hosting) hosting.worker.postMessage({ type: 'preview', playerId: hosting.humanId, req, key } satisfies ToWorker);
      else link.send({ t: 'preview', req, key });
    },
    chat: (text) => { if (hosting) hosting.session?.localChat(text); else link.send({ t: 'chat', text }); },
    wheel: (id) => {
      if (disposed) return;
      if (hosting) hosting.session?.localWheel(id); else link.send({ t: 'wheel', id });
    },
    close: () => {
      disposed = true;
      // The rest of the match was recorded here (the next segment): keep it, like any host leaving early.
      if (hosting) { hosting.session?.close(); hosting.unpeek(); finishAndTerminate(hosting.worker); hosting = null; }
    },
    // Spectator follow is for a remote host; a guest hosting after a migration has the full snapshot.
    follow: (id) => { hostFollow = id; if (!disposed && !hosting) link.send({ t: 'follow', id }); },
    // Spectating a human: what the host relayed (or, hosting after a migration, the local session's).
    viewOf: (id) => (hosting ? hosting.session?.viewOf(id) ?? null : views.get(id) ?? null),
    sendView: (v) => { if (disposed) return; if (hosting) hosting.session?.setLocalView(v); else link.send({ t: 'view', v }); },
  };
}

/** A recorded match, re-simulated in a worker (replay viewer). */
function replayBackend(bytes: Uint8Array): Backend {
  const link = new ReplayLink(bytes);
  return {
    buffered: false,
    inputHz: null,
    replay: link,
    connect(sink) {
      link.onError = (m) => { console.error(`[replay] ${m}`); toast(m); };
      link.info.then((info) => {
        const h = info.header;
        const id = h.localId || h.players[0]?.id || 1;
        sink.map(info.map, id, h.players.find((p) => p.id === id)?.island ?? 0);
        link.onSnapshot = (m) => { if (m.reset) sink.reset?.(); sink.snapshot(m.snap); };
      }, (err) => sink.fatal('Could not open replay', String(err?.message ?? err)));
    },
    input: () => {},
    preview: () => {},
    chat: () => {},
    close: () => link.close(),
  };
}

/** Watch a recording; Exit goes back to the Replays screen. */
async function playReplay(bytes: Uint8Array, screen: HTMLElement) {
  let game: Game | null = null;
  game = await startGame(replayBackend(bytes), screen, undefined, {
    role: { kind: 'client' },
    hostId: null,
    exitReplay: () => { game?.destroy(); openReplays(); },
  });
}

function openReplays() {
  const screen = showReplays(app, {
    back: () => { screen.remove(); showMenu(); },
    play: (bytes) => {
      screen.querySelectorAll('button').forEach((b) => (b.disabled = true));
      playReplay(bytes, screen).catch((err) => {
        console.error('[replay] failed to start', err);
        toast(`Could not play replay: ${err?.message ?? err}`);
        screen.remove();
        openReplays();
      });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------------------------

function storedName() {
  return (localStorage.getItem(NAME_KEY) ?? '').slice(0, NAME_MAX);
}

/** A titled block of the main menu: kicker ("01 · Solo"), title, then its controls. */
function menuPanel(cls: string, kicker: string, title: string): HTMLElement {
  const p = document.createElement('section');
  p.className = `home-panel ${cls}`;
  const head = document.createElement('div');
  head.className = 'home-panel-head';
  const k = document.createElement('span');
  k.className = 'home-kicker';
  k.textContent = kicker;
  const t = document.createElement('h2');
  t.className = 'home-title';
  t.textContent = title;
  head.append(k, t);
  p.append(head);
  return p;
}

/** One-line hint per difficulty, under its name on the play tiles. */
const DIFF_SUB: Record<Difficulty, string> = { easy: 'Learn the ropes', medium: 'A fair fight', hard: 'They build fast', pro: 'No mercy' };

function showMenu() {
  setLeaveGuard(null);
  installMenuNav();
  const menu = document.createElement('div');
  menu.className = 'menu home';
  const card = document.createElement('div');
  card.className = 'menu-card glass home-card';
  // Header: wordmark + tagline left, How to play / Settings / Replays right.
  const head = document.createElement('header');
  head.className = 'home-head';
  head.innerHTML = '<div class="home-brand"><h1>FAEFight</h1><div class="tag">Islands. Bunkers. Seal them in.</div></div>';
  const play = document.createElement('div');
  play.className = 'play';
  play.setAttribute('role', 'group');
  play.setAttribute('aria-label', 'Play vs bots: pick a difficulty to start');
  const status = document.createElement('div');
  status.className = 'loading';
  status.dataset.testid = 'menu-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  /** Status strip: busy = spinner (loading / joining), error = red, info = plain. */
  const say = (text: string, tone: 'busy' | 'error' | 'info' = 'info') => { status.textContent = text; status.dataset.tone = tone; };
  const lockMenu = (busy?: HTMLElement) => {
    card.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button, input, select').forEach((x) => (x.disabled = true));
    card.classList.add('busy');
    if (busy) busy.classList.add('is-busy');
  };
  const unlockMenu = () => {
    card.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button, input, select').forEach((x) => (x.disabled = false));
    card.classList.remove('busy');
    card.querySelectorAll('.is-busy').forEach((x) => x.classList.remove('is-busy'));
  };
  const bots = botCountControl();
  const thumb = document.createElement('div');
  thumb.className = 'map-thumb';
  thumb.dataset.testid = 'menu-map-thumb';
  const mapSel = new MapPicker(storedMapChoice(), 'menu-map', (c) => { localStorage.setItem(MAP_KEY, c); renderMapThumb(thumb, c); });
  renderMapThumb(thumb, mapSel.value);
  const mapRow = document.createElement('div');
  mapRow.className = 'map-row';
  const mapLabel = document.createElement('span');
  mapLabel.className = 'row-label';
  mapLabel.textContent = 'Map';
  mapRow.append(mapLabel, mapSel.root);
  // Game settings for vs-bot matches (same panel and remembered values as the host's lobby). Hidden behind a toggle.
  // One-line summary beside the toggle, so the current rules are visible while the panel is closed.
  const gsSummary = document.createElement('span');
  gsSummary.className = 'gs-summary';
  gsSummary.dataset.testid = 'menu-settings-summary';
  const summarize = (st: GameSettings) => {
    gsSummary.textContent = (['teamMode', 'startCash', 'suddenDeathSec', 'genMult'] as const)
      .map((k) => (k === 'startCash' ? `${formatSetting(k, st[k])} start` : k === 'suddenDeathSec' ? `sudden death ${formatSetting(k, st[k])}` : k === 'genMult' ? `${formatSetting(k, st[k])} generators` : formatSetting(k, st[k])))
      .join(' · ');
  };
  const soloSettings = new GameSettingsPanel(loadPrefs().settings, (st) => { savePrefs({ settings: st }); summarize(st); }, 'menu-settings');
  summarize(soloSettings.value);
  soloSettings.root.hidden = true;
  const settingsToggle = document.createElement('button');
  settingsToggle.type = 'button';
  settingsToggle.className = 'btn small toggle gs-toggle';
  settingsToggle.textContent = 'Game settings';
  settingsToggle.dataset.testid = 'menu-settings-toggle';
  settingsToggle.setAttribute('aria-pressed', 'false');
  settingsToggle.setAttribute('aria-expanded', 'false');
  settingsToggle.onclick = () => {
    soloSettings.root.hidden = !soloSettings.root.hidden;
    settingsToggle.classList.toggle('selected', !soloSettings.root.hidden);
    settingsToggle.setAttribute('aria-pressed', String(!soloSettings.root.hidden));
    settingsToggle.setAttribute('aria-expanded', String(!soloSettings.root.hidden));
  };
  for (const d of ['easy', 'medium', 'hard', 'pro'] as Difficulty[]) {
    const b = document.createElement('button');
    b.className = `btn diff diff-${d}${d === 'medium' ? ' primary' : ''}`;
    b.dataset.testid = `play-${d}`;
    const nm = document.createElement('span');
    nm.className = 'diff-name';
    nm.textContent = d === 'pro' ? 'PRO' : d[0].toUpperCase() + d.slice(1);
    const sub = document.createElement('span');
    sub.className = 'diff-sub';
    sub.textContent = DIFF_SUB[d];
    b.append(nm, sub);
    b.onclick = () => {
      lockMenu(b);
      const choice = mapSel.value as MapChoice;
      say(choice === 'random' ? 'Loading…' : `Loading ${MAP_NAMES[choice]}…`, 'busy');
      playSolo(d, choice, menu, bots.count(), soloSettings.value).catch((err) => {
        console.error('[main] failed to start', err);
        say(`Failed to start: ${err?.message ?? err}`, 'error');
        unlockMenu();
      });
    };
    play.append(b);
  }

  // ---- online ----
  const online = document.createElement('div');
  online.className = 'online';
  const label = document.createElement('div');
  label.className = 'label';
  label.textContent = 'Your name';
  const nameIn = document.createElement('input');
  nameIn.className = 'text-in';
  nameIn.placeholder = 'Your name';
  nameIn.maxLength = NAME_MAX;
  nameIn.value = storedName();
  nameIn.dataset.testid = 'name-input';
  nameIn.setAttribute('aria-label', 'Your name');
  nameIn.spellcheck = false;
  nameIn.oninput = () => { localStorage.setItem(NAME_KEY, nameIn.value.trim()); nameIn.removeAttribute('aria-invalid'); };
  const hostBtn = document.createElement('button');
  hostBtn.className = 'btn';
  hostBtn.textContent = 'Host game';
  hostBtn.dataset.testid = 'host-game';
  const codeIn = document.createElement('input');
  codeIn.className = 'text-in code-in';
  codeIn.placeholder = 'CODE';
  codeIn.maxLength = 8;
  codeIn.dataset.testid = 'code-input';
  codeIn.setAttribute('aria-label', 'Invite code');
  codeIn.autocomplete = 'off';
  codeIn.spellcheck = false;
  codeIn.oninput = () => codeIn.removeAttribute('aria-invalid');
  const joinBtn = document.createElement('button');
  joinBtn.className = 'btn';
  joinBtn.textContent = 'Join game';
  joinBtn.dataset.testid = 'join-game';
  const rowA = document.createElement('div');
  rowA.className = 'online-row';
  rowA.append(nameIn, hostBtn);
  const or = document.createElement('div');
  or.className = 'online-or';
  or.textContent = 'or join with a code';
  const rowB = document.createElement('div');
  rowB.className = 'online-row';
  rowB.append(codeIn, joinBtn);
  online.append(label, rowA, or, rowB);

  const name = () => nameIn.value.trim().slice(0, NAME_MAX);
  const needName = () => {
    if (name()) return false;
    say('Enter a name first.', 'error');
    nameIn.setAttribute('aria-invalid', 'true');
    nameIn.focus();
    return true;
  };

  hostBtn.onclick = () => {
    if (needName()) return;
    lockMenu(hostBtn);
    say('Opening a room…', 'busy');
    hostLobby(name(), menu).catch((err) => {
      console.error('[host] failed to open room', err);
      say(`Could not host: ${err?.message ?? err}`, 'error');
      unlockMenu();
    });
  };
  const doJoin = () => {
    if (needName()) return;
    const code = normalizeCode(codeIn.value);
    if (!code) { say('Invite codes are 6 letters/digits, e.g. K7Q2MX.', 'error'); codeIn.setAttribute('aria-invalid', 'true'); codeIn.focus(); return; }
    lockMenu(joinBtn);
    say(`Joining ${code}…`, 'busy');
    joinLobby(code, name(), menu, rejoin?.code === code ? rejoin.token : undefined).catch((err) => {
      console.warn('[join] failed', err);
      showJoinError(menu, err instanceof JoinError ? err.message : `Could not join: ${err?.message ?? err}`);
    });
  };
  joinBtn.onclick = doJoin;
  codeIn.onkeydown = (e) => { if (e.key === 'Enter') doJoin(); };
  nameIn.onkeydown = (e) => { if (e.key === 'Enter') (codeIn.value.trim() ? doJoin() : hostBtn.click()); };

  const howBtn = document.createElement('button');
  howBtn.className = 'btn menu-settings';
  howBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5"/><path d="M9.3 9a2.8 2.8 0 0 1 5.4 1c0 1.9-2.7 2.4-2.7 4"/><circle cx="12" cy="17.6" r=".6" fill="currentColor"/></svg><span>How to play</span>';
  howBtn.dataset.testid = 'open-how-to';
  howBtn.onclick = () => openHowTo();
  const menuBtns = document.createElement('div');
  menuBtns.className = 'menu-btns';
  const replaysBtn = document.createElement('button');
  replaysBtn.className = 'btn menu-settings';
  replaysBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M10 9.5v5l4.5-2.5z" fill="currentColor"/></svg><span>Replays</span>';
  replaysBtn.dataset.testid = 'open-replays';
  replaysBtn.onclick = () => { menu.remove(); openReplays(); };
  menuBtns.append(howBtn, settingsButton(), replaysBtn);
  head.append(menuBtns);
  rememberDifficulty(play);
  // Practice range: offline sandbox (targets, dummies, free shop and building). Not a difficulty, so not in `play`.
  const practiceRow = document.createElement('div');
  practiceRow.className = 'practice-play';
  const practiceBtn = document.createElement('button');
  practiceBtn.className = 'btn';
  practiceBtn.textContent = 'Practice';
  practiceBtn.dataset.testid = 'play-practice-range';
  practiceBtn.onclick = () => {
    lockMenu(practiceBtn);
    say('Loading the practice range…', 'busy');
    playPractice(menu).catch((err) => {
      console.error('[main] failed to start practice', err);
      say(`Failed to start: ${err?.message ?? err}`, 'error');
      unlockMenu();
    });
  };
  const practiceNote = document.createElement('span');
  practiceNote.textContent = 'Targets, dummies, free shop & building';
  practiceRow.append(practiceBtn, practiceNote);
  // Watch bots: an all-bot match straight into the cinematic camera (no player of your own).
  const watchRow = document.createElement('div');
  watchRow.className = 'practice-play watch-play';
  const watchBtn = document.createElement('button');
  watchBtn.className = 'btn';
  watchBtn.textContent = 'Watch bots';
  watchBtn.dataset.testid = 'watch-bots';
  const watchCount = document.createElement('select');
  watchCount.className = 'text-in watch-sel';
  watchCount.dataset.testid = 'watch-count';
  watchCount.title = 'Bots in the match';
  watchCount.setAttribute('aria-label', 'Bots in the match');
  for (const n of [2, 3, 4, 5, 6, 7, 8, ...WATCH_BIG]) watchCount.append(new Option(`${n} bots`, String(n), n === WATCH_DEFAULT.count, n === WATCH_DEFAULT.count));
  const watchDiff = document.createElement('select');
  watchDiff.className = 'text-in watch-sel';
  watchDiff.dataset.testid = 'watch-difficulty';
  watchDiff.title = 'Bot difficulty';
  watchDiff.setAttribute('aria-label', 'Bot difficulty');
  for (const d of ['easy', 'medium', 'hard', 'pro'] as Difficulty[]) watchDiff.append(new Option(d === 'pro' ? 'PRO' : d[0].toUpperCase() + d.slice(1), d, d === WATCH_DEFAULT.difficulty, d === WATCH_DEFAULT.difficulty));
  watchBtn.onclick = () => {
    lockMenu(watchBtn);
    say('Loading a bot match…', 'busy');
    watchBots(watchDiff.value as Difficulty, Number(watchCount.value), mapSel.value as MapChoice, menu).catch((err) => {
      console.error('[main] failed to start watch bots', err);
      say(`Failed to start: ${err?.message ?? err}`, 'error');
      unlockMenu();
    });
  };
  watchRow.append(watchBtn, watchCount, watchDiff);

  // Layout: Solo (map, bots, difficulty tiles = start, game settings) | Online (name, host, join) over Modes (practice, watch).
  const solo = menuPanel('home-solo', 'Solo', 'Vs bots');
  const playHint = document.createElement('div');
  playHint.className = 'label play-label';
  playHint.textContent = 'Pick a difficulty to start';
  const soloMap = document.createElement('div');
  soloMap.className = 'home-map';
  soloMap.append(thumb, mapRow);
  const gsRow = document.createElement('div');
  gsRow.className = 'gs-row-menu';
  gsRow.append(settingsToggle, gsSummary);
  solo.append(soloMap, bots.root, playHint, play, gsRow, soloSettings.root);
  const friends = menuPanel('home-online', 'Online', 'Play with friends');
  friends.append(online);
  const modes = menuPanel('home-modes', 'Modes', 'More ways to play');
  modes.append(practiceRow, watchRow);
  const side = document.createElement('div');
  side.className = 'home-side';
  side.append(friends, modes);
  const body = document.createElement('div');
  body.className = 'home-body';
  body.append(solo, side);
  card.append(head, body, status);
  menu.append(card);
  app.append(menu);
  if (!currentIsChromium()) menu.append(chromeBanner());
  // ?join=CODE link / reconnect offer: fill the form (after it's in the page, so focus works).
  const rejoin = prepareJoin({ online, nameIn, codeIn, joinBtn, status });
  if (status.textContent) status.dataset.tone = 'busy';
}

/** First-ever launch: How to play opens by itself (once the loading screen is gone), then never again. */
function firstLaunchHowTo() {
  if (settings.get().onboarding.howToSeen) return;
  console.info('[menu] first launch: showing How to play');
  openHowTo(() => settings.update((d) => { d.onboarding.howToSeen = true; }));
}

/** Dismissible "Best in Google Chrome" note for non-Chromium browsers (never blocks them). */
function chromeBanner(): HTMLElement {
  const b = document.createElement('div');
  b.className = 'chrome-banner glass';
  b.dataset.testid = 'chrome-banner';
  const t = document.createElement('span');
  t.textContent = 'Best in Google Chrome';
  const x = document.createElement('button');
  x.className = 'chrome-banner-x';
  x.textContent = '✕';
  x.title = 'Dismiss';
  x.dataset.testid = 'chrome-banner-close';
  x.onclick = () => b.remove();
  b.append(t, x);
  return b;
}


function storedMapChoice(): MapChoice {
  const v = localStorage.getItem(MAP_KEY);
  return v === 'random' || (MAP_TEMPLATES as string[]).includes(v ?? '') ? (v as MapChoice) : 'harbor';
}

/** Full-screen "starting…" card shown while a rematch tears down the old game and builds the new one. */
function loadingScreen(text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'menu';
  el.dataset.testid = 'rematch-loading';
  const card = document.createElement('div');
  card.className = 'menu-card glass';
  card.textContent = text;
  el.append(card);
  app.append(el);
  return el;
}

/** Vs `bots` opponents (1-7) on the chosen map (Random: a different map than the last one played). Play again keeps difficulty, map choice and bot count. */
async function playSolo(d: Difficulty, choice: MapChoice, menu: HTMLElement, bots = 1, settings: GameSettings = loadPrefs().settings) {
  const map = resolveMapChoice(choice, lastBotMap);
  lastBotMap = map;
  const urlBots = DEBUG ? Number(new URLSearchParams(location.search).get('bots')) : 0;
  const backend = workerBackend(() => ({
    // ?debug=1&bots=N (1-7) overrides the menu's bot count (perf testing)
    // Teams mode plays the mode's full seat count (bots fill your team and the others), whatever the bot slider says.
    setup: { players: [{ name: 'You', isBot: false }, ...Array.from({ length: soloBotCount(bots, sanitizeSettings(settings).teamMode, urlBots) },
      (_, i) => ({ name: `Bot (${d})${i ? ` ${i + 1}` : ''}`, isBot: true, difficulty: d }))], map, settings: sanitizeSettings(settings) },
    humanId: 1,
  }), null);
  let game: Game | null = null;
  let handedOff = false;
  game = await startGame(backend, menu, undefined, {
    hostId: null,
    // Watch the bots play: your player becomes a medium bot for the rest of this match.
    spectate: () => {
      if (handedOff) return { text: 'You can rejoin as a player next match.', handoff: false };
      handedOff = true;
      backend.handOff();
      console.info('[main] vs bot: player handed to a bot; spectating');
      return { text: 'You are spectating. A bot plays for you this match.', handoff: true };
    },
    // Vs bot you are the host: the cash goes through the local worker (the authoritative sim).
    money: (amount) => {
      if (handedOff) return 'You are spectating: no player to give cash to';
      if (!backend.debug) throw new Error('/money: vs-bot backend has no worker debug channel');
      backend.debug.give({ cash: amount });
      console.info(`[main] vs bot: /money +$${amount}`);
      return moneyGiven(amount);
    },
    // /playas: take over the bot we're spectating (it may be our own old player); /spectate works again after.
    playAs: (id, name) => {
      backend.playAs(id);
      handedOff = false;
      console.info(`[main] vs bot: /playas ${id}`);
      return { text: playingAs(name), ok: true };
    },
    endgame: () => { backend.endgame(); console.info('[main] vs bot: /endgame'); return ENDGAME_STARTED; },
    role: {
      kind: 'solo',
      playAgain: () => {
        game?.destroy();
        playSolo(d, choice, loadingScreen('Starting a new match…'), bots, settings).catch((err) => {
          console.error('[main] play again failed', err);
          toast(`Could not restart: ${err?.message ?? err}`);
        });
      },
    },
  });
}

/** Watch bots: lobby size and difficulty defaults (menu selects; `?watch=1&bots=N&diff=pro` from a link). */
const WATCH_DEFAULT = { count: 8, difficulty: 'pro' as Difficulty };
const WATCH_MAX = 100;
/** Watch-bots counts past 8: the big ring maps. */
const WATCH_BIG = [16, 32, 64, 100];

/** An all-bot match with no player of our own (humanId 0), watched through the cinematic director. */
async function watchBots(d: Difficulty, count: number, choice: MapChoice, menu: HTMLElement) {
  const n = Math.max(2, Math.min(WATCH_MAX, Math.round(count) || WATCH_DEFAULT.count));
  const map = resolveMapChoice(choice, lastBotMap);
  lastBotMap = map;
  const settings = sanitizeSettings({ ...loadPrefs().settings, teamMode: 0 }); // free-for-all: teams would hand everyone a side to root for
  console.info(`[main] watch bots: ${n} ${d} bots on ${map}`);
  const backend = workerBackend(() => ({
    setup: { players: Array.from({ length: n }, (_, i) => ({ name: `${botName(i)} (${d})`, isBot: true, difficulty: d })), map, settings },
    humanId: 0,
  }), null);
  let game: Game | null = null;
  game = await startGame(backend, menu, undefined, {
    hostId: null,
    cinematic: true,
    endgame: () => { backend.endgame(); console.info('[main] watch bots: /endgame'); return ENDGAME_STARTED; },
    role: {
      kind: 'solo',
      playAgain: () => {
        game?.destroy();
        watchBots(d, n, choice, loadingScreen('Starting a new match…')).catch((err) => {
          console.error('[main] watch again failed', err);
          toast(`Could not restart: ${err?.message ?? err}`);
        });
      },
    },
  });
}
const BOT_NAMES = ['Ash', 'Briar', 'Cinder', 'Dusk', 'Ember', 'Fern', 'Gale', 'Hollow'];
/** Watch-mode names: the 8 above, then (big matches) a fixed pool of 100 more, then numbered. All unique. */
const MORE_BOT_NAMES = ('Alder Aspen Basil Birch Bramble Brook Cedar Clover Coral Cove Crag Cress Dale Dawn Delta Drift Elm Fable Fallow Finch '
  + 'Flint Frost Gorse Grove Hazel Heath Heron Holly Iris Ivy Juniper Kestrel Lark Laurel Linden Lotus Lynx Maple Marsh Meadow '
  + 'Mire Moss Moth Nettle Oak Onyx Orchid Otter Pebble Pine Plum Quill Rain Raven Reed Ridge Robin Rook Rowan Rush '
  + 'Sable Sage Sedge Shale Shore Sky Slate Sloe Sorrel Sparrow Spruce Stone Storm Swift Tansy Teal Thistle Thorn Tide Timber '
  + 'Vale Vetch Willow Wren Yarrow Yew Zephyr Acorn Bracken Canyon Dune Echo Glade Harbor Jasper Kelp Loch Mica Nimbus Pike').split(' ');
const botName = (i: number) => i < BOT_NAMES.length ? BOT_NAMES[i]
  : i - BOT_NAMES.length < MORE_BOT_NAMES.length ? MORE_BOT_NAMES[i - BOT_NAMES.length] : `Bot ${i + 1}`;

/** Practice range: you alone on the range layout (sim/practice.ts); no timer, no result, Esc → Quit to menu. */
async function playPractice(menu: HTMLElement) {
  const backend = workerBackend(() => ({ setup: { players: [{ name: 'You', isBot: false }], practice: true }, humanId: 1 }), null);
  await startGame(backend, menu, undefined, {
    hostId: null,
    practice: true,
    money: () => 'Practice: cash is already unlimited',
    role: { kind: 'solo', playAgain: () => location.reload() },
  });
}

function showJoinError(menu: HTMLElement, message: string) {
  menu.remove();
  const ui = new LobbyUi(app, '', null, () => location.reload());
  ui.error(message);
}

async function hostLobby(name: string, menu: HTMLElement) {
  let ui: LobbyUi | null = null;
  const session = await HostSession.create(pickTransport(location.search), name, {
    lobby: (slots, map, settings) => ui?.render(slots, 0, map, settings),
    chat: (from, text) => { chat?.add(from, text); ui?.addChat(from, text); },
    net: (rtt, host) => { netStatus.rtt = rtt; netStatus.host = host; },
  });
  // Last lobby's seat layout (bots + open seats), so a new session starts where the last one left off.
  for (const [i, seat] of (loadPrefs().seats ?? []).entries()) {
    if (i + 1 >= session.lobby.slots().length) session.addSeat();
    if (seat.kind === 'bot') session.setSeat(i + 1, { kind: 'bot', difficulty: seat.difficulty });
  }
  let chat: ChatUi | null = null;
  let game: Game | null = null;
  const launch = (setupFor: (w: Worker) => { setup: MatchSetup; humanId: number }, screen: HTMLElement) => {
    const backend = workerBackend(setupFor, session);
    startGame(backend, screen, (c) => (chat = c), {
      role, spectate: () => session.toggleSpectate(), money: (n) => session.giveMoney(n), get hostId() { return session.hostPlayer; },
      playAs: (id, name) => { const r = session.playAs(id, name); if (r.ok) backend.playAs(id); return r; },
      endgame: () => session.endgame(),
    }).then((g) => { game = g; }, (err) => {
      console.error('[host] failed to start', err);
      screen.remove();
      app.append(ui!.root);
      ui!.error(`Failed to start: ${err?.message ?? err}`, 'Match failed to start');
    });
  };
  const role: EndRole = {
    kind: 'host',
    rematch: () => {
      game?.destroy();
      game = null;
      chat = null;
      launch((w) => session.restart(w), loadingScreen('Starting rematch…'));
    },
    toLobby: () => {
      game?.destroy();
      game = null;
      chat = null;
      app.append(ui!.root);
      session.backToLobby(); // re-renders the lobby (ev.lobby)
    },
  };
  menu.remove();
  ui = new LobbyUi(app, session.code, {
    setSeat: (i, slot: Slot) => session.setSeat(i, slot),
    addSeat: () => session.addSeat(),
    removeSeat: (i) => session.removeSeat(i),
    kick: (i) => session.kick(i),
    setMap: (c) => { session.setMap(c); localStorage.setItem(MAP_KEY, c); },
    setColor: (c) => { session.setColor(0, c); savePrefs({ color: c }); },
    setTeam: (t) => session.setTeam(0, t),
    setSettings: (st) => { session.setSettings(st); savePrefs({ settings: session.settings }); },
    start: () => { savePrefs({ seats: seatPrefsOf(session.lobby.slots()) }); launch((w) => session.start(w), ui!.root); },
    back: () => location.reload(),
  }, () => location.reload(), (text) => {
    const c = parseCommand(text);
    if (!c) session.localChat(text);
    else if (c.kind === 'spectate') ui!.addChat('', session.toggleSpectate().text);
    else if (c.kind === 'money') ui!.addChat('', c.amount === null ? MONEY_USAGE : MONEY_NOT_IN_MATCH);
    else if (c.kind === 'playas') ui!.addChat('', PLAYAS_NOT_IN_MATCH);
    else if (c.kind === 'endgame') ui!.addChat('', ENDGAME_NOT_IN_MATCH);
    else if (c.kind === 'flyspeed') ui!.addChat('', flySpeedCommand(c.speed));
    else ui!.addChat('', c.kind === 'help' ? HELP_TEXT : unknownCommand(c.name));
  });
  session.setMap(storedMapChoice());
  // The host's last game settings and colour.
  { const p = loadPrefs(); session.setSettings(p.settings); if (p.color !== null) session.setColor(0, p.color); }
  addInviteButton(ui.root, session.code);
  console.info(`[host] room ${session.code} open`);
}

async function joinLobby(firstCode: string, name: string, menu: HTMLElement, rejoin?: string) {
  let code = firstCode;
  const joined = await joinRoom(pickTransport(location.search), code, name, rejoin).catch((err) => {
    clearRejoin(); // the seat is gone (grace over / match ended / host left): no more offers
    throw err;
  });
  let link: Link = joined.link;
  const lobby = joined.lobby;
  menu.remove();
  const ui = new LobbyUi(app, code, null, () => { clearRejoin(); link.close(); location.reload(); }, (text) => {
    const c = parseCommand(text);
    if (!c) link.send({ t: 'chat', text });
    else ui.addChat('', guestCommandReply(c));
  }, {
    setReady: (ready) => link.send({ t: 'ready', ready }),
    setColor: (color) => { link.send({ t: 'color', color }); savePrefs({ color }); },
    setTeam: (team) => link.send({ t: 'team', team }),
  });
  ui.render(lobby.slots, lobby.you, lobby.map, sanitizeSettings(lobby.settings));
  // Ask for the colour this player picked last time (the host refuses it if someone else has it).
  { const c = loadPrefs().color; if (c !== null) link.send({ t: 'color', color: c }); }
  addInviteButton(ui.root, code);
  let slots = lobby.slots;
  /** Our seat (host migration: the plan names the backup by seat). */
  let you = lobby.you;
  let phase: 'lobby' | 'starting' | 'game' | 'over' = 'lobby';
  let early: HostMsg[] = [];
  let game: Game | null = null;
  const launch = (m: Extract<HostMsg, { t: 'start' }>, screen: HTMLElement) => {
    phase = 'starting';
    early = [];
    const backend = remoteBackend(link, m, early, {
      gm: new GuestMigration(you),
      name,
      code: () => code,
      relink: (l, c) => { link = l; code = c; l.onMessage(onHostMsg); },
      promoted: () => { phase = 'over'; clearRejoin(); link.close(); },
    });
    // A spectating host has no player for the scoreboard to mark.
    startGame(backend, screen, undefined, { hostId: slots[0]?.kind === 'human' && slots[0].spectator ? null : 1, role: { kind: 'client' } }).then((g) => { game = g; phase = 'game'; }, (err) => {
      console.error('[join] failed to start', err);
      phase = 'over';
      screen.remove();
      app.append(ui.root);
      ui.error(`Failed to start: ${err?.message ?? err}`, 'Match failed to start');
    });
  };
  link.onClose(() => { if (phase === 'lobby') ui.error('The host closed the lobby.', 'Lobby closed'); });
  const onHostMsg = (raw: unknown) => {
    const m = raw as HostMsg;
    // Connection quality + reconnect bookkeeping, in any phase.
    if (m.t === 'ping') { link.send({ t: 'pong', n: m.n }); return; }
    if (m.t === 'net') { netStatus.rtt = m.rtt; netStatus.host = m.host; return; }
    if (m.t === 'rejoin') { saveRejoin({ code, token: m.token, name }); return; }
    if (phase === 'over') return;
    if (phase === 'starting') { early.push(m); return; }
    if (phase === 'game') {
      // The game's backend handles everything else; the host restarting or returning to the lobby is ours.
      if (m.t === 'start') { game?.destroy(); game = null; launch(m, loadingScreen('Host started a rematch…')); }
      else if (m.t === 'lobby') { game?.destroy(); game = null; phase = 'lobby'; slots = m.slots; you = m.you; app.append(ui.root); ui.render(m.slots, m.you, m.map, sanitizeSettings(m.settings)); }
      return;
    }
    if (m.t === 'lobby') { slots = m.slots; you = m.you; ui.render(m.slots, m.you, m.map, sanitizeSettings(m.settings)); }
    else if (m.t === 'chat') ui.addChat(m.from, m.text);
    else if (m.t === 'ended') { phase = 'over'; ui.error(m.reason === 'host-left' ? 'The host closed the lobby.' : `Removed from lobby (${m.reason}).`, m.reason === 'host-left' ? 'Lobby closed' : 'Removed from lobby'); }
    else if (m.t === 'start') { ui.loading(m.map.name); launch(m, ui.root); }
  };
  link.onMessage(onHostMsg);
}

// ---------------------------------------------------------------------------------------------
// Game
// ---------------------------------------------------------------------------------------------

/** A running game; destroy() removes every trace of it (rematch / back to lobby). */
type Game = { destroy(): void };
/** spectate / money: what /spectate and /money do here (host / vs bot); absent for a joined friend. */
type EndCtx = {
  role: EndRole; hostId: number | null; spectate?: () => SpectateResult; money?: (amount: number) => string;
  /** /playas (host / vs bot): take over living bot `id` (already checked against the newest snapshot). */
  playAs?: (id: number, name: string) => { text: string; ok: boolean };
  /** /endgame (host / vs bot): sudden death now (already checked: not begun, no result). */
  endgame?: () => string;
  exitReplay?: () => void; practice?: boolean; cinematic?: boolean;
};

/** /flyspeed outside a match's spectator camera too: show or save the free-fly speed (prefs; used by the next Spectator). */
function flySpeedCommand(speed: number | null | undefined, apply?: (v: number) => void): string {
  if (speed === null) return FLY_USAGE;
  if (speed === undefined) return flySpeedIs(loadPrefs().flySpeed);
  savePrefs({ flySpeed: speed });
  apply?.(speed);
  console.info(`[commands] fly speed ${speed} m/s`);
  return flySpeedSet(speed);
}

/** A joined friend's command in the lobby (host-only ones are refused before anything is sent). */
function guestCommandReply(c: Command): string {
  switch (c.kind) {
    case 'help': return HELP_TEXT;
    case 'spectate': return HOST_ONLY;
    case 'money': return MONEY_HOST_ONLY;
    case 'playas': return PLAYAS_HOST_ONLY;
    case 'endgame': return ENDGAME_HOST_ONLY;
    case 'flyspeed': return flySpeedCommand(c.speed);
    case 'unknown': return unknownCommand(c.name);
  }
}

/** Loading-screen phases for a match and their share of the bar (real progress, see loading.ts). */
const MATCH_PHASES = { code: 15, gpu: 10, characters: 25, map: 15, shaders: 30, frames: 5 };
/** Hidden frames rendered after the warm-up before the loading screen fades. */
const WARM_FRAMES = 3;
/** Never leave the player staring at the loading screen if a step hangs. */
const REVEAL_TIMEOUT_MS = 25_000;

async function startGame(backend: Backend, menu: HTMLElement, onChat?: (c: ChatUi) => void,
  end: EndCtx = { role: { kind: 'client' }, hostId: null }): Promise<Game> {
  releaseTitle(); // the title backdrop's GPU work and memory never overlap a match
  const loading = loadingOverlay();
  loading.show('match', MATCH_PHASES);
  try {
    return await runGame(backend, menu, onChat, end);
  } catch (err) {
    void loading.hide();
    throw err;
  }
}

async function runGame(backend: Backend, menu: HTMLElement, onChat: ((c: ChatUi) => void) | undefined, end: EndCtx): Promise<Game> {
  const loading = loadingOverlay();
  const loadStart = performance.now();
  const mods = await loadGameModules((done, total) => loading.progress('code', done / total, 'Loading game code'));
  const THREE = mods.three;
  // lods/pbrStats come through the lazy render module: a static import would pull three.js onto the phone card.
  const { Renderer, lods, pbrStats, blurInfo } = mods.render, { ThirdPersonCamera } = mods.camera, { FirstPersonView } = mods.viewmodel;
  const { DamageFx } = mods.damageFx, { Hud } = mods.hud, { Spectator } = mods.spectator;
  // the minimap bake uses three.js too: lazy, like render (a static import would pull three.js onto the phone card)
  const { bakeTopDown, softwareRenderer } = mods.minimapBake;
  const offCharProgress = mods.characters.onCharacterProgress((f) => loading.progress('characters', f, 'Downloading characters'));

  const scope = new GameScope([app, document.body]);
  const canvas = document.createElement('canvas');
  canvas.className = 'game';
  canvas.tabIndex = 0;
  app.prepend(canvas);
  loading.progress('gpu', 0, 'Starting WebGPU');
  const renderer = await Renderer.create(canvas);
  const prevLost = renderer.gpu.onDeviceLost.bind(renderer.gpu);
  renderer.gpu.onDeviceLost = (info) => { errors?.report('gpu', `device lost: ${info.message} (${info.reason ?? 'unknown'})`); prevLost(info); };
  renderer.world.onCritterSound = (s) => audio.critter(s);
  renderer.gunFx.casings.onClink = (x, y, z, speed, hull) => audio.casing(x, y, z, speed, hull);
  loading.progress('gpu', 1, 'Starting the simulation');
  loading.progress('map', 0); // running until the map arrives (the bar creeps meanwhile)
  loading.progress('map', 0); // running until the map arrives (the bar creeps meanwhile)
  console.info(`[render] backend: ${renderer.backend}`);
  scope.begin(); // window/document listeners from here on are removed by destroy()
  let running = true;
  /** Free-fly chosen from the end screen (otherwise spectating = being dead). */
  let spectateChosen = false;
  /**
   * Frame-time governor (Settings → Video "dynamic resolution"): over budget it drops GTAO, shadow resolution,
   * grass density and LOD distance first, render resolution last; restores them with headroom.
   */
  const governor = new FrameGovernor();
  const sky = renderer.world.sky;
  const govSkip = () => governor.setSkip((s) => s === 'ao' && !sky.presetHasAo);
  govSkip();
  /** Power mode (power.ts): on battery / sustained slow frames → stable 60 cap, dynamic resolution, trimmed effects. */
  const power = new PowerState();
  power.mode = settings.get().video.power;
  governor.enabled = settings.get().video.dynamicResolution || power.saver;
  const applyGovernor = () => {
    const k = power.trim(governor.knobs);
    sky.setGovernor(k);
    renderer.world.grass.densityScale = k.grass;
    lods.bias = k.lodBias;
    sky.setDynamicScale(k.res);
  };
  let govQuality = sky.quality;
  /** Mid-match preset / competitive change: recompile time-sliced while drawing is held (warmup.recompileScene). */
  let recompiling = false, recompileAgain = false, chainKey = `${sky.quality}/${sky.isCompetitive}`;
  const recompileAfterChange = () => {
    recompiling = true;
    sky.busy = true;
    warmLoop.paused = true; // before the next frame: drawn now, it would build every invalidated material at once
    // a microtask later: the quality key saves the preset (this callback) before the sky rebuilds its chain
    void Promise.resolve().then(() => mods.warmup.recompileScene(renderer, { setPaused: (on) => { warmLoop.compiling = on; } }))
      .catch((err) => console.warn('[render] graphics-change recompile failed; frames will build shaders as drawn', err))
      .finally(() => {
        warmLoop.paused = false;
        recompiling = false;
        sky.busy = false;
        // a settings change that arrived meanwhile was held back (a rebuild mid-compile leaves the compile's
        // pipelines for a chain that no longer exists): apply it now
        if (recompileAgain) { recompileAgain = false; applySettings(settings.get()); }
      });
  };
  /** Motion blur levels: uniforms only (the pass is compiled with the preset), so toggling mid-match never hitches. */
  const applyBlur = (st: ReturnType<typeof settings.get>) => {
    renderer.blur.play = st.video.motionBlur;
    renderer.blur.spectate = st.video.motionBlurSpectate;
    renderer.blur.saver = power.saver; // the power saver forces motion blur off
    renderer.world.powerSaver = power.saver;
    audio.powerSaver = power.saver;
  };
  applyBlur(settings.get());
  const applySettings = (st: ReturnType<typeof settings.get>) => {
    applyBlur(st);
    if (recompiling) { recompileAgain = true; return; }
    sky.setQuality(st.video.quality);
    sky.setResolutionScale(st.video.resolutionScale);
    sky.setCompetitive(st.video.competitive);
    // the quality key sets the sky's preset before saving it, so compare with what was last compiled, not the sky
    const key = `${st.video.quality}/${st.video.competitive}`;
    if (key !== chainKey) { chainKey = key; if (revealed) recompileAfterChange(); }
    power.mode = st.video.power;
    governor.enabled = st.video.dynamicResolution || power.saver;
    perfDetail = st.video.perfDetail || DEBUG;
    if (sky.quality !== govQuality) { govQuality = sky.quality; governor.reset(); govSkip(); }
    applyGovernor();
  };
  const offSettings = settings.subscribe(applySettings);
  /** saver on/off: live knobs only (no recompile), so it may switch mid-match */
  const applyPower = () => {
    renderer.blur.saver = power.saver;
    renderer.world.powerSaver = power.saver; // static render bundle on every preset while saving (world/index.ts)
    audio.powerSaver = power.saver;
    governor.enabled = settings.get().video.dynamicResolution || power.saver;
    applyGovernor();
    console.info(`[power] ${power.saver ? 'saver' : 'full'} (${power.reason})`);
  };
  const offBattery = watchBattery((discharging) => { const was = power.saver; power.onBattery = discharging; if (power.saver !== was) applyPower(); });
  // menus / unfocused window: a low frame cap (hidden tabs get no rAF at all)
  // (power.ts WindowFocus: input or pointer lock undo a blur whose focus event never came)
  const winFocus = new WindowFocus();
  const onBlur = () => winFocus.blur(), onFocus = () => winFocus.focus(), onInput = () => winFocus.input();
  const onLock = () => { if (document.pointerLockElement) winFocus.input(); };
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  window.addEventListener('keydown', onInput, true);
  window.addEventListener('pointerdown', onInput, true);
  document.addEventListener('pointerlockchange', onLock);
  /** Shift + the FPS key (F3 / `): perf detail under the FPS counter (Settings → Video → Performance stats). */
  let perfDetail = settings.get().video.perfDetail || DEBUG, detailShown = false;

  // ---- reveal: map + avatars + first snapshot → shader warm-up → a few hidden frames → fade in ----
  let charsReady = false, warmStarted = false, warmed = false, revealed = false, framesAfterWarm = 0;
  renderer.characters.ready.then(() => {
    charsReady = true;
    offCharProgress();
    loading.progress('characters', 1);
    maybeWarm();
  });
  const revealTimedOut = () => { console.warn('[loading] warm-up took too long; showing the game anyway'); reveal(); };
  const revealTimer = setTimeout(revealTimedOut, REVEAL_TIMEOUT_MS);
  /** Frame-loop hooks for the warm-up (warmup.ts): pause drawing, count drawn frames, run a hook before each. */
  // Paused from the start: a frame drawn before the warm-up (the loading screen covers the canvas anyway) built every
  // visible material synchronously in one frame (~1.3 s main-thread stall at 2× DPR, the browser froze). The warm-up
  // compiles them time-sliced instead and unpauses; reveal() unpauses too, in case the warm-up never ran.
  // `compiling`: a scene-pass compile (warmup.compileScenePass) has the renderer's target/MRT/context borrowed. Only the
  // compile itself clears it: reveal() (the timeout) clearing a shared pause flag mid-compile drew real frames with the
  // borrowed state, building the post chain's pipelines for the MRT scene target (WebGPU "Color target has no
  // corresponding fragment stage output"), and every command buffer after that was invalid: a frozen black screen.
  const warmLoop = { paused: true, compiling: false, left: 0, before: null as (() => void) | null, done: null as (() => void) | null };
  function maybeWarm() {
    if (warmStarted || !snap || !map.length || !charsReady) return;
    warmStarted = true;
    // One normal frame first so the camera already sits behind the player.
    requestAnimationFrame(() => {
      const loop = {
        // the compile's end also lifts the loading-screen pause: the warm frames below draw
        setPaused: (on: boolean) => { warmLoop.compiling = on; if (!on) warmLoop.paused = false; },
        frames: (n: number, before?: () => void) => new Promise<void>((done) => {
          warmLoop.before = before ?? null; warmLoop.left = n; warmLoop.done = done;
        }),
      };
      mods.warmup.warmUp(renderer, loop, fpv, (f, label) => loading.progress('shaders', f, label))
        .catch((err) => console.warn('[loading] shader warm-up failed; continuing', err))
        .finally(() => { warmed = true; warmLoop.paused = false; bakeMinimap(); });
    });
  }
  function reveal() {
    if (revealed) return;
    revealed = true;
    warmLoop.paused = false;
    clearTimeout(revealTimer);
    console.info(`[loading] match ready in ${Math.round(performance.now() - loadStart)} ms`);
    loading.progress('frames', 1, 'Ready');
    void loading.hide();
    canvas.focus();
  }
  const camera = new ThirdPersonCamera(renderer.camera, () => renderer.collidables);
  const fpv = new FirstPersonView(renderer, () => input.enabled);
/** Landing dip + directional hit flinch on the view camera (camFeel.ts). */
const camFeel = new CamFeel();
  renderer.localGunPoint = (which, out) => fpv.gunPoint(which, out);
  // Sim clock as of now: the latest snapshot's time plus how long ago it arrived (reload animation/beats).
  let snapTime = 0, snapAt = performance.now();
  const simNow = () => snapTime + Math.min(0.1, (performance.now() - snapAt) / 1000);
  let adsWas = false;

  let map: IslandLayout[] = [];
  /** This map's hook reach (grappleRange), for the grapple aim marker. */
  let hookRange = 0;
  const grappleMarker = new GrappleMarker(new THREE.Vector3());
  const seenTmp = new THREE.Vector3();
  const seenAt = (q: PlayerState) => (renderer.playerPos(q.id, seenTmp) ? seenTmp : q.pos);
  let mapDef: MapDef | null = null;
  let humanId = 0;
  /** No player of our own this match (spectating host, or handed to a bot via /spectate). */
  let watching = false;
  let snap: Snapshot | null = null;
  // Build aiming runs locally every frame against the predictor's collision world (no server round
  // trip): the ghost colour is always current and a click sends exactly the spot the ghost shows.
  const buildAim = new BuildAim();
  let aim: AimOutcome | null = null;
  /** Holding a spike trap: the spot under the crosshair and whether it can go there (with why not). */
  let trapAimOk: { ok: boolean; reason: string | null } | null = null;
  /** Last trap click (ms): the host's count lags a moment, so the ghost holds off briefly after placing. */
  let trapSentAt = -Infinity;
  /** Holding a sentry turret: the same, for the turret ghost and its range ring. */
  let turretAimOk: { ok: boolean; reason: string | null } | null = null;
  let turretSentAt = -Infinity;
  /** Newest snapshot as received (not delayed by the interpolation buffer): busy state, pieces. */
  let latest: Snapshot | null = null;
  /** Own placements shown at once and reconciled with the host's pieces (buildPredict.ts); also paces placing. */
  const builds = new BuildPredictor();
  /** A click that couldn't place yet (busy placing the last piece) still counts for a moment. */
  let placeWantedAt = -Infinity;
  let lastSnapKey = '';
  const debugPreviews = new Map<number, (r: Placement) => void>();
  let debugPreviewSeq = 0;
  let wasLocked = false;
  let paused: HTMLElement | null = null;
  let dead: HTMLElement | null = null;
  let predictor: Predictor | null = null;
  const buffer = backend.buffered ? new SnapshotBuffer<Snapshot>(0.1) : null;

  const openPanel = (kind: 'shop' | 'potions' | 'vault') => {
    if (kind === 'shop' || kind === 'potions') hud.openShop(kind); else { hud.openVault(); audio.ui('vault'); }
    input.enabled = false;
    chat.enabled = false; // Enter on a focused shop card buys; it must not open chat
    if (document.pointerLockElement) document.exitPointerLock();
  };
  const closePanel = () => {
    if (!hud.panelOpen) return;
    hud.closePanel();
    input.enabled = !hud.ended && !dead;
    chat.enabled = !hud.ended && !dead;
    canvas.focus();
    // Same click / key press that closed the panel re-captures the mouse: no extra click needed.
    if (input.enabled) input.requestLock();
  };

  /** Back to the menu (a page reload) once this match's recording is stored and uploaded (bounded: see both). */
  function leaveToMenu() {
    setLeaveGuard(null);
    backend.close();
    void savesSettled().then(() => replayUploader?.settled()).then(() => location.reload());
  }

  const fxPos = new THREE.Vector3();
  const damageFx = new DamageFx(app);
  const screenFx = new ScreenFx(app, canvas);
  const sealAnnouncer = new SealAnnouncer(app, (k) => {
    const intensity = settings.get().gameplay.screenShake; // Settings → Screen shake (0 = off)
    if (intensity <= 0) return;
    canvas.style.setProperty('--shake', `${Math.round((6 + 10 * k) * intensity)}px`);
    canvas.classList.remove('shake');
    void canvas.offsetWidth;
    canvas.classList.add('shake');
  });
  /** Leaving on purpose: no reconnect offer afterwards. */
  const leave = () => { clearRejoin(); leaveToMenu(); };
  // Shop buys go through a paced queue: Shift+click buys several pieces, one per sim tick.
  const buys = new BuyQueue();
  // Vault panel moves (drags, splits, cash) go out one per tick, in order.
  const vaultMoves = new VaultQueue();
  // E at your vault: tap opens the panel, hold quick-banks everything above the restock loadout.
  const vaultHold = new HoldTap();
  window.addEventListener('keyup', (e) => {
    if (!isAction('interact', e.code) || !vaultHold.pending) return;
    vaultHold.release(() => openPanel('vault'));
  });
  /** `bulk`: Shift+click (BULK_PIECES of a building piece); a number: buy exactly that many (shop BUY ×N, R re-buy). */
  const buyItem = (item: ShopItem, bulk: boolean | number = false) => {
    buys.add(item, typeof bulk === 'number' ? Math.max(1, Math.floor(bulk)) : bulk && isPieceItem(item) ? BULK_PIECES : 1);
    if (qol.lastBuy !== item) { qol.lastBuy = item; savePrefs({ lastBuy: item }); }
  };
  const hud = new Hud(app, {
    buy: (item, bulk) => buyItem(item, bulk),
    vault: (a) => vaultMoves.add(a),
    closePanel,
    backToMenu: leave,
    endButtons: (over) => endButtons(end.role, over, {
      spectate: () => { spectateChosen = true; hud.setEndVisible(false); input.enabled = !dead; canvas.focus(); input.requestLock(); },
      backToMenu: leave,
    }),
    select: (i) => input.select(i),
    moveSlot: (from, to) => input.queue({ moveSlot: { from, to } }),
    // Same as the drop key: select that slot and drop from it in the same input (the sim selects first).
    dropSlot: (slot, amount) => { input.select(slot); input.queue({ drop: amount }); },
  });
  if (end.practice) hud.setPractice();
  const online = backend.buffered || !!onChat;
  const qol = new QolHud(hud.root, { quickBuy: (item) => buyItem(item), play: (cue) => audio.alert(cue) }, { online, isHost: !!onChat });
  qol.lastBuy = loadPrefs().lastBuy;
  let rejoinTouchedAt = 0;
  // Killcam: replays your death as a short cinematic during the respawn wait (any key / click skips).
  const killcam = new Killcam(hud.root);
  let killcamWas = false;
  /** The camera's FOV before the killcam's push-in (restored when it ends). */
  let killcamFov = 0;
  /** Whose death the killcam is showing (you, or the player you follow). */
  let killcamFor: number | null = null;
  const MODIFIER_KEYS = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);
  // The killcam camera's view of the scene (camPath.Raycast): no allocations per ray.
  const kcRay = new THREE.Raycaster(), kcO = new THREE.Vector3(), kcD = new THREE.Vector3();
  const kcHits: Intersection[] = [];
  const killcamRay = (o: { x: number; y: number; z: number }, d: { x: number; y: number; z: number }, far: number): number | null => {
    kcRay.set(kcO.set(o.x, o.y, o.z), kcD.set(d.x, d.y, d.z));
    kcRay.far = far;
    kcHits.length = 0;
    kcRay.intersectObjects(renderer.collidables, false, kcHits);
    return kcHits.length ? kcHits[0].distance : null;
  };
  const skipKillcam = (e: Event) => {
    if (!killcam.active || !killcam.trySkip()) return;
    e.preventDefault();
    e.stopImmediatePropagation(); // the skipping key / click does nothing else (no spectator "fly up")
  };
  window.addEventListener('keydown', (e) => {
    if (!killcam.active || e.repeat || MODIFIER_KEYS.has(e.code) || e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    skipKillcam(e);
  }, { capture: true });
  window.addEventListener('pointerdown', (e) => { if (killcam.active && !(e.target instanceof Element && e.target.closest('button, input'))) skipKillcam(e); }, { capture: true });

  const input = new InputController(canvas, {
    interact: () => {
      const station = hud.nearStation();
      if (station === 'vault') vaultHold.start(() => { if (hud.quickBank()) audio.ui('vault'); });
      else if (station === 'shop' || station === 'potions') openPanel(station);
      else input.queue({ interact: true });
    },
    bank: () => { if (hud.canBankHere() && hud.quickBank()) audio.ui('vault'); },
    place: () => { placeWantedAt = performance.now(); tryPlace(); },
    lockChange: (locked) => {
      if (!locked) closeWheel(); // Esc while the wheel is open lands here (the browser takes Esc first)
      if (locked) {
        wasLocked = true; hidePause(); hint.style.display = 'none';
        if (input.inventory) input.setInventory(false);
        return;
      }
      if (replay) return; // Esc just frees the mouse for the playback bar
      if (spectateChosen && !chat.open && !dead) {
        // Esc while spectating from the end screen: back to it (it's the pause menu here).
        spectateChosen = false;
        input.enabled = false;
        hud.setEndVisible(true);
        return;
      }
      if (wasLocked && !input.inventory && !hud.panelOpen && !hud.ended && !paused && !chat.open && !dead && !practice?.open) showPause();
    },
    inventoryChange: (open) => {
      hint.textContent = open ? `Drag hotbar items to reorder · ${bindingLabel(activeKeymap(), 'inventory')} to resume` : 'Click to resume';
      hint.classList.toggle('inventory', open);
    },
  });
  input.onTrapPlaced = () => { trapSentAt = performance.now(); renderer.traps.setGhost(null); };
  input.onTurretPlaced = () => { turretSentAt = performance.now(); renderer.turrets.setGhost(null); };

  const chat = new ChatUi(app, {
    send: (text) => {
      const c = parseCommand(text);
      if (c) { runCommand(c); return; } // commands are never sent as chat
      if (backend.buffered || onChat) backend.chat(text); // online: the host relays (and echoes) it
      else chat.add('You', text); // vs bot: local echo only
    },
    typing: (open) => {
      input.enabled = !open && !hud.panelOpen && !hud.ended && !dead;
      if (!open) { canvas.focus(); input.requestLock(); }
    },
  });
  onChat?.(chat);

  // ---- emote & quick-chat wheel: hold the key, point, release to send (Esc / losing the mouse cancels) ----
  const wheel = new EmoteWheel(app);
  const closeWheel = () => { wheel.cancel(); input.lookLocked = false; };
  const sendWheel = (id: WheelId) => {
    if (!isWheelId(id)) throw new Error(`[wheel] unknown id ${String(id)}`);
    console.info(`[wheel] ${id}`);
    if (!backend.wheel) { console.info('[wheel] not available here (replay)'); return; }
    backend.wheel(id);
  };
  window.addEventListener('keydown', (e) => {
    if (wheel.open && e.code === 'Escape') { e.preventDefault(); closeWheel(); return; }
    if (e.repeat || !isAction('emote', e.code) || e.target instanceof HTMLInputElement) return;
    if (!input.enabled || chat.open || hud.panelOpen || watching || !humanId) return;
    e.preventDefault();
    wheel.show();
    input.lookLocked = true;
  });
  window.addEventListener('keyup', (e) => {
    if (!wheel.open || !isAction('emote', e.code)) return;
    input.lookLocked = false;
    const id = wheel.release();
    if (id) sendWheel(id);
  });
  window.addEventListener('mousemove', (e) => {
    if (!wheel.open) return;
    if (input.locked) wheel.move(e.movementX, e.movementY); else wheel.pointAt(e.clientX, e.clientY);
  });
  window.addEventListener('blur', closeWheel);

  function runCommand(c: Command) {
    if (c.kind === 'help') { chat.add('', HELP_TEXT); return; }
    if (c.kind === 'unknown') { chat.add('', unknownCommand(c.name)); return; }
    if (c.kind === 'flyspeed') { chat.add('', flySpeedCommand(c.speed, (v) => { spectator.speed = v; })); return; }
    if (c.kind === 'endgame') {
      if (!end.endgame) chat.add('', replay ? NOT_IN_REPLAY : practice ? NOT_IN_PRACTICE : ENDGAME_HOST_ONLY);
      else if (!snap) chat.add('', ENDGAME_NOT_IN_MATCH);
      else if (snap.winner !== null) chat.add('', ENDGAME_OVER);
      else if (snap.suddenDeath) chat.add('', ENDGAME_ALREADY);
      else chat.add('', end.endgame());
      return;
    }
    if (c.kind === 'playas') {
      if (!end.playAs) { chat.add('', replay ? NOT_IN_REPLAY : practice ? NOT_IN_PRACTICE : PLAYAS_HOST_ONLY); return; }
      if (!snap) { chat.add('', PLAYAS_NOT_IN_MATCH); return; }
      if (snap.winner !== null) { chat.add('', ENDGAME_OVER); return; }
      const t = playAsTarget(humanId, spectator.active ? spectator.following : null, snap.players);
      if (!t.ok) { chat.add('', t.text); return; }
      const r = end.playAs(t.id, t.name);
      chat.add('', r.text);
      if (r.ok) takePlayer(t.id);
      return;
    }
    if (c.kind === 'money') {
      // Guests never send it anywhere: the host check happens before validation feedback.
      if (!end.money) chat.add('', MONEY_HOST_ONLY);
      else chat.add('', c.amount === null ? MONEY_USAGE : end.money(c.amount));
      return;
    }
    if (!end.spectate) { chat.add('', HOST_ONLY); return; }
    const r = end.spectate();
    chat.add('', r.text);
    if (r.handoff) leavePlayer();
  }

  /**
   * /playas: we now drive player `id` (a bot until now; the worker has its 'playAs'). The reverse of leavePlayer: tie
   * everything back to it, numbering our movement commands from 1 again (Match.setHuman reset its ack), and look
   * where it looks.
   */
  function takePlayer(id: number) {
    const p = snap?.players.find((x) => x.id === id);
    if (!p || !mapDef) throw new Error(`takePlayer: player ${id} not in the snapshot (or no map yet)`);
    console.info(`[game] now playing as player ${id} (/playas)`);
    humanId = id;
    selfId = id;
    watching = false;
    spectateChosen = false;
    moveSeq = 0; moveAcc = 0; unsent = []; sentTail = []; jumpLatch = false;
    input.yaw = p.yaw; input.pitch = p.pitch;
    spectator.mode = 'free';
    spectator.followId = null;
    renderer.setLocalPlayer(id);
    hud.setMap(map, id, p.island, mapDef.center);
    qol.setMap(map, id, p.island);
    audio.setMap(map, id, mapDef.docks ?? [], mapDef.statics, mapDef.center);
    const def = mapDef;
    import('./predict').then(({ Predictor: P }) => P.create(def, id)).then((pr) => { if (humanId === id) predictor = pr; },
      (err) => console.error('[predict] could not start after /playas; falling back to server positions', err));
    canvas.focus();
    input.requestLock();
  }

  /** Our player now belongs to a bot: drop every tie to it and watch through the free-fly camera. */
  function leavePlayer() {
    console.info(`[game] player ${humanId} handed to a bot; spectating`);
    humanId = 0;
    watching = true;
    predictor = null;
    renderer.setLocalPlayer(0);
    renderer.setLocal(null);
    hud.setMap(map, 0, -1);
    audio.setMap(map, 0);
  }

  // FPS counter hotkey (rebindable; Settings → Video has the same toggle).
  window.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (e.repeat || !isAction('fps', e.code) || (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable))) return;
    e.preventDefault();
    if (e.shiftKey) settings.update((d) => { d.video.perfDetail = !d.video.perfDetail; if (d.video.perfDetail) d.video.showFps = true; });
    else settings.update((d) => { d.video.showFps = !d.video.showFps; });
  });

  const spectator = new Spectator(hud.topStack, renderer.camera, () => renderer.collidables, canvas, () => input.enabled);
  spectator.speed = loadPrefs().flySpeed;
  const bodyCam = new BodyCam();
  // The followed player was killed: once their killcam has played, follow whoever killed them (viewed.ts).
  const killerLock = new KillerLock();
  /** A dead followed player the camera stays on (killcam pending, or respawning with no killer to follow). */
  let holdId: number | null = null;
  /** Our own seat, kept after /spectate hands it to a bot (humanId → 0): "you" in bot-brain text. */
  let selfId = 0;
  // Spectating a bot: B opens its brain inspector, Shift+B its in-world overlay (route, aim, target, ghosts, build).
  const brainX = new mods.hud.BrainInspector(app);
  const brainFx = new mods.render.BrainOverlay(renderer.scene);
  const brainTmp = new THREE.Vector3(), brainFeet = new THREE.Vector3();
  window.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (e.repeat || !isAction('brain', e.code) || hud.panelOpen || spectator.following === null ||
      (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable))) return;
    e.preventDefault();
    if (e.shiftKey) brainX.toggleOverlay(); else brainX.toggle();
  });
  // Cinematic mode: the broadcast director picks the action and frames it (cinematic/*.ts). Watch bots starts
  // in it; while spectating in any match N toggles it; Esc leaves it.
  const cineCam = new mods.cinematic.CinematicCamera(renderer.camera, () => renderer.collidables);
  const cineOverlay = new CinematicOverlay(app, hud.tr);
  // Minimap (top-right column) + big map (G). Host / solo: its fog uses the same line-of-sight test the host's
  // anti-ESP filter applies to remote players; a remote client trusts the host's `hidden` list instead.
  const minimap = new Minimap(hud.tr, hud.root);
  let minimapLos: InterestManager | null = null;
  let minimapHome: number | null | undefined;
  let minimapPiecesAt = -1;
  const minimapFwd = new THREE.Vector3(), minimapAt = new THREE.Vector3();
  // The ground under the minimap: a top-down bake of the real world, once per map, right after the shader warm-up (its
  // pipelines are the scene pass's own, so this costs tens of ms, in small tasks). The schematic shows until it lands.
  let minimapBakedFor: MapDef | null = null;
  const bakeMinimap = () => {
    const def = mapDef;
    if (!def || minimapBakedFor === def || perfOff('nominibake')) return; // ?nominibake: schematic only (A/B)
    minimapBakedFor = def;
    if (softwareRenderer(renderer.gpu)) { console.info('[minimap] software renderer: keeping the schematic map (no bake)'); return; }
    // the map plus a margin of sea (the corner map centred on you at the edge looks past the islands)
    const m = mapBounds(def), pad = 32;
    const b = { minX: m.minX - pad, maxX: m.maxX + pad, minZ: m.minZ - pad, maxZ: m.maxZ + pad };
    // ~8 px/m (an 8-player map: 2560² in 25 tiles); a 100-player ring (≈1 km) gets 4096² (~4 px/m)
    bakeTopDown(renderer, b, 8, Math.max(b.maxX - b.minX, b.maxZ - b.minZ) > 400 ? 4096 : 2560)
      .then((baked) => { if (mapDef === def) minimap.setBake(baked); })
      .catch((err) => console.warn('[minimap] top-down bake failed; the schematic map stays', err));
  };
  window.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (e.repeat || (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable))) return;
    if (!isAction('map', e.code) || chat.open || hud.panelOpen || !mapDef) return;
    e.preventDefault();
    minimap.toggleBig();
  });
  let cineWant = !!end.cinematic;
  const setCine = (on: boolean) => {
    if (director.active === on) return;
    director.setActive(on);
    hud.root.classList.toggle('cinematic', on);
    document.body.classList.toggle('cinematic', on);
    cineOverlay.show(on);
  };
  window.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (e.repeat || (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable))) return;
    if (e.code === 'Escape' && cineWant) { cineWant = false; return; } // the pause menu still opens as usual
    if (!isAction('cinematic', e.code) || chat.open || !spectator.active) return;
    e.preventDefault();
    cineWant = !cineWant;
    if (!cineWant) spectator.manualAt = performance.now(); // keep following whoever the director showed
  });
  // Replay viewer: always the spectator camera, playback bar at the bottom, interpolation on the playback clock.
  const replay = backend.replay ?? null;
  // Closing the tab mid-match asks first (a finished match or a replay doesn't).
  setLeaveGuard(() => !replay && !hud.ended);
  let replayUi: ReplayControls | null = null;
  if (replay) {
    app.classList.add('replay-mode'); // hides the first-person HUD (hotbar, health…): nobody is "you" here
    renderer.clockNow = replay.clock;
    spectateChosen = true;
    replay.info.then((info) => {
      if (!running) return;
      replayUi = new ReplayControls(app, {
        length: info.length,
        kills: info.kills,
        players: info.header.players,
        play: () => replay.play(),
        pause: () => replay.pause(),
        speed: (x) => replay.setSpeed(x),
        seek: (t) => replay.seek(t),
        follow: (id) => {
          if (id === null) { spectator.mode = 'free'; spectator.pos.copy(renderer.camera.position); }
          else { spectator.mode = 'follow'; spectator.followId = id; }
          canvas.focus();
        },
        exit: () => end.exitReplay?.(),
      });
      replay.onState = (st) => replayUi?.setState(st);
      if (replay.last) replayUi.setState(replay.last);
    }, () => {});
  }
  const scoreboard = new Scoreboard(app);
  const scoreOpts = () => ({ humanId, hostId: end.hostId, ...(online ? { ping: (id: number) => qol.pingFor(id, end.hostId), hostTick: netStatus.host } : {}) });
  window.addEventListener('keydown', (e) => {
    if (!isAction('scoreboard', e.code) || hud.panelOpen || e.target instanceof HTMLInputElement) return;
    e.preventDefault();
    if (!scoreboard.visible) { scoreboard.setVisible(true); if (snap) scoreboard.update(snap, scoreOpts()); }
  });
  window.addEventListener('keyup', (e) => { if (isAction('scoreboard', e.code)) scoreboard.setVisible(false); });
  window.addEventListener('blur', () => scoreboard.setVisible(false));

  const hint = document.createElement('div');
  hint.className = 'click-hint glass';
  hint.textContent = 'Click to resume';
  document.body.append(hint);

  /** Remove the pause card; vs bot, the simulation runs again. */
  function hidePause() {
    if (!paused) return;
    paused.remove();
    paused = null;
    backend.pause?.(false);
  }

  function showPause() {
    input.enabled = false;
    backend.pause?.(true); // vs bot: the world stops (online it can't)
    paused = document.createElement('div');
    paused.className = 'overlay pause-overlay';
    paused.dataset.testid = 'pause';
    const card = document.createElement('div');
    card.className = 'card glass pause-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Paused');
    const head = document.createElement('div');
    head.className = 'pause-head';
    // The kicker says whether the world stopped; no separate note repeating "paused".
    head.innerHTML = `<div class="pause-kicker${backend.pause ? '' : ' live'}"></div><div class="pause-title">Paused</div>`;
    head.firstElementChild!.textContent = backend.pause ? 'Match paused · vs bots' : 'Online · the match keeps running';
    // Compact match info: time left, map, and your own numbers.
    const me = snap?.players.find((p) => p.id === humanId);
    const info = document.createElement('div');
    info.className = 'pause-info';
    info.dataset.testid = 'pause-info';
    const stat = (k: string, v: string) => { const d = document.createElement('div'); d.className = 'pause-stat'; d.innerHTML = '<span class="k"></span><span class="v"></span>'; d.children[0].textContent = k; d.children[1].textContent = v; return d; };
    info.append(
      stat('Time', document.querySelector('.hud .timer')?.textContent || '–'),
      stat('Map', mapDef?.name ?? '–'),
      stat('K / D', me ? `${me.kills} / ${me.deaths}` : '–'),
      stat('Cash', me ? `$${me.inv.cash}` : '–'),
    );
    const resume = pauseButton(PAUSE_ICONS.play, 'Resume', 'btn primary');
    resume.onclick = () => { input.enabled = true; input.requestLock(); hidePause(); };
    resume.dataset.testid = 'resume';
    // Settings / How to play open in place of the card (same backdrop), and the card comes back on close.
    const under = (open: (onClose: () => void) => void) => () => {
      paused?.classList.add('under');
      open(() => paused?.classList.remove('under'));
    };
    const set = settingsButton();
    set.className = 'btn pause-btn';
    set.onclick = under((onClose) => openSettings({ onClose }));
    const how = pauseButton(PAUSE_ICONS.help, 'How to play', 'btn');
    how.dataset.testid = 'pause-how-to';
    how.onclick = under((onClose) => openHowTo(onClose));
    const quit = pauseButton(PAUSE_ICONS.exit, online ? 'Leave match' : 'Quit to menu', 'btn danger');
    quit.dataset.testid = 'pause-quit';
    quit.onclick = leave;
    const btns = document.createElement('div');
    btns.className = 'pause-btns';
    btns.append(resume, set, how, quit);
    card.append(head, info, btns);
    paused.append(card);
    document.body.append(paused);
    resume.focus({ preventScroll: true });
  }

  // ---- practice range panel (practicePanel.ts): O opens the controls, O / Esc / Resume closes them ----
  const practice = end.practice ? new PracticePanel(app, {
    send: (cmd) => {
      if (!backend.practice) throw new Error('practice panel: backend has no practice channel');
      backend.practice(cmd);
    },
    faceRange: () => { input.yaw = 0; input.pitch = 0; },
    closed: () => closePractice(),
  }) : null;
  function openPractice() {
    practice!.setOpen(true);
    input.enabled = false;
    chat.enabled = false;
    if (document.pointerLockElement) document.exitPointerLock();
  }
  function closePractice() {
    practice!.setOpen(false);
    input.enabled = !hud.ended && !dead;
    chat.enabled = !hud.ended && !dead;
    canvas.focus();
    input.requestLock();
  }
  if (practice) window.addEventListener('keydown', (e) => {
    if (e.repeat || e.target instanceof HTMLInputElement) return;
    if (practice.open && (e.code === 'Escape' || e.code === 'KeyO')) { e.preventDefault(); e.stopPropagation(); closePractice(); return; }
    // O, unless the player bound it to a game action.
    if (e.code === 'KeyO' && !ACTIONS.some((a) => isAction(a.id, 'KeyO')) && !hud.panelOpen && !paused && !chat.open && !dead && !input.inventory) {
      e.preventDefault();
      openPractice();
    }
  }, { capture: true });

  function showFatal(titleText: string, detail: string) {
    if (dead) return;
    if (titleText === 'Simulation crashed') errors?.report('fatal', `${titleText}: ${detail}`);
    reveal();
    input.enabled = false;
    chat.enabled = false;
    chat.close();
    if (document.pointerLockElement) document.exitPointerLock();
    hidePause();
    dead = document.createElement('div');
    dead.className = 'overlay';
    dead.dataset.testid = 'fatal';
    const card = document.createElement('div');
    card.className = 'card glass';
    const title = document.createElement('div');
    title.style.cssText = 'font-size:28px;font-weight:800';
    title.textContent = titleText;
    const note = document.createElement('div');
    note.style.cssText = 'font-size:13px;color:var(--muted)';
    note.textContent = detail;
    const back = document.createElement('button');
    back.className = 'btn primary';
    back.textContent = 'Back to menu';
    back.onclick = leave;
    card.append(title, note, back);
    dead.append(card);
    document.body.append(dead);
  }

  // Capture phase so this runs before InputController's listener; stopping propagation keeps the
  // same E press from immediately re-opening the panel we just closed.
  window.addEventListener('keydown', (e) => {
    if (!hud.panelOpen) return;
    // B in the shop: buy the last item again.
    if (e.code === 'KeyB' && !e.repeat && qol.lastBuy && !(e.target instanceof HTMLInputElement)) { e.preventDefault(); buyItem(qol.lastBuy, e.shiftKey); return; }
    if (e.code === 'Escape' || (isAction('interact', e.code) && !(e.target instanceof HTMLInputElement))) {
      e.preventDefault();
      e.stopPropagation();
      closePanel();
    }
  }, { capture: true });
  window.addEventListener('resize', () => renderer.resize());

  const SNAP_LABEL: Record<string, string> = { bridge: 'snap: bridge', shore: 'snap: bridge start', gap: 'snap: fill gap',
    beside: 'snap: in line', stack: 'snap: stack', door: 'snap: plug doorway', ramp: 'snap: ramp up' };
  const ghostState = () => (aim ? aim.ok : null);
  const buildNote = () => (!aim ? null : !aim.ok ? `✕ ${aim.reason}` : SNAP_LABEL[aim.tag] ?? null);

  /** Pieces of this kind we can still place: the newest host count minus our predictions it doesn't show yet. */
  const piecesLeft = (me: Snapshot['players'][number], kind: PieceKind) =>
    (me.inv.pieces[kind] ?? 0) - builds.unconfirmed(latest?.pieces ?? [], kind);

  /**
   * Place from the current ghost if it's valid, we have the piece and the last placement's placeSec has passed
   * (paced locally; the host enforces the same rate). The piece shows at once as a prediction.
   */
  function tryPlace(): boolean {
    const now = performance.now();
    if (!aim?.ok || !aim.req || !builds.canPlace(now) || !latest) return false;
    const me = latest.players.find((p) => p.id === humanId);
    if (!me || !me.alive || piecesLeft(me, aim.req.kind) <= 0) return false;
    if (me.healAt !== null || me.drinking) return false; // busy with a medkit/potion: the host would refuse it
    // The host places it right after our latest move command (BuildRequest.seq), where our predicted player
    // stands now: validate there, in the predicted world, exactly as the host will. The ghost was aimed from the
    // rendered (extrapolated) feet, which can be a step off; a spot that only worked from there isn't placed.
    const at = predictor?.current?.pos;
    if (!predictor || !at) return false;
    const sn = snapPlacement(aim.req.pos, aim.req.rotY, aim.req.free);
    const v = validatePlacement(predictor.world, aim.req.kind, sn.pos, sn.rotY, at);
    if (!v.ok) return false;
    input.queue({ build: { ...aim.req, seq: moveSeq } });
    const afterId = latest.pieces.reduce((m, p) => Math.max(m, p.id), 0);
    const piece = builds.place(aim.req.kind, v.pos, sn.rotY, humanId, now, afterId, moveSeq);
    predictor?.addLocalPiece(piece);
    renderer.setPredictedPieces(builds.pieces);
    placeWantedAt = -Infinity;
    renderer.pulseGhost();
    return true;
  }

  /** Host pieces about to be drawn: confirmed predictions give way to the real piece, refused ones fade. */
  const reconcileBuilds = (pieces: readonly PieceState[]) => {
    const r = builds.reconcile(pieces, performance.now());
    if (!r.confirmed.length && !r.rejected.length) return;
    for (const p of [...r.confirmed, ...r.rejected]) predictor?.removeLocalPiece(p.id);
    renderer.setPredictedPieces(builds.pieces);
    if (r.rejected.length) notPlaced(r.rejected);
  };
  /** A placement the host refused: it fades out red, and say so (it is not there to stand on). */
  const notPlaced = (pieces: PieceState[]) => toast(`✕ ${pieces[0].kind} not placed`);

  /** Crosshair gap from the spread cone, reload ring progress, rifle scope. */
  const gunHud = (me: Snapshot['players'][number] | undefined, own = true) => {
    if (!me?.alive || me.equipped === 'fists') return { spreadPx: 4, reload: null, scoped: false, sniperScope: false };
    const now = simNow();
    const ads = own ? fpv.adsK > 0.5 : me.ads;
    const deg = spreadDeg(me.equipped, { ads, bloom: me.bloom, lastShotAt: me.lastShotAt }, now,
      { speed: Math.hypot(me.vel.x, me.vel.z), grounded: Math.abs(me.vel.y) < 0.5 });
    const cam = renderer.camera;
    const px = (Math.tan((deg * Math.PI) / 180) / Math.tan((cam.fov * Math.PI) / 360)) * (canvas.clientHeight / 2);
    const c = reloadClock(me, now);
    const scopeGun = me.equipped === 'rifle' || me.equipped === 'sniper';
    return { spreadPx: px, reload: c ? c.elapsed / c.duration : null, scoped: scopeGun && (own ? fpv.adsK > 0.9 : me.ads && spectator.firstPerson), sniperScope: me.equipped === 'sniper' };
  };

  // Client shot prediction (shotPredict.ts); predictShot is defined with the frame loop.
  const shots = new ShotPredictor();
  /** Debug: when own shots were shown (predicted) and when the host's shot events reached the effects (old path). */
  const shotTimes = { predicted: [] as number[], applied: [] as number[] };
  const applySnapshot = (s: Snapshot) => {
    const first = !snap;
    if (DEBUG) for (const e of s.events) if (e.type === 'shot' && e.data.by === humanId) shotTimes.applied.push(performance.now());
    snap = s;
    snapTime = s.time; snapAt = performance.now();
    reconcileBuilds(s.pieces); // before pushSnapshot: a confirmed prediction hands over to the real piece in the same draw
    hud.pushEvents(renderer.pushSnapshot(s));
    // The player whose view we show: the followed one while spectating, else us (viewed.ts).
    const viewer = viewedPlayer(humanId, spectator.following);
    hud.setViewed(viewer);
    audio.setViewed(viewer);
    qol.setViewed(viewer, s.players.find((p) => p.id === viewer)?.island ?? -1);
    // Camera feel (shake, recoil punch, hit-stop) follows the viewed player: us, or whoever we spectate.
    const viewSnap = s.players.find((p) => p.id === viewer);
    fpv.onEvents(s.events, viewer, viewSnap?.alive ? viewSnap.pos : null);
    camFeel.onEvents(s.events, viewer, viewSnap?.alive ? viewSnap.pos : null, (id) => s.players.find((p) => p.id === id)?.pos ?? null);
    // (Own 'shot'/'hit' events flagged echo were already shown when predicted; their effects skip them.)
    // My recoil: the sim reports each kick with the shot; it moves my real aim (I have to pull against it).
    for (const e of s.events) {
      const kick = e.data.kick as { pitch: number; yaw: number } | undefined;
      if (e.type === 'shot' && e.data.by === humanId && kick && !first) input.addKick(kick.pitch, kick.yaw);
    }
    // Respawned: the sim turned me to face out of my bunker's front door. Snap camera + aim to it once.
    if (adoptSpawnLook(input, s.events, humanId)) console.info(`[main] respawn: facing front door (yaw ${input.yaw.toFixed(2)})`);
    audio.snapshot(s);
    commentary.onSnapshot(s, watching || spectateChosen, killcam.active); // no new lines over a killcam
    if (first) {
      const me = s.players.find((p) => p.id === humanId);
      if (me) { input.yaw = me.yaw; input.pitch = me.pitch; input.selected = me.selected; }
      input.enabled = !dead;
      menu.remove(); // the loading screen still covers the game until warm-up is done
      canvas.focus();
      maybeWarm();
    }
    damageFx.onSnapshot(s, viewer);
    practice?.onSnapshot(s, humanId);
    sealAnnouncer.onSnapshot(s, humanId); // "you" = the local player only, never the spectated one
    const meNow = s.players.find((p) => p.id === humanId);
    input.held = meNow?.hotbar[input.selected] ?? null;
    const wasEnded = hud.ended;
    // Spectating someone: the HUD shows their view (hotbar, ammo, cash, hp/shield/stamina, crosshair).
    const viewId = spectator.following;
    const viewed = viewId !== null ? s.players.find((p) => p.id === viewId) : undefined;
    hud.update(s, { selected: input.selected, ghostOk: input.buildMode ? ghostState() : trapAimOk ? trapAimOk.ok : turretAimOk ? turretAimOk.ok : null, buildNote: input.buildMode ? buildNote() : null,
      trapHint: trapAimOk ? `Spike trap (${meNow?.inv.traps ?? 0})  ·  floor or wall  ·  Z/X rotate${trapAimOk.reason ? `  ·  ✕ ${trapAimOk.reason}` : ''}`
        : turretAimOk ? `Sentry turret (${meNow?.inv.turrets ?? 0})  ·  your own island  ·  Z/X rotate${turretAimOk.reason ? `  ·  ✕ ${turretAimOk.reason}` : ''}` : null,
      free: input.free, inventory: input.inventory,
      stamina: predictor?.stamina ?? null, viewId, ...(viewed ? gunHud(viewed, false) : gunHud(meNow)) });
    brainX.setFollow(viewed?.isBot ? viewId : null, s.players, selfId);
    if (hud.ended && !wasEnded && !replay) spectateChosen = false; // a (new) result popped the end screen up
    scoreboard.update(s, scoreOpts());
    const recap = qol.onSnapshot(s, viewed ? viewed.selected : input.selected);
    // One killcam, for your own death or for the player you follow while spectating (the recap above
    // follows the viewed player too): the killer-view replay when enough of the killer is on record,
    // else (no killer, too little data, replay viewer) the body cam holds on the victim.
    if (killcam.active && killcamFor !== null) {
      const v = s.players.find((p) => p.id === killcamFor);
      if (v?.alive || s.winner !== null) killcam.stop(v?.alive ? 'respawned' : 'match over');
    }
    const died = s.events.find((e) => e.type === 'kill' && e.data.victim === viewer);
    if (died && s.winner === null) {
      const victim = s.players.find((p) => p.id === viewer);
      const killer = typeof died.data.killer === 'number' && died.data.killer !== viewer ? died.data.killer : null;
      const respawnIn = victim && victim.respawnAt !== null && !victim.eliminated ? victim.respawnAt - s.time : null;
      const k = recap?.killer;
      const started = !backend.replay && killcam.start(died.t, killer, respawnIn,
        k ? { killerName: k.name, island: k.island, weapon: recap.weapon, distance: recap.distance, headshot: recap.headshot, killerHp: recap.killerHp, killerShield: recap.killerShield } : null,
        performance.now(), viewer);
      if (started) {
        killcamFor = viewer;
        if (viewer === humanId) hud.setEndVisible(false); // eliminated: the end screen waits for the killcam
      } else if (viewer !== humanId) bodyCam.onEvents(s.events, spectator.following, performance.now() / 1000);
      if (viewer !== humanId && spectator.following === viewer) { killerLock.onDeath(viewer, killer, performance.now()); holdId = viewer; }
    }
    if (backend.buffered) {
      // Guest: keep the rejoin record fresh while the match runs; a finished match has nothing to rejoin.
      if (s.winner !== null) clearRejoin();
      else if (performance.now() - rejoinTouchedAt > 2000) { rejoinTouchedAt = performance.now(); touchRejoin(); }
    }
    chat.enabled = !replay && !hud.ended && !dead && !hud.panelOpen;
    if (replay) { if (hud.ended) hud.setEndVisible(false); } // the result shows in the kill feed; keep watching
    else if (hud.ended && input.enabled) { input.enabled = false; if (document.pointerLockElement) document.exitPointerLock(); }
  };

  function mapReady(def: MapDef, id: number, island: number) {
    mapDef = def;
    map = def.islands;
    minimap.setTitle(def.name);
    minimap.setMap(def, null);
    minimapHome = undefined;
    minimapLos = backend.buffered ? null : new InterestManager(def.islands, def.statics);
    hookRange = grappleRange(map);
    if (practice) renderer.dayNight.setCycle(null); // the range has no sudden death: always day
    loading.progress('map', 1, `Building ${def.name}`);
    maybeWarm();
    watching = id === 0;
    if (id === 0) {
      // Spectating host: no player of our own; start the free-fly camera high over the islands.
      const m = map;
      const cx = m.reduce((a, i) => a + i.center.x, 0) / m.length, cz = m.reduce((a, i) => a + i.center.z, 0) / m.length;
      const r = Math.max(...m.map((i) => Math.hypot(i.center.x - cx, i.center.z - cz) + i.radius));
      renderer.camera.position.set(cx, m[0].groundY + r * 0.55, cz + r * 1.05);
      input.yaw = 0;
      input.pitch = -0.45;
    } else
    // Client-side prediction of our own movement (same movement code + a local collision world).
    import('./predict').then(({ Predictor: P }) => P.create(def, id)).then((p) => { predictor = p; },
      (err) => console.error('[predict] could not start; falling back to server positions', err));
    hud.setMap(map, humanId, island, mapCenters(def));
    hud.suddenDeathAt = def.settings?.suddenDeathSec ?? LIFECYCLE.suddenDeathAt;
    hud.genMult = def.settings?.genMult ?? 1;
    if (practice && map[island]) practice.setBunker(map[island].bunker);
    qol.setMap(map, humanId, island);
    audio.setMap(map, humanId, def.docks ?? [], def.statics, mapCenters(def));
    mapBuilding = false;
    for (const s of heldSnaps.splice(0)) onSnapshot(s);
  }
  /** ?debug=1: the last few explosions / smoke / flash pops (e2e reads them). */
  const debugBooms: { type: string; kind?: unknown; pos: unknown; by: unknown; t: number }[] = [];
  function onSnapshot(s: Snapshot) {
    if (DEBUG) for (const e of s.events) if (e.type === 'explosion' || e.type === 'smoke' || e.type === 'flash') {
      debugBooms.push({ type: e.type, kind: e.data.kind, pos: e.data.pos, by: e.data.by, t: e.t });
      if (debugBooms.length > 20) debugBooms.shift();
    }
    // Newest state goes straight to prediction and interpolation; events/HUD may be delayed.
    // A predicted piece this snapshot shows the host refused leaves the local world first, so prediction
    // replays without it (we fall where the host has us fall, instead of standing on it for a second).
    const mine = s.players.find((p) => p.id === humanId);
    if (mine?.mv) {
      const refused = builds.refusedBy(s.pieces, mine.mv.ack, mine.busyUntil > s.time, performance.now());
      if (refused.length) { for (const p of refused) predictor?.removeLocalPiece(p.id); renderer.setPredictedPieces(builds.pieces); notPlaced(refused); }
    }
    predictor?.onSnapshot(s);
    killcam.push(s);
    latest = s;
    {
      const mine0 = s.players.find((p) => p.id === humanId);
      const home = mine0 ? mine0.island : null;
      if (mapDef && home !== minimapHome) { minimapHome = home; minimap.setMap(mapDef, home); }
      minimap.onEvents(s.events, s.time, mine0, s.players);
    }
    if (buffer) qol.onNetSnapshot();
    shots.reconcile(s.events, humanId, performance.now());
    renderer.ingest(s);
    if (buffer) buffer.push(s); else applySnapshot(s);
  }
  // The map builds over many short tasks (Renderer.setMap): snapshots arriving meanwhile wait here and are applied
  // in order once it's done, as they used to queue behind the single 1.5 s build task.
  let mapBuild: Promise<void> = Promise.resolve();
  let mapBuilding = false;
  const heldSnaps: Snapshot[] = [];
  backend.connect({
    map: (def, id, island) => {
      mapBuilding = true;
      humanId = id;
      if (id) selfId = id;
      console.info(`[main] map: ${def.name} (${def.template}, ${def.islands.length} islands)`);
      loading.progress('map', 0, `Loading ${def.name}`);
      let steps = 0;
      const t0 = performance.now();
      mapBuild = mapBuild.then(() => renderer.setMap(def, id, () => loading.progress('map', Math.min(0.95, ++steps / (def.islands.length + 12)), `Building ${def.name}`)))
        .then(() => {
          console.info(`[main] map built in ${Math.round(performance.now() - t0)} ms (${steps} steps)`);
          mapReady(def, id, island);
        }, (err) => {
          console.error('[main] map build failed', err);
          showFatal('Could not build the map', String(err));
        });
    },
    snapshot: (s) => { if (mapBuilding) heldSnaps.push(s); else onSnapshot(s); },
    // Ghost validation is local now (buildAim); the sim's preview only answers debug cross-checks.
    preview: (result, key) => { debugPreviews.get(key)?.(result); debugPreviews.delete(key); },
    chat: (from, text) => chat.add(from, text),
    fatal: showFatal,
    brain: (d) => brainX.setDigest(d),
    reconnect: () => {
      const r = loadRejoin();
      showFatal('Connection lost', 'Reconnecting to the host… a bot plays your seat until you are back.');
      // Is the host still there? If its room is gone the match is over; otherwise reload and take the seat back.
      const hostGone = () => {
        clearRejoin();
        dead?.remove();
        dead = null;
        showFatal('Host left', 'Match over: lost the connection to the host.');
      };
      if (!r) { hostGone(); return; }
      pickTransport(location.search).join(r.code).then((probe) => {
        probe.close();
        console.info('[rejoin] host still up; reloading to reclaim the seat');
        markAutoRejoin();
        setLeaveGuard(null);
        location.reload();
      }, (err) => { console.info('[rejoin] host unreachable', err); hostGone(); });
    },
    reset: () => renderer.resetInterp(),
  });

  if (DEBUG) {
    (window as unknown as { __faefight: unknown }).__faefight = {
      ...(backend.debug ?? {}),
      snapshot: () => snap,
      map: () => map,
      mapDef: () => mapDef,
      humanId: () => humanId,
      renderInfo: () => renderer.info(),
      /** Sudden-death reveal: players whose outline is on this frame (tests/e2e/sdReveal.spec.ts). */
      sdOutlined: () => renderer.characters.outlinedIds(),
      /** Sudden-death outline drawing on/off (the reveal itself stays): e2e on/off pixel compare, perf A/B. */
      sdOutlineDraw: (on: boolean) => renderer.revealDraw(on),
      /** The outline's mask (last frame): one char per pixel, '1' = a revealed body covers it (e2e: body-interior pixels). */
      sdMask: async () => {
        const rt = renderer.world.sky.revealMask?.renderTarget;
        if (!rt) throw new Error('sdMask: no reveal mask pass');
        const { width: w, height: h } = rt;
        const px = await renderer.gpu.readRenderTargetPixelsAsync(rt, 0, 0, w, h) as Uint8Array;
        let s = '';
        for (let i = 0; i < w * h; i++) s += px[i * 4] > 127 ? '1' : '0';
        return { w, h, mask: s };
      },
      /** The reveal timeout firing now (tests/e2e/revealRace.spec.ts: a slow load timing out mid shader compile). */
      revealTimeout: revealTimedOut,
      /** Wildlife: drawn instances per species / swarm, and live agents (incl. hidden + off-screen) per species. */
      critters: () => {
        const c = renderer.world.critters;
        if (!c) return null;
        const live: Record<string, number> = {};
        for (const a of c.sim.agents) live[a.def.name] = (live[a.def.name] ?? 0) + 1;
        return { drawn: c.stats(), live };
      },
      renderer,
      chatLines: () => [...document.querySelectorAll('.chat-line')].map((n) => n.textContent),
      /** Emote wheel: open state and hovered slot; `wheel(id)` sends a pick directly. */
      wheelState: () => ({ open: wheel.open, hovered: wheel.hovered }),
      wheel: (id: WheelId) => sendWheel(id),
      input,
      cameraMode: () => fpv.mode,
      cameraFov: () => renderer.camera.fov,
      adsK: () => fpv.adsK,
      brain: () => ({ open: brainX.isOpen, overlay: brainFx.group.visible, digest: brainX.current }),
      /** The build ghost as drawn (own, or a spectated human's). */
      ghost: () => {
        const g = (renderer as unknown as { ghost: Object3D | null }).ghost;
        return g?.visible ? { x: g.position.x, y: g.position.y, z: g.position.z } : null;
      },
      /** Sentry turrets as drawn: count, shots played, the placement ghost (ok = green) and range ring. */
      turrets: () => renderer.turrets.info(),
      /** E2E: open the shop panel wherever we stand (its buttons may still refuse away from the shop). */
      minimap: () => ({ ...minimap.stats, big: minimap.bigOpen, markers: minimap.fog.count, baked: minimap.baked, bake: minimap.bakeStats }),
      /** The minimap's top-down bake: size, share of sea-blue / land pixels and colour variety (tests), or a PNG. */
      minimapBake: (png = false) => {
        const c = minimap.bakeCanvas;
        if (!c) return null;
        if (png) return c.toDataURL('image/png');
        const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
        let n = 0, sea = 0, opaque = 0;
        const hues = new Set<number>();
        for (let i = 0; i < d.length; i += 4 * 37) {
          n++;
          if (d[i + 3] === 255) opaque++;
          if (d[i + 2] > d[i] + 20 && d[i + 2] >= d[i + 1]) sea++;
          hues.add((d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | d[i + 2] >> 4);
        }
        return { w: c.width, h: c.height, opaque: opaque / n, sea: sea / n, colours: hues.size };
      },
      openShop: () => { hud.openShop(); if (document.pointerLockElement) document.exitPointerLock(); },
      /** E2E: open any panel (shop / potion seller / vault) wherever we stand, as pressing E at it would. */
      openPanel: (kind: 'shop' | 'potions' | 'vault') => openPanel(kind),
      spectator: () => ({
        ...spectator.info(),
        camera: { x: renderer.camera.position.x, y: renderer.camera.position.y, z: renderer.camera.position.z },
        // Own avatar shown? (hiddenId hides it; a dead avatar is hidden after its death pose.)
        selfVisible: renderer.characters.hiddenId !== humanId &&
          !!(renderer.characters as unknown as { avatars: Map<number, { group: Object3D }> }).avatars.get(humanId)?.group.visible,
      }),
      /** Third-person avatars' in-hand model per player id (gun, grenade / smoke / flash / grapple, fists): tests/e2e/remoteHeld.spec.ts. */
      heldModels: () => Object.fromEntries([...(renderer.characters as unknown as { avatars: Map<number, { weaponKind: string | null }> }).avatars]
        .map(([id, av]) => [id, av.weaponKind])),
      /** Free-fly camera position while spectating (offline map thumbnails: tests/visual/mapThumbs.mjs). */
      spectateAt: (x: number, y: number, z: number) => { spectator.pos.set(x, y, z); },
      scoreboard: () => scoreboard.visible,
      /** HUD main-thread cost: total ms in hud.update + hud.pushEvents, and update calls (reset with resetHudCost). */
      hudCost: () => ({ ...hud.cost }),
      resetHudCost: () => { hud.cost.ms = 0; hud.cost.calls = 0; },
      /** Loot on the ground as drawn: label lines, label shown, model count. */
      loot: () => renderer.lootView.info(),
      /** Smoke clouds / puffs drawn, camera depth in smoke, and the fog + flash overlays as shown (screenFx.ts). */
      smokeFlash: () => ({ ...renderer.smoke.info(), depth: renderer.smokeFog, ...screenFx.info() }),
      /** Throw preview (charge 0..1 or -1, arc shown, landing point, dots drawn). */
      booms: () => debugBooms,
      throwArc: () => ({ charge: input.chargePower(), kind: input.chargeKind, shown: renderer.throwArc.shown, ...renderer.throwArc.end, dots: renderer.throwArc.dotCount, cam: renderer.camera.position.toArray(), probe: [0, 1, 5, 20, renderer.throwArc.dotCount - 1].map((i) => renderer.throwArc.dotAt(Math.max(0, i))) }),
      audio: () => audio.stats(),
      commentary: () => commentary.commentator.log,
      commentaryVoice: () => ({ state: commentary.neuralState, neural: commentary.tts.neuralActive, synthMs: commentary.tts.neural?.synthMs ?? [] }),
      commentaryOn: (on: boolean) => settings.update((d) => { d.audio.commentaryOn = on; }),
      killcam: () => killcam.info(),
      /** live motion blur: the shader uniforms (on, shutter, radial, hold) + the frame's context and the levels */
      motionBlur: () => ({ ...blurInfo(), ctx: renderer.blur.ctx, play: renderer.blur.play, spectate: renderer.blur.spectate }),
      /** A/B: landing dip + hit flinch on/off */
      camFeel: (on?: boolean) => { if (on !== undefined) camFeel.enabled = on; return camFeel.enabled; },
      audioPlay: (cue: Parameters<AudioSystem['debugPlay']>[0]) => audio.debugPlay(cue),
      settings: () => settings.get(),
      updateSettings: (mutate: Parameters<typeof settings.update>[0]) => settings.update(mutate),
      /** Local player's rendered (predicted) feet this frame, and prediction stats. */
      predicted: () => ({ active: !!predictor?.active, pos: lastRendered, seq: moveSeq, stats: predictor?.stats ?? null, pending: predictor?.pending ?? 0 }),
      frames: () => frameStats(),
      /** Raw drawn-frame log (the last ≤600): timestamps and intervals, ms. */
      frameLog: () => ({ t: frameT.slice(), dt: frameMs.slice() }),
      /** ?perf: per-system main-thread ms (EMA), heap, GC count (perfHud.ts). */
      perfProbe: () => probe.stats(),
      /** static render bundle (bundleSubmit.ts): recordings, stale re-records, skipped stale submits */
      bundleStats: () => ({ ...bundleStats }),
      /** live placement of the static bundle (A/B): 'late' after the opaque list, 'first' before it */
      bundleOrder: (o?: 'first' | 'late') => { if (o) bundleOptions.order = o; return bundleOptions.order; },
      /** Power mode state (power.ts): mode, battery, saver on/off and why. */
      power: () => power.info(),
      /** Frame pacing inputs as the loop sees them now (fps30 diagnosis): the cap it applies and why. */
      pace: () => ({ cap: power.cap(settings.get().video.frameCap, !!paused || !winFocus.focused), userCap: settings.get().video.frameCap, focused: winFocus.focused, hasFocus: document.hasFocus(), paused: !!paused, inFlight: gpuQueue.inFlight, displayHz: displayRefresh.hz, throttled: rafThrottle.throttled, rafWindow: rafThrottle.last, tag: fpsTag }),
      resetFrames: () => { frameMs.length = 0; frameT.length = 0; workMs.length = 0; renderer.gpuMs.length = 0; gpuDoneT.length = 0; },
      /** frames the GPU actually finished per second (true throughput; rAF fps overstates it when frames queue) */
      gpuFps: () => (gpuDoneT.length > 1 ? ((gpuDoneT.length - 1) * 1000) / (gpuDoneT[gpuDoneT.length - 1] - gpuDoneT[0]) : 0),
      gpuMs: () => renderer.gpuStats(),
      renderScale: () => ({ dyn: governor.knobs.res, pixelRatio: renderer.world.sky.pixelRatio, smoothedMs: governor.smoothedMs }),
      pbr: () => pbrStats,
      /** Input→render latency probe: synthetic look events (no pointer lock needed), then stats. */
      latency: () => latency.stats(),
      resetLatency: () => { latency.cpu.length = 0; latency.gpu.length = 0; },
      lookProbe: (on: boolean) => { input.debugLocked = on; },
      governor: () => ({ level: governor.level, knobs: governor.knobs, enabled: governor.enabled, lodTargets: lods.count, lodScale: lods.scale }),
      interpDelay: () => renderer.interpDelay,
      shotPredict: () => ({ ...shots.stats, inFlight: shots.inFlight, times: shotTimes }),
      /** Replay viewer: playback state (tick, playing, speed, divergedAt), or null in a live game. */
      replayState: () => (replay ? replay.last : null),
      /** Current build ghost: snap tag, ghost/rest position, rotation, validity (+ reason) and the exact request a click sends. */
      buildAim: () => aim,
      /** Build prediction: unconfirmed pieces and placed/confirmed/rejected counts. */
      buildPredict: () => ({ pending: builds.pieces, ...builds.stats }),
      /** The sim's own verdict for a build request (round trip), to cross-check the local ghost. */
      serverPreview: (req: BuildRequest) => new Promise<Placement>((res) => { const k = ++debugPreviewSeq; debugPreviews.set(k, res); backend.preview(req, k); }),
    };
  }

  // ---- client shot prediction (shotPredict.ts) ----
  const shotRay = new THREE.Raycaster();
  const shotFrom = new THREE.Vector3(), shotDir = new THREE.Vector3(), victimFeet = new THREE.Vector3();
  /** Fire pressed this frame: show the shot now if the gun can fire; predict a hitmarker when it can't miss. */
  const predictShot = (yaw: number, pitch: number) => {
    const meNew = latest?.players.find((p) => p.id === humanId);
    const w = shots.tryFire(meNew, performance.now());
    if (!w || !meNew) return;
    if (DEBUG) shotTimes.predicted.push(performance.now());
    const range = WEAPONS[w].range;
    shotFrom.set(feet.x, feet.y + PLAYER.eyeHeight, feet.z);
    const d = aimDirection(yaw, pitch);
    shotDir.set(d.x, d.y, d.z);
    shotRay.set(shotFrom, shotDir);
    shotRay.far = range;
    const hit = shotRay.intersectObjects(renderer.aimTargets(), false)[0];
    const to = hit ? hit.point : shotFrom.clone().addScaledVector(shotDir, range);
    const ev = { t: simNow(), type: 'shot' as const, data: { by: humanId, weapon: w, from: { x: shotFrom.x, y: shotFrom.y, z: shotFrom.z }, to: { x: to.x, y: to.y, z: to.z }, predicted: true } };
    renderer.localEvent(ev);
    fpv.onEvents([ev], humanId, meNew.pos);
    audio.predicted('shot', w);
    const victim = hit && w !== 'rocket' ? renderer.characters.playerOf(hit.object) : null;
    if (victim === null || !renderer.playerPos(victim, victimFeet)) return;
    // Only when the whole spread cone fits on the body: the host's random spread can't make it a miss.
    const cone = spreadDeg(w, { ads: fpv.adsK > 0.5, bloom: meNew.bloom, lastShotAt: meNew.lastShotAt }, simNow(),
      { speed: Math.hypot(meNew.vel.x, meNew.vel.z), grounded: Math.abs(meNew.vel.y) < 0.5 });
    if (WEAPONS[w].pellets === 1 && Math.atan2(PLAYER.radius * 0.8, hit!.distance) < (cone * Math.PI) / 180) return;
    const head = to.y >= victimFeet.y + HEAD.y - HEAD.r;
    shots.markHit();
    hud.hitmarker(head);
    audio.predicted('hitmarker');
    if (head) audio.predicted('headshot');
    renderer.gunFx.onEvent({ t: ev.t, type: 'hit', data: { target: victim, by: humanId, pos: { x: to.x, y: to.y, z: to.z }, part: head ? 'head' : 'body', weapon: w, ...predictedHit(w, hit!.distance, head) } }, humanId);
  };

  // ---- frame loop ----
  const feet = new THREE.Vector3();
  const aimDir = new THREE.Vector3();
  /** Who throws, for the throw preview (reused every frame). */
  const thrower = { id: 0, pos: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0 };
  const specMotion = { pos: new THREE.Vector3(), vel: new THREE.Vector3(), yaw: 0, pitch: 0 };
  /** Watched player's view, lightly smoothed (spectator camera only; our own camera never goes through it). */
  const specLook = new LookSmoother();
  const viewMotion = { pos: new THREE.Vector3(), vel: new THREE.Vector3(), yaw: 0, pitch: 0 };
  let lastFollow: number | null = null;
  const specCam = new SpectatorCamera();
  let lastViewSig = '', nextViewAt = 0;
  const sendAcc = new InputAccumulator();
  let nextSendAt = 0;
  let last = performance.now();
  // Movement commands: fixed 1/30 s steps on our clock, applied locally at once (prediction) and sent.
  let moveSeq = 0;
  let moveAcc = 0;
  let jumpLatch = false;
  let unsent: MoveCmd[] = [];
  let sentTail: MoveCmd[] = []; // last commands already sent (input redundancy)
  const predicted = { pos: { x: 0, y: 0, z: 0 }, vel: { x: 0, y: 0, z: 0 } };
  const scopeSway = new ScopeSway();
  let lastRendered: { x: number; y: number; z: number } | null = null;
  const eyeY = new VerticalSmoother();
  const viewFeet = new THREE.Vector3();
  const frameMs: number[] = [];
  /** drawn-frame timestamps (performance.now), parallel to frameMs (debug: tests/visual/batteryProxy.mjs) */
  const frameT: number[] = [];
  const frameStats = () => {
    const xs = [...frameMs].sort((a, b) => a - b);
    const q = (k: number) => xs[Math.min(xs.length - 1, Math.floor(xs.length * k))] ?? 0;
    const ws = [...workMs].sort((a, b) => a - b);
    const wq = (k: number) => ws[Math.min(ws.length - 1, Math.floor(ws.length * k))] ?? 0;
    return {
      n: xs.length, avg: xs.reduce((a, b) => a + b, 0) / (xs.length || 1), p50: q(0.5), p95: q(0.95), p99: q(0.99), max: xs[xs.length - 1] ?? 0,
      /** Main-thread time spent inside the frame callback (CPU cost, independent of vsync). */
      cpuAvg: ws.reduce((a, b) => a + b, 0) / (ws.length || 1), cpuP95: wq(0.95), cpuP99: wq(0.99),
      hitches: xs.filter((x) => x > 25).length,
    };
  };
  const workMs: number[] = [];
  /**
   * Input → render latency (mouse look): from the oldest undrawn look event to (a) the frame's draw submission
   * (CPU) and (b) the GPU finishing that frame (queue.onSubmittedWorkDone). Display scan-out comes on top.
   */
  const latency = {
    cpu: [] as number[], gpu: [] as number[],
    drawn(t0: number) {
      const cpu = performance.now() - t0;
      this.cpu.push(cpu); if (this.cpu.length > 300) this.cpu.shift();
      const dev = (renderer.gpu.backend as { device?: { queue: { onSubmittedWorkDone(): Promise<void> } } }).device;
      dev?.queue.onSubmittedWorkDone().then(() => { this.gpu.push(performance.now() - t0); if (this.gpu.length > 300) this.gpu.shift(); }, () => {});
    },
    stats() {
      const q = (xs: number[], k: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * k))] ?? 0; };
      const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
      return { n: this.cpu.length, cpuAvg: avg(this.cpu), cpuP95: q(this.cpu, 0.95), gpuAvg: avg(this.gpu), gpuP95: q(this.gpu, 0.95) };
    },
  };
  let fpsFrames = 0, fpsSince = last;
  let lastDrawn = 0;
  /** browser rAF throttle (refresh.ts RafThrottle) and the FPS counter's cap tag (power.ts fpsCapTag) */
  const rafThrottle = new RafThrottle();
  let lastRaf = 0, fpsTag: string | null = null;
  // ?gpuqueue=ms: GPU queue latency cap (0 = unbounded, A/B only)
  const PACE_TIMER = !new URLSearchParams(location.search).has('pacerafonly');
  const gpuQueue = new FrameQueue(Number(new URLSearchParams(location.search).get('gpuqueue') ?? 40) || Infinity, Infinity);
  const gpuDoneT: number[] = [];
  // ?pacelog: census ring (rAF entries, submits, GPU-done callbacks)
  type PaceLog = { raf: number[]; sub: number[]; done: number[] };
  const paceLog: PaceLog | null = new URLSearchParams(location.search).has('pacelog') ? ((window as unknown as { __pace: PaceLog }).__pace = { raf: [], sub: [], done: [] }) : null;
  const frame = (rafT?: number) => {
    const now = performance.now();
    // Settings → Video frame cap (rAF itself is vsync-locked; this only skips frames below it).
    const idle = !!paused || !winFocus.focused;
    const cap = power.cap(settings.get().video.frameCap, idle);
    // browser throttle (Chrome Energy Saver: rAF at 30 Hz): raw rAF callbacks only (a pacing timer passes no time)
    if (typeof rafT === 'number') {
      const want = power.cap(settings.get().video.frameCap, false);
      if (lastRaf && rafThrottle.frame(rafT - lastRaf, workMs[workMs.length - 1] ?? 0, !idle && revealed && document.visibilityState === 'visible' && (!want || want > THROTTLE.hz + 6))) {
        console.info(`[fps] browser rAF throttle ${rafThrottle.throttled ? `detected: steady ${THROTTLE.hz} Hz with a light main thread (Chrome Energy Saver / OS low power)` : 'lifted'}`);
        power.browserCapped = rafThrottle.throttled;
        if (rafThrottle.throttled) showFpsThrottleHint();
      }
      lastRaf = rafT;
    }
    if (cap && now - lastDrawn < 1000 / cap - 2) { requestAnimationFrame(frame); return; }
    // GPU queue too deep: wait (look→GPU-done latency stays ≈ 40 ms however GPU-bound; refresh.ts FrameQueue)
    const held = gpuQueue.busy(now);
    if (paceLog) paceLog.raf.push(now, held ? 1 : 0, gpuQueue.inFlight);
    // a pacing hold re-enters on a timer when the frame is due: a skipped rAF can cost a whole BeginFrame (~16 ms) under input
    if (held) { if (PACE_TIMER && gpuQueue.retryMs > 0) setTimeout(frame, gpuQueue.retryMs); else requestAnimationFrame(frame); return; }
    lastDrawn = now;
    probe.begin();
    const dt = Math.min(0.1, (now - last) / 1000);
    if (revealed) {
      // main-thread work of the previous frame tells the governor whether frames are GPU- or CPU-bound
      // budget: the frame cap, else the display's refresh (120 Hz ProMotion → 8.3 ms, not 60 fps)
      // a browser throttle sets the rate: budget for it, or the governor sheds quality for frames it can't get back
      if (governor.frame(now - last, frameBudgetMs(cap, rafThrottle.throttled ? THROTTLE.hz : displayRefresh.hz), workMs[workMs.length - 1] ?? now - last)) applyGovernor();
      if (power.frame(now - last, workMs[workMs.length - 1] ?? now - last)) applyPower();
    }
    frameMs.push(now - last);
    frameT.push(now);
    if (frameT.length > 600) frameT.shift();
    displayRefresh.frame(now - last);
    errors?.frame(now - last);
    if (frameMs.length > 600) frameMs.shift();
    last = now;
    fpsFrames++;
    if (now - fpsSince >= 500) {
      hud.setFps((fpsFrames * 1000) / (now - fpsSince));
      const tag = fpsCapTag({ menu: !!paused, focused: winFocus.focused, throttled: rafThrottle.throttled });
      if (tag !== fpsTag) { fpsTag = tag; hud.setFpsTag(tag); }
      if (!perfDetail && detailShown) { hud.setFpsDetail(null); detailShown = false; }
      if (perfDetail) {
        detailShown = true;
        const ri = renderer.info(), g = renderer.gpuMs.length ? renderer.gpuMs[renderer.gpuMs.length - 1] : null;
        hud.setFpsDetail([
          `${((now - fpsSince) / fpsFrames).toFixed(1)} ms${g !== null ? ` · gpu ${g.toFixed(1)} ms` : ''}`,
          `${ri.drawCalls} draws · ${(ri.triangles / 1e6).toFixed(2)}M tris`,
          `${power.saver ? 'saver · ' : ''}gov ${governor.level}${governor.gpuBound ? ' gpu' : ' cpu'} · res ${sky.pixelRatio.toFixed(2)} · lod ×${lods.scale.toFixed(2)}`,
        ]);
      }
      fpsFrames = 0; fpsSince = now;
    }
    if (buffer) for (const r of buffer.advance(dt)) applySnapshot(r.snap);
    if (snap) reconcileBuilds(snap.pieces); // refusals time out between snapshots too
    renderer.setPieceFades(builds.fades(now));
    renderer.beginFrame();
    probe.lap(S.snapshots);

    // Movement: the raw (camera-frame) move axes become numbered fixed-step commands. The sim and
    // our predictor apply exactly the same commands; between steps the predictor extrapolates
    // with the live input so a key press shows on the very next frame.
    const nextBuy = buys.take(now);
    if (nextBuy) input.queue({ shop: { buy: nextBuy } });
    const nextVault = vaultMoves.take(now);
    if (nextVault) input.queue({ vault: nextVault });
    let sample = input.sample();
    if (sample.jump) jumpLatch = true;
    const liveCmd = (seq: number): MoveCmd => ({ seq, moveX: sample.moveX, moveZ: sample.moveZ, yaw: input.yaw, jump: jumpLatch, sprint: sample.sprint });
    moveAcc += dt;
    for (let n = 0; moveAcc >= DT; n++) {
      moveAcc -= DT;
      if (n >= 5) { moveAcc = 0; break; }
      const cmd = liveCmd(++moveSeq);
      jumpLatch = false;
      predictor?.step(cmd);
      unsent.push(cmd);
    }
    if (unsent.length > MAX_CMDS_PER_MSG) unsent = unsent.slice(-MAX_CMDS_PER_MSG);
    const predicting = !!predictor && predictor.renderState(liveCmd(moveSeq + 1), moveAcc / DT, dt, predicted);
    renderer.setLocal(predicting ? predicted : null);
    probe.lap(S.input);
    hint.style.display = snap && !input.locked && !hud.panelOpen && !paused && !hud.ended && !chat.open && !dead && !practice?.open && !killcam.active ? '' : 'none';

    const me = snap?.players.find((p) => p.id === humanId);
    if (wheel.open && (!input.enabled || chat.open)) closeWheel();
    // No player of our own (spectating host / handed to a bot), dead (respawning or eliminated), or free
    // fly picked on the end screen: invisible spectator camera.
    const spectating = replay ? !!snap : !!snap && (watching || (!!me && (!me.alive || spectateChosen)));
    const kc = killcam.active ? killcam.frame(now, killcamRay) : null;
    if (snap && killerLock.pending && !kc && !bodyCam.active(killerLock.pending.victim, now / 1000)) {
      // Killcam over: lock onto the killer (unless the spectator picked someone meanwhile).
      const r = killerLock.resolve(snap.players, humanId, spectator.manualAt);
      holdId = null;
      if (r && r.target !== null && r.target === r.victim) holdId = r.victim; // no killer to follow: wait for the respawn
      else if (r && r.target !== null) {
        spectator.mode = 'follow';
        spectator.followId = r.target;
        toast(`Now spectating ${snap.players.find((p) => p.id === r.target)?.name ?? `#${r.target}`}`);
      }
    }
    if (holdId !== null && snap && !killerLock.pending) {
      const v = snap.players.find((p) => p.id === holdId);
      if (!v || v.alive || spectator.following !== holdId) holdId = null;
      else if (v.eliminated) {
        // Out for good: the living player nearest to where they fell.
        const next = followAfterDeath(holdId, null, snap.players, humanId);
        holdId = null;
        if (next !== null) { spectator.mode = 'follow'; spectator.followId = next; }
      }
    }
    if (kc && !killcamWas) { killcamFov = renderer.camera.fov; audio.killcamDuck(true); }
    if (!kc && killcamWas) {
      // Killcam over: back to the live world; the normal death flow (free-fly, end screen) carries on.
      renderer.setReplay(null);
      renderer.gunFx.killBeam(-1, null, null, 0);
      if (renderer.camera.fov !== killcamFov) { renderer.camera.fov = killcamFov; renderer.camera.updateProjectionMatrix(); }
      renderer.killcamSlow(0, 1);
      audio.killcamDuck(false);
      if (!spectateChosen) hud.setEndVisible(true);
    }
    killcamWas = !!kc;
    spectator.setMuted(hud.ended || !!kc); // one state's hints at a time: end screen, killcam, or spectating
    if (kc) {
      // (A spectator keeps following: the free-fly / follow camera just waits for the replay.)
      renderer.setReplay({ snap: kc.snap, motion: kc.motion });
      renderer.replayEvents(kc.events);
      renderer.characters.hiddenId = kc.scope ? killcam.killer : -1; // through their scope: not inside their head
      renderer.setGhost(null);
      aim = null;
      const cam = renderer.camera;
      cam.position.set(kc.cam.x, kc.cam.y, kc.cam.z);
      cam.up.set(0, 1, 0);
      cam.lookAt(kc.look.x, kc.look.y, kc.look.z); // world up: a level horizon
      const fov = killcamFov * kc.zoom;
      if (Math.abs(cam.fov - fov) > 1e-3) { cam.fov = fov; cam.updateProjectionMatrix(); }
      renderer.gunFx.killBeam(killcam.killer, kc.beam?.from ?? null, kc.beam?.to ?? null, kc.beam?.k ?? 0);
      renderer.killcamSlow(kc.slow, kc.rate); // motion blur + slow tracers (camera placed above)
      audio.killcamSlow(kc.slow);
      if (kc.impact) audio.killcamImpact(kc.headshot);
    } else if (spectating) {
      spectator.enter(renderer.camera.position);
      renderer.characters.hiddenId = replay ? -1 : humanId; // a replay shows everyone
      renderer.setGhost(null);
      aim = null;
      // Their camera mode (bots: over the shoulder), V flips it; their death plays as a short killcam.
      const fid = spectator.mode === 'follow' ? spectator.followId : null;
      const fp = specCam.firstPerson(fid, fid !== null ? snap!.players.find((p) => p.id === fid)?.view : undefined, fpv.mode);
      const kc = bodyCam.active(fid, now / 1000) ? { victim: bodyCam.victim!, killer: bodyCam.killer } : null;
      const lookOf = (id: number) => { const m = renderer.playerMotion(id, specMotion); return m && specLook.update(id, m.yaw, m.pitch, dt); };
      setCine(cineWant && !replay);
      const shot = director.active ? director.update(snap!) : null;
      if (shot) {
        // The director's shot; the spectator follows the featured player (brain digests, HUD mirror).
        spectator.mode = 'follow';
        spectator.followId = shot.playerId;
        spectator.firstPerson = false;
        cineCam.frame(shot, director.pending, snap!.time, dt, (id, out) => renderer.playerPos(id, out), lookOf);
        const fp = snap!.players.find((p) => p.id === shot.playerId);
        cineOverlay.update(now, fp, shot.reason, director.alive);
      } else spectator.frame({ cam: renderer.camera, yaw: input.yaw, pitch: input.pitch, dt, humanId: replay ? 0 : humanId, players: snap!.players,
        posOf: (id, out) => renderer.playerPos(id, out), lookOf, firstPerson: fp, killcam: kc, hold: holdId });
      // A human's build ghost and open shop / vault, as they see them.
      const fv = spectator.following !== null && !snap!.players.find((p) => p.id === spectator.following)?.isBot ? backend.viewOf?.(spectator.following) ?? null : null;
      const g = kc ? null : fv?.ghost ?? null;
      if (g) renderer.setGhost(g.kind, { x: g.x, y: g.y, z: g.z }, g.rotY, g.ok);
      hud.setMirror(kc || !fv ? null : { panel: fv.panel, hover: fv.hover });
      // From their eyes: hide their avatar (as your own is hidden in first person).
      renderer.characters.hiddenId = spectator.firstPerson && spectator.following !== null ? spectator.following : humanId;
      replayUi?.setFollow(spectator.following);
    } else { spectator.exit(); hud.setMirror(null); setCine(false); }
    // Sudden-death reveal: never outline whoever the camera watches (killcam: the killer), nor our own seat (kept by a
    // bot after /spectate).
    renderer.revealSkip.follow = kc ? killcam.killer : spectating ? spectator.following ?? -1 : -1;
    renderer.revealSkip.self = selfId;
    // Online: tell the host who we watch, so it can send that player's HUD state (only while we're dead).
    const following = spectator.following;
    if (following !== lastFollow) { lastFollow = following; backend.follow?.(following); }
    // Not during the killcam: its column is hidden then (.killcam-on), so no canvas raster or fog work competes with
    // the replay's frames (killcam.spec's start-hitch check); the next redraw after it catches up.
    if (snap && mapDef && !kc && minimap.due(now)) {
      const g = settings.get().gameplay;
      // Centre: the player you play or follow (smoothed render position), else the free camera.
      const cid = spectating ? spectator.following : me?.alive ? humanId : null;
      const at = cid !== null ? renderer.playerPos(cid, minimapAt) : null;
      renderer.camera.getWorldDirection(minimapFwd);
      const cx = at ? at.x : renderer.camera.position.x, cz = at ? at.z : renderer.camera.position.z;
      // Host / solo line of sight: piece occluders refreshed at most twice a second.
      if (minimapLos && snap.time - minimapPiecesAt > 0.5) { minimapLos.update(snap); minimapPiecesAt = snap.time; }
      if (minimapPiecesAt > snap.time) minimapPiecesAt = -1;
      const los = minimapLos;
      minimap.frame(now, {
        snap, cx, cz, meX: at ? at.x : null, meZ: at ? at.z : null, fwdX: minimapFwd.x, fwdZ: minimapFwd.z,
        viewerId: me && !me.eliminated && !watching ? humanId : spectator.following,
        // Everyone shows only once you are out (eliminated, watching, a replay, match over): dead-and-respawning keeps the fog.
        spectator: !!replay || hud.ended || watching || !me || me.eliminated,
        suddenDeath: snap.suddenDeath, remote: backend.buffered,
        canSee: los ? (a, b) => los.sees(a, b) : undefined,
        opts: { on: g.minimap, size: g.minimapSize, rotate: g.minimapRotate },
      });
    }
    const bd = brainX.overlayOn ? brainX.current : null;
    brainFx.update(bd, bd ? renderer.playerPos(bd.id, brainFeet) : null, (id) => renderer.playerPos(id, brainTmp), now / 1000);
    input.applyKick(dt);
    // Sights: right mouse with a gun, not while reloading (the sim agrees). Zoom slows mouse look to match.
    const adsWant = !!me?.alive && !spectating && input.ads && me.equipped !== 'fists' && me.reloadUntil === 0;
    if (adsWant && !adsWas) audio.local('ads');
    adsWas = adsWant;
    fpv.setAds(adsWant, dt);
    input.lookScale = me && me.equipped !== 'fists' ? 1 / (1 + (WEAPONS[me.equipped].adsZoom - 1) * fpv.adsK) : 1;
    // Sniper scope sway (scopeSway.ts): less standing still.
    const swayV = predicting ? predicted.vel : me?.vel;
    scopeSway.step(dt, !!me && adsWant && me.equipped === 'sniper' && fpv.adsK > 0.9, swayV ? Math.hypot(swayV.x, swayV.z) : 0);
    if (scopeSway.dYaw !== 0 || scopeSway.dPitch !== 0) input.nudge(scopeSway.dYaw, scopeSway.dPitch);
    probe.lap(S.camera);
    if (me && !spectating && renderer.playerPos(humanId, feet)) {
      lastRendered = { x: feet.x, y: feet.y, z: feet.z };
      // Cameras follow a vertically smoothed feet position (steps/ramps/corrections don't jolt the
      // view); look angles are applied raw.
      const view = viewFeet.set(feet.x, eyeY.update(feet.y, predicting ? predicted.vel.y : null, dt), feet.z);
      if (!fpv.updateCamera(view, input.yaw, input.pitch, me, humanId)) camera.update(view, input.yaw, input.pitch, dt);
      probe.lap(S.camera);

      // Build ghost (holding a piece): where the crosshair points (or a nearby snap spot), validated
      // locally every frame against the predictor's world with the sim's own rules.
      input.held = me.hotbar[input.selected] ?? null;
      const buildKind = input.buildKind;
      if (buildKind && me.alive && predictor) {
        const cam = renderer.camera;
        cam.getWorldDirection(aimDir);
        aim = buildAim.update({
          physics: predictor.world, kind: buildKind,
          ray: { eye: { x: cam.position.x, y: cam.position.y, z: cam.position.z }, dir: { x: aimDir.x, y: aimDir.y, z: aimDir.z } },
          player: { x: feet.x, y: feet.y, z: feet.z }, yaw: input.yaw, buildRot: input.buildRot, free: input.free,
          // predicted pieces too: a held place keeps building along the aim instead of re-aiming at the same spot
          humanId, pieces: (latest ?? snap!).pieces.concat(builds.pieces), islands: map, myIsland: me.island,
        });
        const meLatest = latest?.players.find((p) => p.id === humanId) ?? me;
        if (piecesLeft(meLatest, buildKind) <= 0) { aim.ok = false; aim.reason = 'none left'; aim.req = null; }
        const snapKey = aim.tag === 'aim' ? '' : `${aim.tag}${aim.ghost.x.toFixed(1)}${aim.ghost.z.toFixed(1)}`;
        if (snapKey && snapKey !== lastSnapKey && aim.ok) audio.ui('tick', 0.15);
        lastSnapKey = snapKey;
        renderer.setGhost(buildKind, aim.ghost, aim.rotY, aim.ok, aim.ok ? aim.anchor : null);
        if (input.clickHeld || now - placeWantedAt < 350) tryPlace();
      } else {
        renderer.setGhost(null);
        aim = null;
      }
      // Spike trap ghost: floor or wall under the crosshair, validated locally with the sim's rules.
      if (input.held === 'trap' && me.alive && predictor) {
        const cam = renderer.camera;
        cam.getWorldDirection(aimDir);
        const req = trapAim(predictor.world, { x: cam.position.x, y: cam.position.y, z: cam.position.z }, { x: aimDir.x, y: aimDir.y, z: aimDir.z },
          input.yaw + input.buildRot, CLIENT_REACH + 4);
        const meLatest = latest?.players.find((p) => p.id === humanId) ?? me;
        const traps = (latest ?? snap)?.traps ?? [];
        const mine = traps.filter((t) => t.owner === humanId).length;
        const v = req ? validateTrap(predictor.world, req, { x: feet.x, y: feet.y, z: feet.z }, traps) : null;
        const why = !req ? 'nothing in reach' : meLatest.inv.traps <= 0 ? 'none left' : mine >= TRAP.maxPerPlayer ? `max ${TRAP.maxPerPlayer} out` : v && !v.ok ? v.reason : null;
        const ok = !!v?.ok && why === null && now - trapSentAt > 400;
        trapAimOk = { ok, reason: why };
        const shown = v?.ok ? { pos: v.pos, rotY: v.rotY, wall: v.wall } : req;
        renderer.setTrapGhost(shown, ok);
        input.trapReq = ok && v?.ok ? { pos: v.pos, rotY: v.rotY, wall: v.wall } : null;
      } else {
        renderer.setTrapGhost(null);
        input.trapReq = null;
        trapAimOk = null;
      }
      // Sentry turret ghost + range ring: a floor under the crosshair on my own island, validated with the sim's rules.
      if (input.held === 'turret' && me.alive && predictor) {
        const cam = renderer.camera;
        cam.getWorldDirection(aimDir);
        const req = turretAim(predictor.world, { x: cam.position.x, y: cam.position.y, z: cam.position.z }, { x: aimDir.x, y: aimDir.y, z: aimDir.z },
          input.yaw + input.buildRot, CLIENT_REACH + 4);
        const meLatest = latest?.players.find((p) => p.id === humanId) ?? me;
        const turrets = (latest ?? snap)?.turrets ?? [];
        const v = req ? validateTurret(predictor.world, req, { x: feet.x, y: feet.y, z: feet.z }, map[meLatest.island], turrets) : null;
        const why = !req ? 'nothing in reach' : (meLatest.inv.turrets ?? 0) <= 0 ? 'none left' : v && !v.ok ? v.reason : null;
        const ok = !!v?.ok && why === null && now - turretSentAt > 600;
        turretAimOk = { ok, reason: why };
        renderer.setTurretGhost(v?.ok ? { pos: v.pos, rotY: v.rotY } : req, ok);
        input.turretReq = ok && v?.ok ? { pos: v.pos, rotY: v.rotY } : null;
      } else {
        renderer.setTurretGhost(null);
        input.turretReq = null;
        turretAimOk = null;
      }
    }
    probe.lap(S.build);

    // What I see beyond the snapshot (ghost, open panel), for anyone spectating me: on change, at most 4 Hz.
    if (backend.sendView && now >= nextViewAt) {
      const vs = hud.viewState();
      const gk = !spectating && aim && input.buildMode ? (me?.hotbar[input.selected] ?? null) : null;
      const v: ViewExtras = {
        ghost: aim && gk && aim.ghost ? { kind: gk as PieceKind, x: Math.round(aim.ghost.x * 100) / 100, y: Math.round(aim.ghost.y * 100) / 100, z: Math.round(aim.ghost.z * 100) / 100, rotY: Math.round(aim.rotY * 1000) / 1000, ok: aim.ok } : null,
        panel: vs.panel, hover: vs.hover,
      };
      const sig = JSON.stringify(v);
      if (sig !== lastViewSig) { lastViewSig = sig; nextViewAt = now + 250; backend.sendView(v); }
    }
    probe.lap(S.net);
    // Spectating: the sim ignores a dead player anyway; an alive winner flying around must not act either.
    if (spectating) sample = { ...NO_INPUT, yaw: me?.yaw ?? input.yaw, pitch: me?.pitch ?? input.pitch, select: input.selected };
    else if (me?.alive && !fpv.isActive) { // first person: the eye ray already is the crosshair ray
      // Aim the sim's eye ray (from the player's head) at whatever is under the crosshair; the camera
      // sits over the shoulder, so the raw look angles would shoot ~0.6 m right of the crosshair.
      // Targets nearer than the head itself would flip the aim backwards, so clamp just past the eye.
      const ex = feet.x, ey = feet.y + PLAYER.eyeHeight, ez = feet.z;
      const target = camera.aimPoint(renderer.aimTargets(), AIM_RANGE, new THREE.Vector3(ex, ey, ez));
      const dx = target.x - ex, dy = target.y - ey, dz = target.z - ez;
      const camYaw = sample.yaw;
      sample.yaw = Math.atan2(-dx, -dz);
      sample.pitch = Math.atan2(dy, Math.hypot(dx, dz));
      Object.assign(sample, moveForAim(sample.moveX, sample.moveZ, camYaw, sample.yaw));
    }
    if (sample.fire && me?.alive && !spectating) predictShot(sample.yaw, sample.pitch);
    // Grapple aim marker: where the hook would bite with this frame's aim (the sim's own rule, grappleAim.ts).
    const hookHeld = !spectating && !!me?.alive && me.hotbar[input.selected] === 'grapple' && (me.inv.grapples ?? 0) > 0 && (!me.hook || me.hook.st === 3) && !me.mv?.pull;
    if (hookHeld && predictor && lastRendered) {
      const st = latest ?? snap!, t = simNow();
      grappleMarker.update(predictor.world, hookRange, st.waterY, me!, lastRendered, sample.yaw, sample.pitch, st.players, t, t >= (me!.hookReadyAt ?? 0), renderer.camera, seenAt);
    } else grappleMarker.hide();
    // Throw preview: charging a grenade / smoke / flash shows the sim's own predicted arc and where it goes off,
    // from the angles actually sent (aimed at the crosshair point above); a release before the next frame throws
    // with exactly this charge (throwCharge.ts).
    const charge = input.showCharge();
    const throwShown = charge >= 0 && !!input.chargeKind && !!me?.alive && !spectating && !!predictor;
    if (throwShown) {
      thrower.id = humanId; thrower.pos.x = feet.x; thrower.pos.y = feet.y; thrower.pos.z = feet.z;
      thrower.yaw = sample.yaw; thrower.pitch = Math.max(-1.4, Math.min(1.4, sample.pitch)); // the sim clamps (match.ts MAX_PITCH)
      renderer.throwArc.update(predictor!.world, thrower, input.chargeKind!, charge, renderer.camera.position);
    } else renderer.throwArc.hide();
    hud.setThrowCharge(throwShown ? charge : -1);
    fpv.setThrow(throwShown ? charge : -1, input.thrownAt);
    probe.lap(S.build);
    // Lag compensation: tell the host which moment of everyone else we were looking at when we fired.
    const viewT = renderer.renderTime;
    if ((sample.fire || sample.grapple) && viewT !== null) sample.viewT = viewT;
    // Camera mode rides along (cosmetic): spectators watching us see through the same camera.
    sample.view = fpv.mode === 'first' ? 1 : 0;
    if (backend.inputHz === null) { backend.input(sample, unsent); unsent = []; }
    else {
      // Network: send at a fixed rate; taps between sends are accumulated, never lost.
      sendAcc.push(sample);
      if (snap && now >= nextSendAt) {
        // Redundancy: re-send the last few commands too (the host's MoveQueue drops seqs it has), so a
        // late or lost input message doesn't cost a movement step on links that drop.
        const cmds = [...sentTail, ...unsent].slice(-MAX_CMDS_PER_MSG);
        backend.input(sendAcc.take(), cmds);
        sentTail = cmds.slice(-REDUNDANT_CMDS);
        unsent = [];
        nextSendAt = Math.max(nextSendAt + 1000 / backend.inputHz, now - 1000 / backend.inputHz);
      }
    }
    const cp = renderer.camera.position;
    // Following someone: compass and hit arcs from their position and facing.
    const vId = spectator.following;
    const vMotion = vId !== null ? renderer.playerMotion(vId, viewMotion) : null;
    if (vMotion) {
      qol.frame(vMotion.yaw, { x: vMotion.pos.x, z: vMotion.pos.z }, snap);
      damageFx.frame(renderer.camera, vMotion.yaw, vMotion.pos, (id) => renderer.playerPos(id, fxPos));
    } else {
      qol.frame(input.yaw, me?.alive && !spectating ? { x: feet.x, z: feet.z } : { x: cp.x, z: cp.z }, snap);
      damageFx.frame(renderer.camera, input.yaw, me?.alive ? feet : null, (id) => renderer.playerPos(id, fxPos));
    }
    // Smoke fog + flashbang white-out (and its ringing ears) for whoever's eyes we see through; not over the killcam's
    // replay camera, which isn't anyone's eyes.
    let blind: PlayerState['blind'];
    if (snap && !kc) { const vid = spectator.following ?? humanId; for (const p of snap.players) if (p.id === vid) { blind = p.blind; break; } }
    const flashA = flashAlpha(blind, simNow());
    screenFx.frame(kc ? 0 : renderer.smokeFog, flashA, blind ? blind.at : null, settings.get().gameplay.reducedFlash, renderer.lightTone);
    audio.flashed(flashA);
    // First-person camera bob: our own (predicted) ground speed, or the spectated player's when watching from their eyes.
    let bobSpeed = -1;
    if (fpv.isActive && me && !spectating) {
      const v = predicting ? predicted.vel : me.vel;
      bobSpeed = Math.abs(v.y) < 0.8 ? Math.hypot(v.x, v.z) : 0;
    } else if (spectating && spectator.firstPerson && vMotion) {
      bobSpeed = Math.abs(vMotion.vel.y) < 0.8 ? Math.hypot(vMotion.vel.x, vMotion.vel.z) : 0;
    }
    fpv.applyShake(dt, bobSpeed); // visual only: the aim ray above was taken without it
    {
      // Landing dip + hit flinch for whoever's eyes (or shoulder) we're on; not over the killcam's replay camera.
      const vy = kc ? NaN : spectating ? (vMotion ? vMotion.vel.y : NaN) : me?.alive ? (predicting ? predicted.vel.y : me.vel.y) : NaN;
      if (kc) camFeel.reset();
      else { const g = settings.get().gameplay; camFeel.frame(dt, renderer.camera, vy, renderer.camera.rotation.y, g.screenShake, g.cameraBob); }
    }
    probe.lap(S.hudFx);
    if (!warmLoop.paused && !warmLoop.compiling) {
      warmLoop.before?.();
      renderer.blur.ctx = kc ? 'killcam' : spectating ? 'spectate' : 'play'; // motion blur per context (Settings → Video)
      probe.skip();
      renderer.render(input.yaw);
      fpv.render(spectating ? undefined : me, input.yaw, input.pitch, dt, predicting ? predicted.vel : undefined, simNow());
      probe.lap(S.viewmodel);
      renderer.captureInfo();
      const subT = performance.now();
      const queued = gpuQueue.submitted(subT);
      if (paceLog) paceLog.sub.push(now, subT);
      const gpuDone = () => { const t = performance.now(); queued(t); gpuDoneT.push(t); if (gpuDoneT.length > 600) gpuDoneT.shift(); if (paceLog) paceLog.done.push(subT, t); };
      (renderer.gpu.backend as { device?: { queue: { onSubmittedWorkDone(): Promise<void> } } }).device?.queue.onSubmittedWorkDone().then(gpuDone, gpuDone);
      if (input.lookEventT !== null) { latency.drawn(input.lookEventT); input.lookEventT = null; }
      if (warmLoop.left > 0 && --warmLoop.left === 0) { warmLoop.before = null; warmLoop.done?.(); }
    }
    audio.frame(renderer.camera);
    audio.rockets(renderer.gunFx.liveRockets());
    audio.fires(renderer.world.fire.burning());
    probe.lap(S.audio);
    if (warmed && !revealed) {
      framesAfterWarm++;
      loading.progress('frames', framesAfterWarm / WARM_FRAMES);
      if (framesAfterWarm >= WARM_FRAMES) reveal();
    }
    if (probe.on) probe.end(renderer.info());
    workMs.push(performance.now() - now);
    if (workMs.length > 600) workMs.shift();
    if (running) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  scope.end();

  return {
    destroy() {
      if (!running) return;
      running = false;
      offSettings(); offBattery(); window.removeEventListener('blur', onBlur); window.removeEventListener('keydown', onInput, true); window.removeEventListener('pointerdown', onInput, true); document.removeEventListener('pointerlockchange', onLock); window.removeEventListener('focus', onFocus);
      clearTimeout(revealTimer);
      if (!revealed) { revealed = true; void loading.hide(); }
      input.enabled = false;
      chat.enabled = false;
      chat.close();
      if (document.pointerLockElement) document.exitPointerLock();
      backend.close();
      app.classList.remove('replay-mode');
      document.body.classList.remove('brain-x-open');
      setCine(false);
      scope.dispose(); // listeners + every element this game added (canvas, HUD, chat, overlays)
      // Dispose only once a shader compile still running (the match was left during its warm-up, e.g. a host tab in
      // the background) has settled: disposing under it made it build pipelines against freed targets (hundreds of
      // "Async render pipeline creation failed … depthStencil format undefined" errors on Rematch / Play again).
      void mods.warmup.compileSettled(renderer.gpu).then(() => renderer.gpu.dispose());
      console.info('[game] torn down');
    },
  };
}

/** First load: branded loading screen (already painted by index.html) → styles + fonts → menu → fade; then preload the game. */
async function boot() {
  const loading = loadingOverlay();
  if (DEBUG) (window as unknown as { __faefightLoading: unknown }).__faefightLoading = {
    visible: () => loading.visible,
    events: () => loading.events,
    screen: loading, // screenshots drive it directly (tests/visual/settingsShots.mjs)
  };
  if (telemetryEnabled()) { installErrorReporting(); installReplayUploads(); }
  if (isMobileDevice(currentDevice())) {
    // Phones and tablets: a card instead of the game, and nothing of the game is loaded.
    console.info('[main] mobile device: showing the computer-only card');
    void loading.hide();
    showComputerOnly(app);
    return;
  }
  loading.show('boot', { styles: 1, fonts: 1, menu: 1 });
  applyDocumentSettings();
  loading.progress('styles', 1);
  // System fonts only, but wait for them (bounded) so the menu never reflows after it appears.
  await Promise.race([document.fonts?.ready, new Promise((r) => setTimeout(r, 1500))]).catch(() => {});
  loading.progress('fonts', 1);
  showMenu();
  loading.progress('menu', 1);
  const q = new URLSearchParams(location.search);
  if (q.get('watch') === '1') {
    // Link straight into a bot match in cinematic mode (also the e2e entry point).
    void loading.hide();
    const diff = (['easy', 'medium', 'hard', 'pro'] as const).find((x) => x === q.get('diff')) ?? WATCH_DEFAULT.difficulty;
    const menuEl = document.querySelector<HTMLElement>('.menu');
    if (!menuEl) throw new Error('watch link: the menu is missing');
    watchBots(diff, Number(q.get('bots')) || WATCH_DEFAULT.count, storedMapChoice(), menuEl).catch((err) => console.error('[main] failed to start watch bots', err));
  } else {
    audio.titleAmbience(true);
    // The title backdrop (title/backdrop.ts) starts once the menu is revealed, so it never competes with the menu's
    // bytes; the harbor fades in behind the menu when its first frame plays.
    void loading.hide({ into: '.menu h1' }).then(() => { firstLaunchHowTo(); void startTitle((cam) => audio.frame(cam)); });
  }
  preloadGame();
}

boot().catch((err) => {
  console.error('[main] boot failed', err);
  if (isMobileDevice(currentDevice())) showComputerOnly(app); else showMenu();
});
