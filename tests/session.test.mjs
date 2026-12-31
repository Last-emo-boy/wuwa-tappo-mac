import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import path from 'node:path';
import { parse } from 'acorn';
import { contract } from '../scripts/network-smoke.mjs';
import { profile, root } from './frontend-context.mjs';

const script = await readFile(new URL('../scripts/mac-session.js', import.meta.url), 'utf8');
const copy = (value) => JSON.parse(JSON.stringify(value));

class FakeStorage {
  #map = new Map();
  getItem(key) { return this.#map.get(String(key)) ?? null; }
  setItem(key, value) {
    key = String(key); value = String(value);
    this.#map.set(key, value);
    Object.defineProperty(this, key, { value, writable: true, enumerable: true, configurable: true });
  }
  removeItem(key) { this.#map.delete(String(key)); delete this[String(key)]; }
  clear() { for (const key of this.#map.keys()) delete this[key]; this.#map.clear(); }
  key(index) { return [...this.#map.keys()][index] ?? null; }
  get length() { return this.#map.size; }
}

function nativeBackend(initial = { revision: 0, cookies: [], storage: {}, persistence: 'keychain' }) {
  let snapshot = copy(initial);
  const listeners = [];
  const calls = [];
  let rejectWrite = false;
  let rejectSync = false;
  let writeBarrier = null;
  return {
    calls,
    snapshot: () => copy(snapshot),
    failWrites(value) { rejectWrite = value; },
    failSync(value) { rejectSync = value; },
    holdWrites(promise) { writeBarrier = promise; },
    async invoke(command, payload, callbacks) {
      calls.push({ command, payload });
      if (command === 'plugin:event|listen') {
        if (rejectSync) throw new Error('synthetic listener unavailable');
        listeners.push(callbacks.get(payload.handler)); return listeners.length;
      }
      if (command === 'session_snapshot') return copy(snapshot);
      assert.equal(command, 'session_apply');
      if (writeBarrier) await writeBarrier;
      if (rejectWrite) throw new Error('synthetic keychain locked');
      const mutation = payload.mutation;
      if (mutation.kind === 'set_cookie') {
        const cookie = copy(mutation.cookie);
        snapshot.cookies = snapshot.cookies.filter((item) => item.name !== cookie.name || item.path !== cookie.path);
        if (cookie.expiresAt === null || cookie.expiresAt > Date.now()) snapshot.cookies.push(cookie);
      } else if (mutation.kind === 'set_storage') {
        if (mutation.value === null) delete snapshot.storage[mutation.key];
        else snapshot.storage[mutation.key] = mutation.value;
      } else if (mutation.kind === 'clear_storage') snapshot.storage = {};
      else assert.fail(`Unexpected session mutation ${mutation.kind}`);
      snapshot.revision += 1;
      for (const listener of listeners) listener({ payload: copy(snapshot) });
      return copy(snapshot);
    },
    broadcast(value) { for (const listener of listeners) listener({ payload: copy(value) }); },
  };
}

function webview(native, pathname = '/index.html') {
  const storage = new FakeStorage();
  const elements = new Map();
  const events = [];
  const callbacks = new Map();
  const makeElement = () => ({
    style: {},
    children: [],
    setAttribute() {},
    addEventListener() {},
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); if (child.id) elements.set(child.id, child); },
    remove() { elements.delete(this.id); },
  });
  const document = {
    readyState: 'complete',
    body: makeElement(),
    documentElement: makeElement(),
    getElementById: (id) => elements.get(id),
    createElement: () => makeElement(),
    addEventListener() {},
  };
  const window = {
    localStorage: storage,
    dispatchEvent(event) { events.push(event); },
    __TAURI_INTERNALS__: {
      invoke: (command, payload) => native.invoke(command, payload, callbacks),
      transformCallback(callback) { const id = callbacks.size + 1; callbacks.set(id, callback); return id; },
    },
  };
  const location = { protocol: 'tauri:', hostname: 'localhost', pathname, href: `tauri://localhost${pathname}` };
  const context = vm.createContext({
    window, document, location, console,
    CustomEvent: class { constructor(type, detail) { this.type = type; Object.assign(this, detail); } },
    StorageEvent: class { constructor(type, detail) { this.type = type; Object.assign(this, detail); } },
  });
  vm.runInContext(script.replace('__WUWATAPPO_SESSION_SNAPSHOT__', JSON.stringify(native.snapshot())), context);
  return { window, document, storage, events, elements, location, context, flush: () => window.__WUWATAPPO_SESSION__.flush() };
}

test('cookie setter immediately serves the original frontend while writes commit securely', async () => {
  const native = nativeBackend();
  const view = webview(native);
  let release;
  native.holdWrites(new Promise((resolve) => { release = resolve; }));
  view.document.cookie = 'kuro_infoToken=synthetic-token; Max-Age=604800; path=/; SameSite=None; Secure';
  assert.equal(view.document.cookie, 'kuro_infoToken=synthetic-token');
  assert.equal(native.snapshot().cookies.length, 0);
  release();
  await view.flush();
  assert.equal(native.snapshot().cookies[0].value, 'synthetic-token');
  assert.equal(native.snapshot().cookies[0].secure, true);
  assert.equal(native.snapshot().cookies[0].sameSite, 'none');
  assert.equal(view.storage.length, 0);
});

test('expiry, deletion, Max-Age precedence, cookie path and duplicate names preserve browser semantics', async () => {
  const native = nativeBackend();
  const view = webview(native, '/nested/item');
  view.document.cookie = 'pet=global; Max-Age=60; Path=/';
  view.document.cookie = 'pet=nested; Max-Age=60; Path=/nested';
  assert.equal(view.document.cookie, 'pet=nested; pet=global');
  view.location.pathname = '/nestedness';
  assert.equal(view.document.cookie, 'pet=global');
  view.location.pathname = '/nested/item';
  view.document.cookie = 'pet=; Path=/nested; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
  assert.equal(view.document.cookie, 'pet=global');
  view.document.cookie = 'pet=deleted; Path=/; Expires=Fri, 01 Jan 2100 00:00:00 GMT; Max-Age=0';
  assert.equal(view.document.cookie, '');
  await view.flush();
  assert.deepEqual(native.snapshot().cookies, []);
});

test('invalid domain, insecure SameSite=None and HttpOnly setters are ignored', async () => {
  const native = nativeBackend();
  const view = webview(native);
  view.document.cookie = 'token=synthetic; Domain=external.example';
  view.document.cookie = 'token=synthetic; SameSite=None';
  view.document.cookie = 'token=synthetic; HttpOnly';
  view.document.cookie = 'invalid name=synthetic';
  await view.flush();
  assert.equal(view.document.cookie, '');
  assert.equal(native.calls.filter((call) => call.command === 'session_apply').length, 0);
});

test('SDK and pending role credentials use Keychain bridge while ordinary settings stay in WebView storage', async () => {
  const native = nativeBackend();
  const view = webview(native);
  const local = view.window.localStorage;
  local.setItem('__KrSDK_USER_TOKEN__', 'synthetic-sdk-value');
  local.setItem('overseas-pending-role-select', JSON.stringify({ loginInfo: { accessToken: 'synthetic' } }));
  local.setItem('ui-scale', '1.25');
  assert.equal(local.getItem('__KrSDK_USER_TOKEN__'), 'synthetic-sdk-value');
  assert.equal(view.storage.getItem('__KrSDK_USER_TOKEN__'), null);
  assert.equal(view.storage.getItem('overseas-pending-role-select'), null);
  assert.equal(view.storage.getItem('ui-scale'), '1.25');
  assert.equal(local.length, 3);
  assert.deepEqual([...Object.keys(local)].sort(), ['__KrSDK_USER_TOKEN__', 'overseas-pending-role-select', 'ui-scale'].sort());
  await view.flush();
  assert.equal(native.snapshot().storage.__KrSDK_USER_TOKEN__, 'synthetic-sdk-value');
  local.removeItem('__KrSDK_USER_TOKEN__');
  await view.flush();
  assert.equal(local.getItem('__KrSDK_USER_TOKEN__'), null);
  local.clear();
  await view.flush();
  assert.equal(local.length, 0);
  assert.deepEqual(native.snapshot().storage, {});
});

test('native events synchronize multiple windows, preserve concurrent pending changes, and ignore old revisions', async () => {
  const native = nativeBackend();
  const first = webview(native);
  const second = webview(native);
  await Promise.all([first.flush(), second.flush()]);
  first.document.cookie = 'kuro_infoToken=synthetic-a; Path=/; Max-Age=60; Secure; SameSite=None';
  second.window.localStorage.setItem('__KrSDK_USER_INFO__', '{"synthetic":true}');
  await Promise.all([first.flush(), second.flush()]);
  assert.equal(second.document.cookie, 'kuro_infoToken=synthetic-a');
  assert.equal(first.window.localStorage.getItem('__KrSDK_USER_INFO__'), '{"synthetic":true}');
  assert.ok(first.events.some((event) => event.type === 'storage' && event.key === '__KrSDK_USER_INFO__'));
  native.broadcast({ revision: 0, cookies: [], storage: {} });
  assert.equal(second.document.cookie, 'kuro_infoToken=synthetic-a');
  assert.equal(first.window.localStorage.getItem('__KrSDK_USER_INFO__'), '{"synthetic":true}');
});

test('Keychain denial is visible, rejects the barrier, and can be retried without a plaintext fallback', async () => {
  const native = nativeBackend();
  native.failWrites(true);
  const view = webview(native);
  view.window.localStorage.setItem('__KrSDK_USER_TOKEN__', 'synthetic-retry');
  await assert.rejects(view.flush(), /Keychain/);
  assert.ok(view.elements.has('wuwatappo-session-error'));
  assert.equal(view.storage.getItem('__KrSDK_USER_TOKEN__'), null);
  assert.equal(native.snapshot().storage.__KrSDK_USER_TOKEN__, undefined);
  assert.equal(view.window.__WUWATAPPO_SESSION__.status().failed, true);
  native.failWrites(false);
  await view.window.__WUWATAPPO_SESSION__.retry();
  assert.equal(native.snapshot().storage.__KrSDK_USER_TOKEN__, 'synthetic-retry');
  assert.equal(view.elements.has('wuwatappo-session-error'), false);
  assert.equal(view.window.__WUWATAPPO_SESSION__.status().failed, false);
});

test('new windows receive the committed snapshot and a fresh app session can restore it', async () => {
  const native = nativeBackend();
  const first = webview(native);
  first.document.cookie = 'kuro_infoToken=synthetic-restored; Path=/; Max-Age=60; Secure; SameSite=None';
  first.window.localStorage.setItem('overseas-pending-role-select', '{"loginInfo":{"accessToken":"synthetic"}}');
  await first.flush();
  const reopened = webview(nativeBackend(native.snapshot()));
  assert.equal(reopened.document.cookie, 'kuro_infoToken=synthetic-restored');
  assert.equal(reopened.window.localStorage.getItem('overseas-pending-role-select'), '{"loginInfo":{"accessToken":"synthetic"}}');
  await reopened.flush();
});

async function officialTokenFlow(view, refreshToken) {
  const source = await readFile(path.join(root, profile.preparedDir, 'assets', contract.source.main), 'utf8');
  const nodes = parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body;
  const bindings = [
    'getCookie', 'setCookie', 'TOKEN_RENEW_THRESHOLD_MS', 'TOKEN_RENEW_POLL_INTERVAL_MS',
    'parseTokenExpireMs', 'getTokenRemainingMs', 'shouldRenewToken',
    'applyAuthTokens', 'clearAuthTokens', 'renewTokenIfNeeded', 'isDeviceSessionSleeping', 'setDeviceSessionSleeping',
  ];
  const definitions = bindings.map(name => {
    const node = nodes.find(node => node.type === 'FunctionDeclaration' && node.id.name === name)
      ?? nodes.flatMap(node => node.declarations ?? []).find(node => node.id.name === name);
    assert.ok(node, 'Expected the official token binding: ' + name);
    return (node.type === 'VariableDeclarator' ? 'const ' : '') + source.slice(node.start, node.end) + ';';
  });
  Object.assign(view.context, {
    refreshToken,
    unwrapApiData: response => response,
    parseApiErrorCode: error => error.code,
  });
  return vm.runInContext(definitions.join('\n') + `
    let renewInFlight = null;
    ({ getCookie, applyAuthTokens, clearAuthTokens, renewTokenIfNeeded, isDeviceSessionSleeping,
       threshold: TOKEN_RENEW_THRESHOLD_MS, pollInterval: TOKEN_RENEW_POLL_INTERVAL_MS })
  `, view.context);
}

test('official 1.0.7 login and renewal keep the server expiry across Keychain restores', async () => {
  const base = Math.floor(Date.now() / 1000) * 1000;
  const signedInUntil = base + 60 * 60 * 1000;
  const renewedUntil = base + 4 * 24 * 60 * 60 * 1000;
  const fields = contract.auth.tokenLifetime;
  const native = nativeBackend();
  const first = webview(native);
  const login = await officialTokenFlow(first, () => assert.fail('Renewal is not part of setting the initial token'));
  assert.equal(login.threshold, fields.renewalThresholdMs);
  assert.equal(login.pollInterval, fields.pollIntervalMs);
  login.applyAuthTokens({ token: 'synthetic-business-session', [fields.loginExpiryField]: signedInUntil / 1000 });
  await first.flush();
  assert.deepEqual(native.snapshot().cookies.map(cookie => cookie.expiresAt), [signedInUntil, signedInUntil]);

  const secondNative = nativeBackend(native.snapshot());
  const reopened = webview(secondNative);
  assert.equal(reopened.storage.getItem('kuro_infoToken'), null);
  let renewals = 0;
  const auth = await officialTokenFlow(reopened, async () => {
    renewals += 1;
    return { [fields.renewalExpiryField]: renewedUntil };
  });
  assert.equal(auth.getCookie('infoToken'), 'synthetic-business-session');
  assert.equal(await auth.renewTokenIfNeeded(), true);
  await reopened.flush();
  assert.equal(await auth.renewTokenIfNeeded(), false);
  assert.equal(renewals, 1);

  const afterRenewal = webview(nativeBackend(secondNative.snapshot()));
  assert.match(afterRenewal.document.cookie, /kuro_infoToken=synthetic-business-session/);
  assert.match(afterRenewal.document.cookie, new RegExp('kuro_lastLoginTime=' + renewedUntil));
  assert.deepEqual(secondNative.snapshot().cookies.map(cookie => cookie.expiresAt), [renewedUntil, renewedUntil]);
});

test('device sleep survives renewal and relaunch, then clears on activation or logout', async () => {
  const until = Math.floor(Date.now() / 1000) * 1000 + 60_000;
  const renewed = until + 3_600_000;
  const native = nativeBackend();
  const view = webview(native);
  const auth = await officialTokenFlow(view, async () => ({ expire_at_ms: renewed }));
  auth.applyAuthTokens({ token: 'synthetic', expire_time: until, is_active: 0 });
  await view.flush();
  assert.equal(auth.isDeviceSessionSleeping(), true);
  assert.equal(await auth.renewTokenIfNeeded(true), true);
  await view.flush();
  const sleeping = native.snapshot().cookies.find(c => c.name === contract.auth.deviceSleepingCookie);
  assert.equal(sleeping.expiresAt, renewed);

  const restored = nativeBackend(native.snapshot());
  const reopened = webview(restored);
  const session = await officialTokenFlow(reopened, () => assert.fail('No renewal expected'));
  assert.equal(session.isDeviceSessionSleeping(), true);
  session.applyAuthTokens({ token: 'synthetic', expire_time: renewed, is_active: 1 });
  await reopened.flush();
  assert.equal(session.isDeviceSessionSleeping(), false);
  assert.equal(restored.snapshot().cookies.some(c => c.name === contract.auth.deviceSleepingCookie), false);
  session.applyAuthTokens({ token: 'synthetic', expire_time: renewed, is_active: 0 });
  session.clearAuthTokens();
  await reopened.flush();
  assert.deepEqual(restored.snapshot().cookies, []);
});

test('official logout deletes the stored business session even if renewal is in flight', async () => {
  const expiration = Math.floor(Date.now() / 1000) * 1000 + 60_000;
  const fields = contract.auth.tokenLifetime;
  const native = nativeBackend();
  const view = webview(native);
  let finish;
  const auth = await officialTokenFlow(view, () => new Promise(resolve => { finish = resolve; }));
  auth.applyAuthTokens({ token: 'synthetic-logout', [fields.loginExpiryField]: expiration });
  await view.flush();
  const inFlight = auth.renewTokenIfNeeded(true);
  auth.clearAuthTokens();
  await view.flush();
  finish({ [fields.renewalExpiryField]: expiration + 60_000 });
  assert.equal(await inFlight, false);
  await view.flush();
  assert.deepEqual(native.snapshot().cookies, []);
  assert.equal(webview(nativeBackend(native.snapshot())).document.cookie, '');
});

test('a failed native subscription must reconnect before retry reports success', async () => {
  const native = nativeBackend();
  native.failSync(true);
  const first = webview(native);
  await assert.rejects(first.flush(), /synchronization/);
  assert.equal(first.window.__WUWATAPPO_SESSION__.status().failed, true);
  native.failSync(false);
  await first.window.__WUWATAPPO_SESSION__.retry();
  const second = webview(native);
  await second.flush();
  second.document.cookie = 'probe=synthetic; Path=/; Max-Age=60';
  await second.flush();
  assert.equal(first.document.cookie, 'probe=synthetic');
  assert.equal(first.window.__WUWATAPPO_SESSION__.status().failed, false);
});

test('explicit memory mode retains shared cookie and SDK semantics without plaintext credential storage', async () => {
  const native = nativeBackend({ revision: 0, cookies: [], storage: {}, persistence: 'memory' });
  const main = webview(native);
  const login = webview(native);
  await Promise.all([main.flush(), login.flush()]);
  main.document.cookie = 'kuro_infoToken=synthetic-memory; Path=/; Max-Age=604800; Secure; SameSite=None';
  login.window.localStorage.setItem('__KrSDK_USER_TOKEN__', 'synthetic-sdk-memory');
  login.window.localStorage.setItem('__KrSDK_USER_INFO__', '{"synthetic":true}');
  login.window.localStorage.setItem('overseas-pending-role-select', '{"loginInfo":{"accessToken":"synthetic"}}');
  await Promise.all([main.flush(), login.flush()]);
  assert.equal(login.document.cookie, 'kuro_infoToken=synthetic-memory');
  assert.equal(main.window.localStorage.getItem('__KrSDK_USER_TOKEN__'), 'synthetic-sdk-memory');
  assert.equal(main.window.localStorage.getItem('__KrSDK_USER_INFO__'), '{"synthetic":true}');
  assert.equal(main.window.__WUWATAPPO_SESSION__.status().persistence, 'memory');
  assert.equal(login.window.__WUWATAPPO_SESSION__.status().persistence, 'memory');
  assert.equal(main.storage.getItem('__KrSDK_USER_TOKEN__'), null);
  assert.equal(login.storage.getItem('__KrSDK_USER_TOKEN__'), null);
  assert.equal(login.storage.getItem('__KrSDK_USER_INFO__'), null);
  assert.equal(login.storage.getItem('overseas-pending-role-select'), null);
  main.document.cookie = 'kuro_infoToken=; Path=/; Max-Age=0; Secure; SameSite=None';
  login.window.localStorage.clear();
  await Promise.all([main.flush(), login.flush()]);
  assert.equal(main.document.cookie, '');
  assert.equal(login.window.localStorage.getItem('__KrSDK_USER_TOKEN__'), null);
});

test('a fresh memory-mode app session starts empty rather than restoring the preceding process', async () => {
  const original = webview(nativeBackend({ revision: 0, cookies: [], storage: {}, persistence: 'memory' }));
  original.document.cookie = 'kuro_infoToken=synthetic-do-not-restore; Path=/; Max-Age=60';
  original.window.localStorage.setItem('__KrSDK_USER_TOKEN__', 'synthetic-do-not-restore');
  await original.flush();
  const restarted = webview(nativeBackend({ revision: 0, cookies: [], storage: {}, persistence: 'memory' }));
  await restarted.flush();
  assert.equal(restarted.document.cookie, '');
  assert.equal(restarted.window.localStorage.getItem('__KrSDK_USER_TOKEN__'), null);
  assert.equal(restarted.window.__WUWATAPPO_SESSION__.status().revision, 0);
  assert.equal(restarted.window.__WUWATAPPO_SESSION__.status().persistence, 'memory');
});

test('memory-mode synchronization errors do not ask for Keychain authorization or switch modes', async () => {
  const native = nativeBackend({ revision: 0, cookies: [], storage: {}, persistence: 'memory' });
  native.failWrites(true);
  const view = webview(native);
  view.window.localStorage.setItem('__KrSDK_USER_TOKEN__', 'synthetic-memory-retry');
  await assert.rejects(view.flush(), /this session/);
  const error = view.elements.get('wuwatappo-session-error');
  assert.ok(error);
  assert.ok(!error.children[0].textContent.includes('keychain'));
  assert.equal(error.children[1].textContent, 'Retry session');
  assert.equal(view.window.__WUWATAPPO_SESSION__.status().persistence, 'memory');
  assert.equal(view.storage.getItem('__KrSDK_USER_TOKEN__'), null);
  native.failWrites(false);
  await view.window.__WUWATAPPO_SESSION__.retry();
  assert.equal(view.window.localStorage.getItem('__KrSDK_USER_TOKEN__'), 'synthetic-memory-retry');
  assert.equal(view.window.__WUWATAPPO_SESSION__.status().persistence, 'memory');
});
