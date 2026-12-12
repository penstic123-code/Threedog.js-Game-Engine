// engine.gfx.uniforms are three's uniform() nodes (render/engineUniforms.js). Two engines on one page: a material reading a node directly, and
// one shared patch naming the engine uniform; writing one engine's .value after a few frames moves only that engine's picture.
export const specs = [
  {
    name: '[guard] engine uniform nodes: a material reading engine.gfx.uniforms.<name> follows .value; two engines on a page never share one',
    url: '/tests/uniform-nodes/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.uniformNodes());
      console.log('  uniform nodes numbers:', JSON.stringify(r));
      check('engine.gfx.uniforms.uWeatherCloud is a TSL node', r.isNode === true);
      check('each engine has its own nodes', r.ownSet === true);
      for (const k of ['directA', 'directB', 'patchA', 'patchB']) {
        const c = r[k];
        check(`${k}: the change moved this engine's picture`, c.moved > 20, JSON.stringify(c));
        check(`${k}: the other engine's picture stayed`, Math.abs(c.otherMoved) < 0.5, JSON.stringify(c));
      }
    },
  },
];
