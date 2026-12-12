// @ts-check
// Interior light helpers (technique example, README.md next to this file). Imports only three.
// Why a helper: the window light is placed and aimed in one call. The engine loads the RectAreaLight tables itself when the light enters the scene.
// (Exposure and the leaking outdoor ambient by room are the engine's own: engine.gfx.areas, used in picture/index.js.)
import * as THREE from 'three';

/**
 * The sky seen through a window as a RectAreaLight in the opening, facing `lookAt`. Soft and window-shaped, but it casts no shadow and lights
 * only MeshStandardMaterial / MeshPhysicalMaterial.
 * @param {any} engine
 * @param {{ position: number[], lookAt: number[], width: number, height: number, color?: THREE.ColorRepresentation, intensity?: number }} o
 */
export function windowLight(engine, { position, lookAt, width, height, color = '#cfe0ff', intensity = 2 }) {
  const area = new THREE.RectAreaLight(color, intensity, width, height);
  area.position.set(position[0], position[1], position[2]);
  area.lookAt(lookAt[0], lookAt[1], lookAt[2]);
  engine.scene.add(area);
  return area;
}
