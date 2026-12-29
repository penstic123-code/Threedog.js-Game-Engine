// Facts that AI-built games guessed wrong because a recipe left them out (docs/testing/capability/composite-round-1.md). Each check reads the code and the recipe together,
// so a change to the value that leaves the recipe behind fails here. Run: npm test -- "doc facts"
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeNoise } from '../../core/stream/scatter.js';
import { bloom } from '../../../post-effects/hdr.js';
import { unknownContent } from '../../modules/content/rules.js';

const recipe = name => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../docs/recipes', name), 'utf8');

export const specs = [
  {
    name: '[guard] doc facts: what the recipes state about noise, bloom, pool lights, content kinds and the canvas holds in the code',
    url: '/tests/terrain-edit/',
    async run({ check }) {
      const n = makeNoise(7);
      let lo = 1, hi = 0;
      for (let i = 0; i < 20000; i++) { const v = n.fbm(i * 0.37, i * 0.11); lo = Math.min(lo, v); hi = Math.max(hi, v); }
      check('fbm stays in 0 to 1 and recipe 17 says so', lo >= 0 && hi <= 1 && hi - lo > 0.3 && /fbm, noise and hash all give 0 to 1/.test(recipe('17-terrain-plants.md')), `${lo} ${hi}`);
      const { strength, radius, threshold } = bloom().params, r52 = recipe('24-post.md');
      check('recipe 24 names every bloom option with its real default', r52.includes('`bloom({ strength, radius, threshold })`') && r52.includes(`defaults ${strength}, ${radius}, ${threshold}`), `${strength} ${radius} ${threshold}`);
      check('recipe 23 warns that pool lights pass through walls, and gives a way out', /knows nothing of rooms/.test(recipe('23-lighting.md')) && /set\(\{ intensity: 0 \}\)/.test(recipe('23-lighting.md')));
      check('an unknown content kind and recipe 04 both say rules goes in content/index.js', /list `rules` in content\/index\.js/.test(unknownContent('towers', { kinds: {} })) && /Add `recipes` and `rules` to `content\/index\.js`/.test(recipe('04-content-save.md')));
      check('recipe 01 says where the canvas is', recipe('01-start.md').includes('engine.renderer.domElement'));
      // A docs harness can supply a mock content module that a freshly initialized Web game lacks.
      const start = recipe('01-start.md'), starter = new URL('../../../tools/templates/game/', import.meta.url);
      const game = start.match(/^## 7\.[^\n]*\n```js\r?\n([\s\S]*?)```/m)?.[1] ?? '';
      const missing = [...game.matchAll(/from ['"](\.\/[^'"]+)['"]/g)].map(m => m[1]).filter(path => !existsSync(new URL(path, starter)));
      check('the third-person starter imports only files shipped by the default Web template', game.includes('engine.players.add(') && !missing.length, missing.join(', '));
      const tasks = start.match(/^## (\d+)\. Common tasks, complete/m)?.[1];
      check('the recipe index points to the current common tasks section', !!tasks && start.split('\n').some(l => l.startsWith('> **Sections:**') && l.includes(tasks + ' Common tasks, complete')));
      // the calendar can stop or run fast (recipe 02), so a delay on the scale of an action names its channel; world timers of half a minute and more may stay on the calendar
      const dir = join(dirname(fileURLToPath(import.meta.url)), '../..'), sources = [...readdirSync(join(dir, 'docs/recipes')).map(f => `docs/recipes/${f}`), ...['core', 'modules'].flatMap(d => readdirSync(join(dir, d), { recursive: true }).filter(f => f.endsWith('.js')).map(f => `${d}/${f}`))];
      const short = sources.flatMap(f => readFileSync(join(dir, f), 'utf8').split('\n').filter(l => [...l.matchAll(/time\.(?:after|every)\((\d+(?:\.\d+)?),/g)].some(m => Number(m[1]) < 30) && !/channel/.test(l)).map(l => `${f}: ${l.trim().slice(0, 90)}`));
      check('no short time.after / time.every in the recipes and source examples runs on calendar seconds', !short.length, short.join(' | '));
      check('recipes 09 and 10 send a game to public pages, not engine source or engine tests', !/modules\/content\/rules\.js|npcSim\.js|npm test/.test(recipe('09-npc-dialogue.md') + recipe('10-items-quests.md')));
    },
  },
];
