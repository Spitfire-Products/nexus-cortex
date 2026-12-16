/**
 * /help as a scrollable full-screen overlay for fuzzycortex (like /config, /model, the secrets and sign-ins dialogs): it runs on the alternate
 * screen (`inOverlayScreen`), so closing it leaves the conversation exactly as it was and nothing is added to the scrollback.
 *
 * What it says is core's (commands/helpDocument.ts: every row already fits the width); this file only draws a window over those rows and moves it.
 * Keys: Up / Down / j / k one row, PageUp / PageDown / space / b a page, g / G top / bottom, Esc / q / Enter close.
 */
import React, { useState } from 'react';
import { render, Box, Text, useInput } from 'ink';
import { buildHelpDocument, helpWindow, helpScrollTarget, type HelpRow } from '@nexus-cortex/core';
import { Colors } from '@nexus-cortex/cli/dist/themes/colors.js';
import { wakeStdinForInk } from './inkStdin.js';

function RowText({ row }: { row: HelpRow }): React.ReactElement {
  if (row.kind === 'title') return <Text bold color={Colors.AccentCyan}>{row.text}</Text>;
  if (row.kind === 'section') return <Text bold color={Colors.AccentYellow}>{row.text}</Text>;
  if (row.kind === 'blank') return <Text> </Text>;
  const lead = row.lead ?? 0;
  const color = row.kind === 'sub' ? Colors.Gray : Colors.AccentCyan;
  return <Text><Text color={color}>{row.text.slice(0, lead)}</Text><Text dimColor={row.kind === 'command' || row.kind === 'sub'}>{row.text.slice(lead)}</Text></Text>;
}

export const HelpOverlay: React.FC<{ onClose: () => void; width?: number; height?: number }> = ({ onClose, width, height }) => {
  const cols = width ?? (process.stdout.columns || 80);
  const rowsAvail = Math.max(5, (height ?? (process.stdout.rows || 24)) - 2);   // a footer row and one spare so the pane never scrolls
  const doc = React.useMemo(() => buildHelpDocument(cols - 1, { surface: 'chalk' }), [cols]);
  const [top, setTop] = useState(0);
  const win = helpWindow(doc, top, rowsAvail);
  useInput((input, key) => {
    if (key.escape || input === 'q' || key.return) { onClose(); return; }
    const name = key.upArrow || input === 'k' ? 'up' : key.downArrow || input === 'j' ? 'down' : key.pageUp || input === 'b' ? 'pageup' : key.pageDown ? 'pagedown' : input === ' ' ? 'space' : input === 'g' ? 'home' : input === 'G' ? 'end' : '';
    const next = helpScrollTarget(name, win.top, rowsAvail, doc.length);
    if (next !== null) setTop(next);
  });
  const more = win.top < win.max;
  return (
    <Box flexDirection="column">
      {win.rows.map((r, i) => <RowText key={win.top + i} row={r} />)}
      <Text dimColor>{`↑↓ scroll · PgUp/PgDn page · g/G top/bottom · Esc close   ${win.top + 1}-${Math.min(doc.length, win.top + win.rows.length)} of ${doc.length}${more ? '  ↓' : ''}`.slice(0, cols - 1)}</Text>
    </Box>
  );
};

/** Show the overlay and resolve when it is closed. Call it inside `inOverlayScreen`. */
export async function showHelpOverlay(): Promise<void> {
  return new Promise((resolve) => {
    const { unmount, waitUntilExit } = render(<HelpOverlay onClose={() => { unmount(); resolve(); }} />);
    wakeStdinForInk();
    waitUntilExit().catch(() => resolve());
  });
}
