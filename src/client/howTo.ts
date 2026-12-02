import { LIFECYCLE, ROCKET } from '../sim/constants';
import { ACTIONS, activeKeymap, bindingLabel, type Action } from './keymap';

/** "How to play" card: the match loop in eight one-line steps, plus the controls (from the live keymap, so rebinding shows).
 * Opened from the menu, and once on a first launch. */

const svg = (body: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

const ICON = {
  goal: svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>'),
  cash: svg('<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>'),
  bridge: svg('<path d="M2 16h20M4 16v4M20 16v4M2 12c4 0 6-4 10-4s6 4 10 4M7 12v4M12 8v8M17 12v4"/>'),
  seal: svg('<path d="M4 21V9l8-6 8 6v12z"/><path d="M9 21v-6h6v6"/><path d="M9 15l6 6M15 15l-6 6"/>'),
  skull: svg('<path d="M12 3a8 8 0 0 0-5 14.2V20h10v-2.8A8 8 0 0 0 12 3z"/><circle cx="9" cy="11" r="1.6"/><circle cx="15" cy="11" r="1.6"/><path d="M10 20v-2M14 20v-2"/>'),
  timer: svg('<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2.5M9 2h6"/>'),
  rocket: svg('<path d="M12 2c3 2.5 4 6 4 10v4H8v-4c0-4 1-7.5 4-10z"/><path d="M8 13l-3 3v3h3M16 13l3 3v3h-3M10 20l2 2 2-2"/>'),
  storm: svg('<path d="M6 15a4 4 0 0 1 .6-8A6 6 0 0 1 18 8a3.5 3.5 0 0 1 0 7"/><path d="M13 12l-3 5h4l-3 5"/>'),
};

function steps(): { icon: keyof typeof ICON; title: string; text: string }[] {
  const e = bindingLabel(activeKeymap(), 'interact');
  return [
    { icon: 'goal', title: 'The goal', text: 'Seal every enemy bunker, then eliminate them. Last one standing wins.' },
    { icon: 'cash', title: 'Cash and shop', text: `Press ${e} to collect cash at your generator. Shop: guns, smoke, flashbangs, sentry turrets.` },
    { icon: 'bridge', title: 'Cross over', text: 'Lay scaffolds toward an enemy island; a grappling hook only spans the last gap.' },
    { icon: 'rocket', title: 'Rocket jump', text: `Fire a rocket at your feet to launch high: ${ROCKET.selfDmgMax} damage at most, soft landing.` },
    { icon: 'seal', title: 'Seal their bunker', text: 'Plug all 3 doorways of their bunker while they are dead or outside it.' },
    { icon: 'skull', title: 'Respawn', text: `Respawn takes ${LIFECYCLE.respawnSec} s; die with your bunker sealed and you are out for good.` },
    { icon: 'timer', title: 'Sealed in yourself?', text: `Sealed while dead? Respawn trapped: ${LIFECYCLE.breakoutSec} seconds to blast out with a charge from your floor vault.` },
    { icon: 'storm', title: 'Sudden death', text: 'Doorways barred, no respawns, the storm closes in, and survivors glow through walls.' },
  ];
}

/** Controls column: keycaps per action, first binding of each (follows rebinding). */
function controls(): { id: string; keys: string[]; label: string }[] {
  const k = (a: Action) => bindingLabel(activeKeymap(), a).split(' / ')[0];
  const slots = ACTIONS.filter((a) => a.group === 'Hotbar').map((a) => k(a.id));
  const slotText = slots.join('') === '123456789' ? '1–9' : slots.join(' ');
  return [
    { id: 'move', keys: (['forward', 'left', 'back', 'right'] as Action[]).map(k), label: 'Move' },
    { id: 'sprint', keys: [k('sprint')], label: 'Sprint' },
    { id: 'jump', keys: [k('jump')], label: 'Jump' },
    { id: 'fire', keys: ['Click'], label: 'Fire / place / throw' },
    { id: 'aim', keys: [k('aim')], label: 'Aim' },
    { id: 'reload', keys: [k('reload')], label: 'Reload' },
    { id: 'interact', keys: [k('interact')], label: 'Interact / shop' },
    { id: 'slots', keys: [slotText, 'Wheel'], label: 'Pick hotbar slot' },
    { id: 'drop', keys: [k('drop')], label: `Drop (Ctrl/Shift+${k('drop')}: stack)` },
    { id: 'inventory', keys: [k('inventory')], label: 'Drag to reorder hotbar' },
    { id: 'rotate', keys: [k('rotateLeft'), k('rotateRight')], label: 'Rotate piece' },
    { id: 'freePlace', keys: [k('freePlace')], label: 'Free-place (hold)' },
    { id: 'scoreboard', keys: [k('scoreboard')], label: 'Scoreboard (hold)' },
    { id: 'map', keys: [k('map')], label: 'Big map' },
    { id: 'chat', keys: [k('chat')], label: 'Chat' },
    { id: 'emote', keys: [k('emote')], label: 'Emotes (hold)' },
    { id: 'camera', keys: [k('camera')], label: 'First person' },
    { id: 'mute', keys: [k('mute')], label: 'Mute' },
    // every binding (F3 and `): on a Mac F3 is Mission Control. Settings → Video → Performance stats has the same toggle.
    { id: 'fps', keys: bindingLabel(activeKeymap(), 'fps').split(' / '), label: 'FPS (+Shift: perf detail)' },
  ];
}

let open: HTMLElement | null = null;

export function openHowTo(onClose?: () => void) {
  if (open) return;
  const overlay = document.createElement('div');
  overlay.className = 'howto-overlay';
  overlay.dataset.testid = 'how-to-play';
  const card = document.createElement('div');
  card.className = 'howto glass';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'How to play');
  const title = document.createElement('div');
  title.className = 'howto-title';
  title.textContent = 'How to play';
  const list = document.createElement('ol');
  list.className = 'howto-steps';
  for (const s of steps()) {
    const li = document.createElement('li');
    const icon = document.createElement('span');
    icon.className = `howto-icon i-${s.icon}`;
    icon.innerHTML = ICON[s.icon]; // constant SVG markup
    const body = document.createElement('div');
    const t = document.createElement('div');
    t.className = 'howto-step-title';
    t.textContent = s.title;
    const p = document.createElement('div');
    p.className = 'howto-step-text';
    p.textContent = s.text;
    body.append(t, p);
    li.append(icon, body);
    list.append(li);
  }
  const keys = document.createElement('div');
  keys.className = 'howto-controls';
  keys.dataset.testid = 'how-to-controls';
  const keysTitle = document.createElement('div');
  keysTitle.className = 'howto-step-title';
  keysTitle.textContent = 'Controls';
  keys.append(keysTitle);
  for (const c of controls()) {
    const row = document.createElement('div');
    row.className = 'howto-key';
    row.dataset.testid = `how-to-key-${c.id}`;
    const caps = document.createElement('span');
    caps.className = 'howto-caps';
    for (const label of c.keys) {
      const cap = document.createElement('kbd');
      cap.textContent = label;
      caps.append(cap);
    }
    const what = document.createElement('span');
    what.className = 'howto-key-label';
    what.textContent = c.label;
    row.append(caps, what);
    keys.append(row);
  }
  const body = document.createElement('div');
  body.className = 'howto-body';
  body.append(list, keys);
  const done = document.createElement('button');
  done.className = 'btn primary howto-done';
  done.textContent = 'Got it';
  done.dataset.testid = 'how-to-close';
  card.append(title, body, done);
  overlay.append(card);
  document.body.append(overlay);
  open = overlay;
  const close = () => {
    if (open !== overlay) return;
    open = null;
    removeEventListener('keydown', onKey, true);
    overlay.remove();
    onClose?.();
  };
  const onKey = (e: KeyboardEvent) => { if (e.code === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  addEventListener('keydown', onKey, true);
  done.onclick = close;
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
  done.focus();
}
