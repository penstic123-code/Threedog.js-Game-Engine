// M6-4 verification: WebView2 HUD bridge hardening — bounded pre-ready queue,
// high-frequency messaging, focus loss/recovery, WebView2 init failure degradation, and zero-leak dispose.
import '../src/register.js';
import assert from 'node:assert/strict';
const { NativeUI } = await import('../src/ui.js');
const { createEngine } = await import('../src/engine.js');

function makeMockTransport({ failCreate = false, failPostAfter = Infinity } = {}) {
  const posted = [];
  let created = 0, destroyed = 0, resized = 0, synced = 0;
  let inbox = [];
  return {
    posted,
    get created() { return created; },
    get destroyed() { return destroyed; },
    get resized() { return resized; },
    get synced() { return synced; },
    pushIncoming(msg) { inbox.push(typeof msg === 'string' ? msg : JSON.stringify(msg)); },
    createWebView(url, w, h, mappings) {
      created++;
      if (failCreate) throw new Error('WebView2 runtime unavailable (injected)');
      this.lastLoad = { url, w, h, mappings };
    },
    webviewPostMessage(json) {
      if (posted.length >= failPostAfter) throw new Error('WebView2 post failed (injected)');
      posted.push(json);
    },
    webviewPollMessages() {
      const out = inbox;
      inbox = [];
      return out;
    },
    webviewResize() { resized++; },
    webviewSyncCapture() { synced++; return true; },
    destroyWebView() { destroyed++; },
  };
}

// 1. Bounded pre-ready queue + high-frequency live messaging + incoming handler cleanup
{
  const t = makeMockTransport();
  const ui = new NativeUI({ headless: true, maxPending: 32, transport: t });
  for (let i = 0; i < 1000; i++) ui.send({ type: 'hud:tick', i });
  assert.equal(ui.stats.pending, 32, 'pre-ready queue must cap at maxPending');
  assert.equal(ui.stats.droppedSends, 968, 'oldest pre-ready sends must be accounted as dropped');

  ui.load('https://threedog-ui.local/hud.html');
  assert.equal(t.created, 1);
  assert.equal(ui.stats.pending, 0, 'queue must flush on load');
  assert.equal(t.posted.length, 32);
  assert.equal(JSON.parse(t.posted[0]).i, 968, 'drop-oldest must retain latest 32 messages');
  assert.equal(JSON.parse(t.posted[31]).i, 999);

  for (let i = 0; i < 1000; i++) ui.send({ type: 'hud:live', i });
  assert.equal(t.posted.length, 1032, 'all 1000 live sends delivered');

  const received = [];
  const sub1 = ui.on(m => received.push(m));
  ui.on(m => received.push(m));
  assert.equal(ui.stats.handlers, 2);
  t.pushIncoming({ kind: 'btn', id: 'play' });
  ui._poll();
  assert.equal(received.length, 2);
  sub1.remove();
  assert.equal(ui.stats.handlers, 1);

  ui.setFocused(false);
  assert.equal(ui.stats.focused, false);
  ui.setFocused(true);
  assert.equal(ui.stats.focused, true);

  ui._dispose();
  assert.equal(t.destroyed, 1);
  assert.equal(ui.stats.handlers, 0, '_dispose must clear all handlers (zero leak)');
  assert.equal(ui.stats.pending, 0);
}

// 2. WebView2 init failure degrades cleanly without crashing or unbounded buffering
{
  const t = makeMockTransport({ failCreate: true });
  const ui = new NativeUI({ headless: true, maxPending: 16, transport: t });
  for (let i = 0; i < 50; i++) ui.send({ i });
  assert.throws(() => ui.load('https://threedog-ui.local/hud.html'), /WebView2 runtime unavailable/);
  assert.equal(ui.stats.failed, true);
  assert.equal(ui.stats.pending, 0, 'failed init must drain pending queue');
  assert.equal(ui.stats.droppedSends, 50);

  for (let i = 0; i < 200; i++) assert.equal(ui.send({ afterFail: i }), false);
  assert.equal(ui.stats.pending, 0, 'no buffering after init failure');
  assert.equal(ui.stats.droppedSends, 250);
  ui._poll();
  ui._resize(640, 360);
  assert.equal(ui.sync(10), false);
  ui._dispose();
  assert.equal(t.destroyed, 0, 'never destroy unbooted webview');
}

// 3. Live engine WebView2 HUD bridge: focus loss/recovery + high-frequency updates + clean dispose
{
  const eng = createEngine({ headless: true, width: 320, height: 180, quality: { preset: 'low', rt: false } });
  await eng.start();
  try {
    const hud = eng.ui.get('hud');
    if (hud) {
      for (let i = 0; i < 60; i++) hud.update({ hp: 100 - i, score: i * 10 });
    }
    eng.events.emit('window:blur');
    assert.equal(eng.ui._overlay.stats.focused, false, 'blur updates NativeUI focus state');
    eng.events.emit('window:focus');
    assert.equal(eng.ui._overlay.stats.focused, true, 'focus restores NativeUI focus state');
    if (eng.ui._overlay._booted) await eng.ui.wait(5000);
    assert.equal(eng.ui._fnCount(), 0, 'no leaked function callbacks');
  } finally {
    await eng.dispose();
  }
  assert.equal(eng.ui._overlay.stats.handlers, 0, 'engine dispose clears overlay handlers');
  assert.equal(eng.ui._overlay.stats.pending, 0, 'engine dispose clears pending sends');
}

console.log('PASS m6-4-hud-bridge-stress-check');
