import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve, resolveSync, routeBare } from '../src/three-src-hooks.mjs';

const context = { parentURL: 'file:///game/main.mjs' };
const missing = () => Object.assign(new Error('missing from game'), { code: 'ERR_MODULE_NOT_FOUND' });
const target = { url: 'file:///deps/library.mjs' };

for (const hook of [resolveSync, resolve]) {
  const run = (spec, fn) => hook(spec, context, hook === resolve ? async (...args) => fn(...args) : fn);

  test(hook.name + ' only routes declared aliases', async () => {
    assert.equal(routeBare('three'), routeBare('three/webgpu'));
    for (const name of ['constructor', 'toString', '__proto__']) {
      assert.equal(routeBare(name), null);
      assert.equal(await run(name, () => target), target);
    }
  });

  test(hook.name + ' keeps local paths, private imports and URLs in their original scope', async () => {
    for (const name of ['./missing', '/missing', 'file:///missing', '#local', 'custom:missing']) {
      const original = missing();
      await assert.rejects(async () => run(name, (_, ctx) => {
        if (ctx === context) throw original;
        return target;
      }), err => err === original);
    }
  });

  test(hook.name + ' tries package roots in order and preserves resolution errors', async () => {
    const original = missing(), invalid = new Error('invalid export');
    const parents = [];
    assert.equal(await run('@vendor/library', (_, ctx) => {
      parents.push(ctx.parentURL);
      if (parents.length < 3) throw original;
      return target;
    }), target);
    assert.equal(new Set(parents).size, 3);
    await assert.rejects(async () => run('absent', (_, ctx) => {
      throw ctx === context ? original : missing();
    }), err => err === original);
    await assert.rejects(async () => run('bad-export', (_, ctx) => {
      throw ctx === context ? original : invalid;
    }), err => err === invalid);
  });
}
