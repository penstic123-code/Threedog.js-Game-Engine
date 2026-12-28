// glTF permits unsigned byte indices. Both raster and acceleration structures
// read one shared GPU buffer. Keep Three's source layout intact, and widen
// only the upload to the existing uint32 path (including partial writes).
export function indexFormat(array) {
  if (array instanceof Uint16Array) return 'uint16';
  if (array instanceof Uint32Array || array instanceof Uint8Array) return 'uint32';
  return null;
}

export function validIndex(a) {
  return a.itemSize === 1 && !a.normalized && !a.isInterleavedBufferAttribute &&
    !a.isInstancedBufferAttribute && !!indexFormat(a.array) && a.count === a.array.length;
}

export const indexUpload = array => array instanceof Uint8Array ? new Uint32Array(array) : array;
export const indexReadback = buffer => new Uint8Array(new Uint32Array(buffer)).buffer;
