// Native UI transport (WebView2 offscreen composition + message bridge, works in both windowed and headless modes).
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { native } from './addon.js';
import { codedError } from '../../engine/core/base/errorHints.js';

const LOCAL_UI_HOST = 'threedog-ui.local';
const DEFAULT_MAX_PENDING = 256;

// A synchronous read must not report a previous page's pixels or hit mask as current.
export function requireUiCapture() {
  if (native.webviewSyncCapture?.(2000, false) === false) {
    throw codedError('native-ui-timeout', 'WebView2 capture timed out or the overlay changed. Retry after the page is ready.');
  }
}

export class NativeUI {
  constructor({ headless = false, width = 1280, height = 720, maxPending = DEFAULT_MAX_PENDING, transport = native } = {}) {
    this._headless = headless;
    this._width = width;
    this._height = height;
    this._maxPending = Math.max(1, Number(maxPending) || DEFAULT_MAX_PENDING);
    this._transport = transport;
    this._loaded = null;
    this._booted = false;
    this._ready = false;
    this._failed = false;
    this._initError = null;
    this._focused = true;
    this._droppedSends = 0;
    this._handlers = new Set();
    this._pendingSend = [];
  }

  /** Runtime bridge diagnostics (queue depth, drops, failure/focus state, handler count). */
  get stats() {
    return {
      booted: this._booted,
      ready: this._ready,
      failed: this._failed,
      initError: this._initError ? String(this._initError.message ?? this._initError) : null,
      pending: this._pendingSend.length,
      maxPending: this._maxPending,
      droppedSends: this._droppedSends,
      handlers: this._handlers.size,
      focused: this._focused,
    };
  }

  /**
   * Load an HTML file or an https URL on a mapped virtual host into the offscreen WebView2 host.
   * A local file (path or file:// URL) is served through a virtual host mapped to its folder: the WebView refuses
   * file:// navigation and file:// reads (a page that could read local files is an exfiltration path).
   */
  load(htmlPathOrUrl, mappings = null) {
    this._loaded = htmlPathOrUrl;
    let url = htmlPathOrUrl;
    if (!/^https?:\/\//i.test(url)) {
      const file = resolve(/^file:\/\//i.test(url) ? fileURLToPath(url) : url);
      mappings = { ...mappings, [LOCAL_UI_HOST]: dirname(file) };
      url = `https://${LOCAL_UI_HOST}/${encodeURIComponent(basename(file))}`;
    }
    try {
      this._transport.createWebView(url, this._width, this._height, mappings || undefined);
    } catch (err) {
      this._failed = true;
      this._initError = err;
      this._booted = false;
      this._ready = false;
      this._droppedSends += this._pendingSend.length;
      this._pendingSend.length = 0;
      throw err;
    }
    this._failed = false;
    this._initError = null;
    this._booted = true;
    this._ready = true;
    const queued = this._pendingSend.splice(0);
    for (let i = 0; i < queued.length; i++) {
      if (!this._post(queued[i])) {
        this._droppedSends += queued.length - i - 1;
        break;
      }
    }
  }

  _post(json) {
    try {
      this._transport.webviewPostMessage(json);
      return true;
    } catch (err) {
      this._failed = true;
      this._ready = false;
      this._initError = err;
      this._droppedSends++;
      return false;
    }
  }

  /** Send a JSON-serializable message to the WebView2 page. Bounded when queued before load(); drops cleanly on init failure. */
  send(msg) {
    if (this._failed) { this._droppedSends++; return false; }
    const json = typeof msg === 'string' ? msg : JSON.stringify(msg);
    if (!this._ready) {
      if (this._pendingSend.length >= this._maxPending) {
        this._pendingSend.shift();
        this._droppedSends++;
      }
      this._pendingSend.push(json);
      return true;
    }
    return this._post(json);
  }

  /** Track window focus transitions without leaking state across blur/focus. */
  setFocused(focused) {
    this._focused = !!focused;
  }

  /** Register a handler for JSON messages posted from the WebView2 page. Returns { remove() }. */
  on(handler) {
    this._handlers.add(handler);
    return { remove: () => { this._handlers.delete(handler); } };
  }

  _poll() {
    if (!this._booted || this._failed) return;
    let msgs;
    try {
      msgs = this._transport.webviewPollMessages();
    } catch (err) {
      this._failed = true;
      this._ready = false;
      this._initError = err;
      return;
    }
    if (!msgs || !msgs.length) return;
    let errors;
    for (const raw of msgs) {
      let parsed = raw;
      try { parsed = JSON.parse(raw); } catch { /* pass raw string */ }
      for (const h of [...this._handlers]) {
        try { h(parsed); } catch (err) { (errors ??= []).push(err); }
      }
    }
    if (errors) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Native UI message handlers failed');
  }

  _resize(width, height) {
    this._width = width;
    this._height = height;
    if (!this._booted || this._failed) return;
    try {
      this._transport.webviewResize(width, height);
    } catch (err) {
      this._failed = true;
      this._ready = false;
      this._initError = err;
    }
  }

  sync(timeoutMs = 5000, force = false) {
    if (this._failed) return false;
    if (!this._booted) return true;
    let ok;
    try {
      ok = this._transport.webviewSyncCapture(timeoutMs, force);
    } catch (err) {
      this._failed = true;
      this._ready = false;
      this._initError = err;
      return false;
    }
    this._poll();
    return ok && !this._failed;
  }

  _dispose() {
    try {
      if (this._booted) this._transport.destroyWebView();
    } finally {
      this._booted = false;
      this._ready = false;
      this._failed = false;
      this._initError = null;
      this._loaded = null;
      this._pendingSend.length = 0;
      this._handlers.clear();
    }
  }
}
