// Download retry (core/assets/assetLoad.js download). Headless engine on the loading test page.
// Guard: a 503 or a dropped connection is tried again and the caller gets the real model; a 404 is asked once.
const url = '/tests/loading/index.html';

export const specs = [
  {
    name: '[guard] asset retry: a 503, then a dropped connection, then success give the real model; a 404 is asked once',
    url, expectErrors: /404|503|Not Found|Failed to load resource/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const E = threedogLoad.make('budget-retry', { ui: { loading: false } }); await E.start();
        const A = E.assets, out = {}, body = () => atob(threedogLoad.gltfUrl().split(',')[1]);
        A._retryMs = 5;
        const real = window.fetch.bind(window), hits = { flaky: 0, gone: 0 };
        window.fetch = (u, o) => {
          const s = String(u);
          if (s.endsWith('/models/flaky.glb')) { hits.flaky++; if (hits.flaky === 1) return Promise.resolve(new Response('busy', { status: 503 })); if (hits.flaky === 2) return Promise.reject(new TypeError('Failed to fetch')); return Promise.resolve(new Response(body(), { headers: { 'content-type': 'model/gltf+json' } })); }
          if (s.endsWith('/models/gone.glb')) { hits.gone++; return Promise.resolve(new Response('no', { status: 404, headers: { 'content-type': 'text/plain' } })); }
          return real(u, o);
        };
        try {
          A.manifest({ models: { flaky: '/models/flaky.glb', gone: '/models/gone.glb' } });
          const m = await A.model('flaky');
          out.real = !A.entries.get('flaky').fellBack && !!m.children.length; out.hits = hits.flaky;
          await A.model('gone'); out.goneHits = hits.gone;
        } finally { window.fetch = real; }
        return out;
      });
      check('a 503 and a dropped connection are retried; the model is the real one', r.real && r.hits === 3, JSON.stringify(r));
      check('a 404 is not retried', r.goneHits === 1, JSON.stringify(r));
    },
  },
];
