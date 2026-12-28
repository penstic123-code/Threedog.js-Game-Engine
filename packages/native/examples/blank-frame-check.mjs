// A scripted run whose last frame is one flat colour (an empty scene) throws `picture-blank`, and allowBlank lets an intended plain frame through.
//   node examples/blank-frame-check.mjs
import '../src/register.js';
import { fileURLToPath } from 'node:url';
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');

const out = fileURLToPath(new URL('../out/blank-frame-check.png', import.meta.url));
const engine = createEngine({ headless: true, width: 320, height: 180 });
await engine.start();
// Worker replies must be able to arrive between two synchronous frames.
let arrived = false;
setImmediate(() => { arrived = true; });
await runFrames({ _runtime: { halted: true }, _step() {}, writePng() {
  if (!arrived) throw Error('capture starved the event loop');
} }, 2, { shot: out });
let code = null;
try { await runFrames(engine, 3, { shot: out }); } catch (e) { code = e.code; }
let allowed = true;
try { await runFrames(engine, 2, { shot: out, allowBlank: true }); } catch { allowed = false; }
await engine.dispose();   // without it the process does not exit
const ok = code === 'picture-blank' && allowed;
console.log(ok ? 'ok: an empty frame throws picture-blank; allowBlank passes it' : `FAIL: code=${code} allowed=${allowed}`);
process.exit(ok ? 0 : 1);
