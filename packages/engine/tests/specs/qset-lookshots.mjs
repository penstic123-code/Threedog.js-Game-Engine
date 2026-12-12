// A reading, not a guard (runs only with QP_SHOTS=<dir>): the low and high presets on a 1x screen (quality-points page, ?device: the engine keeps the device's own pixel ratio, so
// low's renderScale share really lowers the drawing buffer). Writes the two pictures a player sees and prints edge / sharpness readings (tests/quality-points/main.js lookShots).
export const specs = [
  {
    name: 'quality points: low and high on a 1x screen, pictures and sharpness readings (QP_SHOTS=<dir>)',
    url: '/tests/quality-points/index.html?device',
    timeout: 1800000,
    // alone on the GPU: the whole quality scene at every level is the heaviest GPU load of the suite, and three of these side by side hung the
    // GPU (Windows TDR, DXGI_ERROR_DEVICE_HUNG) and took the shared browser down with them
    serial: true,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 900000 });
      if (!process.env.QP_SHOTS) { check('skipped: set QP_SHOTS=<dir> to write the pictures', true); return; }
      const fs = await import('node:fs'); fs.mkdirSync(process.env.QP_SHOTS, { recursive: true });
      const r = await ev(() => window.lookShots(['low', 'high']));
      for (const [n, v] of Object.entries(r)) { fs.writeFileSync(`${process.env.QP_SHOTS}/low-vs-high-1x-${n}.png`, Buffer.from(v.png.split(',')[1], 'base64')); delete v.png; }
      console.log('  look shots:', JSON.stringify(r));
      check('both presets drawn', !!r.low && !!r.high, JSON.stringify(r));
    },
  },
];
