import React from 'react';
import { describe, it, expect } from 'vitest';
import { render } from 'ink-testing-library';
import { ConfigMenuForTest, configMenuFilter } from './InkConfigMenu.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('config menu filter', () => {
  it('keeps every character of a fast burst (keys arriving before a re-render)', async () => {
    const { stdin, lastFrame, unmount } = render(<ConfigMenuForTest onClose={() => {}} projectPath="." />);
    await wait(150);
    for (const ch of 'model') stdin.write(ch);          // five keys in one tick: no render in between
    await wait(200);
    expect(lastFrame()).toContain('Filter: model');
    expect(configMenuFilter.open).toBe(true);
    stdin.write('\u001B');                               // first Esc clears the filter, the menu stays
    await wait(200);
    expect(lastFrame()).not.toContain('Filter: model');
    expect(lastFrame()).toContain('Configuration Settings');
    expect(configMenuFilter.open).toBe(false);
    unmount();
  });

  it('a chunk that arrives as one write is kept whole', async () => {
    const { stdin, lastFrame, unmount } = render(<ConfigMenuForTest onClose={() => {}} projectPath="." />);
    await wait(150);
    stdin.write('ment'); stdin.write('or');
    await wait(200);
    expect(lastFrame()).toContain('Filter: mentor');
    unmount();
  });
});
