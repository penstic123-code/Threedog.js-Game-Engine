// The three part models of the procedural town: a window, a door and a chimney. Built in code and drawn by name: the generator (picture/gen/buildings.js) only says
// where each goes, engine.assets makes one shared prototype per name, and batching turns the copies into a few instanced draws.
// Each faces +Z and is centred on its own origin. Vertex colours, so one geometry is one draw.
import { THREE, mergeColored } from '../../index.js';

const box = (w, h, d, x = 0, y = 0, z = 0) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);

export const models = {
  /** A window about 1.4 x 1.6 m: a wooden frame with a pane set back in it */
  townWindow: function () { return mergeColored([[box(1.4, 1.6, 0.14), 0x4a3a2c], [box(1.1, 1.3, 0.14, 0, 0, 0.04), 0x7fa6bd]]); },
  /** A door 1.3 x 2.2 m with a lintel */
  townDoor: function () { return mergeColored([[box(1.3, 2.2, 0.16), 0x5a3a24], [box(1.6, 0.2, 0.2, 0, 1.2, 0.02), 0x3c3028]]); },
  /** A brick chimney 0.8 m wide and 1.8 m tall */
  townChimney: function () { return mergeColored([[box(0.8, 1.8, 0.8), 0x8a5a48], [box(1, 0.15, 1, 0, 0.9, 0), 0x6e6a66]]); },
};
export default [{ name: 'procedural-town', models }];
