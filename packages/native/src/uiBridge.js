// Native remote UI bridge: proxies 3.x UIParts, createWindow, cursor, fadeScreen, and persistent settings storage across WebView2.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UIParts, isModulePart } from '../../engine/ui/Parts.js';
import { defineCoreParts } from '../../engine/ui/defaults.js';
import { esc, iconHTML } from '../../engine/ui/browserUI.js';
import { uiFocus } from '../../engine/ui/Focus.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { reportError } from '../../engine/core/base/errors.js';
import { parseFadeScreen, createFadeController } from '../../engine/ui/fadeController.js';
import { NativeUI } from './ui.js';

const PACKAGES_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

const fnError = what => codedError(
  'native-ui-fn',
  `${what}: function UI parts and templates cannot cross into WebView2 on native; pass { module: './ui/myPart.js' }`,
);

/** Persistent JSON-backed Web Storage shim stored in saveDir/_storage.json. */
export function makeFileStorage(filePath) {
  const map = new Map();
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) map.set(String(k), String(v));
      }
    } catch { /* ignore corrupt or unreadable storage file */ }
  }
  const flush = () => {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, JSON.stringify(Object.fromEntries(map), null, 2), 'utf8');
    } catch { /* best-effort persistence */ }
  };
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(String(k)) ? map.get(String(k)) : null; },
    setItem(k, v) { map.set(String(k), String(v)); flush(); },
    removeItem(k) { if (map.delete(String(k))) flush(); },
    clear() { if (map.size) { map.clear(); flush(); } },
  };
}

/** Tracks Node-side callbacks encoded as { $fn: id } for remote UI parts and windows. */
class FnTable {
  constructor(onError) {
    this._nextId = 1;
    this._fns = new Map();
    this._owners = new Map();
    this._onError = onError;
  }
  get size() { return this._fns.size; }
  encode(owner, val) {
    if (typeof val === 'function') {
      const id = this._nextId++;
      this._fns.set(id, { fn: val, owner });
      let set = this._owners.get(owner);
      if (!set) this._owners.set(owner, set = new Set());
      set.add(id);
      return { $fn: id };
    }
    if (!val || typeof val !== 'object') return val;
    if (ArrayBuffer.isView(val)) return Array.from(val);
    if (Array.isArray(val)) return val.map(x => this.encode(owner, x));
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) out[k] = this.encode(owner, v);
    }
    return out;
  }
  releaseOwner(owner) {
    const set = this._owners.get(owner);
    if (!set) return;
    for (const id of set) this._fns.delete(id);
    this._owners.delete(owner);
  }
  clear() {
    this._fns.clear();
    this._owners.clear();
  }
  call(id, args = []) {
    const entry = this._fns.get(id);
    if (!entry) return;
    try {
      const r = entry.fn(...args);
      if (r && typeof r.then === 'function') r.catch(err => this._onError?.(err));
    } catch (err) {
      this._onError?.(err);
    }
  }
}

function toPosix(rel) {
  return rel.replace(/\\/g, '/').split('/').map(encodeURIComponent).join('/');
}

function isInside(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Create the host.ui adapter ({ create, dress, createWindow, fadeScreen }) backed by WebView2. */
export function createNativeUIHost({ headless = false, devRoot = process.cwd(), getSize }) {
  const gameRoot = resolve(devRoot || process.cwd());
  const hosts = new WeakMap();

  const resolveModuleUrl = spec => {
    if (/^https?:\/\//i.test(spec)) return spec;
    const abs = resolve(gameRoot, spec);
    if (isInside(gameRoot, abs)) return `https://threedog-game.local/${toPosix(relative(gameRoot, abs))}`;
    if (isInside(PACKAGES_ROOT, abs)) return `https://threedog-engine.local/${toPosix(relative(PACKAGES_ROOT, abs))}`;
    return spec;
  };

  const validateUiOpts = (uiOpts = {}) => {
    for (const [k, v] of Object.entries(uiOpts)) {
      if (k === 'theme' || k === 'css' || k === 'fonts') continue;
      if (k === 'templates') {
        if (v && typeof v === 'object') {
          for (const [tk, tv] of Object.entries(v)) {
            if (typeof tv === 'function') throw fnError(`createEngine({ ui: { templates: { ${tk}: fn } } })`);
          }
        }
        continue;
      }
      if (typeof v === 'function') throw fnError(`createEngine({ ui: { ${k}: fn } })`);
    }
  };

  return {
    create(engine, uiOpts = {}) {
      validateUiOpts(uiOpts);
      const size = getSize();
      const overlay = new NativeUI({ headless, width: size.width, height: size.height });
      const fnTable = new FnTable(err => reportError(engine, err, 'ui callback', { soft: true }));
      const partRegs = new Map();
      const winRegs = new Map();
      const cursorStates = new Map();
      const activeHandles = new Map();
      const rootProps = new Map();
      let nextInstId = 1;
      let rootDisplay = '';

      const state = {
        overlay,
        uiOpts,
        fnTable,
        partRegs,
        winRegs,
        cursorStates,
        activeHandles,
        customLoaded: false,
        dirtySinceSync: false,
        syncSeq: 0,
        ackSeq: 0,
        hostError: null,
        lastFade: 0,
        fadeCtl: null,
        clockHook: null,
        dressedSubs: [],
        ensureHost: null,
        sendHost: null,
      };
      hosts.set(engine, state);

      const sendHost = msg => {
        if (state.customLoaded) return;
        state.dirtySinceSync = true;
        overlay.send(msg);
      };
      state.sendHost = sendHost;
      state.fadeCtl = createFadeController(engine, top => {
        state.lastFade = top;
        if (overlay._booted && !state.customLoaded) sendHost({ type: 'fade:set', value: top });
      });

      const dumpI18n = () => {
        const keyLabels = {};
        if (engine.input?.actions) {
          for (const a of engine.input.actions.keys()) keyLabels[a] = engine.input.label(a);
        }
        return {
          locale: engine.i18n.locale,
          fallback: engine.i18n.fallback,
          tables: engine.i18n.tables,
          overrides: engine.i18n.overrides,
          keyLabels,
        };
      };

      const dumpModuleTemplates = () => {
        const out = {};
        for (const [k, v] of Object.entries(parts.templates)) {
          if (isModulePart(v)) out[k] = { module: resolveModuleUrl(v.module), export: v.export ?? 'default' };
        }
        return out;
      };

      const ensureHost = () => {
        if (state.customLoaded || overlay._booted) return;
        overlay.load('https://threedog-engine.local/native/src/uiHost.html', {
          'threedog-engine.local': PACKAGES_ROOT,
          'threedog-game.local': gameRoot,
        });
        sendHost({
          type: 'ui:init',
          headless: !!headless,
          theme: uiOpts?.theme ?? null,
          css: uiOpts?.css ?? null,
          i18n: dumpI18n(),
          templates: dumpModuleTemplates(),
        });
        if (rootDisplay) sendHost({ type: 'ui:rootStyle', prop: 'display', value: rootDisplay });
        for (const [prop, value] of rootProps) sendHost({ type: 'ui:rootStyle', prop, value });
        for (const reg of partRegs.values()) {
          sendHost({ type: 'part:create', instId: reg.instId, name: reg.name, options: reg.options, customModule: reg.customModule });
        }
        if (state.lastFade > 0) sendHost({ type: 'fade:set', value: state.lastFade });
      };
      state.ensureHost = ensureHost;
      state.dumpI18n = dumpI18n;

      overlay.on(msg => {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.__ui) {
          case 'fn:call':
            fnTable.call(msg.id, msg.args || []);
            break;
          case 'win:settings':
            winRegs.get(msg.id)?._onSettingsAction?.(msg.msg);
            break;
          case 'win:action':
            winRegs.get(msg.id)?._onAction?.(msg.act, msg.data);
            break;
          case 'win:close':
            winRegs.get(msg.id)?.toggle(false);
            break;
          case 'cursor:state': {
            cursorStates.set(msg.target, { count: msg.count ?? 0, index: msg.index ?? 0 });
            const h = activeHandles.get(msg.target);
            if (h) h.index = msg.index ?? 0;
            break;
          }
          case 'host:error':
            state.hostError = `${msg.message} (${msg.file})`;
            break;
          case 'ui:ack':
            if (typeof msg.seq === 'number' && msg.seq > state.ackSeq) state.ackSeq = msg.seq;
            break;
        }
      });

      const rootStyle = {
        get display() { return rootDisplay; },
        set display(v) {
          rootDisplay = String(v ?? '');
          if (overlay._booted && !state.customLoaded) sendHost({ type: 'ui:rootStyle', prop: 'display', value: rootDisplay });
        },
        setProperty(prop, value) {
          const val = String(value ?? '');
          rootProps.set(prop, val);
          if (overlay._booted && !state.customLoaded) sendHost({ type: 'ui:rootStyle', prop, value: val });
        },
        removeProperty(prop) {
          rootProps.delete(prop);
          if (overlay._booted && !state.customLoaded) sendHost({ type: 'ui:rootStyle', prop, value: '' });
        },
      };

      const root = {
        isConnected: false,
        parentElement: null,
        style: rootStyle,
        contains: () => false,
        appendChild() {},
        remove() {},
      };

      const remoteCursor = {
        items: () => [],
        start: () => 0,
        move: () => 0,
        mark() {},
        press() {},
        step(h, targetObj, d, press) {
          const target = targetObj?.remoteTarget ?? null;
          if (!target) return false;
          h._remoteTarget = target;
          activeHandles.set(target, h);
          if (!h._remoteInit || d || press) {
            if (overlay._booted && !state.customLoaded) {
              h._remoteInit = true;
              sendHost({ type: 'cursor:step', target, dir: d, press: !!press });
            }
          }
          const st = cursorStates.get(target);
          if (st) h.index = st.index;
          return !!press && (st ? st.count > 0 : true);
        },
        forget(h) {
          if (!h?._remoteTarget) return;
          const target = h._remoteTarget;
          activeHandles.delete(target);
          cursorStates.delete(target);
          if (overlay._booted && !state.customLoaded) sendHost({ type: 'cursor:forget', target });
          h._remoteTarget = null;
          h._remoteInit = false;
        },
      };

      const parts = new UIParts(engine, uiOpts, { root, cursor: remoteCursor });
      state.parts = parts;

      parts.templates = new Proxy(parts.templates, {
        set(target, prop, value) {
          if (typeof value === 'function') throw fnError(`engine.ui.templates.${String(prop)} = fn`);
          target[prop] = value;
          if (overlay._booted && !state.customLoaded && typeof prop === 'string') {
            if (isModulePart(value)) {
              sendHost({ type: 'ui:template', name: prop, module: resolveModuleUrl(value.module), export: value.export ?? 'default' });
            } else {
              sendHost({ type: 'ui:template', name: prop, module: null });
            }
          }
          return true;
        },
        deleteProperty(target, prop) {
          delete target[prop];
          if (overlay._booted && !state.customLoaded && typeof prop === 'string') {
            sendHost({ type: 'ui:template', name: prop, module: null });
          }
          return true;
        },
      });

      const baseSet = parts.set.bind(parts);
      parts.set = (name, value) => {
        if (typeof value === 'function') throw fnError(`engine.ui.set('${name}', fn)`);
        return baseSet(name, value);
      };

      parts._resolve = name => {
        const d = parts.defs.get(name);
        const v = parts.values.has(name) ? parts.values.get(name) : d?.on;
        if (!d || v === false || v === undefined) return null;
        if (isModulePart(v)) return { factory: () => ({}), options: v.options ?? {}, thin: true };
        return { factory: d.factory, options: v === true ? {} : v, thin: false };
      };

      parts._make = name => {
        const d = parts.defs.get(name);
        const v = parts.values.has(name) ? parts.values.get(name) : d?.on;
        if (!d || v === false || v === undefined) return null;
        if (name === 'settings') return d.factory(engine, {});
        if (name === 'loading' && headless && (v === true || v === undefined)) {
          return { show() {}, update() {}, hide() {}, dispose() {} };
        }
        const instId = nextInstId++;
        const customModule = isModulePart(v) ? { url: resolveModuleUrl(v.module), export: v.export ?? 'default' } : null;
        const options = isModulePart(v) ? (v.options ?? {}) : (v === true ? {} : v);
        const reg = { instId, name, options, customModule };
        partRegs.set(instId, reg);
        if (overlay._booted && !state.customLoaded) {
          sendHost({ type: 'part:create', instId, name, options, customModule });
        }
        const showOwner = 'show:' + instId;
        const updateOwner = 'update:' + instId;
        return {
          el: { remoteTarget: 'part:' + instId },
          show(data) {
            // Reporting a recoverable failure in a UI-free render must not
            // start WebView2. Keep custom toasts and existing overlays live.
            if (headless && !overlay._booted && name === 'toast' && v === true && data?.kind === 'error') return;
            ensureHost();
            fnTable.releaseOwner(showOwner);
            sendHost({ type: 'part:show', instId, data: fnTable.encode(showOwner, data) });
          },
          update(data) {
            ensureHost();
            fnTable.releaseOwner(updateOwner);
            sendHost({ type: 'part:update', instId, data: fnTable.encode(updateOwner, data) });
          },
          hide() {
            fnTable.releaseOwner(showOwner);
            fnTable.releaseOwner(updateOwner);
            if (overlay._booted && !state.customLoaded) sendHost({ type: 'part:hide', instId });
          },
          dispose() {
            fnTable.releaseOwner(showOwner);
            fnTable.releaseOwner(updateOwner);
            partRegs.delete(instId);
            cursorStates.delete('part:' + instId);
            activeHandles.delete('part:' + instId);
            if (overlay._booted && !state.customLoaded) sendHost({ type: 'part:dispose', instId });
          },
        };
      };

      // engine.ui.wait(): the core one only waits for fades; here it also waits until the WebView2 page has applied every message and its capture is current
      parts.wait = async (timeoutMs = 5000) => {
        await Promise.all([...parts._fading]);
        if (!overlay._booted) return true;
        if (state.customLoaded) {
          const ok = overlay.sync(timeoutMs, false);
          if (!ok) throw codedError('native-ui-timeout', 'engine.ui.wait() timed out waiting for WebView2 capture' + (state.hostError ? `; page script error: ${state.hostError}` : ''));
          return true;
        }
        const deadline = Date.now() + timeoutMs;
        for (let pass = 0; pass < 4 && state.dirtySinceSync; pass++) {
          state.dirtySinceSync = false;
          const seq = ++state.syncSeq;
          overlay.send({ type: 'ui:sync', seq });
          while (state.ackSeq < seq) {
            const rem = deadline - Date.now();
            if (rem <= 0) throw codedError('native-ui-timeout', 'engine.ui.wait() timed out waiting for WebView2 UI sync' + (state.hostError ? `; page script error: ${state.hostError}` : ''));
            overlay._poll();
            if (state.ackSeq >= seq) break;
            await new Promise(r => setTimeout(r, Math.min(8, rem)));
            overlay._poll();
          }
        }
        const rem = Math.max(50, deadline - Date.now());
        const ok = overlay.sync(rem, false);
        if (!ok) throw codedError('native-ui-timeout', 'engine.ui.wait() timed out waiting for WebView2 capture' + (state.hostError ? `; page script error: ${state.hostError}` : ''));
        return true;
      };

      const baseDispose = parts._dispose.bind(parts);
      parts._dispose = () => {
        baseDispose();
        state.fadeCtl?.dispose();
        state.fadeCtl = null;
        state.clockHook?.remove();
        state.clockHook = null;
        for (const sub of state.dressedSubs.splice(0)) sub.remove?.();
        fnTable.clear();
        cursorStates.clear();
        activeHandles.clear();
        partRegs.clear();
        winRegs.clear();
        overlay._dispose();
      };

      return Object.assign(parts, {
        load: (p, mappings) => { state.customLoaded = true; overlay.load(p, mappings); },
        send: m => overlay.send(m),
        on: fn => overlay.on(fn),
        _poll: () => overlay._poll(),
        _resize: (w, h) => overlay._resize(w, h),
        _overlay: overlay,
        _fnCount: () => fnTable.size,
      });
    },

    dress(engine) {
      const state = hosts.get(engine);
      defineCoreParts(engine);
      let rawAdd = null;
      if (state) {
        const pushI18n = () => {
          if (state.overlay._booted && !state.customLoaded) {
            state.sendHost({ type: 'ui:i18n', i18n: state.dumpI18n() });
          }
        };
        rawAdd = engine.i18n.set;
        engine.i18n.set = tables => {
          const out = rawAdd.call(engine.i18n, tables);
          pushI18n();
          return out;
        };
        state.dressedSubs.push(
          engine.events.on('i18n:change', pushI18n),
          engine.events.on('input:rebind', pushI18n),
        );
        if (headless) {
          state.clockHook = engine.onFrame(dt => {
            if (state.overlay._booted && !state.customLoaded && dt > 0) {
              state.sendHost({ type: 'clock:dt', dt });
            }
          });
        }
      }
      engine.ui.get('loading')?.show({});
      // Restore i18n.set without double-disposing overlay (parts._dispose already handles it).
      return { remove() { if (rawAdd) engine.i18n.set = rawAdd; } };
    },

    createWindow(engine, winOpts) {
      const state = hosts.get(engine);
      if (!state) return null;
      const { overlay, fnTable, winRegs, cursorStates, activeHandles, ensureHost, sendHost } = state;
      const { id, title, hintAction, render, data = () => ({}), onCancel = null, onAction = null, closable = true, onSettingsAction = null } = winOpts;
      const ownerKey = 'win:' + id;
      const navHandle = { remoteTarget: ownerKey };
      let isOpen = false, focus = null, ctx = null;

      const api = {
        el: navHandle,
        focusId: 'win-' + id,
        _onSettingsAction: onSettingsAction,
        _onAction: onAction,
        get open() { return isOpen; },
        refresh() {
          if (!isOpen) return;
          ensureHost();
          fnTable.releaseOwner(ownerKey);
          const rawData = data();
          const encodedData = fnTable.encode(ownerKey, rawData);
          const tplSpec = engine.ui.templates[id];
          const bodyHtml = (!tplSpec && typeof render === 'function' && !onSettingsAction)
            ? render(rawData, { esc, t: (k, p) => engine.i18n.t(k, p), icon: iconHTML })
            : null;
          const renderMod = isModulePart(render) ? { url: resolveModuleUrl(render.module), export: render.export ?? 'default' } : null;
          sendHost({
            type: 'win:show',
            id,
            kind: onSettingsAction ? 'settings' : 'window',
            title: typeof title === 'function' ? title() : String(title ?? ''),
            hint: hintAction ? engine.input.label(hintAction) : '',
            closable,
            data: encodedData,
            bodyHtml,
            renderMod,
          });
        },
        toggle(on = !isOpen) {
          if (on === isOpen) return;
          isOpen = !!on;
          if (isOpen) {
            ctx = engine.input.push('win-' + id);
            focus = uiFocus(engine).push('win-' + id, { cancel: onCancel || (closable ? () => api.toggle(false) : null), nav: () => navHandle });
            api.refresh();
          } else {
            ctx?.remove(); ctx = null;
            focus?.remove(); focus = null;
            fnTable.releaseOwner(ownerKey);
            if (overlay._booted && !state.customLoaded) sendHost({ type: 'win:hide', id });
          }
          engine.events.emit(isOpen ? 'ui:open' : 'ui:close', id);
        },
        _part: onHide => ({
          el: navHandle,
          show: () => { isOpen = true; api.refresh(); },
          hide: () => {
            onHide?.();
            isOpen = false;
            fnTable.releaseOwner(ownerKey);
            if (overlay._booted && !state.customLoaded) sendHost({ type: 'win:hide', id });
          },
          dispose: () => {
            isOpen = false;
            fnTable.releaseOwner(ownerKey);
            cursorStates.delete(ownerKey);
            activeHandles.delete(ownerKey);
            if (overlay._booted && !state.customLoaded) sendHost({ type: 'win:dispose', id });
          },
        }),
      };

      const subs = [
        engine.events.on('i18n:change', () => api.refresh()),
        engine.events.on('input:rebind', () => api.refresh()),
      ];
      winRegs.set(id, api);
      api.remove = () => {
        api.toggle(false);
        for (const s of subs) s.remove();
        fnTable.releaseOwner(ownerKey);
        cursorStates.delete(ownerKey);
        activeHandles.delete(ownerKey);
        if (winRegs.get(id) === api) winRegs.delete(id);
        if (overlay._booted && !state.customLoaded) sendHost({ type: 'win:dispose', id });
      };
      return api;
    },

    fadeScreen(engine, to, fadeOpts) {
      const state = hosts.get(engine);
      if (!state) return Promise.resolve();
      const { seconds, owner } = parseFadeScreen(engine, to, fadeOpts);
      if (to > 0 || state.overlay._booted) state.ensureHost();
      return state.fadeCtl.run(to, seconds, owner);
    },
  };
}
