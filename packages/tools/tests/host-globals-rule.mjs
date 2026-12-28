// Rule R80 on sample sources: a read of the page's address (`location`, `history`) is found, also by `globalThis.`; the host's own calls, property names and strings are not.
import { scanText } from '../rules/R80-host-globals.mjs';

export const name = 'rule R80: page address reads are found';
const found = src => scanText(src).join();

export function run({ check }) {
  check('location is found', found('const q = new URLSearchParams(location.search);') === 'location');
  check('history is found', found("history.replaceState(null, '', u);") === 'history');
  check('globalThis.location is found', found('const h = globalThis.location.href;') === 'globalThis.location');
  check('the host and pageParams are not', found("const q = engine.host.params(); engine.host.setParams(q); const p = pageParams();") === '');
  check('a property named location and a string are not', found("const a = { location: 1 }; const b = 'location'; x.location = 2;") === '');
  check('binding property names and class member names are not reads',
    !found('const { fetch: doFetch } = engine.host; class A { location = 0; get document() {} set history(v) {} }'));
  check('shorthand and the value side of a member read globals', found('const x = { document, location }; class A { history = window; }') === 'document,location,window');
}
