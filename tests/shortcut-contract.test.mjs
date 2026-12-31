import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { parse } from 'acorn';
import { patchMacShortcutLabels } from '../scripts/patch-frontend.mjs';
import { contract, profile, root, findSource } from './frontend-context.mjs';

const main = findSource(source => source.includes('const DEFAULT_APP_SHORTCUTS='));
const view = findSource(source => source.includes('[main] window layout during open failed'));
const settings = findSource(source => source.includes('__name:"ShortcutInput"'));

function nodes(source) {
  const result = [];
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    result.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') visit(value);
    }
  }
  visit(parse(source, { sourceType: 'module', ecmaVersion: 'latest' }));
  return result;
}

function declaration(source, name, predicate = () => true) {
  const selected = nodes(source).filter(node => node.type === 'FunctionDeclaration' && node.id.name === name && predicate(node));
  assert.equal(selected.length, 1, `Expected one official ${name} function`);
  return source.slice(selected[0].start, selected[0].end);
}

function constant(source, name) {
  const selected = nodes(source).filter(node => node.type === 'VariableDeclarator' && node.id.name === name);
  assert.equal(selected.length, 1, `Expected one official ${name} binding`);
  return `const ${source.slice(selected[0].start, selected[0].end)};`;
}

test('official shortcut bindings retain VK values while macOS displays Option and Command', () => {
  const patched = patchMacShortcutLabels(main.source);
  const definitions = ['DEFAULT_APP_SHORTCUTS', 'namedKeys', 'keyLabels'].map(name => constant(patched, name)).join('\n');
  const functions = ['formatShortcut', 'formatModifiers', 'eventModifiers', 'keyFromEvent', 'formatPressedShortcut', 'shortcutFromEvent']
    .map(name => declaration(patched, name)).join('\n');
  const api = vm.runInNewContext(`${definitions}\n${functions}\n({ defaults: DEFAULT_APP_SHORTCUTS, formatShortcut, formatModifiers, shortcutFromEvent })`);
  const clone = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(clone(api.defaults), {
    gameMode: { modifiers: 0, key: 118 }, switchScreen: { modifiers: 0, key: 119 }, togglePet: { modifiers: 0, key: 120 },
    alwaysOnTop: { modifiers: 0, key: 0 }, autoGameModeOnFullscreen: { modifiers: 0, key: 0 }, disablePointerMonitoring: { modifiers: 0, key: 0 },
  });
  assert.deepEqual(clone(api.defaults), contract.runtimeConstants.appShortcuts);
  assert.deepEqual(clone(api.formatModifiers(15)), ['Ctrl', 'Option', 'Shift', 'Cmd']);
  assert.equal(api.formatShortcut({ modifiers: 8, key: 75 }), 'Cmd+K');
  assert.equal(api.formatShortcut({ modifiers: 1, key: 118 }), 'Option+F7');
  assert.equal(api.formatShortcut({ modifiers: 0, key: 0 }), '');
  assert.deepEqual(clone(api.shortcutFromEvent({ code: 'KeyK', key: 'k', metaKey: true })), { modifiers: 8, key: 75 });
  assert.deepEqual(clone(api.shortcutFromEvent({ code: 'KeyP', key: 'P', ctrlKey: true, altKey: true, shiftKey: true })), { modifiers: 7, key: 80 });
  assert.deepEqual(clone(api.shortcutFromEvent({ code: 'F7', key: 'F7' })), { modifiers: 0, key: 118 });
  assert.equal(api.shortcutFromEvent({ code: 'KeyK', key: 'K', shiftKey: true }), null);
  assert.equal(api.shortcutFromEvent({ code: 'KeyK', key: 'k' }), null);
  assert.throws(() => patchMacShortcutLabels(''), /modifier labels changed/);
  assert.throws(() => patchMacShortcutLabels(main.source.replace('[8,"Win"]', '[8,"Meta"]')), /modifier labels changed/);
  const prepared = readFileSync(path.join(root, profile.preparedDir, 'assets', main.name), 'utf8');
  assert.ok(prepared.includes(declaration(patched, 'formatModifiers')));
});

test('official settings save the complete shortcut map and retain actionable native errors', async () => {
  const saveName = profile.id === 'cn' ? 'V' : 'H';
  const save = declaration(settings.source, saveName, node => settings.source.slice(node.start, node.end).includes('set_app_shortcuts'));
  for (const error of [null, 'duplicate', 'occupied', 'unavailable']) {
    const events = [], warnings = [], calls = [];
    const old = { ...contract.runtimeConstants.appShortcuts, alwaysOnTop: { modifiers: 8, key: 71 } };
    const env = vm.createContext({
      A: { value: false }, $: { value: 'recording' }, s: { action: 'togglePet' },
      Rn: operation => operation(), Os: async () => structuredClone(old),
      Gt: async (command, payload) => { calls.push({ command, payload: structuredClone(payload) }); if (error) throw error; },
      B: (type, payload) => events.push({ type, payload: structuredClone(payload) }),
      u: key => key, Pe: key => warnings.push(key),
    });
    vm.runInContext(save, env);
    await env[saveName]({ modifiers: 8, key: 75 });
    assert.equal(env.A.value, false);
    assert.deepEqual(calls, [{ command: 'set_app_shortcuts', payload: { config: { ...old, togglePet: { modifiers: 8, key: 75 } } } }]);
    if (error) {
      assert.deepEqual(events, []);
      assert.deepEqual(warnings, [`setting_shortcut_${error}`]);
      assert.equal(env.$.value, '');
    } else {
      assert.deepEqual(events, [{ type: 'change', payload: calls[0].payload.config }]);
      assert.deepEqual(warnings, []);
    }
  }
});

test('official shortcut capture does not reactivate a blurred field after a delayed native reply', async () => {
  const focus = declaration(settings.source, 'C', node => settings.source.slice(node.start, node.end).includes('rs(!0)'));
  const blur = declaration(settings.source, 'E', node => settings.source.slice(node.start, node.end).includes('rs(!1)'));
  let finish;
  const calls = [];
  const env = vm.createContext({
    R: 0, T: { value: false }, m: { value: false }, $: { value: '' }, O: null,
    rs: active => { calls.push(active); return active ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(); },
    Pe: () => assert.fail('Unexpected capture error'), u: key => key, d: { value: { blur() {} } },
  });
  vm.runInContext(focus + blur, env);
  const pending = env.C();
  assert.equal(env.T.value, true);
  assert.equal(env.m.value, false);
  env.E();
  finish();
  await pending;
  assert.deepEqual(calls, [true, false]);
  assert.equal(env.T.value, false);
  assert.equal(env.m.value, false);
});

test('official app-shortcut consumer dispatches once and defers toggles while dragging', () => {
  const handler = declaration(view.source, 'cv', node => view.source.slice(node.start, node.end).includes('disablePointerMonitoring'));
  const apply = declaration(view.source, 'sf', node => view.source.slice(node.start, node.end).includes('disablePointerMonitoring'));
  const actions = ['togglePet', 'gameMode', 'switchScreen', 'alwaysOnTop', 'autoGameModeOnFullscreen', 'disablePointerMonitoring'];
  for (const locked of [false, true]) for (const dragging of [false, true]) {
    const effects = [], settings = {}, pointer = { value: false }, queued = new Map();
    const env = vm.createContext({
      Oe: () => locked, $: { value: true }, Qr: () => dragging, C: queued, y: false,
      Os: () => effects.push('togglePet'), vv: () => effects.push('gameMode'),
      [profile.id === 'cn' ? 'rd' : 'od']: () => effects.push('switchScreen'),
      lv: () => effects.push('alwaysOnTop'),
      Qn: update => Object.assign(settings, update), dt: () => settings, k: pointer, ba: false,
      [profile.id === 'cn' ? 'ry' : 'oy']: () => effects.push('autoGameModeOnFullscreen'),
      [profile.id === 'cn' ? 'oy' : 'ay']: () => effects.push('disablePointerMonitoring'),
    });
    vm.runInContext(handler + apply, env);
    for (const action of [...actions, 'unknown']) env.cv(action);
    assert.deepEqual(effects, locked ? [] : dragging ? actions.slice(0, 2) : actions);
    assert.deepEqual([...queued.keys()], !locked && dragging ? actions.slice(3) : []);
    assert.equal(env.y, !locked && dragging);
    assert.equal(pointer.value, !locked && !dragging);
  }
  assert.deepEqual(new Set(contract.events.find(event => event.name === 'app-shortcut').payload.enum), new Set(actions));
});

test('official fullscreen automation follows transitions without clearing a manually enabled mode when disabled', () => {
  const handler = declaration(view.source, 'mv', node => view.source.slice(node.start, node.end).includes('autoGameModeOnFullscreen'));
  const settings = { autoGameModeOnFullscreen: true };
  const effects = [];
  const env = vm.createContext({
    ba: false, en: { value: false }, dt: () => settings,
    Ka: value => { env.en.value = value; effects.push(value); },
  });
  vm.runInContext(handler, env);
  for (const fullscreen of [false, true, true, false, false]) env.mv(fullscreen);
  assert.deepEqual(effects, [true, false]);
  settings.autoGameModeOnFullscreen = false;
  env.en.value = true;
  env.mv(false);
  assert.equal(env.en.value, true);
  assert.deepEqual(effects, [true, false]);
});

test('official desktop-safe-area consumer keeps application fullscreen separate from desktop fullscreen', async () => {
  const source = findSource(value => value.includes('typeof e.foregroundApplicationFullscreen=="boolean"')).source;
  const desktop = profile.id === 'cn' ? 'x' : 'D';
  const functions = ['Ht', 'ce', 're', profile.id === 'cn' ? 'Kt' : 'Ut'].map(name => declaration(source, name)).join('\n');
  const insets = { left: 0, top: 0, right: 0, bottom: 0 };
  let reply;
  const env = vm.createContext({
    u: async command => command === 'get_main_desktop_safe_area' ? reply : insets,
    W: insets, D: null, x: null, ge: false, q: null, he: insets, $: insets,
    console: { warn: () => assert.fail('Unexpected safe-area failure') },
  });
  vm.runInContext(functions, env);
  reply = { insets, autoHideEdge: null, foregroundFullscreen: false, foregroundApplicationFullscreen: true };
  await env.Ht();
  assert.equal(env[desktop], false);
  assert.equal(env.ge, true);
  reply = { insets, autoHideEdge: null, foregroundFullscreen: true, foregroundApplicationFullscreen: false };
  await env.Ht();
  assert.equal(env[desktop], true);
  assert.equal(env.ge, false);
  assert.equal(contract.commands.find(command => command.name === 'get_main_desktop_safe_area').response.properties.foregroundApplicationFullscreen.type, 'boolean');
});
