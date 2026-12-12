// The camera of a vehicle that declares one (vehicle.camera: followRig options such as { distance, height }): added while a player rides it, removed on exit.
// A vehicle with none leaves the player's own camera alone: it already follows the body, which rides along (modules/camera/common.js RigBase._resolve).
import { followRig } from '../camera/FollowRig.js';
import { PRIORITY } from '../../core/scene/cameras.js';

/**
 * @param {any} e engine @param {any} who the player that rides @param {{ object: any, camera?: object }} vehicle
 * @returns {{ remove(): void } | null} the camera handle, null when the vehicle declares none
 */
export function rideCamera(e, who, vehicle) {
  if (!vehicle.camera) return null;
  return e.cameras.addOwn(followRig({ ...vehicle.camera, target: vehicle.object }), { priority: PRIORITY.ride, player: who.id });
}
