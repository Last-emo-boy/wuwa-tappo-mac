import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { parse } from 'acorn';
import { contract, profile } from './frontend-context.mjs';
import { patchSessionBarriers, patchLoginReady, patchDomesticSdkUrls, patchMacAbout } from '../scripts/patch-frontend.mjs';

const root = new URL('../', import.meta.url);

test('every application runtime command has a macOS handler', async () => {
  const modules = ['lib', 'windows', 'storage', 'input', 'system', 'shortcuts'];
  const implementation = (await Promise.all(modules.map(name => readFile(new URL(`src-tauri/src/${name}.rs`, root), 'utf8')))).join('\n');
  const missing = contract.commands.filter(c => c.kind === 'application' && c.scopes.includes('application-runtime'))
    .filter(c => !implementation.includes(`"${c.name}"`) && !implementation.includes(`fn ${c.name}(`))
    .map(c => c.name);
  assert.deepEqual(missing, []);
});

test('session flush barriers cover both SDK invoke wrappers without changing native internals', () => {
  const wrapper = name => `async function ${name}(e,t={},n){return window.__TAURI_INTERNALS__.invoke(e,t,n)}`;
  const source = `${wrapper('invoke$1')}${wrapper('invoke')}`;
  const result = patchSessionBarriers(source);
  assert.equal((result.match(/SESSION__\?\.flush\(\)/g) || []).length, 2);
  assert.ok(result.includes('cat-auth-login-success'));
  assert.ok(result.includes('cat-auth-logout'));
  assert.ok(result.includes('open_login_window'));
  assert.ok(result.includes('open_login_devices_window'));
  assert.ok(result.includes('restart_desktop_app'));
  assert.ok(!result.includes('__TAURI_INTERNALS__.invoke='));
});

test('cross-window sleep notification waits for the device cookie to be shared', async () => {
  const wrapper = 'async function invoke(e,t={},n){return window.__TAURI_INTERNALS__.invoke(e,t,n)}';
  const events = [];
  let finish;
  const invoke = vm.runInNewContext(patchSessionBarriers(wrapper, 1) + ';invoke', {
    window: {
      __WUWATAPPO_SESSION__: { flush: () => new Promise(resolve => { finish = resolve; }) },
      __TAURI_INTERNALS__: { invoke: (_, payload) => events.push(payload.event) },
    },
  });
  const pending = invoke('plugin:event|emit', { event: 'cat-device-sleep' });
  await invoke('plugin:event|emit', { event: 'cat-login-overlay' });
  assert.deepEqual(events, ['cat-login-overlay']);
  finish();
  await pending;
  assert.deepEqual(events, ['cat-login-overlay', 'cat-device-sleep']);
});

test('unknown upstream wrapper versions fail the build instead of dropping the barrier', () => {
  assert.throws(() => patchSessionBarriers('async function invoke(){}'), /Expected 2/);
  const single = 'async function invoke(e,t={},n){return window.__TAURI_INTERNALS__.invoke(e,t,n)}';
  assert.throws(() => patchSessionBarriers(single), /Expected 2/);
  assert.equal((patchSessionBarriers(single, 1).match(/SESSION__\?\.flush\(\)/g) ?? []).length, 1);
  assert.throws(() => patchSessionBarriers(single + single, 1), /Expected 1/);
});

test('first login waits for the Vue modal listener rather than a page-load timer', () => {
  const original = 'function N(n){return o(u,t=>{n(t.payload??{})})}';
  const result = patchLoginReady(original);
  assert.ok(result.indexOf('await o(u,') < result.indexOf('invoke("login_window_ready")'));
  assert.ok(result.includes('return unlisten'));
  assert.throws(() => patchLoginReady(''), /listener bridge changed/);
  assert.throws(() => patchLoginReady(original.repeat(2)), /listener bridge changed/);
});

test('the prepared entry signals login readiness only after the actual listener is attached', async () => {
  const entry = new URL(profile.preparedDir + '/assets/' + contract.sourceApplication.entryModule, root);
  const source = await readFile(entry, 'utf8');
  const node = parse(source, { sourceType: 'module', ecmaVersion: 'latest' }).body
    .find(item => item.type === 'FunctionDeclaration' && item.id.name === 'listenLoginModalOpen');
  assert.ok(node);
  const calls = [];
  let attached, onModal;
  const listen = (event, callback) => {
    calls.push(event);
    onModal = callback;
    return new Promise(resolve => { attached = resolve; });
  };
  const subscribe = vm.runInNewContext(source.slice(node.start, node.end) + ';listenLoginModalOpen', {
    listen, listen$1: listen, LOGIN_MODAL_OPEN_EVENT: 'login-modal-open',
    window: { __TAURI_INTERNALS__: { invoke: command => calls.push(command) } },
  });
  const subscription = subscribe(payload => calls.push(payload.intent));
  assert.deepEqual(calls, ['login-modal-open']);
  const unlisten = () => calls.push('unlisten');
  attached(unlisten);
  assert.equal(await subscription, unlisten);
  onModal({ payload: { intent: 'show' } });
  assert.deepEqual(calls, ['login-modal-open', 'login_window_ready', 'show']);
});

test('CN SDK script and stylesheet use HTTPS from the local Tauri origin', () => {
  const source = 'const APP_REGION="CN";const isdkSrc="//pro-cdn-sdk.kurogame.com/pro/web-sdk/1.x/kr-sdk.js",isdkCss="//pro-cdn-sdk.kurogame.com/pro/web-sdk/1.x/style.css";';
  const result = patchDomesticSdkUrls(source);
  assert.ok(result.includes('isdkSrc="https://pro-cdn-sdk.kurogame.com/pro/web-sdk/1.x/kr-sdk.js"'));
  assert.ok(result.includes('isdkCss="https://pro-cdn-sdk.kurogame.com/pro/web-sdk/1.x/style.css"'));
  assert.throws(() => patchDomesticSdkUrls(source.replace('"CN"', '"GLOBAL"')), /official CN frontend/);
  assert.throws(() => patchDomesticSdkUrls('const APP_REGION="CN";'), /Expected 2 CN SDK URLs/);
});

test('About separates the Mac build target from official Windows requirements', () => {
  const patched = patchMacAbout('t=b(()=>k("about_content")?String(v("about_content")).trim():"");<h2 data-v-439444c8>系统配置</h2>');
  assert.ok(patched.includes('Apple Silicon'));
  assert.ok(patched.includes('Windows 原版系统配置'));
  assert.ok(patched.includes('html.replace("系统配置","Windows 原版系统配置")'));
  assert.throws(() => patchMacAbout(''), /About system section changed/);
});

test('traditional Chinese remote About requirements remain identified as Windows', () => {
  const source = 'let t=f(()=>k("about_content")?String(v("about_content")).trim():"");<h2 data-v-160f56ac>系统配置</h2>';
  const patched = patchMacAbout(source, 'GLOBAL');
  const result = vm.runInNewContext(patched.slice(0, patched.indexOf(';<h2')) + ';t', {
    f: callback => callback(), k: () => true,
    v: () => '<h2>系統配備</h2><p>Windows 10 / Windows 11 64位元</p>',
  });
  assert.ok(result.includes('Wuwa Tappo Global Mac'));
  assert.ok(result.includes('<h2>Windows 原版系統配備</h2>'));
  assert.ok(result.includes('Windows 10 / Windows 11 64位元'));
});
