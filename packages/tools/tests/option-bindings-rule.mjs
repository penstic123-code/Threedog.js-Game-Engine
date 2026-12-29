import { ts, initializer, constInit, strValue } from '../rules/_lib.mjs';
import { repeatedDefaults, optionKeys } from '../rules/R06-options-sync.mjs';

export const name = 'R6 and R9: options and action label bindings';
const src = text => ts.createSourceFile('mod.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

export function run({ check }) {
  const sf = src([
    'function foo(opts) {',
    "  const p = readParams('foo', { radius: { default: 7 } }, opts);",
    '  const { radius: base = 5 } = p;',
    '  return { add(opts) { const { radius = 4 } = opts; }, other(p) { const { radius = 6 } = p; } };',
    '}',
  ].join('\n'));
  check('a repeated schema default belongs to the function that reads the options', repeatedDefaults(sf).map(x => x.line).join() === '3');
  const quoted = src([
    'function foo(opts) {',
    "  const p = readParams('foo', { 'radius': { 'default': 7 }, color: { default: 'red' }, mark: {} }, opts);",
    "  const { radius = 5, 'color': tint = 'blue', mark = 0 } = p;",
    '}',
  ].join('\n'));
  check('quoted schema keys and destructured labels identify the same defaults',
    repeatedDefaults(quoted).map(x => x.msg.split("'")[1]).join() === 'radius,color');
  const call = text => src('function x({ keys, pad, xKeys: fire, ...rest }) { ' + text + ' }').statements[0].body.statements[0].expression;
  for (const c of [call("checkOptions('x()', rest, ['radius']);"), call("readParams('x', { radius: {} }, rest);")]) {
    const { js } = optionKeys(c.getSourceFile(), c, c.expression.getText() === 'readParams');
    check(c.expression.getText() + ' includes the option names consumed before rest', [...js].join() === 'radius,keys,pad,xKeys');
  }
  const labels = src("const label = 'ui.use'; input.define('use', { label });");
  const arg = initializer(labels.statements[1].expression.arguments[1], 'label');
  check('a shorthand label retains its constant for locale checking', arg && strValue(constInit(labels, arg.text)) === 'ui.use');
}
