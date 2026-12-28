/**
 * `cortex secrets` — manage the encrypted secrets vault (~/.cortex/secrets.enc; core config/secretsVault.ts; plan docs/SECRETS_VAULT_PLAN.md).
 * Every action works headless with flags (agents / orchestrators); a person at a terminal gets masked prompts. Values are never taken
 * on the command line (they would show in the process list): a masked prompt, stdin (`--stdin` or a pipe), or `--from-env NAME`.
 *   cortex secrets status | init | unlock | list | set <NAME> [--expires <date|never>] [--remind <days|off>] | get <NAME> [--reveal] |
 *                  expire <NAME> [<date|never>] [--remind <days|off>] | delete <NAME> | bind <NAME> <ENV_VAR> | unbind <ENV_VAR> |
 *                  import-env [--strip] | exec [--only A,B] -- <command…>
 * `expire` changes only the expiry date / reminder: it never asks for or reads a value. The rules and reminders live in core
 * (config/secretExpiry.ts, config/secretReminders.ts).
 * The interactive menu is `/secrets` inside neoncortex / fuzzycortex.
 */
import fs from 'fs';
import os from 'os';
import inquirer from 'inquirer';
import {
  Vault, createVault, initVaultDefault, openVaultNonInteractive, vaultPath,
  getGlobalEnvPath, parseEnvFile,
  envWithoutVault,
  planExpiryChange, expiryListText, expiryDateString, expiryLabel, hasExpiry, UNREADABLE_DATE_MESSAGE, UNREADABLE_DATE_OPTION_MESSAGE, expiryRemovedText,
} from '@nexus-cortex/core';

const SECRET_NAME = /(_API_KEY|_API_TOKEN|_OAUTH_TOKEN|_TOKEN|_SECRET|_PASSWORD|_ACCESS_KEY)$/;
const tty = () => !!process.stdin.isTTY && !!process.stdout.isTTY;
const out = (json: boolean, obj: unknown, text: string) => console.log(json ? JSON.stringify(obj) : text);
export const maskPreview = (v: string) => (v.length <= 8 ? '••••' : `${v.slice(0, 4)}…${v.slice(-2)} (${v.length})`);

async function readStdin(): Promise<string> { const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer); return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, ''); }

/** Open the vault: the non-interactive chain first; a passphrase prompt only when a person is at the terminal. */
async function openVault(): Promise<Vault> {
  const r = openVaultNonInteractive();
  if (r.vault) return r.vault;
  if (!r.status.exists) throw new Error(`no vault yet — run \`cortex secrets init\` (${r.status.path})`);
  if (!tty()) throw new Error(r.status.error ?? 'vault is locked');
  const { pass } = await inquirer.prompt<{ pass: string }>([{ type: 'password', name: 'pass', mask: '*', message: 'Vault passphrase / key:' }]);
  return Vault.open(pass.trim(), 'passphrase');
}

async function valueFrom(opts: { stdin?: boolean; fromEnv?: string }, name: string): Promise<string> {
  if (opts.fromEnv) { const v = process.env[opts.fromEnv]; if (!v) throw new Error(`${opts.fromEnv} is not set`); return v; }
  if (opts.stdin || !process.stdin.isTTY) { const v = await readStdin(); if (!v) throw new Error('no value on stdin'); return v; }
  const { value } = await inquirer.prompt<{ value: string }>([{ type: 'password', name: 'value', mask: '*', message: `${name}:`, validate: (v: string) => (v.trim() ? true : 'empty') }]);
  return value.trim();
}

/** `--expires` / `--remind` (or the `expire` date) against what is stored. Throws the refusal sentence; nothing is written before this. */
function expiryPlan(current: { expiresAt?: number; remindDays?: number }, expires: string | undefined, remind: string | undefined) {
  // on the command line "never" is the word: an empty date (an unset shell variable) must not remove one
  if (expires !== undefined && !expires.trim()) throw new Error(UNREADABLE_DATE_OPTION_MESSAGE);
  const plan = planExpiryChange(current, { expires, remind });
  if (!plan.ok) throw new Error(plan.error === UNREADABLE_DATE_MESSAGE ? UNREADABLE_DATE_OPTION_MESSAGE : plan.error);
  return plan;
}

/** "expires 2027-12-27 (expires in 365 days), reminder 14 days before" — a date and a number of days, nothing about the value. */
function expirySummary(expiresAt: number | null | undefined, remindDays: number | null | undefined): string {
  if (!hasExpiry(expiresAt)) return 'never expires';
  return `expiry ${expiryDateString(expiresAt)} (${expiryLabel(expiresAt, Date.now())}), ${remindDays ? `reminder ${remindDays} ${remindDays === 1 ? 'day' : 'days'} before` : 'no reminder'}`;
}

export async function runSecrets(action: string, args: string[], opts: Record<string, any>): Promise<number> {
  const json = !!opts.json;
  try {
    switch (action) {
      case 'status': {
        const r = openVaultNonInteractive();
        out(json, r.status, r.status.exists
          ? `vault ${r.status.path}: ${r.status.unlocked ? `unlocked via ${r.status.source}, ${r.status.count} secret(s)` : `LOCKED — ${r.status.error}`}`
          : `no vault yet (${r.status.path}) — run \`cortex secrets init\``);
        return 0;
      }
      case 'init': {
        if (fs.existsSync(vaultPath())) { out(json, { exists: true }, `a vault already exists at ${vaultPath()}`); return 0; }
        // Default (shared with the /secrets dialogs): the key already given (CORTEX_SECRETS_KEY / _FILE), else a new random key in the OS
        // keychain, else an owner-only key file beside the vault (headless VM / container).
        if (!opts.passphrase) { const r = initVaultDefault(); out(json, { created: r.path, key: r.where }, `vault created at ${r.path} — ${r.hint}`); return 0; }
        // --passphrase: the passphrase IS the key (unattended runs pass it as CORTEX_SECRETS_KEY).
        if (!tty()) throw new Error('--passphrase needs a terminal; headless callers pass CORTEX_SECRETS_KEY instead');
        const { p1 } = await inquirer.prompt<{ p1: string }>([{ type: 'password', name: 'p1', mask: '*', message: 'New vault passphrase (12+ chars):', validate: (v: string) => (v.length >= 12 ? true : 'at least 12 characters') }]);
        const { p2 } = await inquirer.prompt<{ p2: string }>([{ type: 'password', name: 'p2', mask: '*', message: 'Repeat it:' }]);
        if (p1 !== p2) throw new Error('passphrases differ');
        createVault(p1);
        out(json, { created: vaultPath(), key: 'passphrase' }, `vault created at ${vaultPath()} — unlock with the passphrase (or pass it as CORTEX_SECRETS_KEY for unattended runs)`);
        return 0;
      }
      case 'unlock': {
        const v = await openVault();
        if (opts.remember && v.source === 'passphrase') { /* the passphrase IS the master secret */ }
        out(json, { unlocked: true, source: v.source, count: v.names().length }, `unlocked (${v.source}), ${v.names().length} secret(s)`);
        return 0;
      }
      case 'list': {
        const v = await openVault();
        const rows = v.names().map((n) => ({ name: n, ...v.meta(n), preview: maskPreview(v.get(n) ?? '') }));
        if (json) { console.log(JSON.stringify({ secrets: rows, bindings: v.bindings() })); return 0; }
        if (!rows.length) { console.log('no secrets yet — `cortex secrets set NAME` or `cortex secrets import-env`'); return 0; }
        for (const r of rows) {
          const expiry = expiryListText(r.expiresAt, r.remindDays, Date.now());   // '' without a date: the row is as before
          console.log(`${r.name.padEnd(32)} ${(r.provider ?? '').padEnd(12)} ${r.preview}${expiry ? `  ${expiry}` : ''}`);
        }
        for (const b of v.bindings()) console.log(`  bind ${b.secret} → $${b.envVar}${b.tool ? ` (tool ${b.tool})` : ''}`);
        return 0;
      }
      case 'set': {
        const name = args[0]; if (!name) throw new Error('usage: cortex secrets set NAME [--provider p] [--type t] [--stdin | --from-env VAR] [--expires <YYYY-MM-DD|never>] [--remind <days|off>]');
        const v = await openVault();
        // refused BEFORE the value is read or anything is written
        const plan = opts.expires !== undefined || opts.remind !== undefined ? expiryPlan(v.meta(name) ?? {}, opts.expires, opts.remind) : null;
        const { expiryRemoved, reminderNotStored } = v.set(name, await valueFrom(opts, name), { provider: opts.provider, type: opts.type, category: opts.category, note: opts.note, // only what was typed is named: the stored date is not handed to a new value
          ...(plan && opts.expires !== undefined ? { expiresAt: plan.expiresAt } : {}), ...(plan && opts.remind !== undefined ? { remindDays: plan.remindDays } : {}) });
        if (plan?.warning) console.error(plan.warning);
        if (expiryRemoved !== undefined) out(json, { set: name, expiryRemoved, ...(reminderNotStored !== undefined ? { reminderNotStored } : {}) }, expiryRemovedText(name, expiryRemoved, reminderNotStored));
        else if (plan) out(json, { set: name, expiresAt: plan.expiresAt, remindDays: plan.remindDays }, `stored ${name}: ${expirySummary(plan.expiresAt, plan.remindDays)}`);
        else out(json, { set: name }, `stored ${name}`);
        return 0;
      }
      case 'get': {
        const name = args[0]; if (!name) throw new Error('usage: cortex secrets get NAME [--reveal]');
        const v = await openVault(); const val = v.get(name); if (val === null) throw new Error(`no secret ${name}`);
        const expiry = expiryListText(v.meta(name)?.expiresAt, v.meta(name)?.remindDays, Date.now());
        out(json, { name, ...(opts.reveal ? { value: val } : { preview: maskPreview(val) }) }, opts.reveal ? val : `${name} = ${maskPreview(val)}  (add --reveal to print it)${expiry ? `\nexpiry: ${expiry}` : ''}`);
        return 0;
      }
      case 'expire': {
        const [name, dateArg] = args;
        const expires: string | undefined = dateArg ?? opts.expires;
        if (!name || args.length > 2 || (dateArg !== undefined && opts.expires !== undefined) || (expires === undefined && opts.remind === undefined)) {
          throw new Error('usage: cortex secrets expire NAME <YYYY-MM-DD|never> [--remind <days|off>]  (or only --remind)');
        }
        const v = await openVault(); const current = v.meta(name); if (!current) throw new Error(`no secret ${name}`);
        const plan = expiryPlan(current, expires, opts.remind);
        v.setExpiry(name, plan.expiresAt, plan.remindDays);   // the encrypted value is not touched
        if (plan.warning) console.error(plan.warning);
        out(json, { name, expiresAt: plan.expiresAt, remindDays: plan.remindDays }, `${name}: ${expirySummary(plan.expiresAt, plan.remindDays)}`);
        return 0;
      }
      case 'delete': { const v = await openVault(); const ok = v.delete(args[0] ?? ''); out(json, { deleted: ok }, ok ? `deleted ${args[0]}` : `no secret ${args[0]}`); return ok ? 0 : 1; }
      case 'bind': {
        const [secret, envVar] = args; if (!secret || !envVar) throw new Error('usage: cortex secrets bind SECRET ENV_VAR [--tool name]');
        const v = await openVault(); v.bind({ secret, envVar, scope: opts.tool ? 'tool' : 'global', ...(opts.tool ? { tool: opts.tool } : {}) });
        out(json, { bound: secret, envVar }, `bound ${secret} → $${envVar}${opts.tool ? ` for ${opts.tool}` : ''}`); return 0;
      }
      case 'unbind': { const v = await openVault(); v.unbind(args[0] ?? '', opts.tool); out(json, { unbound: args[0] }, `unbound $${args[0]}`); return 0; }
      case 'import-env': {
        // Move the secret-looking keys from ~/.cortex/.env into the vault; --strip then blanks them in the .env (non-secrets stay).
        const envPath = getGlobalEnvPath(); const v = await openVault();
        const parsed = fs.existsSync(envPath) ? parseEnvFile(fs.readFileSync(envPath, 'utf8')) : {};
        const expiryRemoved: Record<string, number> = {};
        const moved = Object.entries(parsed).filter(([k, val]) => SECRET_NAME.test(k) && String(val ?? '').trim()).map(([k, val]) => { const r = v.set(k, String(val), { category: 'imported' }); if (r.expiryRemoved !== undefined) expiryRemoved[k] = r.expiryRemoved; return k; });
        if (opts.strip && moved.length) {
          const lines = fs.readFileSync(envPath, 'utf8').split('\n').map((l) => { const k = l.split('=')[0]?.trim(); return k && moved.includes(k) ? `${k}=   # moved to the secrets vault ${new Date().toISOString().slice(0, 10)}` : l; });
          // The backup keeps every other line, with the moved values blanked — a plaintext copy of the keys would undo the move.
          fs.writeFileSync(`${envPath}.pre-vault.bak`, lines.join('\n'), { mode: 0o600 }); fs.writeFileSync(envPath, lines.join('\n'));
        }
        const removed = Object.entries(expiryRemoved);
        out(json, { moved, stripped: !!opts.strip, ...(removed.length ? { expiryRemoved } : {}) }, moved.length ? `moved ${moved.length} key(s) into the vault: ${moved.join(', ')}${opts.strip ? ` (blanked in ${envPath}; backup .pre-vault.bak)` : ' — add --strip to blank them in the .env'}` : 'no secret-looking keys with values in the .env');
        if (!json) for (const [k, at] of removed) console.log(expiryRemovedText(k, at));
        return 0;
      }
      case 'exec': {
        // Replit-style injection for ANY program: run it with the vault's keys in its environment (real env still wins; --only limits
        // which). Values never touch the screen, a file or shell history. `cortex secrets exec [--only A,B] -- <command> [args…]`
        if (!args.length) throw new Error('usage: cortex secrets exec [--only NAME,NAME] -- <command> [args…]');
        const v = await openVault();
        const only = opts.only ? new Set(String(opts.only).split(',').map((x: string) => x.trim()).filter(Boolean)) : null;
        // Start from the REAL environment (startup already loaded every vault key into process.env), then add exactly the selected keys.
        // With --only the child also gets no vault master key, so it cannot open the vault and read the rest.
        const env: NodeJS.ProcessEnv = envWithoutVault(process.env);
        if (only) { delete env.CORTEX_SECRETS_KEY; delete env.CORTEX_SECRETS_KEY_FILE; }
        // counts only, never names' values: 'injected' = taken from the vault; 'already set' = the real env had it (it wins, so the vault copy
        // is not used); 'missing' = an --only name the vault does not hold. 11-15: '0 key(s) injected' on a repl whose Replit secrets already
        // carried the key read as a broken counter — it was the env-wins rule, unreported.
        let injected = 0, already = 0;
        for (const n of v.names()) { if (only && !only.has(n)) continue; if (env[n] === undefined || env[n] === '') { env[n] = v.get(n)!; injected++; } else already++; }
        const missing = only ? [...only].filter((n) => !v.names().includes(n)) : [];
        const { spawn } = await import('child_process');
        return await new Promise<number>((resolve) => {
          const child = spawn(args[0]!, args.slice(1), { env, stdio: 'inherit' });
          child.on('exit', (code, sig) => resolve(code ?? (sig ? 128 + ((os.constants.signals as Record<string, number>)[sig] ?? 1) : 1)));   // shell convention for a signal
          child.on('error', (e) => { console.error(`error: ${e.message}`); resolve(127); });
          if (opts.verbose) console.error(`[secrets] ${injected} key(s) injected from the vault, ${already} already set in the environment (the environment wins)${missing.length ? `; not in the vault: ${missing.join(', ')}` : ''}`);
        });
      }
      default:
        console.error('usage: cortex secrets status|init|unlock|list|set|get|expire|delete|bind|unbind|import-env|exec  (the interactive menu is /secrets in neoncortex)');
        return 2;
    }
  } catch (e) { out(json, { error: String((e as Error).message) }, `error: ${(e as Error).message}`); return 1; }
}
