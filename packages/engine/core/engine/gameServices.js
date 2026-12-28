import { Vars } from '../base/Vars.js';
import { Control } from '../ops/control.js';
import { Players } from '../ops/players.js';
import { installThings } from '../scene/thingOps.js';

export function installGame(e, { movement }) {
  e.control = new Control(e, movement);
  e.players = new Players(e);
  e.vars = new Vars(e);
  installThings(e);
}
