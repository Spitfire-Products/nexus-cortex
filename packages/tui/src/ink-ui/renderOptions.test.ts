import { describe, it, expect } from 'vitest';
import { tuiRenderOptions, incrementalRenderingSafe, installedInkVersion } from './renderOptions.js';

describe('tuiRenderOptions', () => {
  it('Ink must not exit on Ctrl+C by itself: the app interrupts a running turn first', () => {
    expect(tuiRenderOptions({} as any).exitOnCtrlC).toBe(false);
  });
  it('keeps the render levers', () => {
    expect(tuiRenderOptions({} as any, '6.5.0')).toMatchObject({ incrementalRendering: true, maxFps: 20 });
    expect(tuiRenderOptions({ CORTEX_TUI_INCREMENTAL_RENDER: 'false', CORTEX_TUI_MAX_FPS: '0' } as any)).toMatchObject({ incrementalRendering: false, maxFps: 0 });
  });
  it('changed-lines rendering is on by default only for an Ink version that redraws the live region in place', () => {
    expect(incrementalRenderingSafe('6.5.0')).toBe(true);
    expect(incrementalRenderingSafe('6.8.0')).toBe(false); // stacks spinner / composer rows (one row low per rewrite)
    expect(incrementalRenderingSafe('7.1.1')).toBe(false);
    expect(incrementalRenderingSafe(undefined)).toBe(false);
    expect(tuiRenderOptions({} as any, '6.8.0').incrementalRendering).toBe(false);
    expect(tuiRenderOptions({} as any, '').incrementalRendering).toBe(false);
  });
  it('an explicit lever value wins over the version check', () => {
    expect(tuiRenderOptions({ CORTEX_TUI_INCREMENTAL_RENDER: 'true' } as any, '6.8.0').incrementalRendering).toBe(true);
    expect(tuiRenderOptions({ CORTEX_TUI_INCREMENTAL_RENDER: 'false' } as any, '6.5.0').incrementalRendering).toBe(false);
  });
  it('reads the installed Ink version', () => {
    expect(installedInkVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
