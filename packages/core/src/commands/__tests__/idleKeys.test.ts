import { describe, it, expect } from 'vitest';
import { decideIdleEsc, rightAlignedHint, ESC_CLEAR_WINDOW_MS, ESC_CLEAR_HINT } from '../idleKeys.js';

describe('decideIdleEsc (what Esc does at an idle box)', () => {
  const table: Array<[string, Parameters<typeof decideIdleEsc>[0], string]> = [
    ['a menu is open: close it, keep the text', { hasText: true, menuOpen: true, lastHintMs: 0, nowMs: 5000 }, 'close-menu'],
    ['a menu is open and the box is empty', { hasText: false, menuOpen: true, lastHintMs: 0, nowMs: 5000 }, 'close-menu'],
    ['nothing open, empty box: nothing', { hasText: false, menuOpen: false, lastHintMs: 0, nowMs: 5000 }, 'none'],
    ['first Esc with text: only the hint', { hasText: true, menuOpen: false, lastHintMs: 0, nowMs: 5000 }, 'hint'],
    ['second Esc 300 ms later: clear', { hasText: true, menuOpen: false, lastHintMs: 5000, nowMs: 5300 }, 'clear'],
    ['second Esc just inside the window: clear', { hasText: true, menuOpen: false, lastHintMs: 5000, nowMs: 5000 + ESC_CLEAR_WINDOW_MS - 1 }, 'clear'],
    ['second Esc after the window: a new hint', { hasText: true, menuOpen: false, lastHintMs: 5000, nowMs: 5000 + ESC_CLEAR_WINDOW_MS }, 'hint'],
    ['Esc after Tab-completing a command: text stays (bug B04)', { hasText: true, menuOpen: false, lastHintMs: 0, nowMs: 100 }, 'hint'],
  ];
  for (const [name, st, want] of table) it(name, () => expect(decideIdleEsc(st)).toBe(want));
});

describe('rightAlignedHint', () => {
  it('right-aligns inside the width', () => {
    const l = rightAlignedHint(ESC_CLEAR_HINT, 40); expect(l.length).toBe(39); expect(l.endsWith(ESC_CLEAR_HINT)).toBe(true);
  });
  it('empty when it does not fit', () => expect(rightAlignedHint(ESC_CLEAR_HINT, 10)).toBe(''));
});
