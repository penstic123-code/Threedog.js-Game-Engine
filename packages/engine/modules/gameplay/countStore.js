// A game can keep its existing save part as the only owner of plain item quantities.
// Resolve on access: loading that part can replace the entire record.
import { codedError } from '../../core/base/errorHints.js';
import { isPlainObject } from '../../core/base/util.js';

const bad = (id, why) => { throw codedError('container', `inventory.of('${id}'): counts ${why}`); };
export const validCountId = id => typeof id === 'string' && id.length > 0 && !id.includes('#') && id !== '__proto__';

export class CountStore {
  constructor(box, read) {
    this.box = box;
    this.read = read;
    if (typeof read !== 'function') bad(box.id, 'must be a function returning a writable object, e.g. () => state.bag');
    const data = this.get();
    if (this.read() !== data) bad(box.id, 'must return the same writable record between loads, not a copy');
    for (const c of box.inv._containers.map.values()) {
      if (c !== box && c._counts?.read() === data) bad(box.id, `already belong to '${c.id}'. Use one container per record.`);
    }
  }

  record() {
    const data = this.read();
    if (!isPlainObject(data) || !Object.isExtensible(data)) bad(this.box.id, 'must return an extensible plain object of item quantities');
    return data;
  }

  count(id, data = this.record()) {
    const d = Object.getOwnPropertyDescriptor(data, id);
    if (!d) return 0;
    if (!validCountId(id) || !d.enumerable || !d.configurable || !d.writable || !Number.isSafeInteger(d.value) || d.value < 0)
      bad(this.box.id, `need writable item IDs and non-negative safe integers. Check '${String(id)}'.`);
    return d.value;
  }

  get() {
    const data = this.record();
    for (const id of Reflect.ownKeys(data)) this.count(id, data);
    return data;
  }

  entry(id, data = this.record()) {
    const count = this.count(id, data);
    return count ? { id, key: id, count, data: undefined, sig: '' } : null;
  }

  entries() {
    const data = this.record(), rows = [];
    for (const id of Reflect.ownKeys(data)) {
      const row = this.entry(id, data);
      if (row) rows.push(row);
    }
    return rows;
  }

  change(id, by) {
    const data = this.record();
    if (!validCountId(id)) bad(this.box.id, 'require a plain item id without # or __proto__');
    const next = this.count(id, data) + by;
    if (!Number.isSafeInteger(next) || next < 0) bad(this.box.id, 'must stay within non-negative safe integers');
    data[id] = next;
  }

  checkOwner(owners, data = this.read()) {
    if (owners.has(data)) bad(this.box.id, `already belong to '${owners.get(data)}'. Use one container per record.`);
  }

  // Network snapshots must represent every piece before replacing any of the game data.
  stage(rows, owners) {
    if (!Array.isArray(rows)) bad(this.box.id, 'need an array of plain inventory entries');
    const data = this.get();
    this.checkOwner(owners, data);
    owners.set(data, this.box.id);
    const next = Object.create(null);
    for (const row of rows) {
      if (!validCountId(row?.id) || row.data !== undefined || (row.key !== undefined && row.key !== row.id) ||
          !Number.isSafeInteger(row.count) || row.count <= 0 || Object.hasOwn(next, row.id))
        bad(this.box.id, 'only support one plain quantity per item. Use a regular container for per-piece data.');
      next[row.id] = row.count;
    }
    return () => this.restore(next, data);
  }

  restore(next, data = this.get()) {
    for (const id of Object.keys(data)) if (!Object.hasOwn(next, id)) delete data[id];
    Object.assign(data, next);
  }

  checkSave(rows) {
    if (rows?.length) bad(this.box.id, 'have a separate save owner. Migrate existing inventory entries before binding.');
  }
}
