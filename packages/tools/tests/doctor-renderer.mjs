// Run doctor with a successful frame and an injected adapter name, without starting Chromium.
import { spawnSync } from 'node:child_process';
import { ROOT } from '../paths.mjs';

export const name = 'doctor: hardware claims require an identified renderer';

export function run({ check }) {
  const cli = new URL('../doctor.mjs', import.meta.url).href;
  const probe = `import { chromium } from ${JSON.stringify(import.meta.resolve('playwright'))};
    chromium.launch = async () => ({
      close: async () => {},
      newPage: async () => ({
        goto: async () => {}, waitForFunction: async () => {},
        evaluate: async () => ({ renderer: process.argv[1], backend: 'webgpu', drawn: true })
      })
    });
    await import(${JSON.stringify(cli)});`;
  for (const [renderer, expected] of [['unknown', false], ['SwiftShader', false], ['NVIDIA RTX', true]]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe, renderer, '--json', '--gpu', '--ci'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30000, windowsHide: true });
    const summary = child.status === 0 && JSON.parse(child.stdout).summary;
    check('adapter ' + renderer, summary && summary.endsWith(expected ? 'hardware GPU available' : 'hardware GPU not verified'),
      summary || child.stderr);
  }
}
