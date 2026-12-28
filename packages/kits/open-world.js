// Optional open-world and environment kit ('@threedog/kits/open-world').
// Imports strictly by package subpath ('threedog/internal/kits-open-world') to preserve R24 package boundaries and per-domain tree-shaking.
export {
  openWorld,
  calendar,
  terrain,
  createTerrain,
  vegetation,
  sky,
  weather,
  water,
  fog,
  ambience,
  settings,
  debug,
} from 'threedog/internal/kits-open-world';
