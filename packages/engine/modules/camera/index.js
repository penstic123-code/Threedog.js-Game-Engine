// Camera rigs: plain objects that engine.cameras.add(rig) puts on the stack (core/scene/cameras.js); the highest priority is live.
//   followRig()       third-person follow
//   firstPersonRig()  first person
//   fixedRig()        fixed shots (camera cuts)
//   topDownRig()      top-down (pan, zoom, rotate)
//   shotRig()         a still shot (cutscene, photo, dev pose)
export { followRig } from './FollowRig.js';
export { firstPersonRig } from './FirstPersonRig.js';
export { fixedRig } from './FixedRig.js';
export { topDownRig } from './TopDownRig.js';
export { shotRig } from '../../core/scene/shotRig.js';
export { screenToGround } from './common.js';
