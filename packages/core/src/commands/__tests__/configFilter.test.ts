import { describe, it, expect } from 'vitest';
import { filterConfigItems } from '../configFilter.js';

const items = [
  { key: 'DEFAULT_MODEL_ID', displayName: 'Default Model', description: 'The model used when none is named' },
  { key: 'HELPER_MODEL_ID', displayName: 'Helper Model', description: 'Small model for summaries' },
  { key: 'CORTEX_TUI_MAX_FPS', displayName: 'TUI frames per second', description: 'Redraw limit; lower it on a slow link' },
  { key: 'MENTORSHIP_ENABLED', displayName: 'Mentorship', description: 'A second model reviews hard turns' },
  { key: 'ANTHROPIC_API_KEY', displayName: 'Anthropic API Key', description: 'Key for the Claude models' },
];
describe('filterConfigItems', () => {
  it('an empty query returns the menu\'s own order', () => { expect(filterConfigItems(items, '  ').map((x) => x.key)).toEqual(items.map((x) => x.key)); });
  it('"model": names that contain it first (in menu order), then description-only matches', () => {
    expect(filterConfigItems(items, 'model').map((x) => x.key)).toEqual(['DEFAULT_MODEL_ID', 'HELPER_MODEL_ID', 'MENTORSHIP_ENABLED', 'ANTHROPIC_API_KEY']);
  });
  it('a name that starts with the text beats one that only contains it', () => {
    expect(filterConfigItems(items, 'helper')[0]!.key).toBe('HELPER_MODEL_ID');
    expect(filterConfigItems(items, 'def').map((x) => x.key)).toEqual(['DEFAULT_MODEL_ID']);
  });
  it('every word must match somewhere: name, variable name (underscores as spaces) or description', () => {
    expect(filterConfigItems(items, 'max fps').map((x) => x.key)).toEqual(['CORTEX_TUI_MAX_FPS']);
    expect(filterConfigItems(items, 'slow link').map((x) => x.key)).toEqual(['CORTEX_TUI_MAX_FPS']);
    expect(filterConfigItems(items, 'api key').map((x) => x.key)).toEqual(['ANTHROPIC_API_KEY']);
    expect(filterConfigItems(items, 'model zzz')).toEqual([]);
  });
  it('is case-insensitive and never mutates its input', () => {
    const copy = JSON.stringify(items); expect(filterConfigItems(items, 'MODEL').length).toBe(4); expect(JSON.stringify(items)).toBe(copy);
  });
});
