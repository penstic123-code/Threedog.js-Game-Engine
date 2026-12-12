// npm test 开头调用：原生模块缺失或比源码旧就直接停下，免得测到一半段错误。
import { staleModules } from './native-modules.mjs';

const bad = staleModules();
if (bad.length) {
  console.error('原生模块不是最新的：');
  for (const b of bad) console.error(`  - ${b.name}: ${b.why}`);
  console.error('运行 npm run build（在 packages/native）后再测。');
  process.exit(1);
}
