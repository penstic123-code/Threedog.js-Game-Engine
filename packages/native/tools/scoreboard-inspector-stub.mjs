// Minimal no-op stub for three/addons/inspector/Inspector.js (DOM debug UI panel).
// Lets the 140+ official r187 examples that attach `renderer.inspector = new Inspector()` reach rendering in Node.
import InspectorBase from 'three/src/renderers/common/InspectorBase.js';

function makeGuiStub() {
  const gui = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return undefined;
      if (prop === 'domElement' || prop === 'panel') return globalThis.document?.createElement('div') ?? {};
      if (prop === 'paramList') return gui;
      if (prop === 'controllers' || prop === 'folders') return [];
      return () => gui;
    },
  });
  return gui;
}

export class Inspector extends InspectorBase {
  constructor() {
    super();
    // Satisfy InspectorNode's `renderer.inspector.constructor !== InspectorBase` check so `.toInspector()` does not warn.
    Object.defineProperty(this, 'constructor', { value: InspectorBase, configurable: true });
    this.profiler = makeGuiStub();
    this.domElement = globalThis.document?.createElement('div') ?? {};
  }
  createParameters() { return makeGuiStub(); }
  setParameters() { return makeGuiStub(); }
  getParameters() { return makeGuiStub(); }
  updateTabs() {}
  onExtension() {}
  setActiveExtension() {}
  getSize() { return { width: 0, height: 0 }; }
  show() {}
  hide() {}
  dispose() {}
}

export function getItem() { return null; }
export function setItem() {}
