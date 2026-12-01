import { describe, expect, it } from 'vitest';
import { throttleHintText } from '../../src/client/fpsHint';

const MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const WIN_EDGE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0';
const MAC_SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15';

describe('fps throttle hint text', () => {
  it('Chrome on a Mac: Energy Saver path plus macOS Low Power', () => {
    const t = throttleHintText(MAC_CHROME);
    expect(t.title).toMatch(/Chrome/);
    expect(t.body).toMatch(/Settings → Performance → Energy Saver/);
    expect(t.body).toMatch(/Low Power/);
  });
  it('Edge: efficiency mode, no Mac line on Windows', () => {
    const t = throttleHintText(WIN_EDGE);
    expect(t.title).toMatch(/Edge/);
    expect(t.body).not.toMatch(/Mac/);
  });
  it('other browsers: generic', () => {
    expect(throttleHintText(MAC_SAFARI).title).toMatch(/browser/);
  });
});
