// Navmesh build worker: cuts the meshes of body sizes that appear while the game runs, so Recast's one long call never blocks a frame (engine.threads lane 'navbuild').
// Recast is imported statically (a worker bundle is one file); its wasm is inlined, so it loads in a worker without fetching anything.
import * as recast from '@recast-navigation/core';
import * as generators from '@recast-navigation/generators';
import { serve } from '../../core/threads/threadServe.js';
import { buildHandler } from './buildJob.js';

serve(buildHandler(() => recast, () => generators));
