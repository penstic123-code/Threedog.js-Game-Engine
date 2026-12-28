// A successful tool exit alone does not mean a usable binary glTF was written.
// Inspect the container and JSON without reading a potentially very large BIN into JS.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

export function isValidGlbFile(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd);
    const read = (length, position) => {
      const bytes = Buffer.alloc(length);
      if (readSync(fd, bytes, 0, length, position) !== length) throw Error('Short GLB read');
      return bytes;
    };
    const header = read(12, 0);
    if (header.readUInt32LE() !== 0x46546c67 || header.readUInt32LE(4) !== 2 || header.readUInt32LE(8) !== size) return false;
    let doc, binary;
    for (let offset = 12; offset < size;) {
      const chunk = read(8, offset), n = chunk.readUInt32LE(), type = chunk.readUInt32LE(4);
      if ((n % 4) || offset + 8 + n > size) return false;
      if (offset === 12) {
        if (type !== 0x4e4f534a) return false;
        doc = JSON.parse(read(n, offset + 8).toString('utf8'));
        if (doc?.asset?.version !== '2.0') return false;
      } else if (type === 0x4e4f534a) return false;
      else if (type === 0x004e4942) {
        if (binary !== undefined) return false;
        binary = n;
      }
      offset += 8 + n;
    }
    if (!doc) return false;
    const buffer = doc.buffers?.[0];
    if (buffer && !buffer.uri && (!(buffer.byteLength > 0) || binary === undefined ||
        buffer.byteLength > binary || buffer.byteLength + 3 < binary)) return false;
    return (doc.bufferViews ?? []).every(v => (v.byteOffset ?? 0) >= 0 && v.byteLength > 0 &&
      (v.byteOffset ?? 0) + v.byteLength <= doc.buffers?.[v.buffer]?.byteLength);
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// Distinct source formats share art/models. A cached export cannot belong to two sources.
export function conflictingSources(dir, files, otherFolder, otherExt) {
  const folder = join(dir, 'art', otherFolder);
  const key = f => basename(f, extname(f)).toLowerCase();
  const used = new Set(existsSync(folder) ? readdirSync(folder).filter(f => extname(f).toLowerCase() === otherExt).map(key) : []);
  for (const f of files) {
    if (used.has(key(f))) {
      console.error(`Conflicting model sources for art/models/${key(f)}.glb. Give each source a unique name first.`);
      return true;
    }
    used.add(key(f));
  }
  return false;
}
