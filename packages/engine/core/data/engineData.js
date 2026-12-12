// The data-column world (core/data/world.js) as a part of the engine: what a host that has one (native) does once, in this one place.
// engine.data is stepped inside every fixed step (core/engine/loop.js _fixedStep / _dataStep, sync or async), saved as the 'data' save part, listed in
// engine.describe().data and disposed with the engine. The browser has none (engine.data is null there).

/**
 * Give an engine its data world.
 * @param {any} engine @param {ReturnType<typeof import('./world.js').createWorld>} world
 * @returns {void}
 */
export function attachData(engine, world) {
  engine.data = world;
  engine.saves.define('data', {
    version: 1,
    notAtomic: 'its columns may live on the GPU and are stepped by the host: a synchronous rollback cannot put them back',
    save: () => world.snapshot(),
    load: d => world.restore(d, { strict: true }),
  });
  engine.describe.add('data', () => world.describe());
  engine.signal.addEventListener('abort', () => world.dispose(), { once: true });
}
