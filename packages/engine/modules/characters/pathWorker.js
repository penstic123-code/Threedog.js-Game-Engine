// Path worker: answers engine.characters.findPath batches off the main thread (one per engine.threads slot).
// Recast is imported statically here (a worker bundle is one file); its wasm is inlined, so it loads in a worker without fetching anything.
import * as recast from '@recast-navigation/core';
import * as generators from '@recast-navigation/generators';
import { serve } from '../../core/threads/threadServe.js';
import { pathHandler } from './pathJob.js';

serve(pathHandler(() => recast, () => generators));
