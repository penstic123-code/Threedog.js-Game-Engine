// Terrain edit test page: modules for specs/terrain-edit.mjs, which builds its own headless engines (threads on vs off, terrain vs level only).
import { createEngine, terrain, vegetation, colliders, characters, level, rigid, settings, createTerrain, world, grids, hlod, THREE, applyEffects, materialPatches, openWorld, content } from '../../index.js';

import { WebGLRenderer, WebGLRenderTarget } from 'three';   // threedog's THREE is three/webgpu, which has no WebGLRenderer: terrain-shape draws its pixel reference with the plain one

// loadTsl: specs/terrain-split.mjs also runs on renderer: 'webgpu', which needs threedog/tsl (loaded only there, the other specs stay WebGL)
window.threedogTerrain = { gl: { WebGLRenderer, WebGLRenderTarget }, openWorld, content, createEngine, terrain, vegetation, colliders, characters, level, rigid, settings, createTerrain, world, grids, hlod, THREE, applyEffects, materialPatches, loadTsl: () => import('../../render/fx/index.js') };
window.engine = createEngine({ canvas: document.getElementById('view'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'terrain-edit-test' });
window.engine.start();
