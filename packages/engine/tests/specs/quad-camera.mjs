// Two renderers on one page. three marks the camera a renderer draws with as reversed and never back, and every full-screen quad (RenderPipeline's output, RTT) shares one
// module-level camera, so once the engine's renderer (reversed depth buffer) drew a quad the marker stays true for every other renderer on the page. A plain forward WebGPURenderer
// still draws its output quad right after: QuadMesh.render replaces the vertex node with clip-space positions, so the quad does not read the camera's projection. This guards that
// (measured on three 0.187, WebGL2 and real WebGPU): if a three upgrade starts using the shared camera, the output stops reaching the plain renderer's canvas and this goes red.
export const specs = [
  {
    name: '[guard] two renderers on one page: a plain WebGPURenderer draws its output quad after the engine renderer (reversed depth) drew its own, every frame',
    url: '/tests/quad-camera/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.twoRenderers()), J = JSON.stringify;
      check('the engine renderer has a reversed depth buffer and the plain one has not', r.reversed[0] === true && r.reversed[1] === false, J(r.reversed));
      check('the engine frame left the shared quad camera marked reversed (the premise of the guard)', r.markAfterEngine.every(Boolean), J(r.markAfterEngine));
      check("the plain renderer's output (a flat green box through a scene pass) reaches its canvas in every frame", r.plain.every(p => p[1] > 200 && p[0] < 50 && p[2] < 50), J(r.plain));
      check('the engine renderer still draws', r.engine.every(p => p[3] === 255), J(r.engine));
    },
  },
];
