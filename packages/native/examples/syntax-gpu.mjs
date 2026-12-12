// data world syntax subset on all three targets: the same system on js / native / gpu must agree (see examples/data-syntax.mjs).
import '../src/register.js';
import { runSyntax, compareSyntax } from './data-syntax.mjs';
const TSL = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const renderer = await new NativeRenderer({ width: 64, height: 64 }).init();
try {
  const js = await runSyntax('js');
  compareSyntax(js, await runSyntax('native'), 'js vs native');
  compareSyntax(js, await runSyntax('gpu', { renderer, tsl: TSL }), 'js vs gpu');
} finally {
  await renderer.dispose();
}
