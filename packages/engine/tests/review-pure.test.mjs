import test from 'node:test';
import assert from 'node:assert/strict';
import {compilePure} from '../core/threads/threadPure.js';
const compile=src=>compilePure(src,'worker');
test('regex literal text, classes, flags and escapes are not free names',()=>{
  assert.ok(compile(x=>/cat/i.test(x)).call('CAT'));
  assert.ok(compile(x=>{return /* license */ /[a-z/]+\/path/.test(x);}).call('root/path'));
  assert.ok(compile(x=>x ? /cat/.test(x) : /dog/.test(x)).call('cat'));
});
test('nested template expressions use the same scanner',()=>{
  const src='x=>`value ${`nested ${/foo[}]/.test(x) ? "yes" : "no"}`}`';
  assert.equal(compile(src).call('foo}'),'value nested yes');
  assert.throws(()=>compile('x=>`value ${`nested ${/foo/.test(x) ? outside : x}`}`'),/outside/);
});
test('division cannot hide closure reads or browser-only APIs',()=>{
  assert.equal(compile(x=>x/2/3).call(18),3);
  assert.throws(()=>compile('x=>x / divisor / 3'),/divisor/);
  assert.throws(()=>compile('x=>/cat/.test(x) && window.flag'),/window/);
  assert.throws(()=>compile('x=>x++ / offset / 3'),/offset/);
});
test('property names do not turn division into a literal',()=>{
  assert.throws(()=>compile('x=>x. /* field */ return / divisor / 2'),/divisor/);
});
