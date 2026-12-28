// The characters module owns seat prompts and rider restoration. A physics-only
// installation has no vehicle records, action writes or rider update callbacks.
import { Vector3 } from 'three/webgpu';
import { addVehicle } from './seat.js';


/** @internal */
export function bindRides(e, ctx) {
  const rider = actor => (actor ? e.control.characterOf(actor) : null) ?? e.players.local?.character;
  const car = rec => e.rigid?.vehicles.find(v => v.id === rec.vehicle);
  const interact = {
    label: (rec, { actor }) => e.i18n.t(rider(actor)?.vehicle === car(rec) ? 'vehicle.exit' : 'vehicle.enter'),
    enabled: (rec, { actor }) => {
      const v = car(rec), r = rider(actor);
      return !!v && !!r && (r.vehicle === v || !v.driver || v.passengers.length < v.seats - 1);
    },
    onUse: (rec, { actor }) => {
      const v = car(rec), r = rider(actor);
      if (r && v) return r.vehicle === v ? r.exit() : r.enter(v);
    },
  };
  const active = new Set();
  function bind(v, radius) {
    const p = new Vector3(), id = v.seatId;
    let record, book;
    const binding = {
      offer() {
        if (e.world.get(id)) return;
        e.ops.allow(() => e.world.add({ id, kind: 'vehicle', vehicle: v.id, position: v.mesh.getWorldPosition(p),
          interact: { radius: radius } }, { save: false }));
        record = e.world.get(id);
      },
      sync() {
        if (!record || e.world.get(id) !== record) return;
        v.mesh.getWorldPosition(p);
        const at = record.position;
        if (p.x !== at.x || p.y !== at.y || p.z !== at.z) e.ops.allow(() => e.world.move(id, p));
      },
      remove(destroy = true) {
        if (!active.delete(binding)) return;
        e.ops.allow(() => {
          for (const passenger of [...v.passengers]) passenger.exit({ force: true });
          v.driver?.exit({ force: true });
          if (record && e.world.get(id) === record) e.world.remove(id);
        });
        if (destroy) v.gone = true;
        book?.remove();
      },
    };
    active.add(binding);
    try {
      binding.offer();
      book = e.ops.allow(() => addVehicle(e, v));
    } catch (err) { binding.remove(false); throw err; }
    return binding;
  }
  let installed = false, observer;
  ctx.track({ remove() { observer?.remove(); } });
  function connect() {
    const rigid = e.rigid;
    if (!rigid) return;
    if (!installed) {
      ctx.track(e.world.define('vehicle', { parts: { interact } }));
      ctx.track(e.events.on('world:load', () => { for (const b of active) b.offer(); }));
      installed = true;
    }
    observer?.remove();
    observer = rigid.observeVehicles(bind);
  }
  ctx.feeds('rigid', connect);
  connect();
}
