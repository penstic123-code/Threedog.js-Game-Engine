// Single registration path for live sessions and build-time schema extraction.
import { createControlRegistry } from './index.js';
import { registerEngineMethods } from './engineMethods.js';
import { registerSceneMethods } from './sceneMethods.js';
import { registerCaptureMethods } from './captureMethods.js';
import { registerInputUiGameMethods } from './inputUiGameMethods.js';
import { registerProfilerMethods } from './profilerMethods.js';

export function createBuiltinRegistry(engine, ctx) {
  const reg = createControlRegistry(engine, ctx);
  try {
    for (const install of [registerEngineMethods, registerSceneMethods, registerCaptureMethods,
      registerInputUiGameMethods, registerProfilerMethods]) install(reg, engine, ctx);
    return reg;
  } catch (err) {
    reg.dispose();
    throw err;
  }
}
