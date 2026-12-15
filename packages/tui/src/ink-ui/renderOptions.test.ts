import { describe, it, expect } from 'vitest';
import { tuiRenderOptions } from './renderOptions.js';

describe('tuiRenderOptions', () => {
  it('Ink must not exit on Ctrl+C by itself: the app interrupts a running turn first', () => {
    expect(tuiRenderOptions({} as any).exitOnCtrlC).toBe(false);
  });
  it('keeps the render levers', () => {
    expect(tuiRenderOptions({} as any)).toMatchObject({ incrementalRendering: true, maxFps: 20 });
    expect(tuiRenderOptions({ CORTEX_TUI_INCREMENTAL_RENDER: 'false', CORTEX_TUI_MAX_FPS: '0' } as any)).toMatchObject({ incrementalRendering: false, maxFps: 0 });
  });
});
