// Native UI transport (WebView2 offscreen composition + message bridge, works in both windowed and headless modes).
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { native } from './addon.js';

const LOCAL_UI_HOST = 'threedog-ui.local';

export class NativeUI {
  constructor({ headless = false, width = 1280, height = 720 } = {}) {
    this._headless = headless;
    this._width = width;
    this._height = height;
    this._loaded = null;
    this._booted = false;
    this._ready = false;
    this._handlers = new Set();
    this._pendingSend = [];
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
    native.createWebView(url, this._width, this._height, mappings || undefined);
    this._booted = true;
    this._ready = true;
    for (const json of this._pendingSend) native.webviewPostMessage(json);
    this._pendingSend.length = 0;
  }

  /** Send a JSON-serializable message to the WebView2 page. */
  send(msg) {
    const json = typeof msg === 'string' ? msg : JSON.stringify(msg);
    if (!this._ready) { this._pendingSend.push(json); return; }
    native.webviewPostMessage(json);
  }

  /** Register a handler for JSON messages posted from the WebView2 page. Returns { remove() }. */
  on(handler) {
    this._handlers.add(handler);
    return { remove: () => { this._handlers.delete(handler); } };
  }

  _poll() {
    if (!this._booted) return;
    const msgs = native.webviewPollMessages();
    if (!msgs || !msgs.length) return;
    for (const raw of msgs) {
      let parsed = raw;
      try { parsed = JSON.parse(raw); } catch { /* pass raw string */ }
      for (const h of [...this._handlers]) h(parsed);
    }
  }

  _resize(width, height) {
    this._width = width;
    this._height = height;
    if (!this._booted) return;
    native.webviewResize(width, height);
  }

  sync(timeoutMs = 5000, force = false) {
    if (!this._booted) return true;
    const ok = native.webviewSyncCapture(timeoutMs, force);
    this._poll();
    return ok;
  }

  _dispose() {
    if (this._booted) native.destroyWebView();
    this._booted = false;
    this._ready = false;
    this._loaded = null;
    this._pendingSend.length = 0;
  }
}
