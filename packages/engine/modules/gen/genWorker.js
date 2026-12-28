// Worker of the gen lane: kind modules come from virtual:threedog-gen, imported as '#gen-kinds' (modules/gen/noKinds.js is the answer without the tools plugin; the vite plugin statically imports picture/gen/*.js), so in a release build the generators and the helpers they import are bundled into this worker.
// The main-thread fallback runs the same makeGenHandler, with kinds from the same modules that gen.add received.
import kinds from '#gen-kinds';
import { serve } from '../../core/threads/threadServe.js';
import { createTerrain } from '../terrain/terrainGen.js';
import { makeGenHandler } from './genJob.js';

// the dev hot swap sends the url of the rebuilt virtual module (Gen.hot): the worker imports it again and replaces the kinds in place
serve(makeGenHandler(kinds, url => import(/* @vite-ignore */ url), createTerrain));
