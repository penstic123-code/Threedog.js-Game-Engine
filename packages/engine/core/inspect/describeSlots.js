// describe().slots: one table of what is plugged in where. Each row: { slot, plugged, file, on, affects }; file is the file:line that called
// scene.add / engine.add (dev), or the call that plugged it ('engine.use', 'engine.gfx.post.add'). Why one table: a reader asking "what did this game
// add to the engine" had to put describe().scene, render.post and modules side by side.

const affects = (e, slot, v) => {
  if (slot === 'scene') { const t = e._things?.byObj.get(v); return t ? [`engine.thing('${t.id}')`, `save tier ${e._things?.tier(t)}`] : ['scene']; }
  if (slot === 'light') return ["budget 'lights'", ...(v.castShadow ? ["budget 'shadowLights'", 'idle shadow redraw rule'] : [])];
  return [`engine.${v.name}`, `type ${v.type}`, ...(v.provides ?? []).map(s => `provides ${s}`)];
};

/** @param {any} e */
export function describeSlots(e) {
  const rows = [];
  for (const o of e.scene.children) { const en = e._things?.byObj.get(o); if (en?.owner === 'game' && !o.isLight)
    rows.push({ slot: 'scene', plugged: o.name || o.type, file: en.at ?? 'scene.add / engine.add', on: true, affects: affects(e, 'scene', o) }); }
  for (const h of e.gfx.post?._list ?? [])
    rows.push({ slot: 'post', plugged: h.name, file: 'engine.gfx.post.add', on: h.enabled, affects: [`picture: post chain ${h.slot} slot, ${h.name}`] });
  for (const m of e._modules.values())
    rows.push({ slot: 'module', plugged: m.name, file: 'engine.use', on: true, affects: affects(e, 'module', m) });
  for (const l of e._gameLights?.list() ?? [])
    rows.push({ slot: 'light', plugged: l.name || l.type, file: e._things?.entryOf(l)?.[0]?.at ?? 'scene.add', on: true, affects: affects(e, 'light', l) });
  return rows;
}
