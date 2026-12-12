// 宿主接口：Engine 只问 engine.host 要渲染器、帧、窗口、页面、设备、存储，所以传一个没有浏览器的假宿主，Node 里不补任何浏览器全局就能走完构造函数。
// 不许绕开：真的 Engine 构造函数，真的 services；换成补 location/document 等全局的办法会让核心悄悄回去读全局而这里仍然绿。
// 另一个进程里跑，全局不会被别的测试污染；start() 因为没有 GPU 不测。
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { ENGINE } from '../paths.mjs';

export const name = 'host: Engine constructs in plain Node on a fake host, with none of the eight browser globals the constructor used to read';

export async function run({ check }) {
  const out = execFileSync(process.execPath, [join(ENGINE, 'tests', 'fixtures', 'fakeHost.mjs')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  const r = JSON.parse(out.trim().split('\n').pop());
  check('none of location, document, devicePixelRatio, innerWidth, innerHeight, matchMedia, addEventListener, getComputedStyle exists in that process', r.present.length === 0, r.present.join(', '));
  check('the engine was built and reads the host it was given', r.phase === 'constructed' && r.hostIsFake, JSON.stringify(r));
}
