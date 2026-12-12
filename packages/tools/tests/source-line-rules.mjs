// The table of "only these files may write this" rules (rules/R14-source-line-rules.mjs): each entry flags its bad spelling, passes the good one, and keeps its own id and fix text.
import { LINE_RULES } from '../rules/R14-source-line-rules.mjs';
import { codeOnly } from '../rules/_lib.mjs';

export const name = 'source-line rules table: every entry flags its bad line and passes its good one';

// id -> [bad lines (each flagged), good lines (none flagged)]
const CASES = {
  R14: [['const a = new THREE.MeshStandardMaterial({});', 'new MeshBasicNodeMaterial()'], ['const a = neutralMaterial("x");']],
  R17: [['const p = engine.players.local.character?.position ?? view.focus;'], ['const p = engine.control.position();']],
  R19: [['const w = new Worker(url);', 'w.postMessage(1);'], ['create: () => new Worker(url),', 'bc.postMessage(1); // BroadcastChannel', '// new Worker(x)']],
  R21: [['const l = new GLTFLoader();', 'await x.loadAsync(u);', 'new FontFace("a", u);'], ['// new GLTFLoader()', 'engine.assets.model("a");']],
  R26: [['m.onBeforeCompile = f;', 'm.customProgramCacheKey = k;', 'new EffectComposer(r);'], ['m.onBeforeCompile === f;', 'applyEffects(m, {});']],
  R39: [['const c = 0xff0000;'], ['const c = 0x808080;', 'const c = 0xff0000; // R39: a data value']],
  R41: [['c.speed = 5;', 'e.players.local.character.runSpeed *= 2;'], ['this.gravity = 2;', 'if (c.speed === 3) go();']],
  R66: [['cam.fov = 40;'], ['this.fov = 40;', 'if (cam.fov === 40) {}']],
  R68: [['e._render(0);', 'engine?._cpuMs;', 'm.userData?._dbgOf;'], ['e._tools.x();', 'const e_ = 1;']],
};
const M = 'packages/engine/modules';
// R20 is judged per file: [text, file]
const R20_BAD = [['x.computePath(a);', `${M}/x.js`], ["import a from './astar.js';", `${M}/x.js`], ['Math.abs(p.y - q.y) < body.height', `${M}/nav/x.js`]];
const R20_GOOD = [['engine.characters.findPath(a);', `${M}/characters/npcSim.js`], ['characters.findPath(a);', `${M}/x.js`], ['Math.abs(p.y - q.y) < body.height', `${M}/x.js`]];

export async function run({ check }) {
  check('the table holds the ten rules, each with its id and a title', ['R14', 'R17', 'R19', 'R20', 'R21', 'R26', 'R39', 'R41', 'R66', 'R68'].every(id => LINE_RULES.some(r => r.id === id && r.title)), LINE_RULES.map(r => r.id).join());
  for (const r of LINE_RULES) {
    if (r.file) {
      check(`${r.id}: each bad spelling is found in its file, the good ones are not`, R20_BAD.every(([t, f]) => r.file(t, f).length === 1) && R20_GOOD.every(([t, f]) => !r.file(t, f).length));
      continue;
    }
    const [bad, good] = CASES[r.id], hits = t => r.line(r.code ? codeOnly(t) : t, t, 'packages/engine/index.js', 1).filter(() => !r.skip?.test(t));
    check(`${r.id}: each bad line is flagged with a fix, each good one is not`, bad.every(t => hits(t).length >= 1 && hits(t).every(h => h.msg && h.fix)) && good.every(t => !hits(t).length), JSON.stringify(bad.concat(good).map(t => [t, hits(t).length])));
  }
  const nonGate = LINE_RULES.find(r => r.id === 'R20');
  check('R20: the Recast search is allowed in modules/nav/navPath.js only', nonGate.file('a.computePath(1);', 'packages/engine/modules/nav/navPath.js').length === 0);
}
