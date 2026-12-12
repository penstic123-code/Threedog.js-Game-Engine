// @ts-check
// The hero: a pixel sprite from public/art/hero.png (picture/tileArt.mjs draws it); rows of the sheet: 0 the side view looking right, 1 the front, 2 the back, four
// frames each (stand, step, step, step). pixelSprite is a plain THREE.Mesh that stands upright and is drawn 1 / cos(pitch) taller (the view's tilt takes that back).
import { THREE } from 'threedog';
import { pixelSprite, spriteFrame } from 'threedog/pixel';
import { PRESET } from '../game/style.js';

const STEPS = [1, 0, 2, 0], STEPS_PER_SECOND = 8;

/** @param {any} engine @returns {Promise<{ sprite: import('three').Mesh, pose: (c: any) => void }>} */
export async function createHero(engine) {
  const map = await engine.assets.texture('/art/hero.png', { pixelated: true });
  const material = new THREE.MeshBasicMaterial({ map, alphaTest: 0.5, toneMapped: false });
  const sprite = pixelSprite({ grid: engine.cameras.live().rig.pixelSnap.grid, material, width: 24, height: 36, columns: 4, rows: 3, anchor: [0.5, 0], snap: 'followed' });
  let row = 1, mirror = false;   // the way it looks now: kept while it stands still
  return {
    sprite,
    /** The moving direction picks the row (the camera never turns: world +x is screen right, +z is down the screen), the clock picks the step. Runs every frame (character.onPose) */
    pose(c) {
      const { x, y: z } = c.velocity;   // a Vector2: (world x, world z) m/s
      const moving = x * x + z * z > 0.01;
      if (moving) {
        const vertical = PRESET.facing === 4 && Math.abs(z) > Math.abs(x);
        row = vertical ? (z > 0 ? 1 : 2) : 0;
        if (!vertical) mirror = x < 0;
      }
      spriteFrame(sprite, row * 4 + (moving ? STEPS[Math.floor(engine.time.now('world') * STEPS_PER_SECOND) % 4] : 0), mirror);
    },
  };
}
