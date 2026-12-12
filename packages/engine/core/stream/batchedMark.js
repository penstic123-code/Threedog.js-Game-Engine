// The mark Batching puts on an original while a batch draws it for it (userData.batched, set and cleared in batchGroups.js). Its own file with no
// imports: native's ray-scene rules (packages/native/src/raySceneRules.js) read it and are loaded before native's three hook is installed,
// so reaching three/webgpu from here would load a second three.

/** Whether a mesh is an original a batch draws for it right now (moved to the batch layer): code that lists "what is drawn" (native ray scene) leaves it out @param {any} o */
export const isBatched = o => o.userData.batched === true;
