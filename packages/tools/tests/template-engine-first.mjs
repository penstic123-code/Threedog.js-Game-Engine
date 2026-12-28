// A new game opens on the engine's path: three field runs on a template that said only "plain three.js" rewrote save, pause and menus by hand (more code than
// plain three.js). So save, Esc pause and the start screen stay wired in main.js, the "Already here" table stays near the top of AGENTS.md, every row points
// at a recipe that exists, and the blank template stays genre-free (no player, no camera rig, no ground). Offline, reads files only.
import { readFileSync, readdirSync, existsSync, writeFileSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE, TOOLS } from '../paths.mjs';
import { render, copyTemplates } from '../lib/scaffold.mjs';

export const name = 'template engine first: save, pause and start screen wired; the Already here table leads; blank stays genre-free';

const read = (...p) => readFileSync(join(TOOLS, 'templates', ...p), 'utf8');
const code = text => text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(l => l.replace(/(^|\s)\/\/.*$/, '')).join('\n');

export async function run({ check }) {
  for (const t of ['game', '2d']) {
    const main = code(read(t, 'main.js'));
    check(`${t}: autosave wired`, /engine\.saves\.autosave\(/.test(main));
    check(`${t}: the start screen is on (Continue is what loads the autosave)`, /title: \{ title: '__NAME__' \}/.test(main));
    check(`${t}: Esc pauses, not only opens the menu`, /settings\(\{ freezeWorld: true/.test(main));
  }
  check('the template names no style folder or style key: its picture is picture/', !/style\/|style\.\w/.test(read('game', 'DESIGN.md') + read('game', 'tsconfig.json'))
    && read('game', 'tsconfig.json').includes('"**/*.js"'));   // every game .js is type-checked, picture/ included (a list of known folders let other folders go unchecked)
  const blank = code(read('game', 'main.js'));
  check('blank assumes no player, camera rig or ground', !/addPlayer|followCamera|characters\(|openWorld|terrain|setGround/.test(blank));

  const agents = read('game', 'AGENTS.md'), heads = [...agents.matchAll(/^## (.+)$/gm)].map(m => m[1]);
  check('the template AGENTS.md opens with the first-choice table, then Already here (the engine table)', heads[0].startsWith('Which way to write it') && heads[1] === 'Already here', heads.join(' | '));
  // the table is cut from AI.md at new-game time: test the rendered text, as a new game gets it
  const table = render(agents, { name: 'x', webgl: false }).replace(/__\w+__/g, '');
  const at = table.indexOf('## Already here'), intro = table.slice(at, table.indexOf('\n## ', at + 3));
  check('Already here tells where the rest is: threedog how', /threedog how "/.test(intro.slice(0, 1200)));
  // the full list of systems is checked against AI.md in doc-rules; here the words of the rendered intro, as a new game reads it
  const introLow = intro.toLowerCase();
  for (const need of ['Save', 'Esc pause', 'quality', 'Keys', 'Camera', 'character', 'HUD', 'Sound', 'Terrain', 'Water', 'Grass']) check(`the table covers: ${need}`, introLow.includes(need.toLowerCase()));
  // Generate one guide. Leave any existing local instructions alone.
  const tmp = mkdtempSync(join(tmpdir(), 'td-agents-')), kept = mkdtempSync(join(tmpdir(), 'td-agents-kept-'));
  try {
    copyTemplates(tmp, { name: 'x', webgl: false });
    check('one rendered guide per game', readFileSync(join(tmp, 'AGENTS.md'), 'utf8') === render(agents, { name: 'x', webgl: false }) && !existsSync(join(tmp, 'CLAUDE.md')));
    writeFileSync(join(kept, 'AGENTS.md'), 'mine');
    writeFileSync(join(kept, 'CLAUDE.md'), 'custom');
    copyTemplates(kept, { name: 'x', webgl: false });
    check('unrelated local guidance survives init', readFileSync(join(kept, 'CLAUDE.md'), 'utf8') === 'custom');
    check('an existing AGENTS.md is kept (init into a project that has one)', readFileSync(join(kept, 'AGENTS.md'), 'utf8') === 'mine');
    // [guard] the per-machine .threedog/ is ignored by new-game (the template) and by init into a folder with its own .gitignore (one appended line, nothing else touched)
    const ign = d => readFileSync(join(d, '.gitignore'), 'utf8').split('\n').some(l => /^\/?\.threedog\/?$/.test(l.trim()));
    const own = mkdtempSync(join(tmpdir(), 'td-ign-')), ownIgn = mkdtempSync(join(tmpdir(), 'td-ign2-'));
    try {
      writeFileSync(join(own, '.gitignore'), 'node_modules\nmine.log');
      copyTemplates(own, { name: 'x', webgl: false });
      writeFileSync(join(ownIgn, '.gitignore'), 'out\n.threedog\n');
      copyTemplates(ownIgn, { name: 'x', webgl: false });
      check('[guard] .threedog/ is ignored after new-game and after init into a folder with its own .gitignore (one line appended, the rest kept, none added twice)',
        ign(tmp) && ign(own) && readFileSync(join(own, '.gitignore'), 'utf8') === 'node_modules\nmine.log\n.threedog/\n' && readFileSync(join(ownIgn, '.gitignore'), 'utf8') === 'out\n.threedog\n', readFileSync(join(own, '.gitignore'), 'utf8'));
    } finally { rmSync(own, { recursive: true, force: true }); rmSync(ownIgn, { recursive: true, force: true }); }
    const redirected = mkdtempSync(join(tmpdir(), 'td-init-link-'));
    const link = join(redirected, 'picture');
    try {
      symlinkSync(kept, link, 'junction');
      let refused = false;
      try { copyTemplates(redirected, { name: 'redirected' }); } catch (e) { refused = e.message.includes(link); }
      check('a linked template directory is refused before any edits', refused && readdirSync(redirected).length === 1 && !existsSync(join(kept, 'index.js')));
      unlinkSync(link);
      check('init can retry once the target is corrected', copyTemplates(redirected, { name: 'redirected' }).made.includes(join(link, 'index.js')));
    } finally { rmSync(redirected, { recursive: true, force: true }); }
  } finally { rmSync(tmp, { recursive: true, force: true }); rmSync(kept, { recursive: true, force: true }); }
  const recipes = readdirSync(join(ENGINE, 'docs', 'recipes')).map(f => f.slice(0, 2));
  const named = [...intro.matchAll(/\b(\d\d)-[a-z0-9-]+\.md/g)].map(m => m[1]);
  check('the table names recipes, and each exists', named.length >= 6 && named.every(n => recipes.includes(n)), named.join());
}
