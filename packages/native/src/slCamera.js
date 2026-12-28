// Streamline（DLSS / 帧生成）每帧要的常量，只在这里算一次：超分（upscale/UpscaleNode.js）和帧生成（framegen.js）同一帧都来要，
// 第二个来的拿缓存，上一帧的视图投影也只存这一份。缓存按（renderer, renderer.info.frame）区分：帧号是 SL 唯一的帧序号（超分、帧生成拿令牌都用它），
// 同一进程先后建的两个 renderer 帧号会重合，所以每个 renderer 各有一份。C++ 对应 addon/sl_common.h 的 readSlConstants。
import { Matrix4 } from 'three/src/math/Matrix4.js';
import { Vector3 } from 'three/src/math/Vector3.js';

const _pos = new Vector3(), _right = new Vector3(), _up = new Vector3(), _fwd = new Vector3();
const _curVPInv = new Matrix4(), _prevVPInv = new Matrix4(), _clipToView = new Matrix4(), _clipToPrev = new Matrix4(), _prevToClip = new Matrix4();
const _curVP = new Matrix4();
const _identity = Array.from(new Matrix4().identity().elements);
// shortcut: heuristic camera-cut threshold (10 m or > 90 deg in one frame); replace with an explicit camera-cut event if a game exceeds 600 m/s per frame
const CUT_DIST_SQ = 100, CUT_DOT = 0;

/** Track last camera pose and return true when the jump looks like a teleport or cut (first pose returns false). */
export function isCameraCut(prev, pos, fwd) {
  const cut = prev.has && (pos.distanceToSquared(prev.pos) > CUT_DIST_SQ || fwd.dot(prev.fwd) < CUT_DOT);
  prev.pos.copy(pos); prev.fwd.copy(fwd); prev.has = true;
  return cut;
}

// The projection includes zoom and the active crop. The nominal camera FOV does not.
export const verticalFov = projection => 2 * Math.atan(1 / Math.abs(projection.elements[5]));

/** renderer -> { frameId, frame (this frame's constants), prevVP, hasPrevVP, pose } */
const _byRenderer = new WeakMap();

/**
 * @param {{ info: { frame: number }, reversedDepthBuffer?: boolean }} renderer - 画这一帧的渲染器：按它的帧号（renderer.info.frame）缓存，同一帧的第二次调用拿缓存，不再推进上一帧
 * @param {import('three').Camera} camera - matrixWorld 已更新
 * @param {Matrix4} projection - 没带抖动的投影矩阵
 * @param {[number, number]} jitter - 本帧相机抖动（渲染像素）
 * @param {boolean} reset - 调用方的历史作废（刚开 / 改尺寸 / 换档）；本帧里任何一方要求 reset 就是 reset
 * @returns {object} 相机字段、四个矩阵（数组）、抖动、reset，直接并进传给 addon 的对象
 */
export function slFrameConstants(renderer, camera, projection, jitter, reset) {
  let st = _byRenderer.get(renderer);
  if (!st) _byRenderer.set(renderer, st = { frameId: -1, frame: null, prevVP: new Matrix4(), hasPrevVP: false, pose: { has: false, pos: new Vector3(), fwd: new Vector3() } });
  const frameId = renderer.info.frame;
  if (frameId !== st.frameId) {
    const prevVP = st.prevVP;
    camera.getWorldPosition(_pos);   // update parents and the view matrix before reading its axes
    // The view drops model scale. Its rows match the camera actually used for projection.
    const view = camera.matrixWorldInverse.elements;
    _right.set(view[0], view[4], view[8]).normalize();
    _up.set(view[1], view[5], view[9]).normalize();
    _fwd.set(-view[2], -view[6], -view[10]).normalize();
    const orthographicProjection = camera.isOrthographicCamera === true;
    const effectiveReset = isCameraCut(st.pose, _pos, _fwd) || reset;
    _curVP.multiplyMatrices(projection, camera.matrixWorldInverse);
    _clipToView.copy(projection).invert();
    if (st.hasPrevVP && !effectiveReset) {
      _curVPInv.copy(_curVP).invert();
      _prevVPInv.copy(prevVP).invert();
      _clipToPrev.multiplyMatrices(prevVP, _curVPInv);
      _prevToClip.multiplyMatrices(_curVP, _prevVPInv);
    } else {
      _clipToPrev.identity();
      _prevToClip.identity();
    }
    st.frame = {
      cameraPos: [_pos.x, _pos.y, _pos.z],
      cameraRight: [_right.x, _right.y, _right.z],
      cameraUp: [_up.x, _up.y, _up.z],
      cameraFwd: [_fwd.x, _fwd.y, _fwd.z],
      cameraViewToClip: Array.from(projection.elements),
      clipToCameraView: Array.from(_clipToView.elements),
      clipToPrevClip: Array.from(_clipToPrev.elements),
      prevClipToClip: Array.from(_prevToClip.elements),
      jitterX: jitter[0], jitterY: jitter[1],
      near: camera.near, far: camera.far,
      orthographicProjection,
      fovY: orthographicProjection ? 0 : verticalFov(projection),
      depthInverted: renderer.reversedDepthBuffer === true,   // 深度方向跟渲染器：反向深度时近处 1、远处 0，DLSS / 帧生成按此读深度
      aspect: Math.abs(projection.elements[5] / projection.elements[0]),
      reset: effectiveReset,
    };
    prevVP.copy(_curVP);
    st.hasPrevVP = true;
    st.frameId = frameId;
  }
  if (reset && !st.frame.reset) {
    st.frame = { ...st.frame, reset: true, clipToPrevClip: _identity.slice(), prevClipToClip: _identity.slice() };
  }
  return st.frame;
}
