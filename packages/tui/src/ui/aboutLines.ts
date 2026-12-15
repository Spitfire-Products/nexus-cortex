/** `/about`: a few plain lines for the scrollback (no splash art, nothing cleared), so a long session never looks like a fresh start. */
export function aboutLines(f: { version?: string; model?: string; sessionId?: string; cwd?: string }): string[] {
  return [
    f.version || 'nexus-cortex (version unknown)',
    `  model:   ${f.model || '(none)'}`,
    `  session: ${f.sessionId ? f.sessionId.slice(0, 8) : '(none yet)'}`,
    `  folder:  ${f.cwd || process.cwd()}`,
  ];
}
