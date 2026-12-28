// Level nodes that become world records: nodes tagged with the custom property template or id (Blender -> glTF extras -> userData) leave the level root
// and are placed as authored records `<level>/<node>` once the level is processed. Created per level module by levelNodes(e, ctx, getRoot, getCurrent).
import * as THREE from 'three/webgpu';
import { warnOnce, fmt } from '../../core/base/validate.js';
import { codedError } from '../../core/base/errorHints.js';

const STRINGS_DEV = {
  noWorld: '[level] nodes with the custom property template or id become world records: install world() (the openWorld() preset has it); until then they stay in the level as plain scenery (ground, collision, rays like any node)',
  noContent: 'level node {id} has the custom property template: install content() and define the template in content/templates.js',
  clash: 'level node id "{id}" is already used by other data (kind {kind}): rename the node in Blender',
  notLoaded: 'level node {id}: its level is not loaded (a record of another level is built only on that level)',
};

export const MARKER_RE = /^(spawn|spawn_.*|npc_.*|trigger_.*|marker_.*)$/i;

/** @param {any} e engine  @param {any} ctx the level module's ctx  @param {() => any} getRoot current level root  @param {() => string | null} getCurrent current level path / name */
export function levelNodes(e, ctx, getRoot, getCurrent) {
  const nodes = new Map();   // record id -> node object (levelNode records)
  let presented = null;
  /**
   * Nodes tagged with the custom property template or id (Blender custom property -> glTF extras -> userData): taken out of the level root, world transform
   * kept. Records them in taken: the level being prepared holds its own list, the live one is untouched
   */
  function take(root, taken) {
    const walk = o => {
      const children = o.children.slice();
      for (let index = 0; index < children.length; index++) {
        const c = children[index];
        if ((c.userData?.template == null && c.userData?.id == null) || MARKER_RE.test(c.name)) { walk(c); continue; }
        // without world() there is nowhere to put the record: leave the node as part of the level (a game that never uses records still sees its
        // whole scene) and say how to turn it into a record, instead of removing it and dropping it later
        if (!e.world) { warnOnce(STRINGS_DEV.noWorld); continue; }
        // Keep local pose and authored flags untouched until the level actually owns the node.
        taken.push({ node: c, parent: o, index, world: c.matrixWorld.clone() });
        c.removeFromParent();
      }
    };
    walk(root);
  }
  /** Undo take, for a code-built scene that will not become the level: it is the caller's, and may be loaded again */
  function giveBack(taken) {
    for (const { node, parent, index } of taken) {
      parent.add(node);
      const children = parent.children;
      const current = children.indexOf(node);
      if (current > index) {
        children.splice(current, 1);
        children.splice(index, 0, node);
      }
    }
  }
  /** The name in node ids `<level>/<node>`: the level file name without folders and extension; a code-built scene uses its root name */
  const levelName = (current, root) => {
    if (!current) return root?.name || 'level';
    const f = String(current), base = f.slice(Math.max(f.lastIndexOf('/'), f.lastIndexOf('\\')) + 1), dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(0, dot) : base;
  };
  const OWN = ['template', 'id', 'name', 'hlod'];   // userData keys that are not record fields (three's glTF loader keeps the node name in userData.name)
  /** What place would refuse, asked before the commit so a level that cannot place its records never replaces the old one */
  function check(taken, current, root) {
    const level = levelName(current, root);
    for (const { node: o } of taken) {
      const id = `${level}/${o.name}`, tpl = o.userData.template;
      if (tpl != null) {
        if (!e.content) throw codedError('level-node', fmt(STRINGS_DEV.noContent, { id }));
        e.content.template(tpl);   // throws, naming the templates there are
      } else {
        const kind = e.world.get(id)?.kind;
        if (kind && kind !== 'levelNode') throw codedError('level-node', fmt(STRINGS_DEV.clash, { id, kind }));
      }
    }
  }
  /** Taken nodes -> authored world records, id `<level>/<node>`: a template instance (custom property template) or the node itself (custom property id) */
  function place(taken, addUndo) {
    if (!taken.length) return;   // also without world(): take left the nodes in the level
    const level = levelName(getCurrent(), getRoot()), zone = e.world.zone;
    for (const { node: o, world } of taken) {
      world.decompose(o.position, o.quaternion, o.scale);
      o.userData.hlod = false;   // the record owns its model, never a merged far proxy
      const id = `${level}/${o.name}`, ud = o.userData, node = o.name, { x, y, z } = o.position;
      const fields = Object.fromEntries(Object.entries(ud).filter(([k, v]) => !OWN.includes(k) && (v == null || typeof v !== 'object' || Array.isArray(v) || v.constructor === Object)));
      if (ud.template != null) {
        if (!e.content) throw codedError('level-node', fmt(STRINGS_DEV.noContent, { id }));
        const yaw = new THREE.Euler().setFromQuaternion(o.quaternion, 'YXZ').y, state = Object.keys(e.content.template(ud.template).state ?? {});
        const own = Object.fromEntries(Object.entries(fields).filter(([k]) => state.includes(k)));
        e.content.placeNode({ template: ud.template, id, x, z, floor: y, ...(yaw && { rot: yaw }), ...(o.scale.x !== 1 && { scale: o.scale.x }), ...own }, zone, { level, node }, addUndo);
      } else {
        presentNodes();
        nodes.set(id, o);
        const rec = e.world.add({ ...fields, id, kind: 'levelNode', position: { x, y, z }, ...(zone != null && { zone }), level, node }, { initial: true })?.get();
        if (rec && rec.kind !== 'levelNode') throw codedError('level-node', fmt(STRINGS_DEV.clash, { id, kind: rec.kind }));
      }
      e.world.setOrigin(id, { level, node });
    }
  }
  /**
   * Level markers trigger_<tag> -> trigger zone records `<level>/trigger_<tag>` (kind 'trigger', tag = the part after trigger_): the zone is centered on the marker, shaped by
   * its custom properties shape / size / radius / height (the marker's scale otherwise: box [2sx, 2sy, 2sz], matching Blender's default cube empty) and may carry once /
   * cooldown / occupancy. Authored records (initial): the save keeps only their state. Without triggers() there is nothing to run them: no record
   */
  function placeTriggers(markers) {
    if (!e.world || !e.triggers) return;
    const level = levelName(getCurrent(), getRoot()), zone = e.world.zone;
    for (const m of Object.values(markers)) {
      if (!/^trigger_/i.test(m.name)) continue;
      const u = m.userData || {}, s = m.scale, shape = u.shape || 'box';
      const size = u.size || [2 * Math.abs(s.x), 2 * Math.abs(s.y), 2 * Math.abs(s.z)];
      const height = u.height ?? 2 * Math.abs(s.y);
      // box / cylinder y is the bottom and the marker is the center: the zone sits half its height lower than the record
      const half = shape === 'box' ? size[1] / 2 : shape === 'cylinder' ? height / 2 : 0;
      const trigger = { shape, size, radius: u.radius ?? Math.max(Math.abs(s.x), Math.abs(s.z)), height, rotation: new THREE.Euler().setFromQuaternion(m.quaternion, 'YXZ').y,
        offset: [0, -half, 0], tag: m.name.slice(8), ...Object.fromEntries(['once', 'cooldown', 'occupancy'].filter(k => u[k] != null).map(k => [k, u[k]])) };
      const id = `${level}/${m.name}`;
      const rec = e.world.add({ id, kind: 'trigger', position: { x: m.position.x, y: m.position.y, z: m.position.z }, ...(zone != null && { zone }), trigger }, { initial: true })?.get();
      if (rec && rec.kind !== 'trigger') throw codedError('level-node', fmt(STRINGS_DEV.clash, { id, kind: rec.kind }));
      e.world.setOrigin(id, { level, node: m.name });
    }
  }
  /** How a level node record looks: the node itself (detached while far or on another level, rebuilt from the same object) */
  function presentNodes() {
    if (presented) return;
    presented = ctx.track(e.world.define('levelNode', { present: {
      build(rec) {
        const o = nodes.get(rec.id);
        if (!o) throw codedError('level-node', fmt(STRINGS_DEV.notLoaded, { id: rec.id }));
        if (e.rays) o.userData.unstatic = e.rays.addStatic(o);
        return o;
      },
      dispose(rec, o) { o.userData.unstatic?.remove(); o.removeFromParent(); },
    } }));
  }
  const clear = () => { nodes.clear(); };
  return { take, giveBack, check, place, placeTriggers, clear };
}
