// No GPU. Model two independent launcher imports sharing the same Three.js engine module.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { importEntry } from '../src/launch.js';

const { Engine } = await import('../../engine/core/engine/Engine.js');
const api = new URL('../../engine/index.js', import.meta.url).href;
for (const firstFails of [false, true]) {
  test('overlapping entry imports preserve host hooks when the earlier import ' + (firstFails ? 'throws' : 'finishes'), async t => {
    const dir = mkdtempSync(join(tmpdir(), '3dog-entry-'));
    const original = [Engine._entryFactory, Engine._entryParams];
    t.after(() => {
      [Engine._entryFactory, Engine._entryParams] = original;
      rmSync(dir, { recursive: true, force: true });
    });
    const factory = () => 'outer', params = () => new URLSearchParams('id=outer');
    Engine._entryFactory = factory;
    Engine._entryParams = params;
    writeFileSync(join(dir, 'gate.mjs'), `
      export const gates = ['a', 'b'].map(() => ({
        ready: Promise.withResolvers(), finish: Promise.withResolvers(), late: Promise.withResolvers()
      }));
    `);
    const { gates } = await import(pathToFileURL(join(dir, 'gate.mjs')).href);
    const pending = [];
    for (const [i, id] of ['a', 'b'].entries()) {
      const path = join(dir, id + '.mjs');
      writeFileSync(path, `
        import { gates } from './gate.mjs';
        import { createEngine, pageParams } from '${api}';
        const gate = gates[${i}];
        const probe = () => [createEngine({}), pageParams().get('id')];
        gate.ready.resolve();
        gate.result = gate.late.promise.then(probe);
        await gate.finish.promise;
        export const own = probe();
        if (${firstFails && !i}) throw Error('entry failed');
      `);
      pending.push(importEntry(path, () => id, 'id=' + id));
      await Promise.race([gates[i].ready.promise, pending[i]]);
    }
    gates[0].finish.resolve();
    if (firstFails) await assert.rejects(pending[0], /entry failed/);
    else assert.deepEqual((await pending[0]).own, ['a', 'a']);
    gates[0].late.resolve();
    const late = await gates[0].result;
    gates[1].finish.resolve();
    assert.deepEqual((await pending[1]).own, ['b', 'b']);
    assert.deepEqual(late, ['outer', 'outer']);
    assert.equal(Engine._entryFactory, factory);
    assert.equal(Engine._entryParams, params);
  });
}
