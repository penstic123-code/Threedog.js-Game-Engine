// Model and audio assets: npm run assets
//   npm run assets -- optimize [--dry] [--force] [--budget MB] [--strict] [--lod [--lod-shares 0.5,0.2,0.05]]   Meshopt + KTX2 copies of art/models/ in public/optimized/ (assets-optimize.mjs)
//   the verb is required: optimize writes files, so it never runs by a bare `assets`
//   npm run assets -- check [glb or folder] [--json] [--strict] [--full]   inspect without building: level manifest, material review, character rig check, statistics
//   npm run assets -- build-sculta [--dry] [--force] [--allow-missing] [--sculta-bin <path>] [--gallery]   optional dev-only Sculta CLI export from art/sculta/ to art/models/
//   npm run assets -- build-blender [--dry] [--force] [--allow-missing] [--blender-bin <path>]   optional dev-only Blender CLI export from art/blender/*.blend to art/models/
//   npm run assets -- audio [check|convert] [--dry] [--force] [--allow-missing] [--ffmpeg-bin <path>] [--format ogg|mp3] [--json] [--strict]   inspect WAV/OGG headers (pure Node) or convert art/audio/ to public/audio/ via optional ffmpeg
//   -w my-game selects a game (or run inside the game directory)
import { cli } from './paths.mjs';

// One parse for all subcommands: optimize, check, build-sculta, build-blender, and audio
const { dir, opt, rest } = cli(process.argv.slice(2), {
  positional: true,
  flags: ['force', 'strict', 'json', 'dry', 'lod', 'full', 'allow-missing', 'gallery'],
  values: ['against', 'budget', 'lod-shares', 'sculta-bin', 'blender-bin', 'ffmpeg-bin', 'format'],
});
const sub = rest[0];
if (sub === 'help' && rest.length === 1) {
  console.log(`Offline model authoring in ${dir}
  For a simple shape use Three geometry. For repeated cutouts or custom profiles:
  1. Optional Sculta CLI: sculta spec. Save this one solid in art/sculta/arch.sculta:
     arch = extrude2d([(-2,0),(2,0),(2,0.38),(-2,0)],0,3) | cut([box(2,2,3,at=(0,0,0)), cyl(1,2,axis=y,at=(0,0,1.5))])
  2. npm run assets -- build-sculta    (exports the final solid, not all named parts)
     Or put a Blender file in art/blender and use npm run assets -- build-blender.
  3. npm run assets -- check art/models/arch.glb
     Native async setup: engine.scene.add(await engine.assets.model('art/models/arch.glb'))
  Edit the source and rebuild. External authoring programs stay outside the game.`);
  process.exit(0);
}
if (sub === 'check') {
  if (rest.length > 2) { console.error(`✗ assets check takes one glb or folder, got ${rest.slice(1).join(' ')}`); process.exit(1); }
  if (opt['sculta-bin'] || opt['blender-bin'] || opt['ffmpeg-bin'] || opt.format || opt['allow-missing'] || opt.gallery) {
    console.error('✗ --sculta-bin, --blender-bin, --ffmpeg-bin, --format, --allow-missing and --gallery do not apply to `assets check`');
    process.exit(1);
  }
  process.exit(await (await import('./assets-check/cli.mjs')).runCheck(dir, opt, rest[1]));
}
if (sub === 'build-sculta') {
  if (rest.length > 1) { console.error(`✗ assets build-sculta takes no extra arguments, got ${rest.slice(1).join(' ')}`); process.exit(1); }
  if (opt.json || opt.against || opt.lod || opt['lod-shares'] || opt.budget || opt['blender-bin'] || opt['ffmpeg-bin'] || opt.format) {
    console.error('✗ --json, --against, --lod, --lod-shares, --budget, --blender-bin, --ffmpeg-bin and --format do not apply to `assets build-sculta`');
    process.exit(1);
  }
  process.exit(await (await import('./assets-build-sculta.mjs')).runBuildSculta(dir, opt));
}
if (sub === 'build-blender') {
  if (rest.length > 1) { console.error(`✗ assets build-blender takes no extra arguments, got ${rest.slice(1).join(' ')}`); process.exit(1); }
  if (opt.json || opt.against || opt.lod || opt['lod-shares'] || opt.budget || opt.strict || opt.full || opt.gallery || opt['sculta-bin'] || opt['ffmpeg-bin'] || opt.format) {
    console.error('✗ only --dry, --force, --allow-missing and --blender-bin apply to `assets build-blender`');
    process.exit(1);
  }
  process.exit(await (await import('./assets-build-blender.mjs')).runBuildBlender(dir, opt));
}
if (sub === 'audio') {
  if (rest.length > 2) { console.error(`✗ assets audio takes an optional action (check|convert), got ${rest.slice(1).join(' ')}`); process.exit(1); }
  if (opt.against || opt.lod || opt['lod-shares'] || opt.budget || opt.full || opt.gallery || opt['sculta-bin'] || opt['blender-bin']) {
    console.error('✗ --against, --lod, --lod-shares, --budget, --full, --gallery, --sculta-bin and --blender-bin do not apply to `assets audio`');
    process.exit(1);
  }
  const action = rest[1] || 'check';
  if (action === 'check' && (opt.dry || opt.force || opt['allow-missing'] || opt['ffmpeg-bin'] || opt.format)) {
    console.error('✗ --dry, --force, --allow-missing, --ffmpeg-bin and --format belong to `assets audio convert`');
    process.exit(1);
  }
  if (action === 'convert' && (opt.json || opt.strict)) {
    console.error('✗ --json and --strict belong to `assets audio check`');
    process.exit(1);
  }
  process.exit(await (await import('./assets-audio.mjs')).runAudioAssets(dir, opt, action));
}
if (!rest.length) {
  console.error('✗ say which: `threedog assets optimize`, `threedog assets check`, `threedog assets build-sculta`, `threedog assets build-blender`, or `threedog assets audio [check|convert]`');
  process.exit(1);
}
if (sub !== 'optimize' || rest.length > 1) {
  console.error(`✗ unexpected argument "${rest[sub === 'optimize' ? 1 : 0]}": npm run assets -- optimize [--dry] [--force] [--budget MB] · npm run assets -- check [glb or folder] · npm run assets -- build-sculta · npm run assets -- build-blender · npm run assets -- audio [check|convert]`);
  process.exit(1);
}
if (opt.json || opt.against) { console.error('✗ --json and --against belong to `assets check`'); process.exit(1); }
if (opt['sculta-bin'] || opt['blender-bin'] || opt['ffmpeg-bin'] || opt.format || opt['allow-missing'] || opt.gallery) {
  console.error('✗ --sculta-bin, --blender-bin, --ffmpeg-bin, --format, --allow-missing and --gallery do not apply to `assets optimize`');
  process.exit(1);
}
process.exit(await (await import('./assets-optimize.mjs')).runOptimize(dir, opt));
