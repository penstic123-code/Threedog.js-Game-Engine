// Keep entry points isolated: an ambient declaration imported by the root
// must not hide an incomplete standalone kit or shader entry.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { ENGINE } from '../paths.mjs';

export const name = 'declaration entries: strict consumers can import each typed export independently';

export function run({ check }) {
  const pkg = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8'));
  const options = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, types: [] };
  const file = join(ENGINE, 'consumer.ts').replaceAll('\\', '/');
  for (const [key, entry] of Object.entries(pkg.exports)) {
    if (!entry.types) continue;
    const spec = pkg.name + key.slice(1);
    const code = key === '.' ? `
      import { net, type Engine, type PostEffect } from 'threedog';
      declare const e: Engine, fx: PostEffect;
      const hold = e.control.of('hero');
      // @ts-expect-error control may be unclaimed
      hold.owner;
      if (hold) hold.waiting.map(x => x.owner);
      e.ops.define('test.move', { run() {}, undo() {}, canUndo(e, args, value, ctx) { return true; } });
      const slot: string = e.saves.autoSlot();
      const pv = e.grids!.preview({ grid: 'field', item: 'box' });
      if (pv.material) pv.material = pv.material.clone();
      // @ts-expect-error a hidden preview has no material
      pv.material.clone();
      net({ role: 'host', transport: {} });
      // @ts-expect-error role and transport are required
      net();
      const post = e.gfx.post;
      import { bloom, grain, lut, vignette, dof, outline } from '@threedog/post-effects';
      const hdr: 'hdr' = bloom().slot, ldr: 'ldr' = vignette().slot;
      post.add(bloom(), grain(), lut(), vignette(), dof());
      const lines = outline({ mode: 'both', strength: .6 });
      const buffers: ['normal'] | undefined = lines.needsBuffers({ mode: 'both' });
      post.add(lines);
      post.add((color, ctx) => color.mul(ctx.time), { name: 'pulse' });
      post.add(fx).remove();
      post.add(input => input, { name: 'pass' }).remove();
      post.add(fx, fx, fx).forEach(h => h.remove());
      // @ts-expect-error multiple effects return multiple handles
      post.add(fx, fx).remove();
      const box = { min: [0, 0, 0], max: [1, 1, 1] };
      e.gfx.gi.add({ kind: 'volume', box }).refresh();
      const exclusion = e.gfx.gi.add({ kind: 'exclude', box });
      exclusion.remove();
      // @ts-expect-error exclusions have no bake lifecycle
      exclusion.refresh();
      // @ts-expect-error exclusions have no readiness promise
      exclusion.whenReady;
      import { applyEffects, type VegetationOptions, type CharacterOptions } from 'threedog';
      import { MeshStandardMaterial } from 'three';
      import { interactions } from '@threedog/kits/rpg';
      const mat = new MeshStandardMaterial();
      applyEffects(mat, { wind: 0.2 });
      applyEffects(mat, { wind: { amplitude: 0.2, tsl: c => c.position } });
      // @ts-expect-error object wind requires a custom position function
      applyEffects(mat, { wind: { amplitude: 0.2 } });
      // @ts-expect-error species wind uses the same custom position contract
      const badWind: VegetationOptions['wind'] = { amplitude: 0.2 };
      e.view.manual('sunLight').remove();
      const mover: CharacterOptions['mover'] = 'auto';
      e.input.bind({ interact: ['KeyE'] });
      e.use(interactions({ pick: 'aim', radius: 2 }));
      e.inventory!.of().change('coin', 1);
      const owed: number | undefined = e.quests!.list()[0].owed?.coin;
      e.vegetation!.define('oak', { model: 'oak' }).ready.then(() => {});
    ` : key === './tsl' ? `
      import { DirectionalLight } from 'three';
      import { pcss } from 'threedog/tsl';
      const sun = new DirectionalLight();
      sun.shadow.filterNode = pcss({ samples: 16 });
      // @ts-expect-error the engine must not weaken Three's filter type
      sun.shadow.filterNode = 42;
    ` : `import * as api from '${spec}'; void api;`;
    const host = ts.createCompilerHost(options);
    const read = host.readFile;
    host.readFile = path => path.replaceAll('\\', '/') === file ? code : read(path);
    const program = ts.createProgram([file], options, host);
    const errors = ts.getPreEmitDiagnostics(program);
    check(spec, !errors.length, ts.formatDiagnostics(errors.slice(0, 3), host));
  }
}
