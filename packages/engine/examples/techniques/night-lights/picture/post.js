// @ts-check
// The bloom on the lamp heads. The low level draws it too (at half the pixels, as every bloom is), so a lamp keeps its glow.
import { bloom } from '@threedog/post-effects';
import { BLOOM, GLARE } from './palette.js';

/** @param {any} engine @param {{ glare: boolean }} o */
export function createPost(engine, o) {
  engine.gfx.post.add(bloom(o.glare ? GLARE.bloom : BLOOM), { name: 'bloom', slot: 'hdr' });
}
