// Layer scan, the report: prints which layer depends on which (imports, private reads across layers, names core holds, members one module reads on another).
//   node packages/tools/layer-scan.mjs
// It counts everything, allowlisted or not, and a person decides what is a violation. The gate that fails is rule R25 (module boundaries), which reads the same
// data from layers.mjs; this prints no verdict and writes no file.
import { short, band, E, files, edges, external, reaches, foreign, innerReach, known, moduleNames, capNames, WORDS_THAT_ARE_ALSO_ENGLISH, cross, undeclared, hidden, unstated } from './layers.mjs';
import { lineOf, P } from './rules/_lib.mjs';

// Report
const at = r => `${short(r.file)}:${r.line}`;
const list = (rows, cap = 12) => rows.slice(0, cap).map(at).join(', ') + (rows.length > cap ? `, and ${rows.length - cap} more` : '');
const group = (rows, key) => { const m = new Map(); for (const r of rows) { const k = key(r); (m.get(k) ?? m.set(k, []).get(k)).push(r); } return [...m].sort((a, b) => b[1].length - a[1].length); };
const out = [`${files.length} source files read (generated files left out; tests left out).`, ''];

out.push('### L1. Import edges between bands (run-time imports, one per statement)', '', '| From | To | Count | Sites |', '|---|---|---|---|');
for (const [k, rows] of group(edges.filter(e => band(e.from) !== band(e.to)), e => `${band(e.from)} -> ${band(e.to)}`)) { const [a, b] = k.split(' -> '); out.push(`| ${a} | ${b} | ${rows.length} | ${list(rows, 4)} |`); }

out.push('', '### L2. Inside core: which part imports which part', '', 'Row imports column. An upward arrow on the list `base < time, input, ... < engine` is shown in the table below it.', '', '| From | Imports (count) |', '|---|---|');
for (const [k, rows] of group(edges.filter(e => e.from.startsWith('core/')), e => e.from)) out.push(`| ${k} | ${group(rows, e => e.to).map(([t, r]) => `${t.replace('core/', '')} ${r.length}`).join(', ')} |`);
out.push('', '`core/base` importing anything above it:', '');
for (const r of edges.filter(e => e.from === 'core/base')) out.push(`- ${at(r)} -> ${short(r.target)}`);

out.push('', '### L3. Module folder importing another module folder', '', '| From | To | Site |', '|---|---|---|');
for (const r of edges.filter(e => e.from.startsWith('modules/') && e.to.startsWith('modules/'))) out.push(`| ${r.from} | ${r.to} | ${at(r)} |`);

out.push('', '### L4. Third-party packages by band', '', '| Edge | Imports |', '|---|---|');
for (const [k, c] of [...external].sort()) if (!k.includes('@threedog/') && !/^tools/.test(k)) out.push(`| ${k} | ${c} |`);

out.push('', '### L5. Outside packages reaching engine files', '', 'Subpath imports of the engine, by importer band. Each must be listed in `packages/engine/package.json` `exports`, or it would not resolve for a game.', '', '| From | Subpath | Count |', '|---|---|---|');
for (const [k, rows] of group(edges.filter(e => e.to === 'engine-subpath' && !/^(core|modules|render|ui)/.test(e.from)), e => `${band(e.from)} | ${e.spec}`)) out.push(`| ${k.replace(' | ', ' | `')}\` | ${rows.length} |`);
const deep = edges.filter(e => band(e.from) !== 'modules' && !/^(core|render|ui|entry)/.test(e.from) && /^(core|render|ui|modules)/.test(e.to) && e.spec.startsWith('.'));
const named = edges.filter(e => band(e.from) !== 'modules' && !/^(core|render|ui|entry)/.test(e.from) && /^(core|render|ui|modules)/.test(e.to) && !e.spec.startsWith('.'));
out.push('', `Through a named exports subpath: ${named.length} (${[...new Set(named.map(e => e.spec))].join(', ')}). Reaching engine source by relative path: ${deep.length}.`, '');
for (const [k, rows] of group(deep, e => e.from)) out.push(`- ${k}: ${list(rows, 6)}`);

out.push('', '### L6. Private members read across folders', '', `${reaches.length} reads of a private written only by another layer. R25 gates these. A further ${innerReach.length} stay inside core + render + ui, which the architecture treats as one layer (L6b).`, '', '| From | Owner | Member | Count | Sites |', '|---|---|---|---|---|');
for (const [k, rows] of group(reaches, r => `${r.from}|${r.owner}|${r.name}`)) { const [a, b, c] = k.split('|'); out.push(`| ${a} | ${b} | \`${c}\` | ${rows.length} | ${list(rows, 3)} |`); }

out.push('', '### L6b. Inside core + render + ui (top 15)', '', '| From | Owner | Member | Count |', '|---|---|---|---|');
for (const [k, rows] of group(innerReach, r => `${r.from}|${r.owner}|${r.name}`).slice(0, 15)) { const [a, b, c] = k.split('|'); out.push(`| ${a} | ${b} | \`${c}\` | ${rows.length} |`); }

out.push('', '### L7. Privates nobody in the repo declares (three.js, Rapier, browser, or computed writes)', '', '| Member | Count | Sites |', '|---|---|---|');
for (const [k, rows] of group(foreign, r => r.name)) out.push(`| \`${k}\` | ${rows.length} | ${list(rows, 3)} |`);

out.push('', '### L8. Core, render and ui naming a module or capability', '', `Names read from \`metadata.generated.js\`: ${moduleNames.size} modules, ${capNames.size} capabilities. Words that are also plain English (${[...WORDS_THAT_ARE_ALSO_ENGLISH].join(', ')}) are counted apart: most hits on them are not the module.`, '', '| Name | Property reads | String hits | Sites |', '|---|---|---|---|');
const clear = known.filter(k => !WORDS_THAT_ARE_ALSO_ENGLISH.has(k.name));
for (const [k, rows] of group(clear, r => r.name)) out.push(`| ${k} | ${rows.filter(r => r.how === 'prop').length} | ${rows.filter(r => r.how === 'string').length} | ${list(rows, 5)} |`);
out.push('', `Hits on the English-word names: ${known.length - clear.length} (property reads only: ${known.filter(k => k.how === 'prop' && WORDS_THAT_ARE_ALSO_ENGLISH.has(k.name)).map(k => `${k.text} ${at(k)}`).join(', ') || 'none'}).`);

out.push('', '### L9. One module reading another', '', `${cross.size} distinct \`e.<module>.<member>\` reads between folders. ${hidden.length} members appear nowhere in \`docs/api-surface.txt\`: each is stated in a contract or by @internal on its definition, and \`--check\` fails one that is not (${unstated.length} now).`, '', '| Member | Read by | First site | Stated |', '|---|---|---|---|');
for (const [k, v] of hidden.sort()) out.push(`| \`${k}\` | ${[...v.readers].join(', ')} | ${v.site} | ${v.stated ?? 'NOWHERE'} |`);
out.push('', `Modules read but not listed in the reader's requires, optional or provides (${undeclared.size}): ${[...undeclared].map(([k, s]) => `${k} (${s})`).join(', ') || 'none'}.`);

console.log(out.join('\n'));
