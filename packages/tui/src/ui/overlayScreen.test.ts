import { describe, it, expect, afterEach, vi } from 'vitest';
import { inOverlayScreen } from './overlayScreen.js';

const realWrite = process.stdout.write;
const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
afterEach(() => {
  process.stdout.write = realWrite;
  if (tty) Object.defineProperty(process.stdout, 'isTTY', tty); else delete (process.stdout as any).isTTY;
  vi.restoreAllMocks();
});

function capture(isTTY: boolean) {
  const out: string[] = [];
  Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });
  (process.stdout as any).write = (c: any) => { out.push(String(c)); return true; };
  return out;
}

describe('inOverlayScreen', () => {
  it('enters and leaves the alternate screen around the overlay, and returns its result', async () => {
    const out = capture(true);
    const r = await inOverlayScreen(async () => { out.push('<overlay>'); return 42; });
    expect(r).toBe(42);
    const all = out.join('');
    expect(all.indexOf('\x1b[?1049h')).toBeLessThan(all.indexOf('<overlay>'));
    expect(all.indexOf('\x1b[?1049l')).toBeGreaterThan(all.indexOf('<overlay>'));
  });

  it('leaves the alternate screen when the overlay throws', async () => {
    const out = capture(true);
    await expect(inOverlayScreen(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(out.join('')).toContain('\x1b[?1049l');
  });

  it('writes nothing when stdout is not a terminal', async () => {
    const out = capture(false);
    await inOverlayScreen(async () => 1);
    expect(out.join('')).toBe('');
  });
});
