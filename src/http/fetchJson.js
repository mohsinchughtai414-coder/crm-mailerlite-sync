// Small fetch wrapper with timeouts and limited retries for safe cases.
// Retries: 429 (honours Retry-After, capped) and 5xx/network errors for GET only.
// Writes are NOT blindly retried: an uncertain write is surfaced so the caller can hold it for review.

export class ApiError extends Error {
  constructor(message, { status = 0, body = null, uncertain = false, provider = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.uncertain = uncertain; // true = the write may or may not have happened
    this.provider = provider;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function fetchJson(url, { method = 'GET', headers = {}, body, provider = '', timeoutMs = 10000, maxRetries = 2, fetchImpl = fetch } = {}) {
  const isRead = method === 'GET';
  let attempt = 0;
  for (;;) {
    attempt += 1;
    let res;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        res = await fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl.signal });
      } finally { clearTimeout(t); }
    } catch (err) {
      // Our own call budget: the request was never sent, so it is safe to retry later.
      if (err?.budget) throw new ApiError(`${provider} call budget used up`, { provider, status: 'budget', uncertain: false });
      if (isRead && attempt <= maxRetries) { await sleep(300 * attempt); continue; }
      throw new ApiError(`${provider} ${method} network error`, { provider, uncertain: !isRead });
    }

    if (res.status === 429 && attempt <= maxRetries) {
      const wait = Math.min(Number(res.headers.get('Retry-After') || 2), 10) * 1000;
      await sleep(wait);
      continue; // 429 means the request was rejected, so retrying a write is safe
    }
    if (res.status >= 500 && isRead && attempt <= maxRetries) { await sleep(300 * attempt); continue; }

    let data = null;
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; } }

    if (!res.ok) {
      throw new ApiError(`${provider} ${method} failed with ${res.status}`, {
        status: res.status, body: data, provider,
        uncertain: !isRead && (res.status >= 500 || res.status === 408),
      });
    }
    return { status: res.status, data, headers: res.headers };
  }
}
