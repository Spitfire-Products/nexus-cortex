'use strict';
/**
 * Known harmless Node warnings that a plain status command (`cortex schedule list`, `--sessions`, `--version`) must not print.
 *
 * Node 25 prints "ExperimentalWarning: localStorage is not available because --localstorage-file was not provided." whenever any code in the
 * process merely looks at `globalThis.localStorage` (a feature probe). It says nothing about this program, and it landed under every
 * `cortex schedule list`. This removes ONLY that message; every other warning is printed exactly as before. Preloaded with
 * `node --require` into the delegated subcommand child, and required by bin/cortex.js for its own process.
 */
function quietKnownWarnings(proc) {
  const p = proc || process;
  const original = p.listeners('warning');
  p.removeAllListeners('warning');
  p.on('warning', function (w) {
    if (w && /localStorage is not available because --localstorage-file/.test(String(w.message || ''))) return;
    for (const l of original) l.call(p, w);
  });
}
module.exports = quietKnownWarnings;
