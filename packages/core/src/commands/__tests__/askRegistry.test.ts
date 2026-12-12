/**
 * `/ask` and `/data` are listed for the user but never announced to the model: adding them must not change a provider request.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { slashCommandRegistry } from '../SlashCommandRegistry.js';

describe('/ask and /data registry entries', () => {
  it('are registered for palette / autocomplete / help', () => {
    const all = slashCommandRegistry.getAllCommands();
    const ask = all.find((c) => c.name === 'ask');
    const data = all.find((c) => c.name === 'data');
    expect(ask).toBeDefined();
    expect(ask!.usage).toContain('/ask');
    expect(data).toBeDefined();
    expect(data!.category).toBe('tools');
    expect(data!.usage).toBe('/data [--source <name>] [--choose key=value] <question>');
  });
  it('are the only commands hidden from the model announcement, so the announced list is unchanged', () => {
    const all = slashCommandRegistry.getAllCommands();
    const hidden = all.filter((c) => c.hiddenFromModel).map((c) => c.name);
    expect(hidden).toEqual(['ask', 'data']);
    const announced = all.filter((c) => !c.hiddenFromModel).map((c) => c.name);
    expect(announced).not.toContain('ask');
    expect(announced).not.toContain('data');
    expect(announced.length).toBe(all.length - 2);
  });
});

describe('hiddenFromModel is honoured wherever the registry is listed to the MODEL', () => {
  // The only model-facing listing of the registry is the turn-0 "Available Slash Commands" harness-note, built once in sendMessage and once in
  // streamMessage. A structural guard: every use of the registry inside the orchestrator must filter hidden commands (a third copy, or a dropped filter,
  // would announce /ask and /data and change a provider request). User-facing lists (palette, help, autocomplete) live in other packages and may show them.
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'orchestrator', 'CortexOrchestrator.ts'), 'utf8');
  const uses = [...src.matchAll(/slashCommandRegistry\.[A-Za-z]+\(/g)].map((m) => src.slice(m.index!, m.index! + 120));
  it('both announcement sites exist (non-stream + stream) and each filters hiddenFromModel', () => {
    const lists = uses.filter((u) => u.startsWith('slashCommandRegistry.getAllCommands('));
    expect(lists.length).toBe(2);
    for (const u of lists) expect(u).toContain('.filter((c) => !c.hiddenFromModel)');
  });
  it('the orchestrator reaches the registry only through those two listings', () => {
    expect(uses.every((u) => u.startsWith('slashCommandRegistry.getAllCommands('))).toBe(true);
  });
});
