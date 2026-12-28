import { Pose } from '../scene/pose.js';
import { Cameras } from '../scene/cameras.js';

export function installCameras(e) {
  e.cameras = new Cameras(e);
  e._pose = new Pose(e);
  e._runtime.view = dt => e.cameras._frame(dt);
}
