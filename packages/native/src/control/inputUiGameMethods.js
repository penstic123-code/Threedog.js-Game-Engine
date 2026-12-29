// input.*, ui.*, and game.* control methods (real sdlDevices input path, WebView2 UI bridge, generic game state).
import { native } from '../addon.js';
import { requireUiCapture } from '../ui.js';
import { invalidateScreen } from '../host/devBridge.js';
import { RpcError, frameMeta, validateParams } from './index.js';

const MAX_UI_MSGS = 256;
const MAX_EVENTS = 512;
const keyParams = { code: { type: 'string', required: true } };
const moveParams = { x: { type: 'number', required: true }, y: { type: 'number', required: true }, dx: { type: 'number' }, dy: { type: 'number' } };
const buttonParams = { x: { type: 'number' }, y: { type: 'number' }, button: { type: 'number', integer: true, min: 0, max: 4 } };
const scrollParams = { dy: { type: 'number', required: true } };

function needsSlots(engine) {
  if (!engine.saves || !engine.saves.files) return 'Enable state:true or state:{files:true} at startup. Only registered save providers participate.';
}

export function registerInputUiGameMethods(reg, engine, ctx) {
  // A provider can edit the scene without advancing time, even on a rejected scenario.
  async function replaceState(apply) {
    invalidateScreen(engine);
    try { return await apply(); }
    finally { invalidateScreen(engine); }
  }
  const sdl = ctx.sdl;
  const heldKeys = new Set();
  const heldButtons = new Set();
  let lastX = Math.round((engine.width || 1280) / 2);
  let lastY = Math.round((engine.height || 720) / 2);

  function emitSdl(ev) {
    if (!sdl) throw new RpcError('state', 'native SDL device bridge is unavailable');
    sdl.handle(ev);
  }

  function key(code, down) {
    emitSdl({ type: down ? 'keydown' : 'keyup', code });
    if (down) heldKeys.add(code);
    else heldKeys.delete(code);
    return { code, down };
  }

  function mouse({ button = 0, x = lastX, y = lastY }, down) {
    emitSdl({ type: down ? 'mousedown' : 'mouseup', button, code: `Mouse${button}`, x, y });
    lastX = x; lastY = y;
    if (down) heldButtons.add(button);
    else heldButtons.delete(button);
  }

  function move({ x, y, dx = x - lastX, dy = y - lastY }) {
    emitSdl({ type: 'mousemove', x, y, dx, dy });
    lastX = x; lastY = y;
  }

  function scroll({ dy, flipped = false }) {
    emitSdl({ type: 'wheel', dy, flipped });
    return { dy };
  }

  function releaseAll(keepKeys, keepButtons) {
    for (const code of heldKeys) if (!keepKeys?.has(code)) key(code, false);
    for (const button of heldButtons) if (!keepButtons?.has(button)) mouse({ button }, false);
  }

  // --- input.* ---
  reg.register('input.keyDown', {
    summary: 'Press and hold a key via the real SDL input path.',
    mutates: true,
    params: keyParams,
    handler: ({ code }) => key(code, true),
  });

  reg.register('input.keyUp', {
    summary: 'Release a key via the real SDL input path.',
    mutates: true,
    params: keyParams,
    handler: ({ code }) => key(code, false),
  });

  reg.register('input.press', {
    summary: 'Hold a key for durationFrames (stepping engine when paused/headless), then release.',
    mutates: true,
    advances: true,
    params: { ...keyParams, durationFrames: { type: 'number', integer: true, min: 1, max: 600 }, step: { type: 'boolean' }, render: { type: 'boolean' } },
    async handler({ code, durationFrames = 2, step = true, render = true }) {
      key(code, true);
      try {
        if (step) await reg.invoke('engine.step', { frames: durationFrames, render });
        else await new Promise(r => setTimeout(r, Math.round(durationFrames * 16.67)));
      } finally {
        key(code, false);
      }
      return { code, durationFrames, ...frameMeta(engine) };
    },
  });

  reg.register('input.mouseMove', {
    summary: 'Move mouse pointer to screen (x, y) via SDL input path.',
    mutates: true,
    params: moveParams,
    handler({ x, y, dx, dy }) {
      move({ x, y, dx, dy });
      return { x, y, ndcX: +engine.input.pointer.ndcX.toFixed(4), ndcY: +engine.input.pointer.ndcY.toFixed(4) };
    },
  });

  reg.register('input.click', {
    summary: 'Click mouse button at (x, y) (or current position). Routes to WebView2 if routeUI=true and hit.',
    mutates: true,
    advances: true,
    params: { ...buttonParams, holdFrames: { type: 'number', integer: true, min: 1, max: 120 }, routeUI: { type: 'boolean' }, step: { type: 'boolean' } },
    async handler({ x = lastX, y = lastY, button = 0, holdFrames = 1, routeUI = false, step = true }) {
      lastX = x; lastY = y;
      if (routeUI && native.webviewHitTest?.(x, y)) {
        native.webviewSendMouse?.('mousemove', 0, x, y, 0);
        native.webviewSendMouse?.('mousedown', button, x, y, 0);
        await new Promise(r => setTimeout(r, 16));
        native.webviewSendMouse?.('mouseup', button, x, y, 0);
        engine.ui._poll?.();
        if (step) await reg.invoke('engine.step', { frames: holdFrames });
        return { x, y, button, target: 'ui' };
      }
      move({ x, y, dx: 0, dy: 0 });
      mouse({ button }, true);
      try {
        if (step) await reg.invoke('engine.step', { frames: holdFrames });
      } finally {
        mouse({ button }, false);
      }
      return { x, y, button, target: 'game', ...frameMeta(engine) };
    },
  });

  reg.register('input.drag', {
    summary: 'Drag mouse from (fromX, fromY) to (toX, toY) over steps.',
    mutates: true,
    advances: true,
    params: {
      fromX: { type: 'number', required: true }, fromY: { type: 'number', required: true },
      toX: { type: 'number', required: true }, toY: { type: 'number', required: true },
      button: { type: 'number', integer: true, min: 0, max: 4 },
      steps: { type: 'number', integer: true, min: 1, max: 120 },
    },
    async handler({ fromX, fromY, toX, toY, button = 0, steps = 6 }) {
      move({ x: fromX, y: fromY, dx: 0, dy: 0 });
      mouse({ button }, true);
      try {
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const x = fromX + (toX - fromX) * t, y = fromY + (toY - fromY) * t;
          move({ x, y });
          await reg.invoke('engine.step', { frames: 1 });
        }
      } finally {
        mouse({ button }, false);
      }
      return { from: [fromX, fromY], to: [toX, toY], steps };
    },
  });

  reg.register('input.scroll', {
    summary: 'Send mouse wheel delta (positive away from user, matching SDL).',
    mutates: true,
    params: { ...scrollParams, flipped: { type: 'boolean' } },
    handler: scroll,
  });

  const gamepadActions = [
    { properties: { action: { enum: ['connect', 'disconnect'] } } },
    { required: ['code'], properties: { action: { enum: ['down', 'up'] }, code: { minLength: 1 } } },
    { required: ['axis', 'value'], properties: { action: { enum: ['axis'] } } },
  ];
  reg.register('input.gamepad', {
    summary: 'Inject gamepad connect/disconnect, button, or axis event.',
    mutates: true,
    params: {
      action: { type: 'string', enum: gamepadActions.flatMap(a => a.properties.action.enum), required: true },
      code: { type: 'string' },
      axis: { type: 'number', integer: true, min: 0, max: 5 },
      value: { type: 'number', min: -1, max: 1 },
    },
    anyOf: gamepadActions,
    handler({ action, code, axis, value }) {
      if (action === 'connect') emitSdl({ type: 'padadded' });
      else if (action === 'disconnect') emitSdl({ type: 'padremoved' });
      else if (action === 'down' || action === 'up') {
        emitSdl({ type: action === 'down' ? 'paddown' : 'padup', code });
      } else if (action === 'axis') {
        emitSdl({ type: 'padaxis', axis, value });
      }
      return { action, code, axis, value };
    },
  });

  const sequenceOps = {
    keyDown: [keyParams, s => key(s.code, true)],
    keyUp: [keyParams, s => key(s.code, false)],
    mouseMove: [moveParams, move],
    mouseDown: [buttonParams, s => mouse(s, true)],
    mouseUp: [buttonParams, s => mouse(s, false)],
    scroll: [scrollParams, scroll],
  };
  const stepShape = {
    op: { type: 'string', required: true, enum: Object.keys(sequenceOps) },
    atFrame: { type: 'number', integer: true, min: 0, max: 3599 },
  };
  reg.register('input.sequence', {
    summary: 'Replay short keyboard and mouse input sequences. atFrame is zero-based, below totalFrames. Successful holds persist until keyUp, mouseUp or input.releaseAll.',
    mutates: true,
    advances: true,
    params: {
      steps: { type: 'array', required: true, items: { ...stepShape,
        byOp: Object.fromEntries(Object.entries(sequenceOps).map(([op, [params]]) => [op, params])) } },
      totalFrames: { type: 'number', integer: true, min: 1, max: 3600 },
      render: { type: 'boolean' },
    },
    async handler({ steps, totalFrames, render = true }) {
      // Compile and validate the entire plan before touching input or time.
      const plan = steps.map((s, index) => {
        const label = `input.sequence.steps[${index}]`;
        const [params, send] = Object.hasOwn(sequenceOps, s?.op) ? sequenceOps[s.op] : [];
        validateParams(label, s, { ...stepShape, ...params });
        const atFrame = s.atFrame ?? 0;
        if (atFrame >= totalFrames) throw new RpcError('arg.range', `${label}: atFrame must be below totalFrames`);
        return { atFrame, send, s };
      }).sort((a, b) => a.atFrame - b.atFrame);
      const end = totalFrames ?? ((plan.at(-1)?.atFrame ?? 0) + 1);
      const keys = new Set(heldKeys), buttons = new Set(heldButtons);
      let executed = 0, frames = 0, rendered = 0;
      try {
        while (frames < end) {
          while (plan[executed]?.atFrame === frames) {
            const { send, s } = plan[executed];
            send(s);
            executed++;
          }
          const next = plan[executed]?.atFrame ?? end;
          const { value } = await reg.invoke('engine.step', { frames: next - frames, render });
          frames += value.stepped;
          rendered += value.rendered;
        }
      } catch (err) {
        releaseAll(keys, buttons);
        throw err;
      }
      return { executed, frames, rendered, held: { keys: [...heldKeys], buttons: [...heldButtons] }, ...frameMeta(engine) };
    },
  });

  reg.register('input.releaseAll', {
    summary: 'Release all currently held injected keys and mouse buttons.',
    mutates: true,
    handler() { const count = heldKeys.size + heldButtons.size; releaseAll(); return { released: count }; },
  });

  // --- ui.* ---
  const uiMessages = [];
  let nextUiMsgId = 1;
  const uiSub = typeof engine.ui?.on === 'function' ? engine.ui.on(msg => {
    uiMessages.push({ id: nextUiMsgId++, time: Date.now(), message: msg });
    if (uiMessages.length > MAX_UI_MSGS) uiMessages.shift();
  }) : null;

  reg.register('ui.status', {
    summary: 'WebView2 UI status and capture stats.',
    handler() {
      const stats = typeof native.webviewCaptureStats === 'function' ? native.webviewCaptureStats() : null;
      const desc = typeof engine.ui?.describe === 'function' ? engine.ui.describe() : null;
      return { stats, describe: desc, messageCount: uiMessages.length };
    },
  });

  reg.register('ui.hitTest', {
    summary: 'Check whether screen pixel (x, y) hits the WebView2 overlay.',
    params: { x: { type: 'number', required: true }, y: { type: 'number', required: true }, sync: { type: 'boolean' } },
    handler({ x, y, sync = false }) {
      if (sync) requireUiCapture();
      return { x, y, hit: !!native.webviewHitTest?.(x, y) };
    },
  });

  const visible = "!el.hidden && cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0";
  function evalDom(script, timeoutMs = 3000) {
    if (typeof native.webviewEval !== 'function') return { unavailable: true, reason: 'webviewEval requires rebuilt native addon' };
    try {
      const raw = native.webviewEval(script, timeoutMs);
      if (raw === null) return { unavailable: true, reason: 'WebView2 is not loaded or not ready yet' };
      return { ok: true, value: JSON.parse(raw) };
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (msg.includes('disabled outside dev mode')) return { unavailable: true, reason: 'set THREEDOG_DEV=1 to enable dev-only WebView2 DOM inspection' };
      throw new RpcError('failed', msg);
    }
  }

  reg.register('ui.click', {
    summary: 'Click WebView2 by (x, y) coordinates or CSS selector (dev mode).',
    mutates: true,
    params: { x: { type: 'number' }, y: { type: 'number' }, selector: { type: 'string' }, button: { type: 'number', integer: true, min: 0, max: 4 } },
    anyOf: [{ required: ['selector'], properties: { selector: { minLength: 1 } } }, { required: ['x', 'y'] }],
    async handler({ x, y, selector, button = 0 }) {
      if (selector) {
        const r = evalDom(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.click(); const b = el.getBoundingClientRect(); return { tag: el.tagName, text: (el.textContent||'').trim().slice(0,80), x: Math.round(b.left+b.width/2), y: Math.round(b.top+b.height/2) }; })()`);
        if (r.unavailable) return { available: false, status: 'unavailable', reason: r.reason };
        if (!r.value) throw new RpcError('not_found', `UI element not found: ${selector}`);
        await new Promise(res => setTimeout(res, 16));
        engine.ui._poll?.();
        return { clicked: true, selector, ...r.value };
      }
      native.webviewSendMouse?.('mousemove', 0, x, y, 0);
      const down = !!native.webviewSendMouse?.('mousedown', button, x, y, 0);
      await new Promise(r => setTimeout(r, 16));
      const up = !!native.webviewSendMouse?.('mouseup', button, x, y, 0);
      await new Promise(r => setTimeout(r, 16));
      engine.ui._poll?.();
      return { x, y, button, ok: down && up };
    },
  });

  reg.register('ui.send', {
    summary: 'Post a JSON message to the WebView2 page (via engine.ui.send).',
    mutates: true,
    params: { message: { type: 'object', required: true } },
    handler({ message }) { engine.ui.send(message); return { sent: true }; },
  });

  reg.register('ui.messages', {
    summary: 'Read recent JSON messages emitted by the WebView2 page.',
    params: { since: { type: 'number', integer: true, min: 0 }, limit: { type: 'number', integer: true, min: 1, max: 256 } },
    handler({ since = 0, limit = 50 }) {
      engine.ui._poll?.();
      const items = uiMessages.filter(m => m.id > since);
      return { total: items.length, cursor: uiMessages.at(-1)?.id ?? 0, items: items.slice(-limit) };
    },
  });

  reg.register('ui.tree', {
    summary: 'Read visible DOM summary tree (dev-only, THREEDOG_DEV=1).',
    params: { maxDepth: { type: 'number', integer: true, min: 1, max: 12 }, limit: { type: 'number', integer: true, min: 1, max: 300 } },
    handler({ maxDepth = 5, limit = 150 }) {
      const r = evalDom(`(() => { let n = 0; const walk = (el, d) => { if (!el || el.nodeType !== 1 || n >= ${limit}) return null; const cs = getComputedStyle(el); if (cs.display === 'none' || el.hidden) return null; n++; const b = el.getBoundingClientRect(); const o = { tag: el.tagName.toLowerCase(), id: el.id || undefined, cls: el.className && typeof el.className === 'string' ? el.className : undefined, text: el.children.length === 0 ? (el.textContent||'').trim().slice(0,80) || undefined : undefined, rect: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)] }; if (d < ${maxDepth} && el.children.length) { const ch = []; for (const c of el.children) { const s = walk(c, d+1); if (s) ch.push(s); } if (ch.length) o.children = ch; } return o; }; const root = walk(document.body, 0); return { count: n, root }; })()`);
      return r.unavailable ? { available: false, status: 'unavailable', reason: r.reason } : r.value;
    },
  });

  reg.register('ui.find', {
    summary: 'Find DOM elements by CSS selector or text substring (dev-only).',
    params: { selector: { type: 'string' }, text: { type: 'string' }, limit: { type: 'number', integer: true, min: 1, max: 100 } },
    handler({ selector = '*', text, limit = 20 }) {
      const r = evalDom(`(() => { const q = ${JSON.stringify(text ? text.toLowerCase() : null)}; const out = []; for (const el of document.querySelectorAll(${JSON.stringify(selector)})) { if (out.length >= ${limit}) break; const t = (el.textContent||'').trim(); if (q && !t.toLowerCase().includes(q)) continue; const b = el.getBoundingClientRect(); const cs = getComputedStyle(el); out.push({ tag: el.tagName.toLowerCase(), id: el.id || undefined, text: t.slice(0,120), visible: ${visible}, disabled: !!el.disabled, rect: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)] }); } return { count: out.length, items: out }; })()`);
      return r.unavailable ? { available: false, status: 'unavailable', reason: r.reason } : r.value;
    },
  });

  reg.register('ui.text', {
    summary: 'Read trimmed textContent of a selector (dev-only).',
    params: { selector: { type: 'string', required: true } },
    handler({ selector }) {
      const r = evalDom(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? (el.textContent||'').trim() : null; })()`);
      if (r.unavailable) return { available: false, status: 'unavailable', reason: r.reason };
      return { selector, found: r.value !== null, text: r.value };
    },
  });

  reg.register('ui.bounds', {
    summary: 'Read bounding rect and visibility of a selector (dev-only).',
    params: { selector: { type: 'string', required: true } },
    handler({ selector }) {
      const r = evalDom(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const b = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { x: b.x, y: b.y, width: b.width, height: b.height, visible: ${visible} }; })()`);
      if (r.unavailable) return { available: false, status: 'unavailable', reason: r.reason };
      if (!r.value) throw new RpcError('not_found', `UI element not found: ${selector}`);
      return r.value;
    },
  });

  reg.register('ui.type', {
    summary: 'Set value and dispatch input/change events on an input element (dev-only).',
    mutates: true,
    params: { selector: { type: 'string', required: true }, value: { type: 'string', required: true } },
    handler({ selector, value }) {
      const r = evalDom(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      if (r.unavailable) return { available: false, status: 'unavailable', reason: r.reason };
      if (!r.value) throw new RpcError('not_found', `UI element not found: ${selector}`);
      return { ok: true, selector };
    },
  });

  reg.register('ui.waitFor', {
    summary: 'Wait until a selector exists and is visible (dev-only).',
    params: { selector: { type: 'string', required: true }, text: { type: 'string' }, timeoutMs: { type: 'number', integer: true, min: 50, max: 30000 } },
    async handler({ selector, text, timeoutMs = 5000 }) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const r = evalDom(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; const cs = getComputedStyle(el); const b = el.getBoundingClientRect(); if (!(${visible})) return false; const q = ${JSON.stringify(text ?? null)}; return q ? (el.textContent||'').includes(q) : true; })()`, 1000);
        if (r.unavailable) return { available: false, status: 'unavailable', reason: r.reason };
        if (r.value) return { found: true, selector };
        await new Promise(res => setTimeout(res, 50));
      }
      throw new RpcError('timeout', `ui.waitFor timed out for "${selector}"`);
    },
  });

  // --- game.* ---
  const gameEvents = [];
  let nextEvId = 1;
  const evSubs = [];
  if (typeof engine.events?.on === 'function') {
    for (const topic of ['engine:ready', 'engine:error', 'save:written', 'save:loaded', 'session:start', 'session:end', 'page:hidden', 'page:visible']) {
      evSubs.push(engine.events.on(topic, data => {
        gameEvents.push({ id: nextEvId++, topic, time: Date.now(), frame: engine.renderCount ?? 0, data: safeClone(data) });
        if (gameEvents.length > MAX_EVENTS) gameEvents.shift();
      }));
    }
  }

  reg.register('game.status', {
    summary: 'Read game status and player progress from engine.describe. Includes session, time and vars when present.',
    handler() {
      const d = engine.describe();
      return {
        name: ctx.name,
        playing: !!engine.session?.playing,
        ...frameMeta(engine),
        time: d.time ?? null,
        session: d.session ?? null,
        vars: d.vars ?? null,
        sections: Object.keys(d),
      };
    },
  });

  reg.register('game.state', {
    summary: 'Query game state by reading a describe() path such as round.score. Optional set applies a dev scenario before reading. A refusal can leave partial changes. Never use fresh on player saves.',
    mutates: true,
    advances: true,
    params: { path: { type: 'string' }, set: { type: 'object' } },
    async handler({ path, set }) {
      if (set) {
        if (typeof engine.dev?.state?.apply !== 'function') throw new RpcError('unavailable', 'engine.dev.state.apply is not available');
        const result = await replaceState(() => engine.dev.state.apply(set));
        if (result?.ok !== true) throw new RpcError('state', 'Scenario refused. Check the current state before retrying. Some fields may have changed.', result);
      }
      if (!path) return engine.describe();
      const parts = path.split('.');
      let cur = engine.describe(parts[0]);
      for (const seg of parts) {
        if (cur == null || !Object.hasOwn(cur, seg)) throw new RpcError('not_found', `state path "${path}" not found at "${seg}"`);
        cur = cur[seg];
      }
      return cur;
    },
  });

  reg.register('game.events', {
    summary: 'Read buffered engine/game events.',
    params: { since: { type: 'number', integer: true, min: 0 }, topic: { type: 'string' }, limit: { type: 'number', integer: true, min: 1, max: 512 } },
    handler({ since = 0, topic, limit = 50 }) {
      let items = gameEvents.filter(e => e.id > since);
      if (topic) items = items.filter(e => e.topic === topic);
      return { total: items.length, cursor: gameEvents.at(-1)?.id ?? 0, items: items.slice(-limit) };
    },
  });

  // A checkpoint is just a namespaced save slot, with identical prerequisites and scope.
  for (const [method, action, named] of [
    ['game.save', 'save', false], ['game.load', 'load', false],
    ['game.checkpoint', 'save', true], ['game.restore', 'load', true],
  ]) {
    const write = action === 'save';
    reg.register(method, {
      summary: `${write ? 'Save registered state to' : 'Load and restore registered state from'} ${named ? 'checkpoint ai-ckpt-<name>' : 'a slot'} without restarting. Requires state:true with files. Unregistered closures are excluded.`,
      mutates: true,
      unavailable: needsSlots,
      params: { [named ? 'name' : 'slot']: { type: 'string' } },
      async handler({ name = 'default', slot = 'ai-slot' }) {
        if (named) slot = `ai-ckpt-${name}`;
        const ok = write ? await engine.saves.save(slot) : await replaceState(() => engine.saves.load(slot));
        return { ...(named ? { checkpoint: name } : {}), slot, [write ? 'saved' : 'loaded']: ok === true,
          providers: Object.keys(engine.saves.versions) };
      },
    });
  }

  reg.register('game.timeScale', {
    summary: 'Read or set a time channel scale via engine.mod.',
    mutates: true,
    params: { channel: { type: 'string' }, scale: { type: 'number', min: 0, max: 100 } },
    handler({ channel = 'world', scale }) {
      const pt = engine.mod?.get?.(`time.${channel}`);
      if (!pt) throw new RpcError('not_found', `time channel "${channel}" not found`);
      if (scale !== undefined) pt.setBase(scale);
      return { channel, scale: pt.value() };
    },
  });

  reg.register('game.randomSeed', {
    summary: 'Read or reseed the gameplay random stream. Does not reset world state or independent random streams.',
    mutates: true,
    params: { seed: { type: 'number', integer: true } },
    handler({ seed }) {
      const supported = typeof engine.random?.setSeed === 'function';
      if (seed !== undefined && supported) engine.random.setSeed(seed);
      return { seed: engine.random?.toJSON?.().seed ?? null, supported };
    },
  });

  reg.onDispose(() => {
    releaseAll();
    uiSub?.remove?.();
    for (const s of evSubs) s?.remove?.();
  });
}

function safeClone(v) {
  try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
}
