// Native constructor and packer consume the same service selection. No module is evaluated here.
// Keys on the left are the actual assembly hooks. The project option is the outer key.
export const bindings = {
  actions: { actions: ['../../engine/core/engine/actionServices.js','installActions'] },
  gameplay: { gameplay: ['../../engine/core/engine/gameServices.js','installGame'] },
  cameras: { cameras: ['../../engine/core/engine/cameraServices.js','installCameras'] },
  rules: { rules: ['../../engine/core/ops/stacks.js','Stacks'] },
  rays: { rays: ['../../engine/core/scene/Rays.js','Rays'] },
  state: { state: ['../../engine/core/engine/stateServices.js','installState'] },
  threads: { tasks: ['../../engine/core/engine/taskServices.js','installTasks'] },
  streaming: { streaming: ['../../engine/core/engine/worldServices.js','installWorld'] },
  tools: {
    tools: ['../../engine/core/engine/toolServices.js','installTools'],
    connectTools: ['../../engine/core/engine/toolServices.js','connectTools'],
    hot: ['./hot.js','NativeHot'],
  },
  audio: { audio: ['../../engine/core/engine/audioService.js','installAudio'] },
  data: {
    attachData: ['../../engine/core/data/engineData.js','attachData'],
    createWorld: ['./data/index.js','createWorld'],
    dataPoolStats: ['./data/index.js','dataPoolStats'],
    dataCompileStats: ['./data/index.js','dataCompileStats'],
  },
  brickGi: { createGi: ['../../engine/render/gi.js','createGi'] },
};

// The packer supplies a conservative reader for unknown values. Constructor input is concrete.
// Optional `explain`: pass an array or `{ entries, meta }` to record per-feature selection reasons
// without changing the returned selected feature array or its order.
export function selectedFeatures(read, explain = null) {
  const cache = new Map();
  const probe = (key, fallback = false) => {
    const ck = `${key}\0${fallback ? '1' : '0'}`;
    if (!cache.has(ck)) cache.set(ck, read(key, fallback));
    return cache.get(ck);
  };
  const gameplay = probe('gameplay', false);
  const out = [];
  const entries = explain ? (Array.isArray(explain) ? explain : (explain.entries ??= [])) : null;
  const metaOf = explain && typeof explain === 'object' && typeof explain.meta === 'function'
    ? explain.meta
    : () => ({});

  for (const name of Object.keys(bindings)) {
    let selected = false;
    let reason = 'default';
    let dependsOn = [];

    if (name === 'threads') {
      const streaming = probe('streaming', false);
      const threadsVal = probe('threads', false);
      const thExplicit = threadsVal !== false;
      selected = Boolean(streaming) || thExplicit;
      if (entries) {
        const thMeta = metaOf('threads') ?? {};
        const stMeta = metaOf('streaming') ?? {};
        if (thMeta.unknown) {
          reason = 'static-unknown';
        } else if (thExplicit) {
          reason = thMeta.source ?? 'explicit';
        } else if (streaming) {
          reason = stMeta.unknown ? 'static-unknown' : 'dependency';
          dependsOn = ['streaming'];
        } else {
          reason = thMeta.explicit ? (thMeta.source ?? 'explicit') : 'default';
        }
      }
    } else if (name === 'actions') {
      const actVal = probe('actions', false);
      selected = Boolean(gameplay) || Boolean(actVal);
      if (entries) {
        const actMeta = metaOf('actions') ?? {};
        const gpMeta = metaOf('gameplay') ?? {};
        if (actMeta.unknown) {
          reason = 'static-unknown';
        } else if (actVal) {
          reason = actMeta.source ?? 'explicit';
        } else if (gameplay) {
          reason = gpMeta.unknown ? 'static-unknown' : 'dependency';
          dependsOn = ['gameplay'];
        } else {
          reason = actMeta.explicit ? (actMeta.source ?? 'explicit') : 'default';
        }
      }
    } else if (name === 'audio') {
      const audVal = probe('audio', false);
      const ctxVal = probe('audioContext', false);
      selected = Boolean(audVal) || Boolean(ctxVal);
      if (entries) {
        const audMeta = metaOf('audio') ?? {};
        const ctxMeta = metaOf('audioContext') ?? {};
        if (audMeta.unknown) {
          reason = 'static-unknown';
        } else if (audVal) {
          reason = audMeta.source ?? 'explicit';
        } else if (ctxVal) {
          reason = ctxMeta.unknown ? 'static-unknown' : 'dependency';
          dependsOn = ['audioContext'];
        } else {
          reason = audMeta.explicit ? (audMeta.source ?? 'explicit') : 'default';
        }
      }
    } else {
      const defaultFromGameplay = Boolean(gameplay) && ['cameras', 'rules', 'rays'].includes(name);
      const val = probe(name, defaultFromGameplay);
      selected = Boolean(val);
      if (entries) {
        const m = metaOf(name) ?? {};
        const gpMeta = metaOf('gameplay') ?? {};
        if (m.unknown) {
          reason = 'static-unknown';
        } else if (m.explicit) {
          reason = m.source ?? 'explicit';
        } else if (defaultFromGameplay && selected) {
          reason = gpMeta.unknown ? 'static-unknown' : 'dependency';
          dependsOn = ['gameplay'];
        } else if (selected) {
          reason = m.source ?? 'explicit';
        } else {
          reason = 'default';
        }
      }
    }

    if (entries) {
      entries.push({ feature: name, selected, reason, dependsOn });
    }
    if (selected) out.push(name);
  }
  return out;
}
