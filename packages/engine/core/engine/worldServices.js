import { Stream } from '../stream/Stream.js';
import { safe, SOFT } from './loop.js';
import { cameraFocus } from '../scene/screenToGround.js';
import { viewCover } from '../scene/viewCoverage.js';

export function installWorld(e) {
  const rt = e._runtime;
  e.stream = new Stream(e);
  const source = e.stream._addSource(e.view.focus, { name: 'camera', physics: false });
  if (e.cameras) e.cameras._startSources(source);
  else rt.view = () => {
    const camera = e.camera, focus = e.view.focus;
    cameraFocus(e, camera, focus);
    source.cover = viewCover(camera, focus, camera.far);
  };
  rt.beforeSceneChange = () => e.stream._endScene();
  rt.build = () => safe(e, 'stream.update', e.stream._update, SOFT, e.stream);
  rt.settle = () => safe(e, 'stream.settle', e.stream._settle, SOFT, e.stream);
  rt.settled = () => e.stream.ready;
}
