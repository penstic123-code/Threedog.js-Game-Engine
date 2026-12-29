// Exercise SDL's real deferred click path, including when the page predates window zero.
// No global keyboard/mouse injection. Only this process's uniquely named window is addressed.
import '../src/register.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { native as n } from '../src/addon.js';
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const title = 'webview-window-check-' + process.pid;
const dir = mkdtempSync(join(tmpdir(), title + '-'));
const host = 'threedog-focus.local';
const direct = (process.env.THREEDOG_WEBVIEW_DIRECT ?? '1') === '1';
const W = 480, H = 320;

// Ask Windows for the active window of the game's own thread, even on a background test desktop.
function windowState(click = false) {
  const cmd = `Add-Type @'
using System;
using System.Runtime.InteropServices;
public class ViewCheck {
  [StructLayout(LayoutKind.Sequential)] struct Gui {
    public uint cb,flags;
    public IntPtr active,focus,capture,menuOwner,moveSize,caret;
    public int a,b,c,d;
  }
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string cls, string name);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref Gui g);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr w,uint m,IntPtr a,IntPtr b);
  public static string Run(bool click) {
    IntPtr h=FindWindow("SDL_app","${title}");
    uint pid; uint thread=GetWindowThreadProcessId(h,out pid);
    Gui g=new Gui(); g.cb=(uint)Marshal.SizeOf(g);
    if (thread==0 || pid!=${process.pid} || !GetGUIThreadInfo(thread,ref g)) throw new Exception("missing SDL window");
    IntPtr pt=(IntPtr)((40<<16)+40);
    if (click && (!PostMessage(h,0x201,(IntPtr)1,pt) || !PostMessage(h,0x202,IntPtr.Zero,pt))) throw new Exception("post failed");
    return (g.active==h?"game":g.active==IntPtr.Zero?"none":"other")+" "+(GetForegroundWindow()==h?"front":"back")+" "+(g.focus==h?"game":"other");
  }
}
'@
[ViewCheck]::Run($${click})`;
  return execFileSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
}

const renderer = await new NativeRenderer({ width: W, height: H, windowed: true }).init();
try {
  writeFileSync(join(dir, 'index.html'), `<!doctype html><meta charset="utf-8"><style>
    body{margin:0} button,input,#label{position:absolute;width:22vw;height:25vh;top:0;background:#258}
    input{left:30vw} #label{left:58vw}
    </style><button id="ok">OK</button><input id="text"><div id="label">HUD</div>
    <script>document.addEventListener('click',e=>chrome.webview.postMessage({id:e.target.id,active:document.activeElement.id}))</script>`);
  n.createWebView(`https://${host}/index.html`, W, H, { [host]: dir });
  assert(n.webviewSyncCapture(5000));
  renderer.backend.openWindow(title, W, H);
  n.webviewPollMessages();
  n.pollEvents();
  assert(n.webviewSyncCapture(5000, true));
  assert.equal(n.webviewCaptureStats().direct, direct);
  assert(n.webviewHitTest(40, 40));
  if (direct) {
    // A wheel event on this non-scrolling page dirties the mask without starting a capture.
    // webviewMarkDirty starts one immediately, so SDL may pump its completion before the press.
    const before = n.webviewCaptureStats().maskWaits;
    windowState(true);
    assert(n.webviewSendMouse('wheel', 0, 40, 40, 1));
    n.pollEvents();
    assert.equal(n.webviewCaptureStats().maskWaits, before + 1, 'SDL click entered the mask queue');
    // Simulate one frame longer than the 100 ms input timeout without pumping COM.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    n.pollEvents();
    assert.equal(n.webviewCaptureStats().overlayReason, 'mask-timeout');
    assert(n.webviewSyncCapture(5000, true));
    assert(!n.webviewPollMessages().length, 'expired press should not fire later');
  }

  async function click(x, id) {
    for (const kind of ['mousedown','mouseup']) assert(n.webviewSendMouse(kind, 0, x, 40));
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      n.pollEvents();
      const rows = n.webviewPollMessages().map(m => JSON.parse(m));
      if (!rows.length) { await new Promise(resolve => setImmediate(resolve)); continue; }
      assert.deepEqual(rows.map(r => r.id), [id]);
      const state = windowState();
      console.log(id, rows[0].active, state);
      assert(!state.startsWith('other'), 'interaction activated a hidden window');
      if (id === 'text') assert.equal(rows[0].active, 'text', 'preserve text input focus');
      else if (state.includes(' front ')) assert.equal(state, 'game front game', 'restore keyboard after a non-editable click');
      return;
    }
    assert.fail('button click missing: ' + id);
  }
  await click(40, 'ok');
  await click(190, 'text');
  await click(315, 'label');
  assert.equal(n.webviewCaptureStats().direct, direct, 'one slow alpha mask changed presentation for the session');
  console.log('[webview-window-check] ok', n.webviewCaptureStats());
} finally {
  n.destroyWebView();
  await renderer.dispose();
  rmSync(dir, {recursive:true, force:true});
}
