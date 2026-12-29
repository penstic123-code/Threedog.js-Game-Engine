// gpuCull (render/gpuCull.js, exported from threedog/tsl): the public entry refuses a WebGL2 backend by name, and on real WebGPU keeps the
// instances inside the frustum. 10000 instances, the camera sees half of the columns: the kept count must be near 5000, 0 with the camera
// away, and again near 5000 when it comes back (the counter is reset each update). Shadows: a castShadow mesh also keeps the instances
// whose shadow can fall into the view (sun behind the camera: boxes behind it kept; sun ahead: none; a point light: the boxes in its range). The WebGPU half runs only where the machine has WebGPU (--gpu).
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sources = dir => readdirSync(dir, { withFileTypes: true }).flatMap(f => (f.isDirectory() ? sources(join(dir, f.name)) : f.name.endsWith('.js') ? [join(dir, f.name)] : []));

export const specs = [
  {
    name: '[guard] gpu cull: WebGL2 backend throws gpu-cull-webgpu, WebGPU keeps the instances inside the frustum or casting a shadow into it',
    url: '/tests/gpu-cull/index.html',
    async run({ page, check, ev }) {
      // a frustum read with three's default (WebGL clip depth, forward) puts the near and far planes elsewhere on a WebGPU or reversed-depth camera
      const bare = ['core', 'render', 'modules', 'ui'].flatMap(d => sources(join(ENGINE, d))).flatMap(f => readFileSync(f, 'utf8').split('\n').map((l, i) => [f, i, l]))
        .filter(([, , l]) => /\.setFromProjectionMatrix\(/.test(l) && !/reversedDepth/.test(l)).map(([f, i]) => `${relative(ENGINE, f).replaceAll('\\', '/')}:${i + 1}`);
      check('[guard] every frustum from a projection passes the camera\'s coordinate system and reversedDepth (or uses cameraFrustum)', bare.length === 0, bare.join(', '));
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.gpuCullTest());
      console.log('  gpu cull numbers:', JSON.stringify(r));
      check('on the WebGL2 backend update() throws [gpu-cull-webgpu] with a fix text, and readVisibleCount too',
        r.gl2.code === 'gpu-cull-webgpu' && r.gl2.fix && /gpu-cull-webgpu/.test(r.gl2.message) && r.gl2Read === 'gpu-cull-webgpu', JSON.stringify([r.gl2, r.gl2Read]));
      if (r.backend !== 'webgpu') { console.log('  (no WebGPU on this machine: the count checks need a --gpu run)'); return; }
      check(`half of 10000 instances are in view: kept ${r.half} (4900 to 5200)`, r.half >= 4900 && r.half <= 5200, String(r.half));
      check(`camera moved away: kept ${r.none} (0)`, r.none === 0, String(r.none));
      check(`camera back: kept ${r.again}, same as the first time (the counter is reset each update)`, r.again === r.half, `${r.again} vs ${r.half}`);
      check('indirect binding is private and disposal restores the mesh', r.isolated && r.restored);
      check('parent and local translations affect world bounds once', r.translated === 0 && r.returned === r.half);
      check('recreation reads the full matrix set', r.rebuilt === r.half);
      check('a changed drawRange reaches indexed indirect arguments', r.args.join() === [6, r.half, 3, 0, 0].join(), r.args.join());
      check('mesh.count selects one row, zero rows, then all rows', r.prefix.join() === [r.half / 100, 0, r.half].join(), r.prefix.join());
      check('multiple materials and wireframe are refused before mutating the mesh', r.groups === 'gpu-cull-input' && r.lines === r.groups && r.untouched);
      check('unsupported instance colors are refused before compaction', r.color === 'gpu-cull-input');
      check('new parallel attributes and colors are refused before the next compaction', r.lateColor === r.color && r.lateAttribute === r.color);
      check('resizing shadowLights explains that the culler must be rebuilt', r.changedLights === 'gpu-cull-shadow-lights');
      check('instanceMatrix is now the GPU storage attribute', r.keepsMatrixOwner, String(r.keepsMatrixOwner));
      check('a castShadow mesh without shadowLights throws [gpu-cull-shadow-lights]', r.noLights === 'gpu-cull-shadow-lights', String(r.noLights));
      check(`renderer.shadowMap.enabled false: no shadow pass, camera only (${r.mapOff})`, r.mapOff === 0, String(r.mapOff));
      check(`sun behind the camera: all 400 boxes behind it cast into the view and are kept (${r.sunBehind})`, r.sunBehind === 400, String(r.sunBehind));
      check(`sun in front of the camera: their shadows fall away from the view, none kept (${r.sunAhead})`, r.sunAhead === 0, String(r.sunAhead));
      check(`sun along -z, shadow far 10: the sweep stops at far, kept ${r.sunShort} (${r.sunShortWant})`, r.sunShort === r.sunShortWant && r.sunShortWant < 400, `${r.sunShort} vs ${r.sunShortWant}`);
      check(`camera 10 wide, sun behind: only the columns whose shadow overlaps the view, kept ${r.narrow} (${r.narrowWant})`, r.narrow === r.narrowWant && r.narrowWant < 400, `${r.narrow} vs ${r.narrowWant}`);
      check('rotated instance under non-uniform scale: visible rim, outside, point shadow, beyond range', r.rim.join() === '1,0,1,0', r.rim.join());
      check(`point light of range 3.2: kept exactly the ${r.lampWant} boxes it reaches (${r.lamp})`, r.lamp === r.lampWant && r.lampWant > 0, `${r.lamp} vs ${r.lampWant}`);
      check(`spot, distance 0, shadow far 3: keeps the boxes within far / cos(angle), not just within 3 (${r.spot}, want ${r.spotWant}, flat ${r.spotFlat})`, r.spot === r.spotWant && r.spotWant > r.spotFlat, `${r.spot} vs ${r.spotWant} (flat ${r.spotFlat})`);
      check(`no light casting: back to the camera alone (${r.allOff})`, r.allOff === 0, String(r.allOff));
      check(`mesh.castShadow false: the lights are ignored (${r.meshOff})`, r.meshOff === 0, String(r.meshOff));
    },
  },
];
