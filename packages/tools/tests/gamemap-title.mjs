// The map title is the game's package.json name, not its folder name (no browser). Why: in a git worktree the folder is named after the branch,
// so the same game got a different GAMEMAP.md title there. Without a name in package.json the folder name is the fallback.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gameMap } from '../gamemap.mjs';

export const name = '[guard] map: the title is the package.json name, the folder name only as a fallback';

export async function run({ check }) {
  const root = mkdtempSync(join(tmpdir(), 'map-title-'));
  const make = (folder, pkg) => {
    const dir = join(root, folder);
    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
    writeFileSync(join(dir, 'main.js'), "import { createEngine } from 'threedog';\n");
    return dir;
  };
  try {
    const a = await gameMap(make('main-checkout', { name: 'my-game', type: 'module' }), {});
    const b = await gameMap(make('fix-branch-worktree', { name: 'my-game', type: 'module' }), {});
    check('same package name in two folders gives the same title', a.content?.split('\n')[0] === b.content?.split('\n')[0], a.error ?? b.error);
    check('the title is the package name', a.content?.startsWith('# Game map: my-game '), a.content?.split('\n')[0]);
    const c = await gameMap(make('no-name-folder', { type: 'module' }), {});
    check('no name falls back to the folder name', c.content?.startsWith('# Game map: no-name-folder '), c.error ?? c.content?.split('\n')[0]);
    const edges = make('edges', { type: 'module' });
    writeFileSync(join(edges, 'main.js'), "e.events.emit('constructor'); e.content.spawn('constructor'); e.content.spawn('__proto__'); e.input.pressed('run'); // e.input.pressed('stop')");
    const map = await gameMap(edges, {
      actions: { run: { keys: ['KeyA'] }, stop: { keys: ['KeyS'] } },
      templates: { constructor: { model: 'box' } }, places: { dock: { x: 3, z: 7 }, town: 'later' },
    });
    check('actions use uncommented sources', map.content?.includes('| stop | KeyS |  | (not used) |') && !map.content.includes('| run | KeyA |  | (not used) |'), map.error);
    check('event and template names may match object properties', map.content?.includes('| constructor | main.js') && map.content.includes('spawned in main.js') && map.content.includes('no such template'), map.error);
    check('places show coordinates and keep string descriptions', map.content?.includes('Place dock: (3, 7)') && map.content.includes('Place town: later'), map.error);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
