import { describe, it, expect } from 'vitest';
import { SlashCommandAutocomplete } from './SlashCommandAutocomplete.js';
import { stringCells } from './cellWidth.js';

// eslint-disable-next-line no-control-regex
const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

describe('slash command popup width', () => {
  const withColumns = async (cols: number) => {
    const saved = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
    Object.defineProperty(process.stdout, 'columns', { value: cols, configurable: true });
    try {
      const ac = new SlashCommandAutocomplete(8);
      await ac.update('/');
      ac.setLayout(50, 5);
      return Math.max(...ac.render().map((l) => stringCells(plain(l))));
    } finally {
      if (saved) Object.defineProperty(process.stdout, 'columns', saved); else delete (process.stdout as { columns?: number }).columns;
    }
  };
  it('grows with the window past 80 columns (was stuck at 60) and stops at 100', async () => {
    expect(await withColumns(80)).toBe(76);
    expect(await withColumns(120)).toBe(100);
    expect(await withColumns(200)).toBe(100);
  });
});

describe('slash command popup', () => {
  it('every row has the same width, so the right border lines up', async () => {
    const ac = new SlashCommandAutocomplete(8);
    await ac.update('/');
    ac.setLayout(50, 5);
    const widths = new Set(ac.render().map((l) => stringCells(plain(l))));
    expect([...widths]).toHaveLength(1);
  });

  it('keeps one height while the filter narrows', async () => {
    const ac = new SlashCommandAutocomplete(8);
    await ac.update('/');
    ac.setLayout(50, 5);
    const full = ac.render().length;
    await ac.update('/h');
    ac.setLayout(50, 5);
    expect(ac.render().length).toBe(full);
  });

  it('wrapping up from the first row scrolls the window to the last row', async () => {
    const ac = new SlashCommandAutocomplete(8);
    await ac.update('/');
    ac.setLayout(50, 5);
    ac.moveUp();
    const st = ac.getState();
    expect(st.selectedIndex).toBe(st.suggestions.length - 1);
    expect(st.selectedIndex).toBeGreaterThanOrEqual(st.scrollOffset);
    expect(st.selectedIndex).toBeLessThan(st.scrollOffset + 8);
    expect(ac.render().some((l) => plain(l).includes('❯'))).toBe(true);
  });

  it('a short pane shrinks the list so the popup plus frame fit', async () => {
    const ac = new SlashCommandAutocomplete(8);
    await ac.update('/');
    ac.setLayout(18, 5);
    expect(ac.render().length + 5).toBeLessThan(18);
  });
});

describe('slash command popup in a very short pane', () => {
  it('drops the box and shows plain rows that fit above the input frame', async () => {
    const ac = new SlashCommandAutocomplete(8);
    await ac.update('/');
    ac.setLayout(12, 5);
    const lines = ac.render();
    expect(lines.length + 5).toBeLessThan(12);
    expect(lines.some((l) => plain(l).includes('╭'))).toBe(false);
    expect(lines.some((l) => plain(l).includes('❯'))).toBe(true);
  });
});

