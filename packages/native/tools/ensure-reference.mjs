// npm test 要拿 out/ref-textured.png 当参考图；图不在（新工作树、清过 out/）就先用 three 的 WebGPU 参考渲染生成，不让 test 因为缺图直接红
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
if (!existsSync(`${root}out/ref-textured.png`)) {
  console.log('out/ref-textured.png missing: generating it');
  const r = spawnSync(process.execPath, ['bin/reference.mjs', 'textured', 'out/ref-textured.png'], { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
