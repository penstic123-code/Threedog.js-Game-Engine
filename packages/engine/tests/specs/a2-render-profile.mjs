// A2 declarative Render Profile & describe('picture') single source of truth regression suite.
// Covers: R-03 (unlit-flat exact |delta| === 0 on WebGPU + WebGL2), stylized-toon / custom profiles,
// top-level option precedence, engine-misuse validation, F-020 (describe('picture') autoExposure / ao / profile),
// R-02 (describe('picture').picture.fogMode across volumetric / analytic / three / none), and zero 'by' keys.
const THREADS = '/tests/threads/';

export const specs = [
  {
    name: 'A2 (R-03): unlit-flat renderProfile delivers exact |delta|=0 pixels on WebGPU and WebGL2 without extra flags',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, THREE } = threedogThreads;
        const swatches = [
          { name: 'dark', rgb: [60, 40, 30], hex: 0x3c281e },
          { name: 'mid', rgb: [128, 128, 128], hex: 0x808080 },
          { name: 'bright', rgb: [240, 220, 200], hex: 0xf0dcc8 },
          { name: 'magenta', rgb: [255, 0, 128], hex: 0xff0080 },
        ];
        const webglHost = {
          ...engine.host,
          renderer: (canvas, opts) => engine.host.renderer(canvas, { ...opts, forceWebGL: true }),
        };

        const runBackend = async mode => {
          const canvas = document.createElement('canvas');
          canvas.style.width = '256px';
          canvas.style.height = '128px';
          document.body.appendChild(canvas);
          let E = null;
          try {
            // Only renderProfile: 'unlit-flat' is passed (no autoExposure / ao / lights / antialias / toneMapping overrides)
            E = createEngine({
              canvas,
              headless: true,
              urlState: false,
              saveKey: `a2-unlit-${mode}`,
              ui: { loading: false },
              renderProfile: 'unlit-flat',
              ...(mode === 'webgl2' ? { host: webglHost } : {}),
            });
            E.camera = new THREE.OrthographicCamera(-4, 4, 2, -2, 0.1, 10);
            E.camera.position.set(0, 0, 5);
            E.camera.lookAt(0, 0, 0);
            swatches.forEach((s, i) => {
              // Plain MeshBasicMaterial without toneMapped: false must pass through untouched under unlit-flat
              const mesh = new THREE.Mesh(
                new THREE.PlaneGeometry(2, 4),
                new THREE.MeshBasicMaterial({ color: s.hex }),
              );
              mesh.position.set(-3 + i * 2, 0, 0);
              E.scene.add(mesh);
            });
            await E.start();
            E.dev.halt();
            E.dev.step(1 / 60, { describe: false });
            const { width, height, data } = await E.dev.pixels();
            const samples = swatches.map((s, i) => {
              const cx = Math.floor(((i + 0.5) * width) / swatches.length);
              const cy = Math.floor(height / 2);
              const idx = (cy * width + cx) * 4;
              const got = [data[idx], data[idx + 1], data[idx + 2]];
              const maxDelta = Math.max(
                Math.abs(got[0] - s.rgb[0]),
                Math.abs(got[1] - s.rgb[1]),
                Math.abs(got[2] - s.rgb[2]),
              );
              return { name: s.name, want: s.rgb, got, maxDelta };
            });
            const pic = E.describe('picture').picture;
            const rend = E.describe('render').render;
            const backend = E.describe('renderer').renderer.backend;
            return { ok: true, mode, backend, width, height, samples, pic, rendProfile: rend.profile, rendText: rend.text };
          } catch (err) {
            return { ok: false, mode, error: String(err?.message ?? err) };
          } finally {
            E?.dispose();
            canvas.remove();
          }
        };

        const webgpu = await runBackend('webgpu');
        const webgl2 = await runBackend('webgl2');
        return { webgpu, webgl2 };
      });

      for (const key of ['webgpu', 'webgl2']) {
        const res = r[key];
        check(`${key}: unlit-flat engine builds and renders without error`, res.ok === true, JSON.stringify(res));
        if (!res.ok) continue;
        check(`${key}: active backend matches expected route`, key === 'webgl2' ? res.backend === 'webgl2' : res.backend === 'webgpu' || res.backend === 'webgl2', JSON.stringify(res.backend));
        check(`${key}: all 4 flat swatches have |delta| === 0`, res.samples.every(s => s.maxDelta === 0), JSON.stringify(res.samples));
        const p = res.pic;
        check(`${key}: describe('picture').picture reports unlit-flat state cleanly`,
          p.profile === 'unlit-flat'
          && p.toneMapping === 'none'
          && p.autoExposure?.on === false
          && p.autoExposure?.writer === 'renderProfile:unlit-flat'
          && p.ao?.on === false
          && p.ao?.writer === 'renderProfile:unlit-flat'
          && p.shadows?.enabled === false
          && p.lights?.length === 0
          && p.environment?.present === false
          && p.background === null
          && p.fogMode === 'none',
          JSON.stringify(p));
        check(`${key}: describe('render').render reports profile unlit-flat in data and text`,
          res.rendProfile === 'unlit-flat' && /profile: unlit-flat\b/.test(res.rendText),
          JSON.stringify({ profile: res.rendProfile, firstLine: res.rendText?.split('\n')[0] }));
      }
    },
  },
  {
    name: 'A2: stylized-toon, custom renderProfile, explicit top-level override precedence, and engine-misuse validation',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads;
        const capture = async (key, extra) => {
          const E = mk(createEngine, key, extra);
          try {
            await E.start();
            return { pic: E.describe('picture').picture, rend: E.describe('render').render };
          } finally {
            E.dispose();
          }
        };
        const expectFail = extra => {
          try {
            const E = mk(createEngine, 'a2-bad', extra);
            E.dispose();
            return { threw: false, code: null, message: '' };
          } catch (err) {
            return { threw: true, code: err?.code ?? null, message: String(err?.message ?? err) };
          }
        };

        const toon = await capture('a2-toon', { renderProfile: 'stylized-toon' });
        const custom = await capture('a2-custom', {
          renderProfile: { toneMapping: 'agx', exposure: 'fixed', ao: true, shadows: false },
        });
        const override = await capture('a2-override', {
          renderProfile: 'unlit-flat',
          autoExposure: true,
          ao: true,
          lights: true,
        });
        const explicitOff = await capture('a2-explicit-off', { autoExposure: false, ao: false });
        const gameOwned = await capture('a2-picture-false', { picture: false });

        const badName = expectFail({ renderProfile: 'nonexistent' });
        const badKey = expectFail({ renderProfile: { badKey: true } });
        const badTone = expectFail({ renderProfile: { toneMapping: 'bogus' } });
        const badLighting = expectFail({ renderProfile: { lighting: 'wrong' } });
        const badExposure = expectFail({ renderProfile: { exposure: 'wrong' } });
        const badAo = expectFail({ renderProfile: { ao: 'yes' } });
        const conflict = expectFail({ picture: false, renderProfile: 'unlit-flat' });

        return { toon, custom, override, explicitOff, gameOwned, badName, badKey, badTone, badLighting, badExposure, badAo, conflict };
      });

      const tp = r.toon.pic;
      check('stylized-toon: fixed exposure, ao off, neutral toneMapping, shadows and placeholder sun preserved',
        tp.profile === 'stylized-toon'
        && tp.toneMapping === 'neutral'
        && tp.autoExposure?.on === false
        && tp.autoExposure?.writer === 'renderProfile:stylized-toon'
        && tp.ao?.on === false
        && tp.ao?.writer === 'renderProfile:stylized-toon'
        && tp.shadows?.enabled === true
        && tp.lights?.length > 0
        && tp.background?.type === 'Color',
        JSON.stringify(tp));

      const cp = r.custom.pic;
      check('custom profile applies explicit overrides and inherits missing fields from pbr-daylight',
        cp.profile === 'custom'
        && cp.toneMapping === 'agx'
        && cp.autoExposure?.on === false
        && cp.autoExposure?.writer === 'renderProfile:custom'
        && cp.ao?.on === true
        && cp.shadows?.enabled === false
        && cp.lights?.length > 0
        && cp.background?.type === 'Color',
        JSON.stringify(cp));

      const op = r.override.pic;
      check('explicit top-level options override renderProfile defaults while keeping non-overridden profile fields',
        op.profile === 'unlit-flat'
        && op.autoExposure?.on === true
        && op.ao?.on === true
        && op.lights?.length > 0
        && op.toneMapping === 'none'
        && op.shadows?.enabled === false,
        JSON.stringify(op));

      const ep = r.explicitOff.pic;
      check('explicit autoExposure: false / ao: false reports writer createEngine under default pbr-daylight',
        ep.profile === 'pbr-daylight'
        && ep.autoExposure?.on === false
        && ep.autoExposure?.writer === 'createEngine'
        && ep.ao?.on === false
        && ep.ao?.writer === 'createEngine',
        JSON.stringify(ep));

      const gp = r.gameOwned.pic;
      check('picture: false reports profile game and writer picture: false',
        gp.profile === 'game'
        && gp.autoExposure?.on === false
        && gp.autoExposure?.writer === 'picture: false'
        && gp.ao?.on === false
        && gp.ao?.writer === 'picture: false',
        JSON.stringify(gp));

      const isMisuse = x => x.threw && (x.code === 'engine-misuse' || /\[engine-misuse\]/.test(x.message));
      check('invalid renderProfile name, unknown key, invalid field values, and picture:false conflict all throw [engine-misuse]',
        isMisuse(r.badName)
        && isMisuse(r.badKey)
        && isMisuse(r.badTone)
        && isMisuse(r.badLighting)
        && isMisuse(r.badExposure)
        && isMisuse(r.badAo)
        && isMisuse(r.conflict),
        JSON.stringify({ badName: r.badName, badKey: r.badKey, badTone: r.badTone, badLighting: r.badLighting, badExposure: r.badExposure, badAo: r.badAo, conflict: r.conflict }));
    },
  },
  {
    name: 'A2 (F-020 & R-02): describe(picture) single source of truth for autoExposure, ao, fogMode, and zero by keys',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, THREE, all } = threedogThreads;
        const { fog } = all;
        const collectByKeys = obj => {
          const paths = [];
          const walk = (o, path) => {
            if (!o || typeof o !== 'object') return;
            for (const [k, v] of Object.entries(o)) {
              if (k === 'by') paths.push(`${path}.by`);
              if (k !== 'value') walk(v, `${path}.${k}`);
            }
          };
          walk(obj, 'describe()');
          return paths;
        };

        const E = mk(createEngine, 'a2-truth');
        await E.start();
        E.dev.halt();
        E.dev.step(1 / 60, { describe: false });

        const backend = E.describe('renderer').renderer.backend;
        const initial = E.describe('picture').picture;

        // Runtime toggle autoExposure & ao off -> immediately reflected with writer
        E.gfx.post.get('autoExposure').enabled = false;
        E.gfx.post.get('ao').enabled = false;
        const toggled = E.describe('picture').picture;

        // Install fog module -> volumetric on WebGPU, analytic when fog.enabled = false, none after unuse
        E.use(fog({ density: 0.02 }));
        E.dev.step(1 / 60, { describe: false });
        const fogInstalled = E.describe('picture').picture.fogMode;

        const hold = E.mod('fog.enabled', { owner: 'game', set: false });
        E.dev.step(1 / 60, { describe: false });
        const fogDisabledVol = E.describe('picture').picture.fogMode;
        hold.remove();

        E.unuse('fog');
        const fogRemoved = E.describe('picture').picture.fogMode;

        // Classic THREE.Fog -> 'three', then back to 'none'
        E.scene.fog = new THREE.Fog(0x112233, 5, 80);
        const fogThree = E.describe('picture').picture.fogMode;
        E.scene.fog = null;
        const fogCleared = E.describe('picture').picture.fogMode;

        const byPaths = collectByKeys(E.describe());
        E.dispose();

        // WebGL2 backend with fog() installed -> analytic
        const webglHost = {
          ...engine.host,
          renderer: (canvas, opts) => engine.host.renderer(canvas, { ...opts, forceWebGL: true }),
        };
        const E2 = mk(createEngine, 'a2-truth-gl2', { host: webglHost });
        E2.use(fog({ density: 0.02 }));
        await E2.start();
        E2.dev.halt();
        E2.dev.step(1 / 60, { describe: false });
        const gl2Backend = E2.describe('renderer').renderer.backend;
        const gl2FogMode = E2.describe('picture').picture.fogMode;
        const gl2ByPaths = collectByKeys(E2.describe());
        E2.dispose();

        return {
          backend,
          initial,
          toggled,
          fogInstalled,
          fogDisabledVol,
          fogRemoved,
          fogThree,
          fogCleared,
          byPaths,
          gl2Backend,
          gl2FogMode,
          gl2ByPaths,
        };
      });

      check('default pbr-daylight reports autoExposure on, ao on, and fogMode none',
        r.initial.profile === 'pbr-daylight'
        && r.initial.autoExposure?.on === true
        && r.initial.autoExposure?.effect === 'autoExposure'
        && typeof r.initial.autoExposure?.writer === 'string'
        && r.initial.ao?.on === true
        && r.initial.ao?.effect === 'ao'
        && typeof r.initial.ao?.writer === 'string'
        && r.initial.fogMode === 'none',
        JSON.stringify(r.initial));

      check('runtime disabling autoExposure and ao syncs immediately to describe(picture) with writer game',
        r.toggled.autoExposure?.on === false
        && r.toggled.autoExposure?.writer === 'game'
        && r.toggled.ao?.on === false
        && r.toggled.ao?.writer === 'game',
        JSON.stringify({ ae: r.toggled.autoExposure, ao: r.toggled.ao }));

      const wantFogOn = r.backend === 'webgpu' ? 'volumetric' : 'analytic';
      check('fogMode tracks volumetric -> analytic (fog.enabled=false) -> none (unuse) -> three (THREE.Fog) -> none',
        r.fogInstalled === wantFogOn
        && r.fogDisabledVol === 'analytic'
        && r.fogRemoved === 'none'
        && r.fogThree === 'three'
        && r.fogCleared === 'none',
        JSON.stringify({ backend: r.backend, fogInstalled: r.fogInstalled, fogDisabledVol: r.fogDisabledVol, fogRemoved: r.fogRemoved, fogThree: r.fogThree, fogCleared: r.fogCleared }));

      check('WebGL2 backend with fog() reports fogMode analytic',
        r.gl2Backend === 'webgl2' && r.gl2FogMode === 'analytic',
        JSON.stringify({ gl2Backend: r.gl2Backend, gl2FogMode: r.gl2FogMode }));

      check('entire describe() tree has zero by keys on both backends',
        r.byPaths.length === 0 && r.gl2ByPaths.length === 0,
        JSON.stringify({ byPaths: r.byPaths, gl2ByPaths: r.gl2ByPaths }));
    },
  },
];
