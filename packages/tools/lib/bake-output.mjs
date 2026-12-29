import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { dropLevels, editedOutput } from '../assets-lod.mjs';
import { publishBatch } from './atomic.mjs';

// A failed index write must not leave new, unowned models or remove the old levels.
export function publishBakes(drafts, index, indexPath, full) {
  const messages = [], published = { ...index };
  publishBatch(batch => {
    for (const draft of drafts.values()) draft.publish(batch);
    const dir = dirname(indexPath);
    if (full) for (const [name, it] of Object.entries(index)) {
      if (full.seen.has(name)) continue;
      const path = resolve(dir, it.file);
      if (it.source !== 'file' && !editedOutput(dir, it)) {
        if (existsSync(path)) batch.remove(path);
        dropLevels(dir, it.file.slice(0, -4), it.lods, [], batch.remove);
        messages.push(`  deleted  ${name} (no longer in the list)`);
      } else messages.push(`  kept     ${name} (no longer in the list, kept ${it.file} and its levels)`);
      delete published[name];
    }
    batch.write(indexPath, JSON.stringify(published, null, 1));
    if (full) batch.write(full.path, full.hash + ':' + Object.keys(published).sort().join(','));
  });
  if (full) for (const name of Object.keys(index)) if (!full.seen.has(name)) delete index[name];
  return messages;
}
