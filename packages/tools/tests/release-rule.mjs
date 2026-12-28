import { ts } from '../rules/_lib.mjs';
import { releasedIn } from '../rules/R11-remove-vs-destroy.mjs';

export const name = 'R11: a detach and a release must refer to the same object';

export function run({ check }) {
  const released = (body, helper = '') => {
    const sf = ts.createSourceFile('mesh.js', 'class Box { drop(mesh){scene.remove(mesh);' + body + '} ' + helper + '}', ts.ScriptTarget.Latest, true);
    return releasedIn(sf.statements[0].members[0], 'mesh');
  };
  check('a container cannot supply its own release', !released('') && !released('engine.remove(meshCopy);') && !released('group.remove(mesh);'));
  check('a real release in the function counts', released('mesh.dispose();') && released('ctx.engine.remove(mesh);'));
  const helper = "finish(x) { x.dispatchEvent({type:'dispose'}); }";
  check('a local helper must signal disposal on the argument', released('this.finish(mesh);', helper)
    && !released('this.finish(other);', helper) && !released('this.finish(mesh);', helper.replace('dispose', 'change')));
}
