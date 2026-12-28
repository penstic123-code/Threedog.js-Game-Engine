// Shared by the bake page and its test: one model name must come from one bake list (two lists writing the same GLB would silently keep only the last).
/** @param {{ name: string, from: string }[]} items every entry of every bake list */
export function assertUniqueBakeNames(items) {
  const seen = new Map();
  for (const it of items) {
    if (seen.has(it.name)) throw new Error(`bake: the model "${it.name}" is exported by two bake lists: ${seen.get(it.name)} and ${it.from}. Rename one of them.`);
    seen.set(it.name, it.from);
  }
}

/** A hand-edited file wins even on the first forced run after editing the bake list. */
export const keepBakeFile = (item, old) => old?.exists && (item.source === 'file' || old.source === 'file');

/** Allocate all full model names up front. Stable names keep their current file, and different spellings that clean up to
 *  the same stem get distinct suffixes (including Tree/tree on Windows). The writer also checks these names against all levels. */
export function bakeFiles(index, results) {
  const used = new Set(Object.values(index).map(v => String(v.file).toLowerCase())), files = new Map();
  for (const r of results) {
    if (r.status !== 'baked' && r.status !== 'skip') continue;
    let file = Object.hasOwn(index, r.name) && index[r.name].file;
    if (!file) {
      const stem = r.name.replace(/[^\p{L}\p{N}_.-]+/gu, '_');
      file = `${stem}.glb`;
      for (let i = 2; used.has(file.toLowerCase()); i++) file = `${stem}-${i}.glb`;
    }
    used.add(file.toLowerCase());
    files.set(r.name, { file, skip: r.status === 'skip' });
  }
  return files;
}
