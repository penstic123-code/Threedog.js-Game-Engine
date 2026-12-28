// What the depth-reading effects (dof, outline) share: scene depth as distance from the camera, as TSL nodes.

/**
 * far: the camera's far as a uniform node; lin(texture node, uv): distance from the camera (the depth -> view z helpers follow the backend's depth range).
 * @param {any} T three/tsl @param {any} camera
 */
export function depthNodes(T, camera) {
  const near = T.uniform(camera.near).onRenderUpdate(() => camera.near), far = T.uniform(camera.far).onRenderUpdate(() => camera.far);
  const ortho = T.uniform(0).onRenderUpdate(() => (camera.isOrthographicCamera ? 1 : 0));
  const lin = (tex, uv) => { const d = tex.sample(uv).x; return T.select(ortho.greaterThan(0.5), T.orthographicDepthToViewZ(d, near, far), T.perspectiveDepthToViewZ(d, near, far)).negate(); };
  return { far, lin, ortho };
}
