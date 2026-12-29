// Host selection must follow the launcher, never a page URL or a command argument.
import { nativeProject, TOOLS } from '../project.mjs';

export const name = 'project launchers: Native executables and dispatchers versus Web URLs and arguments';

export async function run({ check }) {
  const isNative = start => nativeProject(TOOLS, { scripts: { start } });
  for (const start of [
    'threedog-native level/game.mjs',
    'node ../bin/threedog-native.mjs nested/game.mjs',
    'node "../engine tools/bin/threedog-native.mjs" level/game.mjs',
    "node '../engine tools/bin/threedog-native.mjs' game.mjs",
    String.raw`"C:\Program Files\nodejs\node.exe" "D:\Game tools\bin\threedog-native.mjs" level\game.mjs`,
    String.raw`.\node_modules\.bin\threedog-native.cmd level\game.mjs`,
    String.raw`cmd.exe /c ".\node_modules\.bin\threedog-native.cmd" game.mjs`,
    'npx --no-install threedog-native main.mjs',
    'node --enable-source-maps ./bin/threedog-native.mjs main.mjs',
    'node ".threedog/run.mjs" native main.mjs',
    'npm run prepare-game && node ../bin/threedog-native.mjs main.mjs',
  ]) check('Native launcher: ' + start, isNative(start));
  for (const start of [
    'vite --base /threedog-native',
    'vite --open /threedog-native',
    'vite --base "https://host/threedog-native"',
    'echo threedog-native && vite',
    'node dev-server.mjs threedog-native',
    'node -e "console.log(123)" threedog-native',
    'node ".threedog/run.mjs" tools how',
    'vite --config "../bin/threedog-native.mjs"',
    'npx vite --base /threedog-native',
    'npm run threedog-native',
    'node "./threedog-native/tools.mjs"',
    'node ./not-threedog-native.mjs',
  ]) check('Not a Native launcher: ' + start, !isNative(start));
}
