// Numeric sources are shared by rendering and optional audio. A reader never installs a device.
const sources = new WeakMap();
export function measuresOf(e) {
  let values = sources.get(e);
  if (!values) sources.set(e, values = new Map());
  return values;
}
export function defineMeasure(e, name, read) {
  const values = measuresOf(e);
  values.set(name, read);
  return { remove() { if (values.get(name) === read) values.delete(name); } };
}
