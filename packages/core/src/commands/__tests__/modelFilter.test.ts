import { describe, it, expect } from 'vitest';
import { filterModels, isPickable } from '../modelFilter.js';

const M = (id: string, displayName: string, provider = 'p') => ({ id, displayName, provider });
const LIST = [
  M('claude-sonnet-4-6', 'Claude Sonnet 4.6', 'anthropic'), M('claude-opus-4-6', 'Claude Opus 4.6', 'anthropic'),
  M('deepseek-v4-flash', 'DeepSeek V4 Flash', 'deepseek'), M('deepseek-chat', 'DeepSeek V4 Flash (RETIRED alias)', 'deepseek'),
  M('gpt-4o', 'GPT-4o', 'openai'), M('grok-x-responses', 'Grok X (via Responses API)', 'xai'), M('son-beta', 'Sonic (beta, expires 2027)', 'x'),
  M('gemini-2-5-flash', 'Gemini 2.5 Flash', 'google'),
];
const ids = (q: string, cur?: string) => filterModels(LIST, q, cur).map(m => m.id);

describe('filterModels', () => {
  it('no text: every pickable model, registry order; retired / beta / transport twins are hidden', () => {
    expect(ids('')).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6', 'deepseek-v4-flash', 'gpt-4o', 'gemini-2-5-flash']);
  });
  it('the model in use stays even when it is retired', () => {
    expect(ids('', 'deepseek-chat')).toContain('deepseek-chat');
  });
  it('typing "son" finds Sonnet', () => expect(ids('son')).toEqual(['claude-sonnet-4-6']));
  it('all words must match, in the name, id or provider', () => {
    expect(ids('claude 4.6')).toEqual(['claude-sonnet-4-6', 'claude-opus-4-6']);
    expect(ids('anthropic opus')).toEqual(['claude-opus-4-6']);
    expect(ids('flash')).toEqual(['deepseek-v4-flash', 'gemini-2-5-flash']);
  });
  it('names that start with the text come first', () => {
    expect(ids('g').slice(0, 2).sort()).toEqual(['gemini-2-5-flash', 'gpt-4o']);
  });
  it('no match gives an empty list', () => expect(ids('zzzz')).toEqual([]));
  it('isPickable', () => {
    expect(isPickable(M('a', 'Fine'))).toBe(true);
    expect(isPickable(M('a', 'Old (RETIRED)'))).toBe(false);
  });
});
