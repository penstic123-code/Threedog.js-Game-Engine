import { ts } from '../rules/_lib.mjs';

export const name = 'R25: writing to a service cannot declare ownership of its private names';

export async function run({ check }) {
  const { writesEngine } = await import('../layers.mjs');
  const write = source => {
    const sf = ts.createSourceFile('mod.js', source, ts.ScriptTarget.Latest, true);
    const last = sf.statements.at(-1);
    const statement = ts.isFunctionDeclaration(last) ? last.body.statements[0] : last;
    return writesEngine(statement.expression.left.expression);
  };
  check('engine and service writes are not declarations', write('engine._foo = 1') && write('this.e.save._dirty = true'));
  check('a local alias still refers to the service', write('const other = e.world; other._dirty = true'));
  check('a local record, this and a shadowing parameter still own their fields',
    !write('const record = {}; record._field = true') && !write('this._field = true') && !write('const other = e.world; function init(other){ other._dirty = true; }'));
}
