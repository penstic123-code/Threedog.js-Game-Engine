// engine.view: the point the world loads around, the render resolution, and the camera and drawing-buffer values the engine changes on its own
// (camera.far for the view range as the shared value view.far.base, camera.fov for the shared base fov view.fov.base: settings slider, camera modules, the game;
// the pixel ratio for adaptive resolution). Each is an owned property (core/ops/owned.js): a game's direct write wins, manual() takes one on purpose.
import * as THREE from 'three/webgpu';
import { codedError } from '../base/errorHints.js';
import { defineOwned, manualVerb } from '../ops/owned.js';
import { askRatio, askPixelSize, unscale, topRatio } from './pixelRatio.js';
import { lensFov } from './cameras.js';

/**
 * What engine.camera accepts: exactly THREE.PerspectiveCamera or THREE.OrthographicCamera. Exactly, because a subclass (ArrayCamera, a game's own) may draw by rules the engine's
 * cameras, shadows and post chain never read.
 * @param {any} cam
 */
export function checkCamera(cam) {
  if (cam?.constructor === THREE.PerspectiveCamera || cam?.constructor === THREE.OrthographicCamera) return;
  throw codedError('camera-option', `engine.camera takes a THREE.PerspectiveCamera or THREE.OrthographicCamera, got ${cam?.constructor?.name ?? cam}. Make one of those two, or keep a `
    + `subclass of your own out of engine.camera: render with it into a target in engine.onRender(({ renderer, scene }) => ...)`);
}

/**
 * Give a real orthographic camera a view height and shape around its own center, before camera.zoom.
 * @param {THREE.OrthographicCamera} c @param {number} height world units @param {number} [aspect] width / height, left out: as it is
 */
export function fitOrtho(c, height, aspect = (c.right - c.left) / (c.top - c.bottom)) {
  const x = (c.left + c.right) / 2, y = (c.top + c.bottom) / 2, w = height * aspect;
  c.left = x - w / 2; c.right = x + w / 2; c.top = y + height / 2; c.bottom = y - height / 2;
  c.updateProjectionMatrix();
}

/** The one place that writes camera.fov. A real orthographic camera has none @param {any} e @param {number} v */
function writeLens(e, v) { lensOf(e.camera, v); }
/** The same write on any camera (a rig's output blend in core/scene/cameras.js): R66 keeps camera.fov writes in this file @param {any} c @param {number} v */
export function lensOf(c, v) { if ('fov' in c && c.fov !== v) { c.fov = v; c.updateProjectionMatrix(); } }

/** The shared base fov changed: show it. It yields to a fov the game set on the camera itself (engine.view.manual('fov'), or a direct write) @param {any} e @param {number} v */
function applyFov(e, v) { e._oFov.drive(v); }

/** A perspective camera for a rig: the given fov (left out: the scene's base view), the output camera's aspect and range @param {any} e @param {number | null} [fov] */
export function perspectiveFor(e, fov = null) {
  const c = e.camera;
  return new THREE.PerspectiveCamera(fov ?? lensFov(e) ?? 50, c.aspect, c.near, c.far);
}

/**
 * engine.renderer.toneMapping as one owned value.
 * @param {any} e
 * @param {{ owned: boolean }} o owned: false when the game passed its own renderer
 */
export function defineTone(e, { owned }) {
  // who writes tone mapping now is one owned record like every other picture value (core/ops/owned.js),
  // not a comparison against a remembered creation value here: a direct renderer.toneMapping write yields it ('three (engine yielded)'), quietly (once),
  // because that write is the documented way to change the curve. A game-supplied renderer (owned false) starts manual: the engine never wrote it
  e._oTone = defineOwned(e, { id: 'toneMapping', part: 'tone', key: 'toneMapping', read: () => e.renderer.toneMapping, objects: [e.renderer], once: true, scope: 'game',
    write: v => { e.renderer.toneMapping = v; }, levels: { manual: 'engine.renderer.toneMapping = THREE.AgXToneMapping' } });
  // The engine's own renderer starts on Khronos PBR Neutral, not three's none (which clips every light above 1 to white). Picked by measurement on path-traced
  // reference scenes (docs: CHANGELOG, recipe 23 "Exposure and the tone curve"): no clipped pixels, and bright colours keep their hue and saturation, where AgX greys them.
  // A game picks another curve the way three does, by writing renderer.toneMapping
  if (owned) { e.renderer.toneMapping = THREE.NeutralToneMapping; e._oTone.mark(); } else e._oTone.manual(true, 'game renderer');
}

/** @param {any} e */
export function defineView(e) {
  const cam = () => e.camera;
  // A real THREE.OrthographicCamera has no fov and no aspect, and its depth range is the game's: the engine leaves its far and fov alone, and its aspect is the frustum's shape.
  // The orthographic camera of a rig stands in for the perspective one, so its far stays the view range's and goes back with the swap.
  // Rounded because a new view height writes the frustum again, and float noise there is not a game's write
  const lens = () => 'fov' in cam(), shape = c => Math.round((c.right - c.left) / (c.top - c.bottom) * 1e6) / 1e6;
  // far and fov are written only by their shared value's watcher, which runs when the value changes: handed back (manual(k, false), the playthrough ending),
  // the property would keep the game's number until the view range or the slider next moved, so the hand-back writes the shared value's current one at once
  const backTo = name => o => { if (o.on && e.mod.has(name)) o.drive(e.mod.get(name).value()); };
  e._oFar = defineOwned(e, { id: 'view.far', part: 'view', key: 'far', read: () => cam().far, objects: [e.camera],
    write: v => { if ((lens() || e.cameras.isRigCamera(cam())) && cam().far !== v) { cam().far = v; cam().updateProjectionMatrix(); } }, onChange: backTo('view.far.base'), levels: { manual: "engine.view.manual('far')" } });
  // read stays the renderer's own ratio (the buffer): it notices an outside write. Taken by the game, the buffer is the game's and the scene is not scaled (unscale)
  e._oPixelRatio = defineOwned(e, { id: 'view.pixelRatio', part: 'view', key: 'pixelRatio', read: () => e.renderer.getPixelRatio(), objects: [e.renderer], scope: 'game',
    // taken by the game: the buffer is the game's and s goes back to 1; handed back: the ratio is the engine's again, so it splits again (a game's setPixelRatio under the whole ratio left s at 1)
    onChange: o => { if (!o.on) unscale(e); else if (e.view?.adaptive) topRatio(e); },
    levels: { manual: "engine.view.manual('pixelRatio')", set: 'engine.view.setPixelRatio(1.5)' } });
  // fov: the settings menu slider, the live camera's own fov and the game all go through the shared value view.fov.base, whose watcher is the one write to camera.fov,
  // so a game that sets camera.fov itself (a zoom) is not undone by the next camera switch.
  e._oFov = defineOwned(e, { id: 'view.fov', part: 'view', key: 'fov', read: () => cam().fov, objects: [e.camera],
    write: v => writeLens(e, v), onChange: backTo('view.fov.base'), levels: { manual: "engine.view.manual('fov')" } });
  // aspect: the engine writes it on every resize and when engine.camera is assigned. A game's own (letterbox, split view) stays, the same as far and fov.
  // A real orthographic camera keeps its view height and its width follows; left / right the game wrote itself count as its own aspect
  e._oAspect = defineOwned(e, { id: 'view.aspect', part: 'view', key: 'aspect', read: () => (lens() ? cam().aspect : shape(cam())), objects: [e.camera], scope: 'game',
    write: v => { const c = cam(); if (lens()) { c.aspect = v; c.updateProjectionMatrix(); } else fitOrtho(c, c.top - c.bottom, v); }, levels: { manual: "engine.view.manual('aspect')" } });
  // the base fov: where the camera starts is the base; camera modules, the game and the player's slider are entries on their own layers (setFov, recipe 21)
  const { point: fov } = e.mod.define('view.fov.base', { base: lensFov(e) ?? 50, min: 1, max: 179, save: false, settingsSet: true,
    manual: "engine.mod('view.fov.base', { owner: 'my-zoom', set: 60, layer: 'system' })" });
  fov.watch(() => applyFov(e, fov.value()));
  // the far plane, the same way: where the camera starts is the base (a far the game gave at creation is the game's, not the engine's); terrain's view range is the engine layer
  // (engine.viewFar), a game's own entry sits above it, and the watcher is the one write to camera.far (a direct write or manual('far') still wins, as for fov)
  const { point: far } = e.mod.define('view.far.base', { base: cam().far, min: 0.01, save: false,
    manual: "engine.mod('view.far.base', { owner: 'my-far', set: 5000 })" });
  far.watch(() => e._oFar.drive(far.value()));
  e._oFar.mark(); e._oPixelRatio.mark(); e._oFov.mark(); e._oAspect.mark();
  e.view = Object.defineProperties(e.view ?? {}, Object.getOwnPropertyDescriptors({
    /** Where the world loads around (the camera module updates it; simulation follows the players' bodies, not this). The live camera's focus is copied here every frame (core/scene/cameras.js) */
    focus: new THREE.Vector3(),
    /** The adaptive resolution state (on, target, min, max, steps, lowered): set up by createEngine, see core/scene/adaptive.js @type {any} */
    adaptive: null,
    /**
     * Stop the engine changing a camera or drawing-buffer value: the value is yours until you hand it back. A direct write takes it too; this says so on purpose,
     * with no warning. 'camera' hands the pose back after a direct write (add a camera with engine.cameras.add(shotRig(...)) instead).
     * @example
     * const mine = engine.view.manual('far');
     * engine.camera.far = 5000;
     * mine.remove();
     * @param {'far' | 'fov' | 'aspect' | 'pixelRatio' | 'sunDir' | 'camera'} key
     * @param {boolean} [on] false hands it back
     * @returns {{ remove(): void }} remove() hands it back
     */
    manual(key, on = true) {
      if (typeof key !== 'string') throw codedError('owned-misuse', `engine.view.manual(key): key must be 'far', 'fov', 'aspect', 'pixelRatio', 'sunDir' or 'camera'; got ${JSON.stringify(key)}`);
      // the camera's ownership record is made with the first camera handle: a game with no rig (an editor's orbit over a plain scene) takes it all the same
      if (key === 'camera') e.cameras?._own();
      return manualVerb(e, 'view', key, on);
    },
    /** Render resolution, and the top adaptive resolution climbs back to. A ratio the player chose in settings below the device default caps it. Throws while pixelSize is on @param {number} p */
    setPixelRatio(p) { askRatio(e, p); },
    /**
     * One art pixel becomes k real screen pixels, every one the same width at any display scale, and it stays so through resizes. While on, adaptive resolution stops
     * and engine.view.setPixelRatio throws; a photo keeps the art pixels. null turns it off.
     * @example engine.view.setPixelSize(3);
     * @param {number | null} k a whole number from 1 up, or null
     */
    setPixelSize(k) { askPixelSize(e, k); },
  }));
}
