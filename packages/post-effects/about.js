// What an effect says about itself for the picture menu (engine.dev.catalog('picture')), written once with its factory: effect(fn, about).
// Why on the factory and not only on the definition: the menu lists effects the game has not added yet, so it reads them without calling
// the factory (some need a light or a box). The definition the factory returns carries the same object and takes backend
// from it, so "where it runs" is declared in one place. Fields: cost 'low' | 'medium' | 'high' (rough GPU class, not a measurement),
// on (one line that turns it on), recipe (where it is explained), limits (one line of what it cannot do),
// backend as on PostEffect, acts (what it does to the light, for the engine's combination checks: 'glow' lifts what passes
// params.threshold, 'exposure' scales the light by a value it keeps on the GPU, 'ao' darkens the ambient light; the checks, the settings rows and photo read this, never the effect's name). tests/specs/picture-menu.mjs fails when an exported effect has none or contradicts it.

/** @param {Function & { about: any }} fn @returns {{ about: any, backend?: 'webgpu' }} the fields its definition carries */
export const declared = fn => ({ about: fn.about, ...(fn.about.backend ? { backend: fn.about.backend } : {}) });

// Attach `about` to a factory. Write every effect as: export const f = <pure-annotation> effect(function f(...) {...}, about), where the annotation
// is the bundler's pure-call comment (see index.js). It lets a bundler drop an effect the game never imports; a plain `f.about = ...` statement is a
// side effect that keeps every effect and its addon nodes in the bundle. The function expression keeps its name, which the picture menu lists.
/** @template {Function} F @param {F} fn @param {any} about @returns {F & { about: any }} */
export const effect = (fn, about) => Object.assign(fn, { about });
