import { describe, it, expect } from 'vitest';
import { renderCompactHeader, renderSplashScreen } from './SplashScreen.js';

const strip = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

describe('version on the boot banner and /about', () => {
  it('compact header shows the version next to the model, once', () => {
    const out = strip(renderCompactHeader({ model: 'm-1', cwd: '/w', version: 'nexus-cortex 9.9.9' }));
    expect(out).toContain('m-1 · nexus-cortex 9.9.9 · /w');
    expect(out.split('nexus-cortex 9.9.9').length - 1).toBe(1);
  });
  it('compact header is unchanged without a version', () => {
    expect(strip(renderCompactHeader({ model: 'm-1', cwd: '/w' }))).toContain('m-1 · /w');
  });
  it('the full splash (/about) prints the version, and nothing extra without one', () => {
    expect(strip(renderSplashScreen(100, 'fuzzy', 'nexus-cortex 9.9.9'))).toContain('nexus-cortex 9.9.9');
    expect(strip(renderSplashScreen(100, 'neon', 'nexus-cortex 9.9.9'))).toContain('nexus-cortex 9.9.9');
    expect(strip(renderSplashScreen(100, 'fuzzy'))).not.toContain('nexus-cortex');
  });
});
