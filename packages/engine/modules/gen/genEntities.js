// Gameplay entities of a generated cell (doors, chests, beds, fences that can be cut): the `entities` list of a visible kind's output becomes initial records of
// engine.world, the same kind of record content/props.js adds, so a save keeps only what play changed (modules/world/persist.js).
//   entities: [{ anchor, kind, position: [x, y, z], ...fields }]   anchor: what names this thing inside its cell, from integer math or the generator's own outputs
//   id of the record: `<generator kind>:<cx>,<cz>:<anchor>`  (`*` for a kind without cells)
// The id is the only thing that ties a saved change to a thing, so it must not depend on the order things are made in (an array index moves when one more house
// comes first): anchors are positions rounded to a whole number, names the generator gives, never an index. Doing the maths with Math.sin / Math.pow and
// cutting on the result is what makes a house exist in one browser and not in the next, and the change saved under its id an orphan.
import { codedError } from '../../core/base/errorHints.js';

/** The id prefix of a cell: `buildings:3,-2:` @param {string} kind @param {number[] | null} cell */
const idPrefix = (kind, cell) => `${kind}:${cell ? cell.join(',') : '*'}:`;

/**
 * The records an output asks for: [{ id, def }], checked. Throws gen-kind for an entity without a usable anchor or kind, or two entities with one anchor.
 * @param {string} kind generator kind @param {number[] | null} cell @param {any} out the instance's output
 * @returns {{ id: string, def: any }[]}
 */
export function entityList(kind, cell, out) {
  const list = out?.entities;
  if (list == null) return [];
  const bad = why => codedError('gen-kind', `gen: kind '${kind}' returned entities that cannot be records: ${why}. An entity is { anchor, kind, position: [x, y, z], ...fields }; anchor a string or whole number without '/' or '#'`);
  if (!Array.isArray(list)) throw bad('entities is not a list');
  const prefix = idPrefix(kind, cell), seen = new Set(), res = [];
  for (const e of list) {
    const { anchor, ...def } = e ?? {};
    if (!(typeof anchor === 'string' && anchor || Number.isSafeInteger(anchor)) || /[/#]/.test(String(anchor))) throw bad(`anchor ${JSON.stringify(anchor)}`);
    if (typeof def.kind !== 'string' || !def.kind) throw bad(`entity ${anchor} has no kind`);
    const id = prefix + anchor;
    if (seen.has(id)) throw bad(`two entities have the anchor ${anchor} (an anchor names one thing: position rounded to a whole number, or a name)`);
    seen.add(id);
    res.push({ id, def });
  }
  return res;
}
