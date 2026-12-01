/**
 * Dismissible hint shown when the browser throttles frames to 30 Hz (refresh.ts RafThrottle): the game can't lift
 * that itself, so it says where the setting is. Once per page load; × dismisses it, and it fades
 * out by itself after HINT_MS. Lives on document.body above the pause menu so it can be dismissed with the cursor free.
 */
const HINT_MS = 30_000;
let shown = false;

/** The hint's text for this browser / OS (pure: tests/client/fpsHint.test.ts). */
export function throttleHintText(ua: string): { title: string; body: string } {
  const mac = /Mac OS X|Macintosh/.test(ua);
  const chrome = /Chrome\//.test(ua) && !/Edg\//.test(ua);
  const edge = /Edg\//.test(ua);
  const os = mac ? ' On a Mac, also check System Settings → Battery → Energy Mode → On battery: not Low Power.' : '';
  if (chrome) return { title: 'Chrome is limiting the game to 30 fps', body: `Chrome's Energy Saver caps pages at 30 fps (by default when unplugged or the battery is low). Turn it off in Chrome Settings → Performance → Energy Saver, then reload.${os}` };
  if (edge) return { title: 'Edge is limiting the game to 30 fps', body: `Edge's efficiency mode caps pages at 30 fps. Turn it off in Edge Settings → System and performance → Efficiency mode, then reload.${os}` };
  return { title: 'Your browser is limiting the game to 30 fps', body: `Frames arrive at a steady 30 fps while the game has headroom: a browser or system power saver is capping them. Turn it off (or plug in) for full frame rate.${os}` };
}

export function showFpsThrottleHint() {
  if (shown || typeof document === 'undefined') return;
  shown = true;
  const { title, body } = throttleHintText(navigator.userAgent);
  const box = document.createElement('div');
  box.className = 'fps-hint';
  box.dataset.testid = 'fps-throttle-hint';
  box.setAttribute('role', 'status');
  const b = document.createElement('b');
  b.textContent = title;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '×';
  close.setAttribute('aria-label', 'Dismiss');
  close.dataset.testid = 'fps-throttle-hint-close';
  box.append(b, document.createTextNode(body), close);
  const done = () => { clearTimeout(timer); box.remove(); };
  close.addEventListener('click', done);
  const timer = setTimeout(done, HINT_MS);
  document.body.append(box);
}
