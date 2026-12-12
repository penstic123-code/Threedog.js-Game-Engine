// @ts-check
// Ambient occlusion values (the engine's default effect), soft highlight bloom, and fused warm color harmony + subtle corner vignette.
import { bloom, lut, vignette } from '@threedog/post-effects';
import { POST } from './palette.js';

/** @param {any} engine */
export function createPost(engine) {
  engine.gfx.post.get('ao')?.set(POST.ao);   // the engine's own ao (on by default) at this picture's values
  engine.gfx.post.add(bloom(POST.bloom), { name: 'bloom', slot: 'hdr' });
  engine.gfx.post.add(lut(POST.grade));
  engine.gfx.post.add(vignette(POST.vignette));
}
