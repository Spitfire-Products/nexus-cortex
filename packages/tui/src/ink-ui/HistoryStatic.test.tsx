import React, { useRef } from 'react';
import { describe, it, expect } from 'vitest';
import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { HistoryStatic } from './HistoryStatic.js';
import type { PrintedLedger } from './appendOnly.js';

const item = (id: string) => ({ id });
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** The app swaps its main screen for a full-screen view (/help) and back: the transcript component is unmounted and mounted again. */
const App: React.FC<{ screen: 'main' | 'help'; items: { id: string }[]; docKey?: string }> = ({ screen, items, docKey = 'k' }) => {
  const ledger = useRef<PrintedLedger | null>(null);
  if (screen === 'help') return <Text>HELP SCREEN</Text>;
  return (
    <>
      <HistoryStatic key={docKey} ledgerKey={docKey} ledgerRef={ledger} items={items}>{(i) => <Text key={i.id}>LINE-{i.id}</Text>}</HistoryStatic>
      <Text>live</Text>
    </>
  );
};
const tick = () => new Promise((r) => setTimeout(r, 120));

describe('HistoryStatic', () => {
  it('prints each transcript item once, also when the main screen is replaced by a full-screen view and comes back', async () => {
    const items = [item('a'), item('b')];
    const r = render(<App screen="main" items={items} />);
    await tick();
    r.rerender(<App screen="help" items={items} />);
    await tick();
    r.rerender(<App screen="main" items={items} />);
    await tick();
    expect(count(r.lastFrame() ?? "", 'LINE-a')).toBe(1);
    expect(count(r.lastFrame() ?? "", 'LINE-b')).toBe(1);
  });
  it('prints an item that arrived while the other screen was open, and only that one', async () => {
    const r = render(<App screen="main" items={[item('a')]} />);
    await tick();
    r.rerender(<App screen="help" items={[item('a'), item('b')]} />);
    await tick();
    r.rerender(<App screen="main" items={[item('a'), item('b'), item('c')]} />);
    await tick();
    const out = r.lastFrame() ?? "";
    expect(count(out, 'LINE-a')).toBe(1);
    expect(count(out, 'LINE-b')).toBe(1);
    expect(count(out, 'LINE-c')).toBe(1);
  });
  it('a new key prints the whole transcript again (documents expanded)', async () => {
    const items = [item('a')];
    const r = render(<App screen="main" items={items} docKey="k1" />);
    await tick();
    r.rerender(<App screen="main" items={items} docKey="k2" />);
    await tick();
    expect(count(r.lastFrame() ?? "", "LINE-a")).toBe(2); // the last frame holds everything printed so far
  });
});
