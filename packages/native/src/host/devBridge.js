// This entry also ships in games importing the host barrel. Keep the control
// server and its capture dependencies behind the same boundary as engine boot.
export function bridgeAvailable() {
  return process.env.THREEDOG_PACKED !== '1' && process.env.THREEDOG_NATIVE_COLLECT !== '1';
}

// A scene edit and a draw in progress both invalidate the completed main view.
// Mark the observation without importing the control registry into the host.
export function invalidateScreen(engine) {
  const screen = engine._lastScreen;
  if (screen) { screen.frame = 0; screen.sample = null; }
}

// The development launcher can associate a hot import with its source at resolution.
// Keep Node loader hooks and source inspection out of the packed game.
let observeImport;
export function setHotImportObserver(observer) { observeImport = observer; }
export async function importHotSource(url) {
  return observeImport ? observeImport(url) : { mod: await import(url) };
}

export async function startDevBridge(engine, options) {
  if (!bridgeAvailable()) throw new Error('The development bridge is unavailable in a packed game or during prewarm');
  const bridge = await import('../devBridge.js');
  return bridge.startDevBridge(engine, options);
}

