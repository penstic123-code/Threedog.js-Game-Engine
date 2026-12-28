import { Wraps } from '../ops/wrap.js';
import { installActions } from './actionServices.js';
import { installCameras } from './cameraServices.js';
import { Stacks } from '../ops/stacks.js';
import { installAudio } from './audioService.js';
import { installGame } from './gameServices.js';
import { installTools, connectTools } from './toolServices.js';
import { Rays } from '../scene/Rays.js';
import { installState } from './stateServices.js';
import { installTasks } from './taskServices.js';
import { installWorld } from './worldServices.js';

function browserGame(e, opts) {
  e._wraps = new Wraps(e);
  e.wrap = (target, method, fn, o) => e._wraps.wrap(target, method, fn, o);
  installGame(e, opts);
}
export const browserServices = { actions: installActions, cameras: installCameras, rays: Rays, rules: Stacks, tools: installTools, connectTools, state: installState, gameplay: browserGame, audio: installAudio, tasks: installTasks, streaming: installWorld };
