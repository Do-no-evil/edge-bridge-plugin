/**
 * Bind an explicitly injected authenticated desktopPairing client to the two
 * fixed E2E GET routes. No session store, global fetch, or network default.
 * The current aionui-pair exports do not expose a reusable arbitrary GET client.
 */
import { AIONUI_NATIVE_TEAM_E2E_OBSERVATION_TARGET as TARGET } from './aionui-native-team-e2e-observation.mjs';
import { createPairedAionUiTeamE2EGetClient } from '../scripts/aionui-pair.mjs';

const BASE_URL = 'http://127.0.0.1:25808';
const ACTIVITY_PATH = `/api/teams/${TARGET.team_id}/activity`;
const CONVERSATION_PATH = `/api/conversations/${TARGET.leader_conversation_id}/messages`;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const CURSOR_MAX_LENGTH = 4096;

function reject(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function uniqueParams(url, allowed, required) {
  const seen = new Set();
  for (const [key] of url.searchParams) {
    if (!allowed.has(key) || seen.has(key)) return false;
    seen.add(key);
  }
  return [...required].every((key) => url.searchParams.has(key));
}

function validateFixedUrl(value) {
  let url;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch {
    throw reject('FIXED_ROUTE_REJECTED');
  }
  if (url.origin !== BASE_URL || url.username || url.password || url.hash) {
    throw reject('FIXED_ROUTE_REJECTED');
  }

  if (url.pathname === ACTIVITY_PATH) {
    if (!uniqueParams(url, new Set(['kind', 'limit', 'cursor_ts', 'cursor_id']), new Set(['kind', 'limit']))
      || url.searchParams.get('kind') !== 'message'
      || url.searchParams.get('limit') !== '50') throw reject('FIXED_QUERY_REJECTED');
    const hasTs = url.searchParams.has('cursor_ts');
    const hasId = url.searchParams.has('cursor_id');
    if (hasTs !== hasId) throw reject('FIXED_QUERY_REJECTED');
    if (hasTs) {
      const tsText = url.searchParams.get('cursor_ts');
      const ts = Number(tsText);
      const id = url.searchParams.get('cursor_id');
      if (!/^[1-9]\d*$/u.test(tsText) || !Number.isSafeInteger(ts)
        || typeof id !== 'string' || !ID_PATTERN.test(id)) throw reject('FIXED_QUERY_REJECTED');
    }
    return url;
  }

  if (url.pathname === CONVERSATION_PATH) {
    if (!uniqueParams(url, new Set(['limit', 'before', 'after']), new Set(['limit']))
      || url.searchParams.get('limit') !== '100'
      || (url.searchParams.has('before') && url.searchParams.has('after'))) {
      throw reject('FIXED_QUERY_REJECTED');
    }
    for (const name of ['before', 'after']) {
      if (!url.searchParams.has(name)) continue;
      const cursor = url.searchParams.get(name);
      if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > CURSOR_MAX_LENGTH
        || /[\u0000-\u001f\u007f]/u.test(cursor)) throw reject('FIXED_QUERY_REJECTED');
    }
    return url;
  }
  throw reject('FIXED_ROUTE_REJECTED');
}

function safeResponse(response, requestedUrl) {
  if (!response || typeof response !== 'object') throw reject('PAIRED_GET_UNAVAILABLE');
  if (response.redirected === true || (response.status >= 300 && response.status < 400)) {
    throw reject('REDIRECT_REJECTED');
  }
  if (response.url) {
    let actual;
    try { actual = new URL(response.url); } catch { throw reject('REDIRECT_REJECTED'); }
    if (actual.href !== requestedUrl.href) throw reject('REDIRECT_REJECTED');
  }
  return Object.freeze({
    status: response.status,
    url: requestedUrl.href,
    redirected: false,
    ...(typeof response.json === 'function' ? { json: () => response.json() } : {}),
  });
}

/**
 * Returns `{ok:false, code:'PAIRED_GET_UNAVAILABLE'}` unless an authenticated
 * GET-only paired client is explicitly injected. The client must itself use
 * the existing desktopPairing identity; this module never reads credentials.
 */
export function createAionUiNativeTeamE2EPairedGetClient({
  pairedClient,
  allowLive = false,
  fetchImpl,
  store,
} = {}) {
  if (pairedClient === undefined && allowLive === true) {
    const paired = createPairedAionUiTeamE2EGetClient({ allowLive: true, fetchImpl, store });
    if (!paired.ok) return paired;
    pairedClient = paired.client;
  }
  if (typeof pairedClient?.get !== 'function') {
    return { ok: false, status: 'unavailable', code: 'PAIRED_GET_UNAVAILABLE' };
  }

  const client = Object.freeze({
    async get(urlValue, options = {}) {
      const url = validateFixedUrl(urlValue);
      if (!options || typeof options !== 'object' || Array.isArray(options)
        || Object.keys(options).some((key) => !['method', 'redirect', 'signal'].includes(key))
        || (options.method !== undefined && options.method !== 'GET')
        || (options.redirect !== undefined && options.redirect !== 'manual')) {
        throw reject('GET_ONLY_REQUIRED');
      }
      let response;
      try {
        response = await pairedClient.get(url, {
          method: 'GET',
          redirect: 'manual',
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch {
        throw reject('PAIRED_GET_FAILED');
      }
      return safeResponse(response, url);
    },
  });
  return { ok: true, status: 'ready', client };
}
