import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';

const STATUS_URL = 'http://127.0.0.1:25808/api/conversations';
const ALLOWED_COOKIES = new Set(['aionui-webhost-session', 'aionui-session']);
const REQUEST_PATH = '/api/conversations';
const CONTROL_OR_SEPARATOR = /[\u0000-\u001f\u007f;,]/u;

function result(authenticated, httpStatus, reason) {
  return {
    authenticated,
    http_status: httpStatus,
    mode: 'desktopPairing',
    ...(reason ? { reason } : {}),
  };
}

function pathMatches(cookiePath, requestPath) {
  if (cookiePath === requestPath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

async function privateStoreReady(store) {
  if (typeof store?.filePath !== 'string' || !store.filePath) return false;
  const directory = path.dirname(store.filePath);
  let directoryInfo;
  try {
    directoryInfo = await lstat(directory);
  } catch {
    return false;
  }
  if (!directoryInfo.isDirectory() || (directoryInfo.mode & 0o7777) !== 0o700) return false;

  let fileInfo;
  try {
    fileInfo = await lstat(store.filePath);
  } catch {
    return false;
  }
  return fileInfo.isFile() && (fileInfo.mode & 0o7777) === 0o600;
}

function makeCookieHeader(session) {
  if (session?.version !== 1 || !Array.isArray(session.cookies)) return null;

  const now = Date.now();
  const cookies = session.cookies.filter((cookie) => {
    if (!ALLOWED_COOKIES.has(cookie?.name)
      || typeof cookie.value !== 'string'
      || typeof cookie.path !== 'string'
      || !cookie.path.startsWith('/')
      || CONTROL_OR_SEPARATOR.test(cookie.value)
      || CONTROL_OR_SEPARATOR.test(cookie.path)
      || cookie.secure !== false
      || !(cookie.expiresAt === null || Number.isFinite(cookie.expiresAt))) {
      return false;
    }
    return (cookie.expiresAt === null || cookie.expiresAt > now)
      && pathMatches(cookie.path, REQUEST_PATH);
  });

  const selected = new Map();
  for (const cookie of cookies.sort((a, b) => b.path.length - a.path.length)) {
    if (!selected.has(cookie.name)) selected.set(cookie.name, cookie);
  }

  if ([...ALLOWED_COOKIES].some((name) => !selected.has(name))) return null;
  return [...selected.values()].map(({ name, value }) => `${name}=${value}`).join('; ');
}

/** Return a sanitized authentication check for the local AionUi desktop pairing session. */
export async function getPairedAionUiStatus({
  fetchImpl = globalThis.fetch,
  store = createPairedSessionStore(),
} = {}) {
  try {
    // Check metadata before calling load(), because load() reads the private file.
    if (!await privateStoreReady(store)) return result(false, 'unavailable', 'not_paired');

    const session = await store.load();
    if (!session) return result(false, 'unavailable', 'not_paired');

    if (session?.version !== 1 || !Array.isArray(session.cookies)) {
      return result(false, 'unavailable', 'not_paired');
    }
    if (session.cookies.some((item) => ALLOWED_COOKIES.has(item?.name)
      && Number.isFinite(item.expiresAt) && item.expiresAt <= Date.now())) {
      return result(false, 'unavailable', 'expired');
    }
    const cookie = makeCookieHeader(session);
    if (!cookie) return result(false, 'unavailable', 'not_paired');

    let response;
    try {
      response = await fetchImpl(STATUS_URL, {
        method: 'GET',
        headers: { Cookie: cookie },
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return result(false, 'unavailable', 'unavailable');
    }

    const status = response?.status;
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      return result(false, 'unavailable', 'unavailable');
    }
    if (status === 200) return result(true, 200);
    if (status === 401) return result(false, 401, 'expired');
    if (status >= 300 && status < 400) return result(false, status, 'rejected');
    return result(false, status, 'rejected');
  } catch {
    // Never surface filesystem, parser, fetch, or response errors that could
    // contain credential values, paths, URLs, or response content.
    return result(false, 'unavailable', 'not_paired');
  }
}
