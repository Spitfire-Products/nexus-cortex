/** Machine label for a machine's own `$HOME/.cortex` root: env CANON_MACHINE_LABEL, else ~/.canon/machine-label, else 'workspace'. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { machineCortexLabel } from '../canonSync.js';

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'canon-label-')); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
const writeLabel = (t: string) => { fs.mkdirSync(path.join(home, '.canon'), { recursive: true }); fs.writeFileSync(path.join(home, '.canon', 'machine-label'), t); };

describe('machineCortexLabel', () => {
  it("falls back to 'workspace' when nothing is set", () => { expect(machineCortexLabel(home, {})).toBe('workspace'); });
  it('reads the first line of ~/.canon/machine-label, sanitised', () => {
    writeLabel('laptop-2\nignored\n'); expect(machineCortexLabel(home, {})).toBe('laptop-2');
    writeLabel('my laptop/2\n'); expect(machineCortexLabel(home, {})).toBe('my-laptop-2');
    writeLabel('  \n'); expect(machineCortexLabel(home, {})).toBe('workspace');
  });
  it('the env var wins over the file; other dotfiles are not read', () => {
    writeLabel('from-file'); expect(machineCortexLabel(home, { CANON_MACHINE_LABEL: ' from-env ' })).toBe('from-env');
    fs.rmSync(path.join(home, '.canon', 'machine-label')); fs.writeFileSync(path.join(home, '.machine-name'), 'x');
    expect(machineCortexLabel(home, {})).toBe('workspace');
  });
});
