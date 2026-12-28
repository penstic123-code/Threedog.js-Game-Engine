// Vehicle seating and riding methods mixed into Character.prototype.
import { seatsOf } from './seat.js';
import { rideCamera } from './rideCamera.js';
import { detach } from './movers/support.js';
import { warnOnce } from '../../core/base/validate.js';
import { coded } from '../../core/base/errorHints.js';

/** A driver can lose possession while still seated. Exit and unbinding release the same controls.
 * @param {any} character the seat's occupant
 */
export function releaseRideControls(character) {
  const keys = character._driveCtx, camera = character._rideCam;
  character._driveCtx = character._rideCam = null;
  try { keys?.remove(); } finally { camera?.remove(); }
}

export const characterRide = {
  /**
   * Enter a vehicle: rigid.addWheeled's car or any object with the vehicle contract (vehicle.contract.js: seatPosition / exitPosition / speed / drive /
   * driver / object, optional seats / hideDriver), so a game's own boat or mount needs no rigid module. Takes the driver seat when free, else a free
   * passenger seat (vehicle.seats, default 1; this.seat says which, 0 = driver). Stops walking; hidden unless vehicle.hideDriver is false; the camera
   * of a vehicle that declares one (vehicle.camera) is added while riding. No-op when every seat is taken
   */
  enter(vehicle) {
    if (this.vehicle || this.limp) return;
    const ride = vehicle.passengers ??= [];
    let seat = 0;
    if (vehicle.driver) {
      const taken = new Set(ride.map(c => c.seat));
      for (seat = 1; seat < (vehicle.seats ?? 1) && taken.has(seat); seat++);
      if (seat >= (vehicle.seats ?? 1)) return;
    }
    this._sit(vehicle, seat);
  },

  /** @internal Why it cannot go back to this seat, or null (it may be there already). Undo of a placement that ended a ride asks this first */
  seatProblem({ vehicle, seat }) {
    if (this.vehicle === vehicle && this.seat === seat) return null;
    if (vehicle.gone || !vehicle.object.parent) {
      return `character '${this.id}': the vehicle it sat in is gone, so it cannot go back to its seat`;
    }
    if (this.vehicle) return `character '${this.id}': it sits in another vehicle now. exit() first`;
    if (this.limp) return `character '${this.id}': it is a ragdoll now. remove() it first`;
    const taken = seat === 0 ? vehicle.driver : vehicle.passengers.some(c => c.seat === seat);
    return taken ? `character '${this.id}': seat ${seat} is taken now` : null;
  },

  /** @internal Back on the seat a placement took it from; seatProblem said it can */
  backInSeat({ vehicle, seat }) {
    if (this.vehicle) return;
    this._sit(vehicle, seat);
  },

  /**
   * @internal Driving: brake lives in the 'vehicle' context. Seats read the one global context stack (inputSeat.js), so any keys-driven driver pushes it
   * (pass: true, the others keep their keys). Also called when the keys take the character (player.js): a save can seat a player before they do
   */
  _driveKeys() {
    const e = this.engine;
    if (this._ride?.seat === 0 && !this._driveCtx && (e.players.local?.character === this || this._pedal)) this._driveCtx = e.input.pushOwn('vehicle', { pass: true });
  },

  /** @internal Take this seat: enter chose it, or an undo names it */
  _sit(vehicle, seat) {
    const e = this.engine;
    e.control?.endTasks(this, 'seated');
    this._moving?.leave?.();
    detach(this);   // the seat places it from now on: a platform it stood on must not carry it off the seat
    this._ride = { rider: this, vehicle, id: vehicle.id ?? null, seat, pedal: false };
    const book = seatsOf(e);
    book.rides.add(this._ride);
    if (vehicle.id != null) book.vehicles.add(vehicle);
    this.root.position.copy(vehicle.seatPosition(seat));   // the record says the seat at once, not on the next step
    this._writeSeat(this._ride.id, seat);
    if (seat === 0) vehicle.driver = this;
    else vehicle.passengers.push(this);
    this._driveKeys();
    if (e.players.local?.character === this && !e.input.keysOf('brake').length) {
      warnOnce(coded(
        'input-keys',
        "the player drives without a brake key: no module binds one by itself. engine.input.bind(presets.bindings.brake) (B / gamepad LT) or engine.input.bind('brake', ['KeyX'])",
      ));
    }
    this.root.visible = vehicle.hideDriver === false;
    this.velocity.set(0, 0);
    this.vy = 0;
    this.swimming = false;
    this.state = this.stateMark = 'drive';
    this._store();
    // a vehicle that declares its own camera (vehicle.camera: followRig options) gets one while the local player rides it; otherwise the player's camera follows the body along
    if (e.players.local?.character === this) this._rideCam = rideCamera(e, e.players.local, vehicle);
    e.events.emit('vehicle:enter', { character: this, vehicle });
  },

  /** @internal The relation's half in the record, saved with it. A load writes nothing: recordId is null while it places */
  _writeSeat(vehicle, seat) {
    const id = this.recordId;
    if (id) this.engine.ops.allow(() => this.engine.world.set(id, { vehicle, seat }));
  },

  /** @internal The first exit the vehicle offers that a body of this size can stand on, or null. Without collision nothing can say no */
  _exitSpot(v, seat) {
    for (let n = 0; n < 8; n++) {   // bounded: a vehicle with one exit answers the same point for every n
      const p = v.exitPosition(seat, n);
      if (!p) return null;
      if (this.engine.colliders?.walkableAt(p.x, p.z, this.radius, p.y, this.passes) ?? true) return p;
    }
    return null;
  },

  /** @internal Detach the live body. Only a gameplay exit changes the record and places the rider outside. */
  _leaveSeat() {
    const { vehicle: v, seat } = this._ride;
    if (seat === 0) {
      v.drive(0, 0, 1);
      v.driver = null;
    } else {
      v.passengers.splice(v.passengers.indexOf(this), 1);
    }
    seatsOf(this.engine).rides.delete(this._ride);
    this._ride = null;
    releaseRideControls(this);
    this.root.quaternion.identity();
    this.root.rotation.y = this.facing;
    this.root.visible = true;
    this.state = this.stateMark = 'idle';
  },

  /**
   * Exit: step out at the first exit the vehicle offers that is walkable, camera returns to the character. With none it refuses and the rider stays seated.
   * force: true gets out anyway, at the first exit: the vehicle is going, or the rider is being placed elsewhere.
   * @param {{ force?: boolean }} [o]
   * @returns {boolean} whether it got out
   */
  exit({ force = false } = {}) {
    const v = this.vehicle;
    const e = this.engine;
    if (!v) return false;
    const seat = this.seat;
    const at = this._exitSpot(v, seat) ?? (force ? v.exitPosition(seat) : null);
    if (!at) return false;
    this._leaveSeat();
    this._writeSeat(null, null);
    this._place(at);
    this.grounded = true;
    e.events.emit('vehicle:exit', { character: this, vehicle: v });
    return true;
  },
};
