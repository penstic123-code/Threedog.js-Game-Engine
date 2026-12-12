// Decompress bytes with the platform's DecompressionStream (browsers and Node 18+, so it also runs in workers and tests).
// 'deflate' is zlib framing (PNG IDAT chunks, Tiled "zlib" layer data), 'gzip' is gzip framing.
/** @param {Uint8Array} bytes @param {'deflate' | 'gzip'} [format] @returns {Promise<Uint8Array>} */
export async function inflate(bytes, format = 'deflate') {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
