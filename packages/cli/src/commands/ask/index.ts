/**
 * `cortex ask <question>` — cited answers over your document corpora (the nexus-cortex docs, a company SOP folder, …). THIN WRAPPER: the work
 * lives in the optional, separately licensed @nexus-cortex/librarian package (AGPL-3.0-only OR commercial); core never imports it. This command
 * only finds its `nexus-librarian` binary and hands the question over (same shape as `cortex desktop`). TUI `/ask` calls the same function.
 */
import { spawnSync } from 'child_process';

const NOT_INSTALLED = 'The librarian package is not installed. Install it with: npm install -g @nexus-cortex/librarian  (then create ~/.cortex/corpora.json — see its README)';
const isWin = process.platform === 'win32';

export function librarianAvailable(): boolean {
  const r = spawnSync(isWin ? 'where' : 'which', ['nexus-librarian'], { stdio: 'ignore' });
  return r.status === 0;
}

/** Run `nexus-librarian ask|search|list …` with the user's words. Returns the process exit code (2 = not installed / bad usage). */
export function runAsk(words: string[], opts: { search?: boolean; corpus?: string; k?: number; json?: boolean } = {}): number {
  const question = words.join(' ').trim();
  if (!librarianAvailable()) { console.error(NOT_INSTALLED); return 2; }
  if (!question) { console.error('usage: cortex ask <question>   (cortex ask --search <query> for passages only)'); return 2; }
  const args = [opts.search ? 'search' : 'ask', question];
  if (opts.corpus) args.push('--corpus', opts.corpus);
  if (opts.k) args.push('-k', String(opts.k));
  if (opts.json) args.push('--json');
  return spawnSync('nexus-librarian', args, { stdio: 'inherit', shell: isWin }).status ?? 1;
}
