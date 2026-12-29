// Which renderer and template layers `threedog init` uses: 3D blank (1-file picture/, no content/), 2D blank (--2d), and 2D examples (--example side2d|oblique2d); --webgl is refused.
// Why here: main.js and the picture modules are assembled from templates and engine examples, so a leftover placeholder or broken overlay shows here before building.
// Offline: writes the combinations into a temp folder and inspects them.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { copyTemplates, parseArgs } from '../lib/scaffold.mjs';
import { ENGINE, TOOLS } from '../paths.mjs';

export const name = 'template route: 3D blank (1-file picture), 2D blank (--2d), --example side2d|oblique2d, --webgl refused; no placeholder survives';

const textFiles = dir => readdirSync(dir, { withFileTypes: true, recursive: true })
  .filter(e => e.isFile() && !e.name.endsWith('.png')).map(e => join(e.parentPath, e.name));

export async function run({ check }) {
  check('no flag: ok', !parseArgs(['g'], {}).error);
  check('--webgl is refused with migration message', /WebGPURenderer/.test(parseArgs(['g', '--webgl'], {}).error ?? ''));
  check('npm swallowing --webgl is also refused', /WebGPURenderer/.test(parseArgs(['g'], { npm_config_webgl: 'true' }).error ?? ''));

  function scaffold(dir, opts) {
    copyTemplates(dir, opts);
    const guide = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    check(opts.name + ' has one project guide', !existsSync(join(dir, 'CLAUDE.md')));
    check(opts.name + ' requires task discovery and leaves implementation open',
      /must look up[\s\S]*npx threedog how "<task>"[\s\S]*how --browse[\s\S]*Custom code/.test(guide));
  }
  const tmp = mkdtempSync(join(tmpdir(), 'threedog-route-'));
  try {
    // Existing Native projects must never receive Web files, even if package.json was lost.
    const init = (dir, ...args) => spawnSync(process.execPath, [join(TOOLS, 'bin/threedog.mjs'), 'init', dir, ...args],
      { cwd: tmp, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const contents = dir => JSON.stringify(textFiles(dir).sort().map(f => [relative(dir, f), readFileSync(f, 'utf8')]));
    for (const [project, args] of [['starter', []], ['missing-package', ['--web']], ['legacy', ['--blank']]]) {
      const dir = join(tmp, project);
      mkdirSync(dir);
      if (project !== 'missing-package') writeFileSync(join(dir, 'package.json'), JSON.stringify({
        scripts: { start: project === 'legacy' ? 'node ../bin/threedog-native.mjs main.mjs' : 'node .threedog/run.mjs native main.mjs' },
      }));
      if (project !== 'legacy') {
        mkdirSync(join(dir, '.threedog'));
        writeFileSync(join(dir, '.threedog/run.mjs'), 'throw Error("offline only")');
      }
      writeFileSync(join(dir, 'main.mjs'), '// Native game');
      const before = contents(dir), result = init(dir, ...args);
      check('Web init leaves Native files untouched: ' + project, result.status === 1 && /Native/.test(result.stderr)
        && /separate folder/.test(result.stderr) && contents(dir) === before, result.stdout + result.stderr);
    }
    const existing = join(tmp, 'existing-web');
    mkdirSync(existing);
    writeFileSync(join(existing, 'package.json'), JSON.stringify({ scripts: { start: 'vite --base /threedog-native' } }));
    writeFileSync(join(existing, 'main.js'), '// Existing Web code');
    const merged = init(existing, '--web');
    check('Web init still merges Web projects and preserves their entry', merged.status === 0
      && existsSync(join(existing, 'index.html')) && readFileSync(join(existing, 'main.js'), 'utf8') === '// Existing Web code'
      && JSON.parse(readFileSync(join(existing, 'package.json'), 'utf8')).scripts.start === 'vite --base /threedog-native',
      merged.stdout + merged.stderr);
    {
      const label = 'blank default';
      const dir = join(tmp, 'blank');
      scaffold(dir, { name: 'routecheck' });
      const left = textFiles(dir).filter(f => /__[A-Z_]+__/.test(readFileSync(f, 'utf8')));
      check(`${label}: every placeholder filled`, left.length === 0, left.join(', '));
      const main = readFileSync(join(dir, 'main.js'), 'utf8'), pic = readFileSync(join(dir, 'picture', 'index.js'), 'utf8');
      const picFiles = readdirSync(join(dir, 'picture')).sort();
      check(`${label}: no content/, no assets.js, single picture/index.js`,
        !existsSync(join(dir, 'content')) && !existsSync(join(dir, 'assets.js')) && picFiles.length === 1 && picFiles[0] === 'index.js', picFiles.join(', '));
      check(`${label}: starter picture sets the radius of the engine's own AO (on by default) and adds bloom from @threedog/post-effects (the low preset runs them at their lower levels, it does not drop them), AgXToneMapping, and package.json depends on it`,
        /engine\.gfx\.post\.get\('ao'\)/.test(pic) && /engine\.gfx\.post\.add\(bloom\(/.test(pic)
        && /AgXToneMapping/.test(pic) && !!JSON.parse(readFileSync(join(TOOLS, 'templates/game/package.json'), 'utf8')).dependencies['@threedog/post-effects']);
      const imports = main.split('\n').filter(l => l.startsWith('import '));
      const notes = readFileSync(join(dir, 'AGENTS.md'), 'utf8') + readFileSync(join(dir, 'DESIGN.md'), 'utf8');
      check(`${label}: no bare import 'threedog/tsl' (the main entry brings everything)`, !imports.some(l => l.startsWith("import 'threedog/tsl'")), imports.join(' '));
      check(`${label}: main.js leaves the renderer at its WebGPU default and omits lights: false`, /createEngine\(\{ bindings/.test(main) && !/renderer:/.test(main) && !/lights:\s*false/.test(main));
      check(`${label}: node materials from three/webgpu`, /new MeshStandardNodeMaterial/.test(pic) && /three\/webgpu/.test(pic));
      check(`${label}: the notes name TSL and where to read the backend`, /describe\(\)\.renderer/.test(notes) && /slot, node \}/.test(notes) && !/\bslot, create \}/.test(notes));
    }

    // --2d: blank unlit 2D start
    check('--2d is a boolean flag and refuses --2d side / --2d with --example',
      parseArgs(['g', '--2d'], {}).twoD === true && parseArgs(['g'], { npm_config_2d: 'true' }).twoD === true
      && !!parseArgs(['g', '--2d', 'side'], {}).error && !!parseArgs(['g', '--2d', '--example', 'side2d'], {}).error);
    {
      const dir = join(tmp, 'twod'), label = '2D blank';
      scaffold(dir, { name: 'twod', twoD: true });
      const files = readdirSync(dir, { withFileTypes: true, recursive: true }).filter(e => e.isFile()).map(e => relative(dir, join(e.parentPath, e.name)).split(sep).join('/')).sort();
      const must = ['main.js', 'shots.json', 'picture/tiles.js', 'picture/tileArt.mjs', 'public/levels/tiles.tsj', 'public/levels/tiles.png', 'public/art/hero.png'];
      check(`${label}: blank 2D files are written`, must.every(f => files.includes(f)), must.filter(f => !files.includes(f)).join(', '));
      check(`${label}: no content/, no assets.js, no lit 3D picture/index.js`, !files.some(f => f.startsWith('content/') || f === 'assets.js' || f === 'picture/index.js'), files.filter(f => f.startsWith('picture/')).join(' '));
      check(`${label}: placeholders filled and PNGs match tileArt.mjs`, files.filter(f => !f.endsWith('.png')).every(f => !/__[A-Z_]+__/.test(readFileSync(join(dir, f), 'utf8')))
        && readFileSync(join(dir, 'public/levels/tiles.png')).equals(readFileSync(join(TOOLS, 'templates/2d/public/levels/tiles.png'))));
      const main = readFileSync(join(dir, 'main.js'), 'utf8').replace(/^\/\/.*$/gm, '');
      check(`${label}: unlit pixelSize 2, autoExposure false, grids()`, /pixelSize: 2/.test(main) && /lights: false/.test(main) && /autoExposure: false/.test(main) && /grids\(\)/.test(main));
    }

    // --example: side2d and oblique2d from packages/engine/examples/
    check('--example reads side2d and oblique2d, refuses unknown names and missing value',
      parseArgs(['g', '--example', 'side2d'], {}).example === 'side2d'
      && parseArgs(['g', '--example=oblique2d'], {}).example === 'oblique2d'
      && parseArgs(['g'], { npm_config_example: 'side2d' }).example === 'side2d'
      && !!parseArgs(['g', '--example', 'unknown'], {}).error
      && !!parseArgs(['g', '--example'], {}).error);
    for (const kind of ['side2d', 'oblique2d']) {
      const dir = join(tmp, kind), label = '--example ' + kind;
      scaffold(dir, { name: 'ex' + kind, example: kind });
      const files = readdirSync(dir, { withFileTypes: true, recursive: true }).filter(e => e.isFile()).map(e => relative(dir, join(e.parentPath, e.name)).split(sep).join('/')).sort();
      const must = ['main.js', 'shots.json', 'picture/hero.js', 'picture/tiles.js', 'picture/tileArt.mjs', 'public/levels/tiles.tsj', 'public/levels/tiles.png', 'public/art/hero.png',
        ...(kind === 'side2d' ? ['game/platformer.js', 'public/levels/level1.tmj', 'tests/scenarios/platformer.json'] : ['game/style.js', 'public/levels/town.tmj', 'public/levels/street.tmj', 'tests/scenarios/rpg-house.json', 'tests/scenarios/brawler-band.json'])];
      check(label + ': the example files are written (without example GAMEMAP.md)', must.every(f => files.includes(f)) && !files.includes('GAMEMAP.md'), must.filter(f => !files.includes(f)).join(', '));
      check(label + ': no content/, no assets.js, no base lit picture/index.js', !files.some(f => f.startsWith('content/') || f === 'assets.js' || f === 'picture/index.js'), files.filter(f => f.startsWith('picture/')).join(' '));
      check(label + ': every placeholder is filled in the text files, and the PNGs match the example PNGs',
        files.filter(f => !f.endsWith('.png')).every(f => !/__[A-Z_]+__/.test(readFileSync(join(dir, f), 'utf8'))) && readFileSync(join(dir, 'public/levels/tiles.png')).equals(readFileSync(join(ENGINE, 'examples', kind, 'public/levels/tiles.png'))));
      const main = readFileSync(join(dir, 'main.js'), 'utf8').replace(/^\/\/.*$/gm, '');
      check(label + ': pixel art at 32 px (pixelSize 2, pixelsPerMeter 32), unlit, no auto exposure, the tile sets get an unlit material', /pixelSize: 2/.test(main) && /pixelsPerMeter: 32/.test(main) && /lights: false/.test(main) && /autoExposure: false/.test(main) && /MeshBasicMaterial/.test(readFileSync(join(dir, 'picture/tiles.js'), 'utf8')));
    }
    {
      // the PNGs are what the painters draw: a changed painter without a re-run of picture/tileArt.mjs would leave art that is not the code's
      const { atlas, heroSheet } = await import('../templates/2d/picture/tileArt.mjs'), { pngFromPixels } = await import('../lib/pngBuild.mjs');
      const same = (name, { width, height, data }) => readFileSync(join(TOOLS, 'templates/2d/public', name)).equals(pngFromPixels(width, height, data));
      check('the template PNGs are what picture/tileArt.mjs draws (run node picture/tileArt.mjs in templates/2d after changing it)', same('levels/tiles.png', atlas()) && same('art/hero.png', heroSheet()));
    }
    const tpl = f => readFileSync(join(TOOLS, 'templates/game', f), 'utf8');
    // [guard] a project-local install (the README's) puts no threedog on the PATH: every command the entry names runs as npx threedog, one form
    const bare = [...tpl('AGENTS.md').matchAll(/`(?!npx )(threedog [a-z]|npm run )[^`]*`/g)].map(m => m[0]);
    check('[guard] the entry names every command as npx threedog (none bare, no npm run)', !bare.length, bare.join(' '));
    check('[guard] the game\'s own notes name threedog play, and STATUS.md does not contradict "build it, no confirmation round"',
      tpl('AGENTS.md').includes('`npx threedog play`') && !/three minimal versions/i.test(tpl('STATUS.md')) && /build it, no confirmation round/.test(tpl('AGENTS.md')));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
