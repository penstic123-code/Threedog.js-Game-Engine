// Keep the daylight benchmark unchanged. This view also switches on the
// bedroom's ceiling fixture so the furniture casts shadows away from the window.
import { build as daylight } from './bedroom.js';
import { ceilingLight, roomShadows } from './bedroomLight.js';
export { SIZE } from './bedroom.js';

export function build(opts) {
  const room = daylight(opts);
  room.scene.add(ceilingLight());
  room.configureShadows = roomShadows;
  return room;
}
