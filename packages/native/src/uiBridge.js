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
  // A queued click may outlive a redraw. Keep the same callback callable,
  // but never redirect its ID to a replacement at the same position.
  encode(owner, data) {
    const prev = this._owners.get(owner);
    let next;
    const visit = val => {
      if (typeof val === 'function') {
        const id = next?.get(val) ?? prev?.get(val) ?? this._nextId++;
        (next ??= new Map()).set(val, id);
        return { $fn: id };
      }
      if (!val || typeof val !== 'object') return val;
      if (ArrayBuffer.isView(val)) return Array.from(val);
      if (Array.isArray(val)) return val.map(visit);
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (v !== undefined) out[k] = visit(v);
      }
      return out;
    };
    const encoded = visit(data);
    if (prev) for (const [fn, id] of prev) if (!next?.has(fn)) this._fns.delete(id);
    if (next) {
      for (const [fn, id] of next) this._fns.set(id, fn);
      this._owners.set(owner, next);
    } else if (prev) this._owners.delete(owner);
    return encoded;
  }
  releaseOwner(owner) {
    const slots = this._owners.get(owner);
    if (!slots) return;
    for (const id of slots.values()) this._fns.delete(id);
    this._owners.delete(owner);
  }
  clear() {
    this._fns.clear();
    this._owners.clear();
  }
  call(id, args = []) {
    const fn = this._fns.get(id);
    if (!fn) return;
    try {
      const r = fn(...args);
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
        syncError: null,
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

      const sendTemplate = (name, value) => {
        if (typeof name !== 'string' || !overlay._booted || state.customLoaded) return;
        sendHost(isModulePart(value)
          ? { type: 'ui:template', name, module: resolveModuleUrl(value.module), export: value.export ?? 'default' }
          : { type: 'ui:template', name, module: null });
      };

      const ensureHost = () => {
        if (state.customLoaded || overlay._booted || overlay._failed) return overlay._booted;
        try {
          overlay.load('https://threedog-engine.local/native/src/uiHost.html', {
            'threedog-engine.local': PACKAGES_ROOT,
            'threedog-game.local': gameRoot,
          });
        } catch (err) {
          state.hostError = `WebView2 init failed: ${err?.message ?? err}`;
          reportError(engine, err, 'native-ui-init', { soft: true });
          return false;
        }
        sendHost({
          type: 'ui:init',
          headless: !!headless,
          theme: uiOpts?.theme ?? null,
          css: uiOpts?.css ?? null,
          i18n: dumpI18n(),
        });
        for (const [name, value] of Object.entries(parts.templates)) {
          if (isModulePart(value)) sendTemplate(name, value);
        }
        if (rootDisplay) sendHost({ type: 'ui:rootStyle', prop: 'display', value: rootDisplay });
        for (const [prop, value] of rootProps) sendHost({ type: 'ui:rootStyle', prop, value });
        for (const reg of partRegs.values()) {
          sendHost({ type: 'part:create', instId: reg.instId, name: reg.name, options: reg.options, customModule: reg.customModule });
        }
        if (state.lastFade > 0) sendHost({ type: 'fade:set', value: state.lastFade });
        return true;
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
            if (typeof msg.seq === 'number' && msg.seq > state.ackSeq) {
              state.ackSeq = msg.seq;
              state.syncError = msg.error ?? null;
            }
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
          sendTemplate(prop, value);
          return true;
        },
        deleteProperty(target, prop) {
          delete target[prop];
          sendTemplate(prop);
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

      const checkHost = () => {
        if (state.hostError || overlay._failed) {
          throw codedError('native-ui-init', `engine.ui.wait(): ${state.hostError || overlay.stats.initError || 'WebView2 host failed to initialize'}`);
        }
      };
      const syncCapture = timeoutMs => {
        const ok = overlay.sync(timeoutMs);
        checkHost();
        if (!ok) throw codedError('native-ui-timeout', 'Timed out waiting for WebView2 capture');
        return true;
      };
      // A concurrent waiter or a timed-out caller may have sent the barrier already.
      // Wait for it too. Bound follow-up flushes so a live clock cannot starve capture.
      parts.wait = async (timeoutMs = 5000) => {
        await Promise.all([...parts._fading]);
        checkHost();
        if (!overlay._booted) return true;
        const deadline = Date.now() + (Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 5000);
        if (!state.customLoaded) {
          for (let pass = 0; pass < 4; pass++) {
            if (state.dirtySinceSync) {
              state.dirtySinceSync = false;
              overlay.send({ type: 'ui:sync', seq: ++state.syncSeq });
              checkHost();
            }
            const seq = state.syncSeq;
            while (state.ackSeq < seq) {
              overlay._poll();
              checkHost();
              if (state.ackSeq >= seq) break;
              const rem = deadline - Date.now();
              if (rem <= 0) throw codedError('native-ui-timeout', 'engine.ui.wait() timed out waiting for WebView2 UI sync');
              await new Promise(r => setTimeout(r, Math.min(8, rem)));
            }
            if (!state.dirtySinceSync) break;
          }
          if (state.syncError) throw codedError('native-ui-init', `engine.ui.wait(): ${state.syncError}`);
        }
        return syncCapture(Math.max(1, deadline - Date.now()));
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
        load: (p, mappings) => { overlay.load(p, mappings); state.customLoaded = true; state.hostError = null; },
        send: m => overlay.send(m),
        on: fn => overlay.on(fn),
        // Navigation can finish during readback. Drain the page's initial
        // messages before stepping, without waiting on game-driven fades.
        _prepareShot: () => { if (state.customLoaded) syncCapture(); },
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
          engine.events.on('window:blur', () => state.overlay.setFocused(false)),
          engine.events.on('window:focus', () => state.overlay.setFocused(true)),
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
      let isOpen = false, removed = false, focus = null, ctx = null;
      const hide = () => {
        isOpen = false;
        ctx?.remove(); ctx = null;
        focus?.remove(); focus = null;
        fnTable.releaseOwner(ownerKey);
        if (overlay._booted && !state.customLoaded) sendHost({ type: 'win:hide', id });
      };

      const api = {
        el: navHandle,
        focusId: 'win-' + id,
        _onSettingsAction: onSettingsAction,
        _onAction: onAction,
        get open() { return isOpen; },
        refresh() {
          if (!isOpen || removed) return;
          const own = ctx;
          ensureHost();
          const rawData = data();
          if (!isOpen || ctx !== own) return;
          const tplSpec = engine.ui.templates[id];
          const bodyHtml = (!tplSpec && typeof render === 'function' && !onSettingsAction)
            ? render(rawData, { esc, t: (k, p) => engine.i18n.t(k, p), icon: iconHTML })
            : null;
          const renderMod = isModulePart(render) ? { url: resolveModuleUrl(render.module), export: render.export ?? 'default' } : null;
          const heading = typeof title === 'function' ? title() : String(title ?? '');
          // Data, render and title callbacks can close or replace the window.
          if (!isOpen || ctx !== own || winRegs.get(id) !== api) return;
          sendHost({
            type: 'win:show',
            id,
            kind: onSettingsAction ? 'settings' : 'window',
            title: heading,
            hint: hintAction ? engine.input.label(hintAction) : '',
            closable,
            data: fnTable.encode(ownerKey, rawData),
            bodyHtml,
            renderMod,
          });
        },
        toggle(on = !isOpen) {
          if ((removed && on) || on === isOpen) return;
          if (on) {
            const own = engine.input.pushOwn('win-' + id);
            ctx = own; isOpen = true;
            try {
              // Register the handle before the host unlocks the mouse. A failed
              // unlock must release the entry even if no overlay was drawn.
              focus = uiFocus(engine).push('win-' + id, { cancel: onCancel || (closable ? () => api.toggle(false) : null) });
              focus.setNav(() => navHandle);
              if (ctx !== own) return;
              api.refresh();
            } catch (err) { if (ctx === own) hide(); throw err; }
            if (ctx !== own) return;
          } else hide();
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
        if (removed) return;
        // ui:close is synchronous. Its listener may open a replacement with the same id.
        removed = true;
        try { api.toggle(false); }
        finally {
          for (const s of subs) s.remove();
          if (winRegs.get(id) === api) {
            winRegs.delete(id);
            fnTable.releaseOwner(ownerKey);
            cursorStates.delete(ownerKey);
            activeHandles.delete(ownerKey);
            if (overlay._booted && !state.customLoaded) sendHost({ type: 'win:dispose', id });
          }
        }
      };
      return api;
    },

    fadeScreen(engine, to, fadeOpts) {
      const state = hosts.get(engine);
      if (!state || !state.fadeCtl) return Promise.resolve();
      const { seconds, owner } = parseFadeScreen(engine, to, fadeOpts);
      if (to > 0 || state.overlay._booted) state.ensureHost();
      return state.fadeCtl.run(to, seconds, owner);
    },
  };
}
