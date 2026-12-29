// Tests that make a throwaway game under games/ (the repo may have none) and remove games/ again when they made it. Tool tests run side by side, so
// "games/ is empty, remove it" checked and then done with a recursive delete removed the game another test had just put there. rmdirSync only
// removes an empty folder, in one step: when another test's game is in it, it stays (ENOTEMPTY), and that test removes it when it is done.
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { GAMES, ROOT } from '../../paths.mjs';

/** Reserve each workspace atomically. A fixed fixture name may already be a real game. */
export function temporaryGames(...prefixes) {
  const hadGames = existsSync(GAMES), dirs = [];
  const config = dir => join(ROOT, '.threedog', 'tsconfig.games-' + basename(dir) + '.json');
  const dispose = () => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
      rmSync(config(dir), { force: true });
    }
    leaveGames(hadGames);
  };
  try {
    mkdirSync(GAMES, { recursive: true });
    for (const prefix of prefixes) {
      const dir = mkdtempSync(join(GAMES, prefix + '-'));
      if (existsSync(config(dir))) {
        rmdirSync(dir);
        throw new Error('Existing fixture config: ' + config(dir));
      }
      dirs.push(dir);
    }
    return { dirs, config, dispose };
  } catch (error) { dispose(); throw error; }
}

/** Remove games/ if this test made it (had: games/ existed before) and nothing is in it now @param {boolean} had */
export function leaveGames(had) {
  if (had) return;
  try { rmdirSync(GAMES); } catch (e) { if (e.code !== 'ENOTEMPTY' && e.code !== 'ENOENT' && e.code !== 'EEXIST') throw e; }
}
