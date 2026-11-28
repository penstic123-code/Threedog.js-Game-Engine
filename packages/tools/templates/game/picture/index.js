// @ts-check
// __NAME__ picture: wiring only, no values. Each part is one file here and writes plain three.js; numbers and colors live in palette.js.
// The engine hands over signals (engine.uniforms) and writes none of this; recipe 62 lists them and shows how to add parts or shaders/.
// A placeholder start with correct light (key, bounce fill, cascaded shadows on terrain, tone curve, AO and bloom): replace with the game's style.
import { createLights, createFill } from './lights.js';
import { createSky } from './sky.js';
import { createPost } from './post.js';
import { createMaterials } from './materials.js';
import { createWorldColors } from './world.js';

// A picture module: what it adds goes through ctx, so engine.use(another(), { replaces: 'picture' }) swaps the whole picture and leaves nothing behind (recipe 62).
/** @returns {import('threedog').ModuleDef} */
export function createPicture() {
  return {
    name: 'picture', type: 'picture', provides: ['picture', 'tone', 'sun', 'fog', 'background', 'environment'],
    /** @param {any} engine @param {any} ctx */
    install(engine, ctx) {
      const lights = createLights(engine, ctx), sky = createSky(engine, ctx), materials = createMaterials(engine);
      const post = createPost(engine, ctx);
      ctx.track({ remove() { for (const m of Object.values(materials)) m.dispose(); } });
      ctx.track(engine.onRender(dt => { lights.update(engine.uniforms); sky.update(engine.uniforms); post.update(engine.uniforms, dt); }));
      return { lights, materials };
    },
    /** @param {any} engine @param {any} ctx */
    init(engine, ctx) {
      createFill(engine, ctx, engine.picture.lights.sun);
      createWorldColors(engine, ctx, engine.picture.materials);
    },
  };
}
