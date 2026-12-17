/**
 * The retry line (shared by every TUI): when a provider call is retried after a rate limit or a transient server / connection error, ONE muted line
 * says so — `rate limited: retrying in 8 s (attempt 2 of 3)` — and goes away when the retry starts. Nothing else changes: a retry only repeats the same
 * request, and this module only OBSERVES (a header read, a status read); it never touches a request or a response body.
 *
 * Where retries happen (map, 2026-12-16):
 *   1. RetryMiddleware.executeWithRetry — the NON-streaming sends (`sendMessage` primary call, the nudge / gate / helper sends). Reports through its `onRetry`.
 *   2. The provider SDKs' own retry (OpenAI SDK, Anthropic SDK: 2 retries, `Retry-After` honoured when 0 < wait < 60 s, otherwise 0.5 s doubling to 8 s):
 *      this is the ONLY retry the STREAMING turn has (`sendMessageStream` calls `apiClient.streamRequest` without the middleware). It is observed from the
 *      `fetch` the SDK clients are given (`cortexProxyFetch`), which sees every status before the SDK decides: `observeProviderResponse` / `observeProviderRequest`.
 *   3. No other layer retries a provider request (the Gemini SDK clients take no fetch and are not observed).
 *
 * @module orchestrator/retryNotice
 */

export type RetryKind = 'rate_limit' | 'server' | 'network' | 'timeout';

export interface RetryNotice {
  /** The attempt that is about to run (2 = the first retry). */
  attempt: number;
  /** How many attempts the layer allows in all; absent when the layer is bounded by time, not by count. */
  max?: number;
  /** How long until it runs. */
  delayMs: number;
  kind: RetryKind;
}

/** A `Retry-After` wait longer than this is not honoured (the middleware caps it; the SDK ignores it and uses its own backoff). */
export const RETRY_AFTER_CAP_MS = 60_000;
/** The provider SDKs' default retry count (neither client is constructed with another value; APIClient passes no maxRetries). */
export const SDK_MAX_RETRIES = 2;

const LABEL: Record<RetryKind, string> = { rate_limit: 'rate limited', server: 'server error', network: 'connection problem', timeout: 'timed out' };

/** `rate limited: retrying in 8 s (attempt 2 of 3)`. Seconds are rounded up to at least 1. */
export function formatRetryLine(n: RetryNotice): string {
  const secs = Math.max(1, Math.round(n.delayMs / 1000));
  return `${LABEL[n.kind]}: retrying in ${secs} s (attempt ${n.attempt}${n.max ? ` of ${n.max}` : ''})`;
}

type HeaderBag = { get?: (n: string) => string | null | undefined } & Record<string, unknown>;
function header(h: unknown, name: string): string | undefined {
  if (!h || typeof h !== 'object') return undefined;
  const b = h as HeaderBag;
  try {
    if (typeof b.get === 'function') { const v = b.get(name); return v === null || v === undefined ? undefined : String(v); }
    for (const k of Object.keys(b)) if (k.toLowerCase() === name) { const v = b[k]; return v === undefined || v === null ? undefined : String(v); }
  } catch { /* an odd headers object */ }
  return undefined;
}

/**
 * The wait a provider asked for (`retry-after-ms`, then `retry-after` as seconds or an HTTP date), or null. 0 and negative waits are "none".
 * NOT capped here: the caller decides (see RETRY_AFTER_CAP_MS).
 */
export function retryAfterMs(headers: unknown, nowMs: number = Date.now()): number | null {
  const ms = header(headers, 'retry-after-ms');
  if (ms !== undefined) { const n = parseFloat(ms); if (Number.isFinite(n) && n > 0) return Math.round(n); }
  const ra = header(headers, 'retry-after');
  if (ra !== undefined && ra.trim() !== '') {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return secs > 0 ? Math.round(secs * 1000) : null;
    const when = Date.parse(ra);
    if (Number.isFinite(when) && when - nowMs > 0) return when - nowMs;
  }
  return null;
}

/** A provider's wait, held to the cap (the wait the middleware actually sleeps): null stays null. */
export function cappedRetryAfter(ms: number | null): number | null {
  return ms === null ? null : Math.min(ms, RETRY_AFTER_CAP_MS);
}

/** The SDKs' own wait before retry number `retryCount + 1` when the provider named none: 0.5 s doubling, at most 8 s (jitter ignored). */
export function sdkBackoffMs(retryCount: number): number {
  return Math.min(500 * Math.pow(2, Math.max(0, retryCount)), 8000);
}

export function retryKindForStatus(status: number): RetryKind {
  if (status === 429) return 'rate_limit';
  if (status === 408) return 'timeout';
  return 'server';
}

// ── the observer bus: the fetch the SDKs use -> whoever shows the line ───────────────────────────────────────────────────────────────

type Listener = (n: RetryNotice | null) => void;
const listeners = new Set<Listener>();
/** Subscribe to retry notices (`null` = the retry has started: clear the line). Returns the unsubscribe function. */
export function subscribeRetryNotices(fn: Listener): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; }
export function emitRetryNotice(n: RetryNotice | null): void {
  for (const fn of [...listeners]) { try { fn(n); } catch { /* a display problem never breaks a request */ } }
}
export function retryObserverCount(): number { return listeners.size; }

// ── observing the SDK retry through its fetch ────────────────────────────────────────────────────────────────────────────────────────

/** Consecutive failed responses per host, for SDKs that do not send `x-stainless-retry-count` (the Anthropic client in use does not). */
const runs = new Map<string, { count: number; atMs: number }>();
const RUN_WINDOW_MS = 75_000;

function hostOf(input: unknown): string {
  try {
    if (typeof input === 'string') return new URL(input).host;
    if (input instanceof URL) return input.host;
    const u = (input as { url?: unknown } | null)?.url; if (typeof u === 'string') return new URL(u).host;
  } catch { /* relative */ }
  return '';
}

/** Called with every request the SDK sends: a request that is itself a retry means the previous wait is over -> clear the line. Returns the retry count it carries (0 = first try). */
export function observeProviderRequest(input: unknown, headers: unknown, nowMs: number = Date.now()): number {
  if (listeners.size === 0) return 0;
  const sent = header(headers, 'x-stainless-retry-count');
  let count = sent !== undefined && Number.isFinite(Number(sent)) ? Number(sent) : -1;
  if (count < 0) {   // no header: count the failures that ran just before on this host
    const r = runs.get(hostOf(input));
    count = r && nowMs - r.atMs < RUN_WINDOW_MS ? r.count : 0;
  }
  if (count > 0) emitRetryNotice(null);
  return count;
}

/** Called with every response: a failure the SDK is about to retry shows the line (a success ends the run). Reads status and headers only. */
export function observeProviderResponse(input: unknown, status: number, headers: unknown, retryCount: number, nowMs: number = Date.now()): void {
  if (listeners.size === 0) return;
  const host = hostOf(input);
  const failing = status === 429 || status === 408 || status === 409 || status >= 500;
  if (!failing) { runs.delete(host); return; }
  const should = header(headers, 'x-should-retry');
  if (retryCount >= SDK_MAX_RETRIES || should === 'false') { runs.delete(host); return; }   // out of retries: the error ends the turn as before
  runs.set(host, { count: retryCount + 1, atMs: nowMs });
  const asked = retryAfterMs(headers, nowMs);
  const delayMs = asked !== null && asked < RETRY_AFTER_CAP_MS ? asked : sdkBackoffMs(retryCount);   // the SDK honours a wait only under 60 s
  emitRetryNotice({ attempt: retryCount + 2, max: SDK_MAX_RETRIES + 1, delayMs, kind: retryKindForStatus(status) });
}
