// SaveStore on localStorage keeps a meta row (date, rev, summary) beside each save, so a boot lists saves without parsing their text, and never trusts a row that is
// not the stored save's. Why a test: a stale row would show the summary of an older save, and an older build's saves have no row at all.
// 不许绕开: the real SaveStore in localStorage mode on a Map-backed localStorage.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

export const name = 'SaveStore localStorage meta row: summary kept beside the save, stale or missing rows fall back to the text';

export async function run({ check }) {
  const { SaveStore } = await import(pathToFileURL(join(ENGINE, 'core', 'saves', 'SaveStore.js')).href);
  const data = new Map();
  const ls0 = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');   // Node 22+ has its own accessor: replaced by defineProperty
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: {
    get length() { return data.size; }, key: i => [...data.keys()][i] ?? null,
    getItem: k => data.has(k) ? data.get(k) : null, setItem: (k, v) => { data.set(k, String(v)); }, removeItem: k => { data.delete(k); },
  } });
  try {
    const st = new SaveStore('db', 'g:'); st.mode = 'localStorage';
    const json = d => JSON.stringify({ savedAt: d });
    await st.putSlot('a', 10, json(10), 't:1', undefined, { hero: { lv: 3 } });
    let list = await st.slots();
    check('a written save lists its summary without a rebuild', list.length === 1 && list[0].summary?.hero.lv === 3 && list[0].savedAt === 10 && list[0].rev === 't:1', JSON.stringify(list));
    check('the meta row is not listed as a save', list.every(r => r.slot === 'a'));
    // a save of an older build: text and rev, no meta row
    data.set('g:old', json(5)); data.set(st._revKey('old'), 'x:9');
    list = await st.slots();
    const old = list.find(r => r.slot === 'old');
    check('a save with no meta row lists from the text, summary null', old?.savedAt === 5 && old.rev === 'x:9' && old.summary === null, JSON.stringify(old));
    await st.putSummary('old', 'x:9', { hero: { lv: 1 } });
    check('putSummary keeps the rebuilt summary', (await st.slots()).find(r => r.slot === 'old').summary?.hero.lv === 1);
    await st.putSummary('old', 'other', { hero: { lv: 99 } });
    check('putSummary for a rev that is no longer stored changes nothing', (await st.slots()).find(r => r.slot === 'old').summary?.hero.lv === 1);
    // another writer replaced the text and rev without touching the row: the row is stale
    data.set('g:a', json(20)); data.set(st._revKey('a'), 'u:2');
    const a = (await st.slots()).find(r => r.slot === 'a');
    check('a row whose rev is not the stored one is ignored', a.summary === null && a.savedAt === 20 && a.rev === 'u:2', JSON.stringify(a));
    await st.deleteSlot('a');
    check('delete removes the row too', !data.has(st._metaKey('a')) && !data.has('g:a'));
  } finally { if (ls0) Object.defineProperty(globalThis, 'localStorage', ls0); else delete globalThis.localStorage; }
}
