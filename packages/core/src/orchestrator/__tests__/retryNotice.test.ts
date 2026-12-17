import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  formatRetryLine, retryAfterMs, cappedRetryAfter, RETRY_AFTER_CAP_MS, sdkBackoffMs, retryKindForStatus, subscribeRetryNotices, retryObserverCount,
  observeProviderRequest, observeProviderResponse, type RetryNotice,
} from '../retryNotice.js';
import { cortexProxyFetch } from '../cortexProxyFetch.js';
import { RetryMiddleware } from '../../middleware/RetryMiddleware.js';
import { ErrorClassificationMiddleware } from '../../middleware/ErrorClassificationMiddleware.js';

describe('formatRetryLine', () => {
  it('names the cause, the wait in whole seconds and the attempt', () => {
    expect(formatRetryLine({ kind: 'rate_limit', delayMs: 8000, attempt: 2, max: 3 })).toBe('rate limited: retrying in 8 s (attempt 2 of 3)');
    expect(formatRetryLine({ kind: 'server', delayMs: 1499, attempt: 3, max: 4 })).toBe('server error: retrying in 1 s (attempt 3 of 4)');
    expect(formatRetryLine({ kind: 'network', delayMs: 100, attempt: 2 })).toBe('connection problem: retrying in 1 s (attempt 2)');
    expect(formatRetryLine({ kind: 'timeout', delayMs: 20000, attempt: 2, max: 3 })).toBe('timed out: retrying in 20 s (attempt 2 of 3)');
  });
});

describe('Retry-After', () => {
  const NOW = Date.parse('2026-12-16T12:00:00Z');
  it('retry-after-ms wins, then seconds, then an HTTP date; zero, negative, junk = none', () => {
    expect(retryAfterMs({ 'retry-after-ms': '1500', 'retry-after': '9' }, NOW)).toBe(1500);
    expect(retryAfterMs({ 'Retry-After': '20' }, NOW)).toBe(20000);
    expect(retryAfterMs({ 'retry-after': 'Wed, 16 Dec 2026 12:00:07 GMT' }, NOW)).toBe(7000);
    expect(retryAfterMs({ 'retry-after': 'Wed, 16 Dec 2026 11:00:00 GMT' }, NOW)).toBeNull();
    expect(retryAfterMs({ 'retry-after': '0' }, NOW)).toBeNull(); expect(retryAfterMs({ 'retry-after': 'soon' }, NOW)).toBeNull();
    expect(retryAfterMs(undefined, NOW)).toBeNull(); expect(retryAfterMs(null, NOW)).toBeNull();
  });
  it('reads a Headers object too, and is held to the 60 s cap', () => {
    expect(retryAfterMs(new Headers({ 'retry-after': '3' }))).toBe(3000);
    expect(RETRY_AFTER_CAP_MS).toBe(60_000);
    expect(cappedRetryAfter(500_000)).toBe(60_000); expect(cappedRetryAfter(2000)).toBe(2000); expect(cappedRetryAfter(null)).toBeNull();
  });
  it('the SDK backoff estimate: 0.5 s doubling, 8 s at most; kinds by status', () => {
    expect([0, 1, 2, 5].map(sdkBackoffMs)).toEqual([500, 1000, 2000, 8000]);
    expect([429, 408, 500, 503, 409].map(retryKindForStatus)).toEqual(['rate_limit', 'timeout', 'server', 'server', 'server']);
  });
});

describe('the middleware callback (non-streaming retries)', () => {
  const mk = (over = {}) => new RetryMiddleware(new ErrorClassificationMiddleware(), { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50, backoffMultiplier: 2, jitterFactor: 0, rateLimitMaxRetries: 2, ...over });
  const rate = (headers?: unknown) => Object.assign(new Error('429 rate limit'), { status: 429, headers });
  it('a 429 then success: one notice before the wait (attempt 2 of 3, kind rate_limit), then null when the retry starts; the result is the operation\'s', async () => {
    let n = 0; const seen: Array<RetryNotice | null> = [];
    const r = await mk().executeWithRetry(async () => { if (n++ === 0) throw rate(); return 'ok'; }, 't', (x) => seen.push(x));
    expect(r.result).toBe('ok'); expect(r.attemptCount).toBe(2);
    expect(seen).toEqual([{ attempt: 2, max: 3, delayMs: 10, kind: 'rate_limit' }, null]);
  });
  it('Retry-After on the error sets the wait (held to the cap); with none the backoff stands', async () => {
    const seen: Array<RetryNotice | null> = [];
    let n = 0; await mk().executeWithRetry(async () => { if (n++ === 0) throw rate({ 'retry-after-ms': '30' }); return 1; }, 't', (x) => seen.push(x));
    expect((seen[0] as RetryNotice).delayMs).toBe(30);
    const t0 = Date.now(); n = 0; await mk().executeWithRetry(async () => { if (n++ === 0) throw rate({ 'retry-after': '0.05' }); return 1; }, 't');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
    const big: Array<RetryNotice | null> = []; vi.useFakeTimers();
    const p = mk().executeWithRetry(async () => { if (big.length === 0) throw rate({ 'retry-after': '3600' }); return 1; }, 't', (x) => big.push(x));
    await vi.advanceTimersByTimeAsync(60_000); await p; vi.useRealTimers();
    expect((big[0] as RetryNotice).delayMs).toBe(60_000);
  });
  it('a 503 is "server error", a connection reset is "connection problem" (no count: bounded by time), the last attempt gives no notice and throws', async () => {
    const s: Array<RetryNotice | null> = []; let n = 0;
    await mk().executeWithRetry(async () => { if (n++ === 0) throw Object.assign(new Error('boom'), { status: 503 }); return 1; }, 't', (x) => s.push(x));
    expect(s[0]).toMatchObject({ kind: 'server', attempt: 2, max: 4 });
    const net: Array<RetryNotice | null> = []; n = 0;
    await mk({ networkRetryBudgetMs: 1000, networkMaxDelayMs: 20 }).executeWithRetry(async () => { if (n++ === 0) throw new Error('ECONNRESET'); return 1; }, 't', (x) => net.push(x));
    expect(net[0]).toMatchObject({ kind: 'network', attempt: 2 }); expect((net[0] as RetryNotice).max).toBeUndefined();
    const last: Array<RetryNotice | null> = [];
    await expect(mk().executeWithRetry(async () => { throw rate(); }, 't', (x) => last.push(x))).rejects.toThrow();
    expect(last.filter((x) => x).map((x) => (x as RetryNotice).attempt)).toEqual([2, 3]);   // the rate-limit cap: three attempts, two waits
    await expect(mk().executeWithRetry(async () => { throw Object.assign(new Error('bad'), { status: 401 }); }, 't', (x) => last.push(x))).rejects.toThrow();
  });
  it('a callback that throws never breaks the retry; no callback = the old behaviour', async () => {
    let n = 0; const r = await mk().executeWithRetry(async () => { if (n++ === 0) throw rate(); return 'fine'; }, 't', () => { throw new Error('display'); });
    expect(r.result).toBe('fine');
  });
});

describe('the SDK retry, observed through the fetch the clients use (the streamed turn)', () => {
  let off: (() => void) | undefined; let seen: Array<RetryNotice | null>;
  beforeEach(() => { seen = []; off = subscribeRetryNotices((n) => seen.push(n)); });
  afterEach(() => { off?.(); vi.restoreAllMocks(); });
  it('subscribing and unsubscribing is counted', () => { const n = retryObserverCount(); const o = subscribeRetryNotices(() => {}); expect(retryObserverCount()).toBe(n + 1); o(); expect(retryObserverCount()).toBe(n); });
  it('a 429 with Retry-After 8 shows the line for attempt 2 of 3; the retry request (retry-count 1) clears it; a 200 then shows nothing', () => {
    observeProviderResponse('https://api.example.com/v1/chat', 429, { 'retry-after': '8' }, 0);
    expect(seen).toEqual([{ attempt: 2, max: 3, delayMs: 8000, kind: 'rate_limit' }]);
    const c = observeProviderRequest('https://api.example.com/v1/chat', { 'x-stainless-retry-count': '1' });
    expect(c).toBe(1); expect(seen[1]).toBeNull();
    observeProviderResponse('https://api.example.com/v1/chat', 200, {}, c); expect(seen).toHaveLength(2);
  });
  it('a wait over 60 s is not what the SDK sleeps: its own backoff is shown; x-should-retry false, 4xx and the last retry show nothing', () => {
    observeProviderResponse('https://a.example/x', 429, { 'retry-after': '120' }, 1);
    expect(seen).toEqual([{ attempt: 3, max: 3, delayMs: 1000, kind: 'rate_limit' }]);
    seen.length = 0;
    observeProviderResponse('https://a.example/x', 429, { 'x-should-retry': 'false' }, 0); observeProviderResponse('https://a.example/x', 401, {}, 0); observeProviderResponse('https://a.example/x', 500, {}, 2);
    expect(seen).toEqual([]);
  });
  it('an SDK that sends no retry-count header (the Anthropic client in use) is counted by the failures just before on the same host', () => {
    const url = 'https://api.no-count.example/v1/messages';
    expect(observeProviderRequest(url, {})).toBe(0); observeProviderResponse(url, 500, {}, 0);
    const c1 = observeProviderRequest(url, {}); expect(c1).toBe(1); expect(seen[seen.length - 1]).toBeNull();
    observeProviderResponse(url, 500, {}, c1);
    expect(seen[seen.length - 1]).toMatchObject({ attempt: 3, max: 3, kind: 'server' });
    const c2 = observeProviderRequest(url, {}); expect(c2).toBe(2); observeProviderResponse(url, 200, {}, c2);
    expect(observeProviderRequest(url, {})).toBe(0);
  });
  it('through cortexProxyFetch: the response object and the request are passed through untouched; a 429 notice is emitted; with no subscriber nothing is read', async () => {
    const res = new Response('{}', { status: 429, headers: { 'retry-after': '2' } });
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(res);
    const init = { method: 'POST', body: '{"a":1}', headers: { 'x-test': '1' } };
    const got = await cortexProxyFetch('https://api.example.com/v1/x', init);
    expect(got).toBe(res); expect(spy).toHaveBeenCalledWith('https://api.example.com/v1/x', init);
    expect(seen).toEqual([{ attempt: 2, max: 3, delayMs: 2000, kind: 'rate_limit' }]);
    off?.(); off = undefined; seen.length = 0;
    const res2 = new Response('{}', { status: 429 }); spy.mockResolvedValue(res2);
    expect(await cortexProxyFetch('https://api.example.com/v1/x', init)).toBe(res2); expect(seen).toEqual([]);
  });
});
