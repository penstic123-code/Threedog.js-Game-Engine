// Gen town test page: what specs/gen-town.mjs needs to build its own headless engines over the procedural town (the town folder's picture/gen/*.js through virtual:threedog-gen, so the
// gen lane is a real worker here) and the town's three part models.
import gens from 'virtual:threedog-gen';
import { createEngine, gen, hlod, THREE } from '../../index.js';
import { terrain } from '@threedog/kits/open-world';
import packs from '../../examples/procedural-town/models.js';

/** A throwaway engine (the real-time loop, so jobs spend their per-frame budget as a player's game does; headless: true advances only when stepped) over gently rolling ground with the town's kinds added; threads: false keeps every instance on the main thread (inside engine.jobs) */
function make({ headless = false, threads = true, saveKey = 'gen-town', view = 160, kinds = gens, far = false, height = (x, z) => 3 + Math.sin(x * 0.01) * 2 + Math.cos(z * 0.013) * 2 } = {}) {
  const E = createEngine({ canvas: document.createElement('canvas'), headless, ui: { loading: false }, urlState: false, pauseOnBlur: false, saveKey, ...(threads ? {} : { threads: false }) });
  E.use(terrain({ height, viewDistance: view }), gen({ seed: 5 }));
  if (far) E.use(hlod());   // draws the cells' far stand-ins
  E.assets.manifest(packs);
  // the far stand-in kinds come with `far` (and hlod to draw them): a test about the full cells alone does not make them
  if (kinds) E.gen.add(far ? kinds : Object.fromEntries(Object.entries(kinds).filter(([, k]) => k.engine !== 'proxy')));
  return E;
}
/** A dev cache in this page (the /__threedog/cache/ protocol) shared by every engine given the same `server` ({ files: Map, actions: {} }): what lets a second engine start from the first one's outputs */
function fakeCache(E, server) {
  E.host.fetch = async (u, init = {}) => {
    const name = u.slice('/__threedog/cache/'.length), method = init.method ?? 'GET';
    if (name === 'actions') { if (method === 'POST') { Object.assign(server.actions, JSON.parse(init.body)); return new Response('ok'); } return new Response(JSON.stringify({ actions: server.actions, blobs: [...server.files.keys()].filter(k => k.endsWith('.bin')).map(k => k.slice(0, -4)) })); }
    if (method === 'PUT') { server.files.set(name, new Uint8Array(init.body).slice().buffer); return new Response('ok'); }
    return server.files.has(name) ? new Response(server.files.get(name)) : new Response('', { status: 404 });
  };
  E.assets.store.dev = true; E.assets.store.cacheMinMs = 0;
}
/** Resolve after n frames of this engine's own loop (__t.frames counts the page's engine, not a made one) */
const frames = (E, n) => new Promise(r => { let k = 0; const h = E.onFrame(() => { if (++k >= n) { h.remove(); r(); } }); });
/** the town's kinds without the far stand-ins (what a test about the full cells adds by hand) */
const fullKinds = Object.fromEntries(Object.entries(gens).filter(([, k]) => k.engine !== 'proxy'));
window.threedogGenTown = { createEngine, terrain, gen, THREE, gens, fullKinds, packs, make, frames, fakeCache };
window.engine = createEngine({ canvas: document.getElementById('view'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'gen-town-test' });
window.engine.start();
