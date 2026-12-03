import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { createPairedSessionStore } from '../scripts/aionui-pair.mjs';
import { getPairedAionUiStatus } from '../src/paired-aionui-status.mjs';

const COOKIE_VALUE = 'secret-test-session-value';

async function makeStore(t, cookies = null) {
  const root = await mkdtemp(path.join(process.cwd(), '.paired-status-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const store = createPairedSessionStore({ filePath: path.join(root, 'private', 'session.json') });
  if (cookies) {
    await store.save({ version: 1, cookies });
  } else {
    await mkdir(path.dirname(store.filePath), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(store.filePath), 0o700);
  }
  return store;
}

function validCookies(overrides = {}) {
  return [
    { name: 'aionui-webhost-session', value: COOKIE_VALUE, path: '/', secure: false, httpOnly: true, expiresAt: null },
    { name: 'aionui-session', value: 'second-test-session-value', path: '/api', secure: false, httpOnly: true, expiresAt: null },
    { name: 'unrelated', value: 'must-not-be-sent', path: '/', secure: false, httpOnly: true, expiresAt: null },
  ].map((cookie) => ({ ...cookie, ...(overrides[cookie.name] || {}) }));
}

test('HTTP 200 reports authenticated and sends only eligible session cookies', async (t) => {
  const store = await makeStore(t, validCookies());
  let bodyRead = false;
  const status = await getPairedAionUiStatus({
    store,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:25808/api/conversations');
      assert.equal(init.method, 'GET');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.signal.aborted, false);
      assert.equal(init.headers.Cookie, 'aionui-session=second-test-session-value; aionui-webhost-session=secret-test-session-value');
      assert.deepEqual(Object.keys(init), ['method', 'headers', 'redirect', 'signal']);
      return {
        status: 200,
        get body() { bodyRead = true; throw new Error('body must not be read'); },
      };
    },
  });

  assert.deepEqual(status, { authenticated: true, http_status: 200, mode: 'desktopPairing' });
  assert.equal(bodyRead, false);
  assert.equal(JSON.stringify(status).includes(COOKIE_VALUE), false);
});

test('HTTP 401 reports an expired session without exposing response details', async (t) => {
  const store = await makeStore(t, validCookies());
  const status = await getPairedAionUiStatus({
    store,
    fetchImpl: async () => ({ status: 401, secret: COOKIE_VALUE, body: 'private conversation text' }),
  });
  assert.deepEqual(status, { authenticated: false, http_status: 401, mode: 'desktopPairing', reason: 'expired' });
  assert.equal(JSON.stringify(status).includes(COOKIE_VALUE), false);
  assert.equal(JSON.stringify(status).includes('private conversation'), false);
});

test('missing paired file reports not_paired without calling load or fetch', async (t) => {
  const realStore = await makeStore(t);
  let loadCalls = 0;
  let fetchCalls = 0;
  const store = {
    filePath: realStore.filePath,
    async load() { loadCalls += 1; return null; },
  };
  const status = await getPairedAionUiStatus({
    store,
    fetchImpl: async () => { fetchCalls += 1; return { status: 200 }; },
  });
  assert.deepEqual(status, { authenticated: false, http_status: 'unavailable', mode: 'desktopPairing', reason: 'not_paired' });
  assert.equal(loadCalls, 0);
  assert.equal(fetchCalls, 0);
});

test('redirects are rejected and never followed', async (t) => {
  const store = await makeStore(t, validCookies());
  let calls = 0;
  const status = await getPairedAionUiStatus({
    store,
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init.redirect, 'manual');
      return { status: 302, headers: { location: 'http://127.0.0.1:25808/private?token=secret' } };
    },
  });
  assert.deepEqual(status, { authenticated: false, http_status: 302, mode: 'desktopPairing', reason: 'rejected' });
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(status).includes('token'), false);
});

test('network errors return sanitized unavailable status', async (t) => {
  const store = await makeStore(t, validCookies());
  const status = await getPairedAionUiStatus({
    store,
    fetchImpl: async () => { throw new Error(`failure ${COOKIE_VALUE}`); },
  });
  assert.deepEqual(status, { authenticated: false, http_status: 'unavailable', mode: 'desktopPairing', reason: 'unavailable' });
  assert.equal(JSON.stringify(status).includes(COOKIE_VALUE), false);
});

test('locally expired cookies are not sent', async (t) => {
  const store = await makeStore(t, validCookies({
    'aionui-session': { expiresAt: Date.now() - 1 },
  }));
  let fetchCalls = 0;
  const status = await getPairedAionUiStatus({
    store,
    fetchImpl: async () => { fetchCalls += 1; return { status: 200 }; },
  });
  assert.deepEqual(status, { authenticated: false, http_status: 'unavailable', mode: 'desktopPairing', reason: 'expired' });
  assert.equal(fetchCalls, 0);
});

test('unsafe directory permissions prevent loading session content', async (t) => {
  const store = await makeStore(t, validCookies());
  await chmod(path.dirname(store.filePath), 0o755);
  let loadCalls = 0;
  let fetchCalls = 0;
  const guardedStore = {
    filePath: store.filePath,
    async load() { loadCalls += 1; return store.load(); },
  };
  const status = await getPairedAionUiStatus({
    store: guardedStore,
    fetchImpl: async () => { fetchCalls += 1; return { status: 200 }; },
  });
  assert.deepEqual(status, { authenticated: false, http_status: 'unavailable', mode: 'desktopPairing', reason: 'not_paired' });
  assert.equal(loadCalls, 0);
  assert.equal(fetchCalls, 0);
});

test('unsafe file permissions prevent loading session content', async (t) => {
  const store = await makeStore(t, validCookies());
  await chmod(store.filePath, 0o644);
  let loadCalls = 0;
  let fetchCalls = 0;
  const guardedStore = {
    filePath: store.filePath,
    async load() { loadCalls += 1; return store.load(); },
  };
  const status = await getPairedAionUiStatus({
    store: guardedStore,
    fetchImpl: async () => { fetchCalls += 1; return { status: 200 }; },
  });
  assert.deepEqual(status, { authenticated: false, http_status: 'unavailable', mode: 'desktopPairing', reason: 'not_paired' });
  assert.equal(loadCalls, 0);
  assert.equal(fetchCalls, 0);
});
