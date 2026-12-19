/**
 * A session id names a file, and it reaches the store from HTTP routes and `--resume`. getSessionPath is the one place the path is built,
 * so it refuses an id that could leave the session directory.
 */
import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { tmpdir } from 'os';
import { JSONLHistoryStore, isValidSessionId, InvalidSessionIdError } from '../JSONLHistoryStore.js';

const base = path.join(tmpdir(), 'cortex-session-id-test');
const store = new JSONLHistoryStore({ baseDir: base });

describe('getSessionPath', () => {
  it('accepts the ids the harness makes (uuid, session_ prefix, plain words)', () => {
    for (const id of ['3f2b8c1e-9d4a-4b6e-8a7c-1d2e3f4a5b6c', 'session_3f2b8c1e-9d4a-4b6e-8a7c-1d2e3f4a5b6c', 'current', 'a_b-C9']) {
      expect(isValidSessionId(id)).toBe(true);
      expect(store.getSessionPath(id)).toBe(path.join(base, `${id}.jsonl`));
    }
  });

  it('refuses ../, absolute paths, separators, dots, empty and non-strings', () => {
    for (const id of ['../../etc/passwd', '..', '../x', '/etc/passwd', 'a/b', 'a\\b', 'a.b', 'x%2e%2e', '', ' ', 'a\nb', 'a\0b']) {
      expect(() => store.getSessionPath(id), JSON.stringify(id)).toThrow(InvalidSessionIdError);
    }
    expect(() => store.getSessionPath(undefined as any)).toThrow(InvalidSessionIdError);
    expect(() => store.getSessionPath(42 as any)).toThrow(InvalidSessionIdError);
    expect(() => store.getSessionPath('a'.repeat(201))).toThrow(InvalidSessionIdError);
  });

  it('every operation that builds a path refuses the same ids (nothing reaches the file system)', async () => {
    await expect(store.loadSession('../../x')).rejects.toThrow(InvalidSessionIdError);
    await expect(store.deleteSession('../../x')).rejects.toThrow(InvalidSessionIdError);
    await expect(store.sessionExists('../../x')).rejects.toThrow(InvalidSessionIdError);
  });

  it('keeps the workspace folder inside the base directory', () => {
    expect(store.getSessionPath('abc', '/work/space')).toBe(path.join(base, '-work-space', 'abc.jsonl'));
    expect(() => store.getSessionPath('abc', '..')).toThrow(InvalidSessionIdError);
    expect(() => store.getSessionPath('abc', '.')).toThrow(InvalidSessionIdError);
  });
});
