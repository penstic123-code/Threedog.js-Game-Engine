// R75 one leaf name, one meaning (error): two callables on the public surface with the same last name AND the same signature text
// (`terrain.rebuild` and `vegetation.rebuild`, both `() => void`) read as one operation to an AI; it calls the wrong one, or assumes one reaches the other.
//   Read from the type declarations (api-count's checker pass, shared with R55 and R69): groups "engine members", "engine sub-objects" and "module APIs",
//   callable items only (a property such as `enabled: boolean` repeating is normal). The pair is compared by the signature text the lock holds.
//   A pair that is meant (a verb every part has, with a different thing under it) is listed in EXCEPTIONS by its names with the reason. One that no
//   longer applies (a name gone or retyped) is an error too, so the list cannot rot. When two names really are one thing, delete one; do not list them.
// Known limit: the same operation under a different leaf name, or the same leaf with a different signature, is not seen (milestone review asks the
// "two implementations" question for those, see docs/plans/done/2026-12-03-api-surface-redesign.md section 6).
import { publicItems } from '../api-count.mjs';

const GROUPS = /^(engine members|engine sub-objects|module APIs)$/;

/** 'name,name' (sorted) -> why the same name and signature on both is right */
export const EXCEPTIONS = {
  'saves.load,session.load': 'two loads on purpose: saves.load puts a save onto the running playthrough (quick load), session.load starts from the new-game state with the save on top (continue, retry); the difference is the point and is documented on both',
  'loading.wait,ui.wait': 'each waits for its own owner to go quiet (assets and tasks; open windows and their transitions); a promise that resolves when nothing is pending',
  'settings.get,vars.get': 'get is the reserved verb of a value store (R69): look a value up by name; settings holds the choices of the player, vars the story state, each its own table',
  'terrain.rebuild,vegetation.rebuild': 'each redraws its own data after an edit (terrain chunks; plants); the same verb for the same act on two different modules',
};

/** Items sharing leaf + signature: [{ names: sorted string[], leaf }] @param {{ group: string, name: string, sig?: string, handle: boolean | null }[]} items */
export function sameLeaf(items) {
  const by = new Map();
  for (const i of items) {
    if (!GROUPS.test(i.group) || i.handle === null) continue;
    const key = `${i.name.split('.').pop()}\0${i.sig ?? ''}`;
    (by.get(key) ?? by.set(key, []).get(key)).push(i.name);
  }
  return [...by].filter(([, v]) => v.length > 1).map(([k, v]) => ({ leaf: k.split('\0')[0], names: v.sort() }));
}

export function leafProblems(items, exceptions = EXCEPTIONS) {
  const out = [], seen = new Set(), at = { file: 'packages/tools/rules/R75-same-leaf-signature.mjs', line: 1 };
  for (const { leaf, names } of sameLeaf(items)) {
    const key = names.join(',');
    if (key in exceptions) { seen.add(key); continue; }
    out.push({ level: 'error', ...at, msg: `'${leaf}' has the same signature on ${names.join(', ')}`, fix: 'if they are one thing, delete one; if they differ, give one a name that says how (the leaf names the act and the thing); a deliberate pair goes into EXCEPTIONS with the reason' });
  }
  for (const k of Object.keys(exceptions)) if (!seen.has(k)) out.push({ level: 'error', ...at, msg: `EXCEPTIONS lists '${k}', which no longer applies (a name is gone, retyped or alone)`, fix: 'delete the line' });
  return out;
}

export default {
  id: 'R75', title: 'The same leaf name with the same signature is not on two public names', game: false,
  async run() { return leafProblems(publicItems()); },
};
