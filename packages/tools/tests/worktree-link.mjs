// worktree-link.mjs on a fake main repo and worktree. Why a test: the danger is silent, a link to the main checkout runs the wrong code and a careless
// remove deletes the main repo's packages, and a leftover link of a removed package once stopped the old helper script.
import { existsSync, lstatSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check as resolved, copyReferences, link, unlink } from '../worktree-link.mjs';
import { declarationHeader, syncDeclarations } from '../lib/declarations.mjs';

export const name = 'worktree-link: own packages stay local, a dead link is skipped, unlink leaves every target in place';

const pkg = (dir, name) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'package.json'), JSON.stringify({ name })); };

export async function run({ check }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'wt-link-')));
  const main = join(root, 'main'), wt = join(root, 'wt');
  try {
    pkg(join(main, 'packages', 'gone'), '@x/gone');
    pkg(join(main, 'node_modules', 'lib'), 'lib');
    pkg(join(main, 'node_modules', '@s', 'scoped'), '@s/scoped');
    pkg(join(main, 'packages', 'eng'), 'eng');
    mkdirSync(join(main, 'node_modules', '@x'));
    mkdirSync(join(main, 'node_modules', '.vite'));
    symlinkSync(join(main, 'packages', 'eng'), join(main, 'node_modules', 'eng'), 'junction');
    symlinkSync(join(main, 'packages', 'gone'), join(main, 'node_modules', '@x', 'gone'), 'junction');
    rmSync(join(main, 'packages', 'gone'), { recursive: true });   // the removed package: its link in the main repo now points nowhere
    pkg(join(wt, 'packages', 'eng'), 'eng');
    pkg(join(main, 'games', 'demo'), '@x/demo');
    symlinkSync(join(main, 'games', 'demo'), join(main, 'node_modules', '@x', 'demo'), 'junction');
    pkg(join(wt, 'games', 'demo'), '@x/demo');
    const gameLink = join(wt, 'node_modules', '@x', 'demo');
    writeFileSync(join(wt, 'package.json'), JSON.stringify({ workspaces: ['packages/eng', 'games/*'] }));   // localPackages reads the workspaces list

    link(wt, main);
    check('[guard] a workspace package resolves into the worktree', resolved(wt).every(r => r.ok) && resolved(wt).length === 2, JSON.stringify(resolved(wt)));
    check('other packages and scoped ones link to the main repo', realpathSync(join(wt, 'node_modules', 'lib')) === join(main, 'node_modules', 'lib') && existsSync(join(wt, 'node_modules', '@s', 'scoped', 'package.json')));
    check("a dead link of a removed package is skipped; caches are not shared", !existsSync(join(wt, 'node_modules', '@x', 'gone')) && !existsSync(join(wt, 'node_modules', '.vite')));
    check('linking twice changes nothing', link(wt, main) === 0);
    check('game dependency is local', realpathSync(gameLink) === join(wt, 'games', 'demo'));
    rmSync(gameLink);
    symlinkSync(join(main, 'games', 'demo'), gameLink, 'junction');
    check('check detects a game linked to main', resolved(wt).some(row => row.name === '@x/demo' && !row.ok));
    rmSync(gameLink);
    check('check reports a missing game', resolved(wt).some(row => row.name === '@x/demo' && !row.ok));
    link(wt, main);

    const ref = (base, f, text) => { mkdirSync(join(base, 'packages', 'native', 'out', 'scoreboard', 'ref'), { recursive: true }); writeFileSync(join(base, 'packages', 'native', 'out', 'scoreboard', 'ref', f), text); };
    ref(main, 'a.png', 'main-a'); ref(main, 'b.png', 'main-b'); ref(wt, 'a.png', 'own-a');
    check('[guard] reference pictures: the missing one is copied, the existing one is never overwritten', copyReferences(wt, main) === 1
      && readFileSync(join(wt, 'packages', 'native', 'out', 'scoreboard', 'ref', 'a.png'), 'utf8') === 'own-a' && existsSync(join(wt, 'packages', 'native', 'out', 'scoreboard', 'ref', 'b.png')) && copyReferences(wt, main) === 0);

    mkdirSync(join(wt, 'node_modules', 'real'));
    const kept = unlink(wt);
    check('[guard] unlink keeps every target', existsSync(join(main, 'node_modules', 'lib', 'package.json')) && existsSync(join(wt, 'packages', 'eng', 'package.json')));
    check('unlink removes the links and reports what is not a link', !lstatSync(join(wt, 'node_modules', 'lib'), { throwIfNoEntry: false }) && kept.length === 1 && kept[0].endsWith('real'), JSON.stringify(kept));

    const refused = fn => { try { fn(); return false; } catch { return true; } };
    const redirected = join(wt, 'games', 'redirected');
    symlinkSync(join(main, 'games', 'demo'), redirected, 'junction');
    check('a redirected game is refused before linking dependencies', refused(() => link(wt, main)) && !existsSync(gameLink));
    rmSync(redirected);
    pkg(join(wt, 'games', 'duplicate'), 'eng');
    check('ambiguous workspace names are refused before linking dependencies', refused(() => link(wt, main)) && !existsSync(gameLink));
    const other = join(root, 'other');
    pkg(join(other, 'packages', 'eng'), '@x/eng');
    writeFileSync(join(other, 'package.json'), JSON.stringify({ workspaces: ['packages/eng'] }));
    const modules = join(other, 'node_modules'), shared = join(main, 'node_modules');
    for (const at of [modules, join(modules, '@x')]) {
      if (at !== modules) mkdirSync(modules);
      symlinkSync(shared, at, 'junction');
      check(`[guard] a linked ${at === modules ? 'dependency root' : 'scope'} stops link and unlink before changing either tree`,
        refused(() => link(other, main)) && refused(() => unlink(other)) && lstatSync(at).isSymbolicLink()
        && lstatSync(join(shared, 'eng')).isSymbolicLink() && !existsSync(join(shared, '@x/eng')));
      rmSync(at);
    }

    const engine = join(wt, 'packages/eng'), gen = join(engine, 'types/generated'), file = join(gen, 'viewer.d.ts');
    const body = declarationHeader('packages/eng/viewer.js') + '\nexport const x: number;\n';
    const publish = () => syncDeclarations({ root: wt, engine, gen, sources: [join(engine, 'viewer.js')], out: new Map([[file, body]]) });
    mkdirSync(gen, { recursive: true });
    const manual = join(gen, 'note.txt'), old = join(gen, 'past.d.ts'), redirect = join(gen, 'other');
    writeFileSync(manual, 'keep');
    writeFileSync(old, body);
    check('[guard] wrong source in the declaration header stops cleanup and publish', refused(publish) && !existsSync(file) && readFileSync(old, 'utf8') === body);
    writeFileSync(old, declarationHeader('packages/eng/past.js') + '\n');
    symlinkSync(main, redirect, 'junction');
    check('[guard] declaration cleanup refuses a junction', refused(publish) && existsSync(old) && existsSync(join(main, 'packages/eng/package.json')));
    rmSync(redirect);
    publish();
    check('[guard] refresh removes only the owned stale declaration', readFileSync(file, 'utf8') === body && readFileSync(manual, 'utf8') === 'keep' && !existsSync(old));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
