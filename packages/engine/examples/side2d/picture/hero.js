// @ts-check
// The hero: a pixel sprite from the sheet public/art/hero.png (picture/tileArt.mjs draws it). pixelSprite is a plain THREE.Mesh that stands upright and shows one
// texel per art pixel (recipe 21 section 11); the sheet row 0 is the side view looking right, the frames: 0 stand, 1 and 2 steps, 3 jump.
import { THREE } from 'threedog';
import { pixelSprite, spriteFrame } from 'threedog/pixel';

const STEP_FRAMES = [1, 0, 2, 0], STEPS_PER_SECOND = 8;

/** @param {any} engine @returns {Promise<{ sprite: import('three').Mesh, pose: (s: { grounded: boolean, vx: number, facing: number }) => void }>} */
export async function createHero(engine) {
  const map = await engine.assets.texture('/art/hero.png', { pixelated: true });
  const material = new THREE.MeshBasicMaterial({ map, alphaTest: 0.5, toneMapped: false });
  const sprite = pixelSprite({ grid: engine.cameras.live().rig.pixelSnap.grid, material, width: 24, height: 36, columns: 4, rows: 3, anchor: [0.5, 0], snap: 'followed' });
  return {
    sprite,
    /** Pick the frame for what the platformer says (its `state`, game/platformer.js): airborne, running or standing; the way it faces mirrors the frame. Called every frame */
    pose(s) {
      const frame = !s.grounded ? 3 : s.vx ? STEP_FRAMES[Math.floor(engine.time.now('world') * STEPS_PER_SECOND) % 4] : 0;
      spriteFrame(sprite, frame, s.facing < 0);
    },
  };
}
