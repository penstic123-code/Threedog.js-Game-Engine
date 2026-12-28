// P2-1 cross-style TSL primitives regression suite (threedog/tsl & ctx.fx).
// Covers toonBand, quantizeColor, orderedDither, paperGrain on both WebGPU and WebGL2 backends
// under createEngine({ renderProfile: 'unlit-flat' }), plus direct threedog/tsl exports, ctx.fx patch availability,
// and 0 console/page/shader errors.
const THREADS = '/tests/threads/';
const EXPORT_NAMES = ['toonBand', 'quantizeColor', 'orderedDither', 'paperGrain'];

export const specs = [
  {
    name: 'P2-1: threedog/tsl stylize primitives (toonBand, quantizeColor, orderedDither, paperGrain) work identically on WebGPU and WebGL2',
    url: THREADS,
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

      // 1. Verify direct threedog/tsl entrypoint exports (package.json "./tsl" -> "./render/fx/index.js")
      const tslEntry = await import('../../render/fx/index.js');
      const missingEntryExports = EXPORT_NAMES.filter(k => typeof tslEntry[k] !== 'function');
      check('threedog/tsl entrypoint exports toonBand, quantizeColor, orderedDither, and paperGrain',
        missingEntryExports.length === 0,
        `missing exports: ${JSON.stringify(missingEntryExports)}`);

      const r = await ev(async exportNames => {
        const { createEngine, THREE, all } = threedogThreads;
        const { applyEffects } = all;
        const { vec3, vec4, uv, screenCoordinate, sRGBTransferEOTF } = THREE.TSL;

        const webglHost = {
          ...engine.host,
          renderer: (canvas, opts) => engine.host.renderer(canvas, { ...opts, forceWebGL: true }),
        };

        const runBackend = async mode => {
          const canvas = document.createElement('canvas');
          canvas.style.width = '512px';
          canvas.style.height = '256px';
          document.body.appendChild(canvas);
          let E = null;
          try {
            E = createEngine({
              canvas,
              headless: true,
              urlState: false,
              saveKey: `p2-stylize-${mode}`,
              ui: { loading: false },
              renderProfile: 'unlit-flat',
              ...(mode === 'webgl2' ? { host: webglHost } : {}),
            });
            E.camera = new THREE.OrthographicCamera(-4, 4, 2, -2, 0.1, 10);
            E.camera.position.set(0, 0, 5);
            E.camera.lookAt(0, 0, 0);

            // Probe ctx.fx from applyEffects on a lightweight plane first so we verify ctx.fx AND reuse the exact TSL Fn references on direct colorNode panels
            let capturedFx = null;
            const fxSeen = {};
            const probeMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff });
            applyEffects(probeMat, {
              clouds: false,
              patches: [{
                name: 'p2StylizeProbe',
                slot: 'color',
                tsl: ({ color, fx }) => {
                  capturedFx = fx;
                  for (const k of exportNames) fxSeen[k] = typeof fx[k] === 'function';
                  return color;
                },
              }],
            });
            const probeMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), probeMat);
            E.scene.add(probeMesh);

            await E.start();
            E.dev.halt();
            E.dev.step(1 / 60, { describe: false });
            E.scene.remove(probeMesh);
            probeMesh.geometry.dispose();
            probeMat.dispose();

            const missingFx = exportNames.filter(k => !fxSeen[k]);
            if (missingFx.length) {
              return { ok: false, mode, stage: 'ctx.fx', missingFx, fxSeen };
            }

            const { toonBand, quantizeColor, orderedDither, paperGrain } = capturedFx;

            const makeNodeMat = colorExpr => {
              const m = new THREE.MeshBasicNodeMaterial();
              // Convert display-domain [0, 1] values into linear working space so unlit-flat sRGB OETF reads back exact 0..255 bytes
              m.colorNode = sRGBTransferEOTF(colorExpr);
              return m;
            };

            const patchMat = new THREE.MeshBasicNodeMaterial({ color: 0xffffff });
            applyEffects(patchMat, {
              clouds: false,
              patches: [{
                name: 'p2StylizeCtxCheck',
                slot: 'color',
                tsl: ({ fx, tsl }) => {
                  const banded = fx.toonBand(tsl.uv().x, 3, 0);
                  const grained = fx.paperGrain(tsl.vec3(banded), tsl.uv(), 0.2, 6);
                  const q = fx.quantizeColor(grained, 4, fx.orderedDither(tsl.screenCoordinate.xy));
                  return vec4(sRGBTransferEOTF(q), 1);
                },
              }],
            });

            // 4x2 panel grid: top row y = +1 (cols 0..3), bottom row y = -1 (cols 0..3)
            const panels = [
              // Row 0
              { col: 0, row: 0, mat: makeNodeMat(vec3(toonBand(uv().x, 3, 0))) },
              { col: 1, row: 0, mat: makeNodeMat(vec3(toonBand(uv().x, 3, 0.25))) },
              { col: 2, row: 0, mat: makeNodeMat(quantizeColor(vec3(uv().x), 4, 0)) },
              { col: 3, row: 0, mat: makeNodeMat(quantizeColor(vec3(uv().x), 4, orderedDither(screenCoordinate.xy))) },
              // Row 1
              { col: 0, row: 1, mat: makeNodeMat(paperGrain(vec3(0.6, 0.55, 0.45), uv(), 0.4, 8)) },
              { col: 1, row: 1, mat: makeNodeMat(paperGrain(vec3(0.6, 0.55, 0.45), uv(), 0, 8)) },
              { col: 2, row: 1, mat: makeNodeMat(vec3(0.6, 0.55, 0.45)) },
              { col: 3, row: 1, mat: patchMat },
            ];
            for (const p of panels) {
              const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), p.mat);
              mesh.position.set(-3 + p.col * 2, p.row === 0 ? 1 : -1, 0);
              E.scene.add(mesh);
            }

            E.dev.step(1 / 60, { describe: false });
            const { width, height, data } = await E.dev.pixels();
            const backend = E.describe('renderer').renderer.backend;

            const panelBox = (col, row) => {
              const pw = width / 4;
              const ph = height / 2;
              const insetX = Math.max(3, Math.floor(pw * 0.04));
              const insetY = Math.max(3, Math.floor(ph * 0.06));
              const x0 = Math.floor(col * pw) + insetX;
              const x1 = Math.floor((col + 1) * pw) - insetX;
              const y0 = Math.floor(row * ph) + insetY;
              const y1 = Math.floor((row + 1) * ph) - insetY;
              return { x0, x1, y0, y1 };
            };

            const rgbAt = (x, y) => {
              const i = (y * width + x) * 4;
              return [data[i], data[i + 1], data[i + 2]];
            };

            const grayStats = (col, row, targets) => {
              const { x0, x1, y0, y1 } = panelBox(col, row);
              const unique = new Set();
              const hitTargets = targets.map(() => 0);
              let outsideCount = 0;
              let maxChDiff = 0;
              let total = 0;
              for (let y = y0; y < y1; y++) {
                for (let x = x0; x < x1; x++) {
                  const [r0, g0, b0] = rgbAt(x, y);
                  maxChDiff = Math.max(maxChDiff, Math.abs(r0 - g0), Math.abs(g0 - b0));
                  unique.add(r0);
                  total++;
                  const ti = targets.findIndex(t => Math.abs(r0 - t) <= 1);
                  if (ti >= 0) hitTargets[ti]++;
                  else outsideCount++;
                }
              }
              return { total, unique: [...unique].sort((a, b) => a - b), hitTargets, outsideCount, maxChDiff };
            };

            // 1. toonBand(uv.x, 3, 0) vs softness 0.25
            const toonHard = grayStats(0, 0, [0, 128, 255]);
            const toonSoft = grayStats(1, 0, [0, 128, 255]);

            // 2. quantizeColor(vec3(uv.x), 4, 0)
            const quantPlain = grayStats(2, 0, [0, 85, 170, 255]);

            // 3. quantizeColor(vec3(uv.x), 4, orderedDither(screenCoordinate.xy))
            const quantDither = grayStats(3, 0, [0, 85, 170, 255]);

            // Spatial dithering measurement in the mid-gray region (middle 40% of panel width)
            const ditherTransitions = (col, row) => {
              const { x0, x1, y0, y1 } = panelBox(col, row);
              const mx0 = Math.floor(x0 + (x1 - x0) * 0.3);
              const mx1 = Math.floor(x0 + (x1 - x0) * 0.7);
              let vertJumps = 0;
              let horizJumps = 0;
              for (let y = y0; y < y1 - 1; y++) {
                for (let x = mx0; x < mx1 - 1; x++) {
                  const c = rgbAt(x, y)[0];
                  const cy = rgbAt(x, y + 1)[0];
                  const cx = rgbAt(x + 1, y)[0];
                  if (Math.abs(c - cy) >= 80) vertJumps++;
                  if (Math.abs(c - cx) >= 80) horizJumps++;
                }
              }
              return { vertJumps, horizJumps };
            };
            const plainTrans = ditherTransitions(2, 0);
            const ditherTrans = ditherTransitions(3, 0);

            // 4. paperGrain active vs strength=0 vs flat reference
            const colorStats = (col, row) => {
              const { x0, x1, y0, y1 } = panelBox(col, row);
              const sum = [0, 0, 0];
              const lum = [];
              let n = 0;
              for (let y = y0; y < y1; y++) {
                for (let x = x0; x < x1; x++) {
                  const [r0, g0, b0] = rgbAt(x, y);
                  sum[0] += r0; sum[1] += g0; sum[2] += b0;
                  lum.push(0.2126 * r0 + 0.7152 * g0 + 0.0722 * b0);
                  n++;
                }
              }
              const mean = sum.map(v => +(v / n).toFixed(2));
              const meanLum = lum.reduce((a, b) => a + b, 0) / n;
              const variance = lum.reduce((a, v) => a + (v - meanLum) ** 2, 0) / n;
              return { n, mean, std: +Math.sqrt(variance).toFixed(3) };
            };

            const grainOn = colorStats(0, 1);
            const grainZero = colorStats(1, 1);
            const flatRef = colorStats(2, 1);

            // Pixel-by-pixel max delta between paperGrain(strength=0) and flat reference
            const boxZero = panelBox(1, 1);
            const boxRef = panelBox(2, 1);
            const wCmp = Math.min(boxZero.x1 - boxZero.x0, boxRef.x1 - boxRef.x0);
            const hCmp = Math.min(boxZero.y1 - boxZero.y0, boxRef.y1 - boxRef.y0);
            let zeroMaxDelta = 0;
            for (let dy = 0; dy < hCmp; dy++) {
              for (let dx = 0; dx < wCmp; dx++) {
                const a = rgbAt(boxZero.x0 + dx, boxZero.y0 + dy);
                const b = rgbAt(boxRef.x0 + dx, boxRef.y0 + dy);
                zeroMaxDelta = Math.max(
                  zeroMaxDelta,
                  Math.abs(a[0] - b[0]),
                  Math.abs(a[1] - b[1]),
                  Math.abs(a[2] - b[2]),
                );
              }
            }

            // Patch panel sanity (quantized cleanly into 4 levels)
            const patchStats = grayStats(3, 1, [0, 85, 170, 255]);

            return {
              ok: true,
              mode,
              backend,
              width,
              height,
              fxSeen,
              toonHard,
              toonSoft,
              quantPlain,
              quantDither,
              plainTrans,
              ditherTrans,
              grainOn,
              grainZero,
              flatRef,
              zeroMaxDelta,
              patchStats,
            };
          } catch (err) {
            return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
          } finally {
            E?.dispose();
            canvas.remove();
          }
        };

        const webgpu = await runBackend('webgpu');
        const webgl2 = await runBackend('webgl2');
        return { webgpu, webgl2 };
      }, EXPORT_NAMES);

      for (const key of ['webgpu', 'webgl2']) {
        const res = r[key];
        check(`${key}: unlit-flat stylize scene compiles and renders without error`, res.ok === true, JSON.stringify(res));
        if (!res.ok) continue;

        check(`${key}: active backend matches expected route`,
          key === 'webgl2' ? res.backend === 'webgl2' : res.backend === 'webgpu' || res.backend === 'webgl2',
          JSON.stringify(res.backend));

        // 1. toonBand hard vs soft
        check(`${key}: toonBand(uv.x, 3, 0) produces strictly 3 discrete bands {0, 128, 255} (tolerance <= 1) with 0 intermediate pixels`,
          res.toonHard.outsideCount === 0
          && res.toonHard.hitTargets.every(c => c > 0)
          && res.toonHard.maxChDiff <= 1,
          JSON.stringify(res.toonHard));

        check(`${key}: toonBand(uv.x, 3, 0.25) introduces smooth intermediate transition values between bands`,
          res.toonSoft.outsideCount > 20 && res.toonSoft.unique.length > 6,
          JSON.stringify({ outsideCount: res.toonSoft.outsideCount, uniqueCount: res.toonSoft.unique.length }));

        // 2. quantizeColor plain
        check(`${key}: quantizeColor(vec3(uv.x), 4, 0) falls strictly into 4 discrete levels {0, 85, 170, 255} (tolerance <= 1, unique size === 4)`,
          res.quantPlain.outsideCount === 0
          && res.quantPlain.hitTargets.every(c => c > 0)
          && res.quantPlain.unique.length === 4
          && res.quantPlain.maxChDiff <= 1,
          JSON.stringify(res.quantPlain));

        // 3. quantizeColor + orderedDither
        check(`${key}: quantizeColor + orderedDither stays strictly in {0, 85, 170, 255} and adds spatial dithering across adjacent pixels`,
          res.quantDither.outsideCount === 0
          && res.quantDither.hitTargets.every(c => c > 0)
          && res.quantDither.unique.length === 4
          && res.plainTrans.vertJumps === 0
          && res.ditherTrans.vertJumps > 50
          && res.ditherTrans.horizJumps > res.plainTrans.horizJumps,
          JSON.stringify({ quantDither: res.quantDither, plainTrans: res.plainTrans, ditherTrans: res.ditherTrans }));

        // 4. paperGrain active vs strength=0 vs flat reference
        const meanDiff = Math.max(
          Math.abs(res.grainOn.mean[0] - res.flatRef.mean[0]),
          Math.abs(res.grainOn.mean[1] - res.flatRef.mean[1]),
          Math.abs(res.grainOn.mean[2] - res.flatRef.mean[2]),
        );
        check(`${key}: paperGrain(strength=0.4, scale=8) creates measurable local texture variance (std > 2) while preserving mean color`,
          res.grainOn.std > 2 && res.flatRef.std === 0 && meanDiff < 20,
          JSON.stringify({ grainOn: res.grainOn, flatRef: res.flatRef, meanDiff }));

        check(`${key}: paperGrain(strength=0) degenerates to exact flat reference color (|delta| === 0)`,
          res.zeroMaxDelta === 0 && res.grainZero.std === 0,
          JSON.stringify({ zeroMaxDelta: res.zeroMaxDelta, grainZero: res.grainZero, flatRef: res.flatRef }));

        // 5. ctx.fx availability in applyEffects patch
        check(`${key}: ctx.fx exposes all 4 stylize primitives inside applyEffects patch and compiles cleanly`,
          res.fxSeen.toonBand === true
          && res.fxSeen.quantizeColor === true
          && res.fxSeen.orderedDither === true
          && res.fxSeen.paperGrain === true
          && res.patchStats.outsideCount === 0
          && res.patchStats.hitTargets.some(c => c > 0),
          JSON.stringify({ fxSeen: res.fxSeen, patchStats: res.patchStats }));
      }

      check('zero console, page, or shader errors', errors.length === 0, errors.slice(0, 5).join(' | '));
    },
  },
];
