// R42 engine shader patches go through the slot table (render/slots.js; docs/plans/done/2026-11-02-look-architecture.md §4e).
// Why: the slot table is a single table, and the WebGPU route only needed its node column; if the engine's own patches wrote anchors like `begin_vertex:` directly, a backend switch would miss one place,
// and the table in the docs would drift from the code. So both are checked:
//   1. engine code (core / modules / render / ui / examples, not render/slots.js or render/patches.js) never uses a slot's three.js chunk
//      name as an object key (the raw-anchor form `glsl: { fragment: { color_fragment: ... } }`); write `slot: 'color'` instead.
//      Games are not scanned: the raw-anchor form is their documented exit.
//   2. recipe 22's slot table (between <!-- slots:begin --> and <!-- slots:end -->) is exactly slotTable() from render/slots.js.
// Known limits: a key built at run time (glsl[stage][anchor] = ...) is not seen.
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { read, abs, P } from './_lib.mjs';

const RECIPE = `${P.ENGINE_REL}/docs/recipes/22-shaders.md`;

export default {
  id: 'R42', title: 'Recipe 22 slot table matches render/slots.js',
  async run() {
    const out = [], slotsFile = `${P.ENGINE_REL}/render/slots.js`;
    if (!existsSync(abs(slotsFile))) return out;   // a game in its own repo: no engine source here
    const { slotTable } = await import(pathToFileURL(abs(slotsFile)).href);
    if (existsSync(abs(RECIPE))) {
      const text = read(RECIPE).replace(/\r\n/g, '\n'), m = /<!-- slots:begin[^\n]*-->\n([\s\S]*?)\n<!-- slots:end -->/.exec(text);
      if (!m) out.push({ level: 'error', file: RECIPE, line: 1, msg: 'recipe 22 has no generated slot table', fix: 'put slotTable() from render/slots.js between <!-- slots:begin --> and <!-- slots:end -->' });
      else if (m[1].trim() !== slotTable().trim()) out.push({ level: 'error', file: RECIPE, line: text.slice(0, m.index).split('\n').length,
        msg: 'recipe 22 slot table differs from render/slots.js', fix: "regenerate it: node -e \"import('./packages/engine/render/slots.js').then(m => console.log(m.slotTable()))\"" });
    }
    return out;
  },
};
