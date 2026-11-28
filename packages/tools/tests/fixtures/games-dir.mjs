// Tests that make a throwaway game under games/ (the repo may have none) and remove games/ again when they made it. Tool tests run side by side, so
// "games/ is empty, remove it" checked and then done with a recursive delete removed the game another test had just put there. rmdirSync only
// removes an empty folder, in one step: when another test's game is in it, it stays (ENOTEMPTY), and that test removes it when it is done.
import { rmdirSync } from 'node:fs';
import { GAMES } from '../../paths.mjs';

/** Remove games/ if this test made it (had: games/ existed before) and nothing is in it now @param {boolean} had */
export function leaveGames(had) {
  if (had) return;
  try { rmdirSync(GAMES); } catch (e) { if (e.code !== 'ENOTEMPTY' && e.code !== 'ENOENT' && e.code !== 'EEXIST') throw e; }
}
