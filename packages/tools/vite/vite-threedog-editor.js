// The in-browser editor's server side (plan docs/plans/done/2026-11-05-editor.md). Dev server only (apply: 'serve'): a production build has no trace of it,
// and a game needs no line of its own, because the loader below is put into every page the dev server serves.
//   Loader      F2, or ?edit=1 in the address: imports @threedog/tools/editor once the engine is up. Why F2 reloads the page instead of opening in place:
//               leaving must show the game as the files say, and a reload is the one way that is always true; the address keeps the mode across reloads.
//   /__threedog/design  POST { op: 'read', id } | { op: 'write' | 'add' | 'remove' | 'restore', ... }: forwards to contentRead / contentWrite and knows nothing
//               of the content format, so a new format changes those two and not this file. The browser sends an id, never a path of its own: the file comes
//               from the id index, and contentWrite still refuses anything outside content/.
//               restore takes a token, never text: a remove's cut (the bytes restore puts back) stays here and the page only gets a token for it. The cut goes
//               into a file that the check then imports in node, so cut text from a request would let any script on the page run code on this machine.
//               One request at a time: two writes must not edit the same old text.
//   Reloads     a write of our own must not reload the page under the user's hands. handleHotUpdate compares the file's text with what we wrote: the same
//               text is our write, any other text is a hand or AI edit and reloads as usual (the page must never go on with old values).
//               Compared by text, not by a time window: a hand edit a moment after a write is still seen.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { normalizePath } from 'vite';
import { contentRead, contentWrite } from '../content-write.mjs';
import { isTrustedPage, readBody, orderedQueue, jsonReply } from './local.js';

const VIRTUAL = 'virtual:threedog-editor', RESOLVED = '\0' + VIRTUAL;
const KEEP_CUTS = 500;   // the cuts kept for undo (the editor's history holds far fewer steps); the oldest goes first
const LOADER = `
const on = new URLSearchParams(location.search).has('edit');
addEventListener('keydown', e => {
  if (e.code !== 'F2') return;
  const url = new URL(location.href);
  if (on) url.searchParams.delete('edit'); else url.searchParams.set('edit', '1');
  location.assign(url);
});
if (on) {
  const wait = () => window.engine?.ready ? import('@threedog/tools/editor').then(m => m.openEditor(window.engine)) : requestAnimationFrame(wait);
  wait();
}
`;

/** @returns {import('vite').Plugin} */
export default function threedogEditor() {
  const project = randomUUID();   // history and restore tokens share this server lifetime
  const written = new Map();   // normalized path -> the text our last write left there
  const inOrder = orderedQueue();
  const cuts = new Map();      // token -> { id, kind, restore }: what a remove cut, for its undo
  let root = process.cwd();
  return {
    name: 'threedog-editor',
    apply: 'serve',
    // Found only when the editor opens, which is too late: Vite would stop to bundle them and reload the page. Named here they are ready from the start
    config: () => ({ optimizeDeps: { include: ['three/addons/controls/OrbitControls.js', 'three/addons/controls/TransformControls.js'] } }),
    configResolved(c) { root = c.root; },
    resolveId: id => id === VIRTUAL ? RESOLVED : undefined,
    load: id => id === RESOLVED ? LOADER : undefined,
    transformIndexHtml: () => [{ tag: 'script', attrs: { type: 'module', 'data-editor-project': project, src: '/@id/__x00__' + VIRTUAL }, injectTo: 'head' }],
    async handleHotUpdate({ file }) {
      await inOrder.idle();   // the watcher fires as soon as the file lands, while the write is still checking it: `written` is only right after that
      const key = normalizePath(file), mine = written.get(key);
      if (mine === undefined) return undefined;
      try { if (readFileSync(file, 'utf8') === mine) return []; } catch { /* gone: let vite say so */ }
      written.delete(key);   // someone else's text now: a later `git checkout` back to our last write is theirs too, and the page must reload for it
      return undefined;
    },
    configureServer(server) {
      const answer = async ({ op, project: source, ...req }) => {
        if (source !== undefined && source !== project) return { ok: false, conflict: true, error: 'The editor server has changed. Reload the page before editing.' };
        if (op === 'read') return contentRead(root, { id: req.id, kind: req.kind });
        if (!['write', 'add', 'remove', 'restore'].includes(op)) return { ok: false, error: `unknown op '${op}': read, write, add, remove or restore` };
        // JSON has no undefined: the page says "the file has no such field" with null, which contentWrite's expect spells as undefined
        const set = op === 'write' && { op: 'set', expect: Object.fromEntries(Object.entries(req.expect ?? {}).map(([k, v]) => [k, v === null ? undefined : v])) };
        let cut;
        if (op === 'restore') {
          cut = cuts.get(req.token);
          // a dev server started since the remove has no record of it: the entry can still be added again by hand
          if (!cut) return { ok: false, conflict: true, error: 'this undo is not one this dev server handed out (it restarted since the remove?): nothing written. Add the entry again by hand' };
        }
        const { path, ...out } = await contentWrite(root, cut ? { op, id: cut.id, kind: cut.kind, ...cut.restore } : { op, ...req, ...set });
        if (out.ok) {
          const key = normalizePath(path);   // Vite keys its module graph by forward-slash paths: a Windows path finds no module and the reload gets the old text
          written.set(key, readFileSync(path, 'utf8'));
          // The page may reload the moment this reply lands (an NPC), while the file watcher waits for the write to settle (awaitWriteFinish, gameConfig.js)
          // before it tells Vite: that reload would be served the module's old text. Vite is told here, at the write, so the next request reads the file as it is
          server.environments.client.moduleGraph.onFileChange(key);
          if (out.restore) {
            const token = randomUUID();
            cuts.set(token, { id: req.id, kind: out.kind, restore: out.restore });
            if (cuts.size > KEEP_CUTS) cuts.delete(cuts.keys().next().value);
            out.restore = { token };
          }
        }
        return out;   // without the path: the page has no use for it
      };
      server.middlewares.use('/__threedog/design', (req, res) => {
        const reply = jsonReply(res);
        // POST only: a browser always sends Origin on it, so a foreign page cannot pass as "no Origin"; sameOrigin lets the game's own page through
        if (req.method !== 'POST' || !isTrustedPage(req)) return reply(403, { ok: false, error: 'the editor endpoint only takes POST from this dev server\'s own page' });
        readBody(req, 256 * 1024).then(async b => {
          try { reply(200, await inOrder(() => answer(JSON.parse(String(b))))); }
          catch (e) { reply(400, { ok: false, error: String(e.message || e) }); }
        }, e => reply(413, { ok: false, error: String(e.message) }));
      });
    },
  };
}
