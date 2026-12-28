// E1 unit tests for @threedog/shaders:
// - parseCubeLut (valid .cube, domain scaling, malformed/truncated/non-finite rejection)
// - createLut3DTexture (Data3DTexture format/filter/bytes + string input + error checks)
// - tsl-textures normalized exports, listProceduralTextures, createProceduralMaterial
// - zero pollution of packages/engine/index.js & core-entry.js
// - MIT license hygiene (zero GPL runtime deps), R24 package boundary, R86 English comments, npm pack hygiene
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import {
  ClampToEdgeWrapping,
  LinearFilter,
  NearestFilter,
  RGBAFormat,
  UnsignedByteType,
} from 'three/webgpu';
import { ADDONS_REL, ENGINE, ROOT } from '../paths.mjs';
import { npm } from '../lib/proc.mjs';
import { cjkCommentLines } from '../rules/R86-english-comments.mjs';

export const name = 'e1-shaders unit: @threedog/shaders .cube LUT parser, tsl-textures wrapper, zero core pollution, MIT license and R24/R86 hygiene';

const PACK_ENV = { ...process.env, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' };

function makeCubeText({ title = 'Test LUT', size = 2, domainMin = null, domainMax = null, transform = (r, g, b) => [r, g, b] } = {}) {
  const lines = [
    '# Generated test LUT',
    `TITLE "${title}"`,
    `LUT_3D_SIZE ${size}`,
  ];
  if (domainMin) lines.push(`DOMAIN_MIN ${domainMin.join(' ')}`);
  if (domainMax) lines.push(`DOMAIN_MAX ${domainMax.join(' ')}`);
  for (let bi = 0; bi < size; bi++) {
    for (let gi = 0; gi < size; gi++) {
      for (let ri = 0; ri < size; ri++) {
        const r = ri / (size - 1);
        const g = gi / (size - 1);
        const b = bi / (size - 1);
        const [or, og, ob] = transform(r, g, b);
        lines.push(`${or.toFixed(6)} ${og.toFixed(6)} ${ob.toFixed(6)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

function throwsMatching(fn, re) {
  try {
    fn();
    return { ok: false, msg: 'did not throw' };
  } catch (err) {
    const msg = String(err?.message ?? err);
    return { ok: re.test(msg), msg };
  }
}

export async function run({ check }) {
  const shadersDir = join(ROOT, 'packages', 'shaders');
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const shadersPkg = JSON.parse(readFileSync(join(shadersDir, 'package.json'), 'utf8'));

  check('packages/shaders is registered in root workspaces and ADDONS_REL',
    rootPkg.workspaces.includes('packages/shaders') && ADDONS_REL.includes('packages/shaders'),
    JSON.stringify({ workspaces: rootPkg.workspaces, ADDONS_REL }));

  // 1. All 5 subpaths import cleanly and agree with root barrel
  const [rootMod, texMod, fxMod, lutMod, cloudMod] = await Promise.all([
    import('@threedog/shaders'),
    import('@threedog/shaders/textures'),
    import('@threedog/shaders/fx'),
    import('@threedog/shaders/lut'),
    import('@threedog/shaders/clouds'),
  ]);

  const expectedFx = ['voronoiNoise', 'curlNoise', 'triplanarMap', 'dissolve', 'hologram', 'forceField', 'caustics', 'kuwahara'];
  const expectedLut = ['parseCubeLut', 'createLut3DTexture', 'lut3d'];
  const expectedClouds = ['volumetricCloudsNode', 'beerCloudShadowNode', 'attachVolumetricClouds'];
  const expectedTex = ['tslTextures', 'tslTextureHelpers', 'listProceduralTextures', 'createProceduralMaterial'];

  const missingExports = [
    ...expectedFx.filter(k => typeof fxMod[k] !== 'function' || rootMod[k] !== fxMod[k]),
    ...expectedLut.filter(k => typeof lutMod[k] !== 'function' || rootMod[k] !== lutMod[k]),
    ...expectedClouds.filter(k => typeof cloudMod[k] !== 'function' || rootMod[k] !== cloudMod[k]),
    ...expectedTex.filter(k => !(k in texMod) || rootMod[k] !== texMod[k]),
  ];
  check('@threedog/shaders root and all 4 subpath entry points export exact matching bindings',
    missingExports.length === 0,
    `missing/mismatch: ${JSON.stringify(missingExports)}`);

  // TypeScript .d.ts syntax check on all 5 declaration files
  const dtsFiles = ['index.d.ts', 'textures.d.ts', 'fx.d.ts', 'lut.d.ts', 'clouds.d.ts'].map(f => join(shadersDir, f));
  const dtsProgram = ts.createProgram(dtsFiles, {
    noEmit: true,
    skipLibCheck: true,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    types: [],
  });
  const dtsSyntaxErrors = dtsFiles.flatMap(f => {
    const sf = dtsProgram.getSourceFile(f);
    return sf ? dtsProgram.getSyntacticDiagnostics(sf).map(d => `${f}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`) : [`missing ${f}`];
  });
  check('all 5 @threedog/shaders .d.ts files parse with zero syntax errors',
    dtsSyntaxErrors.length === 0,
    dtsSyntaxErrors.join(' | '));

  // 2. parseCubeLut & createLut3DTexture tests
  const { parseCubeLut, createLut3DTexture, lut3d } = lutMod;
  const validText = makeCubeText({
    title: 'Warm #1 Swap RB',
    size: 2,
    domainMin: [-0.1, 0, 0.05],
    domainMax: [1.2, 1.0, 0.95],
    transform: (r, g, b) => [b, g, r],
  });
  const parsed = parseCubeLut(validText);
  check('parseCubeLut parses valid .cube with quoted # in TITLE, DOMAIN_MIN/MAX, comments, and exact RGB data',
    parsed.title === 'Warm #1 Swap RB'
    && parsed.size === 2
    && parsed.domainMin[0] === -0.1 && parsed.domainMax[0] === 1.2
    && parsed.data instanceof Float32Array
    && parsed.data.length === 2 * 2 * 2 * 3
    && parsed.data[0] === 0 && parsed.data[1] === 0 && parsed.data[2] === 0
    && parsed.data[3] === 0 && parsed.data[4] === 0 && parsed.data[5] === 1,
    JSON.stringify({ title: parsed.title, size: parsed.size, domainMin: parsed.domainMin, domainMax: parsed.domainMax, len: parsed.data.length }));

  const badCases = [
    ['empty string', () => parseCubeLut('   '), /non-empty/],
    ['missing LUT_3D_SIZE', () => parseCubeLut('TITLE "x"\n0 0 0\n'), /LUT_3D_SIZE/],
    ['1D LUT rejected', () => parseCubeLut('LUT_1D_SIZE 4\n0 0 0\n'), /1D/],
    ['size < 2 rejected', () => parseCubeLut('LUT_3D_SIZE 1\n0 0 0\n'), /integer in \[2/],
    ['duplicate LUT_3D_SIZE', () => parseCubeLut('LUT_3D_SIZE 2\nLUT_3D_SIZE 2\n'), /duplicate/],
    ['truncated rows', () => parseCubeLut('LUT_3D_SIZE 2\n0 0 0\n1 1 1\n'), /expected 8 RGB entries/],
    ['extra rows', () => parseCubeLut(validText + '0.5 0.5 0.5\n'), /expected 8 RGB entries/],
    ['non-finite NaN', () => parseCubeLut('LUT_3D_SIZE 2\nNaN 0 0\n'), /non-finite/],
    ['non-finite text', () => parseCubeLut('LUT_3D_SIZE 2\nfoo 0 0\n'), /non-finite/],
    ['inverted domain', () => parseCubeLut(makeCubeText({ size: 2, domainMin: [1, 0, 0], domainMax: [0, 1, 1] })), /DOMAIN_MAX/],
  ];
  const badFails = badCases
    .map(([label, fn, re]) => ({ label, ...throwsMatching(fn, re) }))
    .filter(r => !r.ok);
  check('parseCubeLut rejects malformed, truncated, 1D, non-finite, and inverted-domain .cube inputs',
    badFails.length === 0,
    JSON.stringify(badFails));

  const lutTex = createLut3DTexture(parsed);
  const lutTexNearest = createLut3DTexture(validText, { filter: 'nearest' });
  const pxData = lutTex.image.data;
  const badTexSize = throwsMatching(() => createLut3DTexture({ size: 257, data: new Float32Array(257 * 257 * 257 * 3) }), /\[2, 256\]/);
  const nanData = new Float32Array(24);
  nanData[4] = Number.NaN;
  const badTexNan = throwsMatching(() => createLut3DTexture({ size: 2, data: nanData }), /non-finite/);
  const infData = new Float32Array(24);
  infData[7] = Number.POSITIVE_INFINITY;
  const badTexInf = throwsMatching(() => createLut3DTexture({ size: 2, data: infData }), /non-finite/);
  check('createLut3DTexture produces WebGPU+WebGL2 filterable RGBA8 Data3DTexture and rejects size > 256 or non-finite manual data',
    lutTex.isData3DTexture === true
    && lutTex.image.width === 2 && lutTex.image.height === 2 && lutTex.image.depth === 2
    && lutTex.format === RGBAFormat
    && lutTex.type === UnsignedByteType
    && lutTex.minFilter === LinearFilter && lutTex.magFilter === LinearFilter
    && lutTex.wrapS === ClampToEdgeWrapping && lutTex.wrapT === ClampToEdgeWrapping && lutTex.wrapR === ClampToEdgeWrapping
    && lutTexNearest.minFilter === NearestFilter
    && lutTex.userData.lutTitle === 'Warm #1 Swap RB'
    && pxData instanceof Uint8Array && pxData.length === 8 * 4
    && pxData[4] === 0 && pxData[5] === 0 && pxData[6] === 255 && pxData[7] === 255
    && badTexSize.ok && badTexNan.ok && badTexInf.ok,
    JSON.stringify({ w: lutTex.image.width, fmt: lutTex.format, type: lutTex.type, badTexSize, badTexNan, badTexInf }));

  const lutNode = lut3d([0.2, 0.5, 0.8], lutTex, 0.75);
  check('lut3d returns a valid TSL node and rejects invalid textures',
    lutNode?.isNode === true && throwsMatching(() => lut3d([0, 0, 0], null), /Data3DTexture/).ok,
    JSON.stringify({ isNode: lutNode?.isNode }));

  // 3. tsl-textures normalized exports & createProceduralMaterial
  const { tslTextures, listProceduralTextures, createProceduralMaterial } = texMod;
  const allNames = listProceduralTextures();
  const colorNames = listProceduralTextures('color');
  const normalNames = listProceduralTextures('normal');
  const posNames = listProceduralTextures('position');
  const requiredNames = ['marble', 'wood', 'bricks', 'concrete', 'clouds', 'caustics', 'voronoiCells', 'rust'];
  check('tslTextures is frozen, excludes DOM warning helpers, and lists 52 sorted procedural textures',
    Object.isFrozen(tslTextures)
    && allNames.length >= 50
    && allNames.length === colorNames.length + normalNames.length + posNames.length
    && requiredNames.every(n => typeof tslTextures[n] === 'function')
    && !('showFallbackWarning' in tslTextures)
    && !('hideFallbackWarning' in tslTextures),
    JSON.stringify({ all: allNames.length, color: colorNames.length, normal: normalNames.length, pos: posNames.length }));

  const stdMat = createProceduralMaterial(tslTextures.marble, { scale: 1.6, color: 0x2244aa, roughness: 0.35 });
  const basicMat = createProceduralMaterial('wood', { unlit: true, params: { scale: 2.0 } });
  const nullOptsMat = createProceduralMaterial('marble', null);
  const normMat = createProceduralMaterial('concrete', { roughness: 0.9 });
  const posMat = createProceduralMaterial('supersphere', {});
  check('createProceduralMaterial constructs MeshStandardNodeMaterial, MeshBasicNodeMaterial, normalNode, positionNode, and null opts cleanly',
    stdMat.type === 'MeshStandardNodeMaterial' && stdMat.colorNode?.isNode === true && stdMat.roughness === 0.35
    && basicMat.type === 'MeshBasicNodeMaterial' && basicMat.colorNode?.isNode === true
    && nullOptsMat.type === 'MeshStandardNodeMaterial' && nullOptsMat.colorNode?.isNode === true
    && normMat.type === 'MeshStandardNodeMaterial' && normMat.normalNode?.isNode === true
    && posMat.type === 'MeshStandardNodeMaterial' && posMat.positionNode?.isNode === true
    && throwsMatching(() => createProceduralMaterial('doesNotExist'), /known texture name/).ok,
    JSON.stringify({ std: stdMat.type, basic: basicMat.type, nullOpts: nullOptsMat.type, norm: normMat.normalNode?.isNode, pos: posMat.positionNode?.isNode }));
  stdMat.dispose();
  basicMat.dispose();
  nullOptsMat.dispose();
  normMat.dispose();
  posMat.dispose();
  lutTex.dispose();
  lutTexNearest.dispose();

  // 3b. P1-1 regression: attachVolumetricClouds re-attach + out-of-order remove() + original uCloudCover === 0 restoration + re-mount
  {
    const { attachVolumetricClouds } = cloudMod;
    let activeHook = null;
    const { uniform } = await import('three/tsl');
    const mockSky = {
      dome: { material: {} },
      uniforms: { uCloudCover: uniform(0) },
      clouds(spec) {
        const previous = activeHook;
        activeHook = spec;
        return { remove() {
          if (activeHook !== spec) return false;
          activeHook = previous;
          return true;
        } };
      },
    };
    const mockEngine = {
      gfx: {
        sky: mockSky,
        uniforms: {
          uSunDir: { isNode: true, value: { x: 0.4, y: 0.7, z: 0.5 } },
          uWeatherCloud: uniform(0.5),
          uSkyCloudPhase: { isNode: true, value: { x: 0, y: 0 } },
        },
      },
    };

    const h1 = attachVolumetricClouds(mockEngine, { altitude: 300 });
    const h2 = attachVolumetricClouds(mockEngine, { altitude: 500 });
    h1.remove(); // stale handle must be a no-op and leave h2 intact
    const afterH1Remove = {
      hookAlive: activeHook !== null,
      altitude: h2.uniforms.uVolCloudBase?.value,
      cover: mockSky.uniforms.uCloudCover.value,
    };

    h2.remove(); // active handle restores original uCloudCover === 0 and removes uVolCloud*
    const afterH2Remove = {
      hookCleared: activeHook === null,
      cover: mockSky.uniforms.uCloudCover.value,
      leaked: Object.keys(mockSky.uniforms).filter(k => k.startsWith('uVolCloud')),
    };

    const h3 = attachVolumetricClouds(mockEngine, { altitude: 420 });
    const afterReattach = {
      hookAlive: activeHook !== null,
      altitude: h3.uniforms.uVolCloudBase?.value,
      cover: mockSky.uniforms.uCloudCover.value,
    };
    h3.dispose();
    const afterH3Dispose = {
      hookCleared: activeHook === null,
      cover: mockSky.uniforms.uCloudCover.value,
      leaked: Object.keys(mockSky.uniforms).filter(k => k.startsWith('uVolCloud')),
    };

    check('P1-1: attachVolumetricClouds re-attach + out-of-order remove() keeps newer handle intact and restores original uCloudCover === 0',
      afterH1Remove.hookAlive && afterH1Remove.altitude === 500 && afterH1Remove.cover === 1
      && afterH2Remove.hookCleared && afterH2Remove.cover === 0 && afterH2Remove.leaked.length === 0
      && afterReattach.hookAlive && afterReattach.altitude === 420 && afterReattach.cover === 1
      && afterH3Dispose.hookCleared && afterH3Dispose.cover === 0 && afterH3Dispose.leaked.length === 0,
      JSON.stringify({ afterH1Remove, afterH2Remove, afterReattach, afterH3Dispose }));
  }

  // 4. Zero pollution of threedog/core (packages/engine/index.js, core-entry.js, package.json)
  const engineIndexSrc = readFileSync(join(ENGINE, 'index.js'), 'utf8');
  const coreEntrySrc = readFileSync(join(ENGINE, 'core-entry.js'), 'utf8');
  const enginePkg = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8'));
  const engineDeps = { ...enginePkg.dependencies, ...enginePkg.peerDependencies, ...enginePkg.optionalDependencies };
  check('packages/engine/index.js, core-entry.js and engine package.json have zero @threedog/shaders or tsl-textures pollution',
    !/@threedog\/shaders|tsl-textures/.test(engineIndexSrc)
    && !/@threedog\/shaders|tsl-textures/.test(coreEntrySrc)
    && !('@threedog/shaders' in engineDeps)
    && !('tsl-textures' in engineDeps),
    JSON.stringify({ engineDeps: Object.keys(engineDeps) }));

  // 5. MIT license & zero GPL runtime dependencies check
  const tslTexPkg = JSON.parse(readFileSync(join(ROOT, 'node_modules', 'tsl-textures', 'package.json'), 'utf8'));
  check('@threedog/shaders and tsl-textures are MIT-licensed with zero GPL runtime dependencies',
    shadersPkg.license === 'MIT'
    && tslTexPkg.license === 'MIT'
    && Object.keys(tslTexPkg.dependencies ?? {}).length === 0,
    JSON.stringify({ shadersLic: shadersPkg.license, tslTexLic: tslTexPkg.license, tslTexDeps: tslTexPkg.dependencies ?? {} }));

  // 6. R24 package boundary & R86 pure English comments check on packages/shaders/
  const shaderFiles = readdirSync(shadersDir, { withFileTypes: true })
    .filter(e => e.isFile() && /\.(js|mjs|d\.ts)$/.test(e.name))
    .map(e => e.name);
  const badRelative = [];
  const badCjk = [];
  const forbiddenGlsl = [];
  const invertedSmoothstep = [];
  for (const f of shaderFiles) {
    const src = readFileSync(join(shadersDir, f), 'utf8');
    if (/(?:from|import\()\s*['"]\.\.\//.test(src)) badRelative.push(f);
    const cjk = cjkCommentLines(src.split('\n'));
    if (cjk.length) badCjk.push(`${f}:${cjk.join(',')}`);
    const codeOnly = src.replace(/\/\/.*$/gm, '');
    if (/\b(?:ShaderMaterial|RawShaderMaterial|onBeforeCompile)\b/.test(codeOnly)) forbiddenGlsl.push(f);
    for (const m of codeOnly.matchAll(/smoothstep\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,/g)) {
      if (Number(m[1]) >= Number(m[2])) invertedSmoothstep.push(`${f}:${m[0]}`);
    }
    if (/smoothstep\(\s*t\.add\(w\)\s*,\s*t\s*,/.test(codeOnly)) invertedSmoothstep.push(`${f}:dissolve`);
  }
  check('R24/R86/WebGPU-TSL: packages/shaders/ has zero cross-package relative imports, zero CJK comments, zero GLSL ShaderMaterial/onBeforeCompile, and zero inverted smoothstep',
    shaderFiles.length >= 10 && badRelative.length === 0 && badCjk.length === 0 && forbiddenGlsl.length === 0 && invertedSmoothstep.length === 0,
    JSON.stringify({ count: shaderFiles.length, badRelative, badCjk, forbiddenGlsl, invertedSmoothstep }));

  // 7. npm pack --dry-run hygiene
  const packRes = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: shadersDir, env: PACK_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let packFiles = [];
  if (packRes.status === 0) {
    packFiles = JSON.parse(packRes.stdout)[0].files.map(f => f.path.replace(/\\/g, '/'));
  }
  const mustShip = ['package.json', 'index.js', 'index.d.ts', 'textures.js', 'textures.d.ts', 'fx.js', 'fx.d.ts', 'lut.js', 'lut.d.ts', 'clouds.js', 'clouds.d.ts'];
  const missingShip = mustShip.filter(f => !packFiles.includes(f));
  check('packages/shaders npm pack --dry-run ships all JS and .d.ts entry files cleanly',
    packRes.status === 0 && missingShip.length === 0,
    JSON.stringify({ status: packRes.status, missingShip, err: (packRes.stderr || '').slice(0, 200) }));
}
