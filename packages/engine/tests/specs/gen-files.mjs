// A kind that reads a file (`inputs: { x: { file } }`): the file's content hash enters the key of the instances that read it and of no others, so swapping one texture
// runs only those instances again. The hash comes from gen/keys.json `files` in a release (here the store's `keys`), the bytes are read only when an instance really runs.
import { Threads } from '../../core/threads/Threads.js';
import { Gen } from '../../modules/gen/Gen.js';
import { GenStore } from '../../core/gen/store.js';

const url = '/tests/threads/';

export const specs = [
  {
    name: '[guard] gen: swapping one input file runs only the instances that read it again',
    url,
    async run({ check }) {
      const reads = [], disk = { 'tex/a.png': Uint8Array.of(1, 2, 3), 'tex/b.png': Uint8Array.of(9, 9) };
      const host = { fetch: async u => { const p = u.slice(u.indexOf('tex/')); reads.push(p); return { ok: true, status: 200, arrayBuffer: async () => disk[p].buffer.slice(0) }; } };
      const store = new GenStore({ host });
      store.keys = { v: 1, files: { 'tex/a.png': 'a1', 'tex/b.png': 'b1' } };   // what a release's gen/keys.json lists
      const g = new Gen({ threads: new Threads(false), assets: { store } }, { seed: 1 });
      const n = { a: 0, b: 0, c: 0 };
      g.add({
        skinA: { name: 'skinA', cell: 32, inputs: { tex: { file: 'tex/a.png' } }, run: ctx => { n.a++; return { len: ctx.in.tex.bytes.byteLength, first: ctx.in.tex.bytes.byteLength && new Uint8Array(ctx.in.tex.bytes)[0] }; } },
        skinB: { name: 'skinB', cell: 32, inputs: { tex: { file: 'tex/b.png' } }, run: ctx => { n.b++; return { len: ctx.in.tex.bytes.byteLength }; } },
        plain: { name: 'plain', cell: 32, run: () => { n.c++; return { v: 1 }; } },
      });
      const all = () => Promise.all([[0, 0], [1, 0]].flatMap(c => ['skinA', 'skinB', 'plain'].map(k => g.get(k, c))));
      const [a0] = await all();
      check('the bytes of the file reach run', a0.len === 3 && a0.first === 1, JSON.stringify(a0));
      check('first pass: every instance ran once', n.a === 2 && n.b === 2 && n.c === 2, JSON.stringify(n));
      const readsBefore = reads.length;
      await all();
      check('second pass: all in the action table, no file read again', n.a === 2 && n.b === 2 && n.c === 2 && reads.length === readsBefore, JSON.stringify([n, reads.length]));
      disk['tex/a.png'] = Uint8Array.of(7, 7, 7, 7); store.keys.files['tex/a.png'] = 'a2'; g.filesChanged();
      const [a1] = await all();
      check('only the instances reading the swapped texture ran again', n.a === 4 && n.b === 2 && n.c === 2, JSON.stringify(n));
      check('and they read the new bytes', a1.len === 4 && a1.first === 7, JSON.stringify(a1));
      check('a bad input is refused with a message', (() => { try { g.add({ name: 'bad', inputs: { t: { file: '../x.png' } }, run: () => ({}) }); return false; } catch (e) { return /file/.test(e.message); } })());
    },
  },
];
