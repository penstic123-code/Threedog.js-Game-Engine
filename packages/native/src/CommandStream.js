// 命令流：一个 render pass / compute 组里的所有绘制、dispatch、uniform 写入，先编码进这一块共享的 Uint32Array，
// flush 时一次 native.executeStream(buf, wordCount) 跨界，原生侧（addon/commands.cpp executeStream）逐条解码、走 NVRHI。
// 渲染图执行器将来也往这里写：新增一种命令 = 这里加编码方法 + commands.cpp 加解码分支，两边的操作码表要一致。
//
// 编码：32 位字，所有数值（id、计数、偏移）都是 u32；浮点（视口）按位存成 f32；有符号（scissor）存成 i32 的位。
// 每条命令 = [op, 参数...]，长度由 op 和头里的计数决定，没有分隔符。
//   VIEWPORT   1  x y w h                          (f32 x4)  设置 pass 当前视口
//   SCISSOR    2  x y w h                          (i32 x4)
//   BEGIN_OCC  3  index                            遮挡查询开始
//   END_OCC    4  index
//   DRAW       5  flags pso count instances first firstInstance arraySlice indexBuf vbCount bindCount
//                 [vpX vpY vpW vpH (f32)，flags&4]  vbIds[vbCount]  bindIds[bindCount]
//   DRAW_INDIRECT 6 flags pso indirectBuf indirectOffset arraySlice indexBuf vbCount bindCount  vbIds  bindIds
//        flags: bit0 有索引, bit1 索引为 u16(否则 u32), bit2 带 viewport, bit3 用 arraySlice, bit4 用 firstInstance
//        bindIds 是各 bind group 的原生句柄依次拼接（uniform 句柄在原生侧按当前内容上传）
//   UNIFORM    7  id byteLength  payload[ceil(byteLength/4)]   把 payload 整块写进 uniform 缓冲的影子数据（偏移 0）
//   DISPATCH   8  pso gx gy gz indirectBuf(0=无) bindCount  bindIds
//        indirectBuf 非 0 时 gx/gy/gz 只是占位，用该缓冲偏移 0 做间接 dispatch
//   PATCH      9  groupCount patchCount matCount  [dst src]*groupCount  [group kind byteOffset]*patchCount  矩阵(f64 x16 = 32 字)*matCount
//        把每对 src uniform 缓冲的影子数据整块拷进 dst，再往第 group 对的 dst 按 kind 写：1 世界矩阵 mat4、2 法线矩阵（mat3，三列各补一个 float）、
//        3 世界位置 vec3、4 第二个矩阵（velocity 的上一帧模型矩阵）mat4；第一个矩阵是 matrixWorld（three 的 f64），照 three 的运算顺序算，最后转 f32
//        （src/scene/records.js 用）
//   DRAW_LIST 10  count [template firstInstance instances (sections<<16 | flags | matCount)
//                       [offset vertices [firstInstance instances offset vertices]*] [sourceIds matrices]]*
//        template is a word offset into the renderer's immutable templates:
//        [groupCount patchCount dstIds patches DRAW]. Only per-view inputs
//        go into the stream. A zero matCount submits an unpatched template.
//   DRAW_SPAN 11 count offset words   a stored slice of ordinary DRAW_LIST
//        entries in the same bank. Only the current projection is dynamic.
//        Bit 31 of count allows exact instance and vertex windows in the slice.
//
// 语义：流按顺序执行，UNIFORM 先于它后面的 DRAW/DISPATCH 生效，所以同一个 uniform 缓冲在一个 pass 里改多次也各自对。
// 绘制类命令只能在 render pass 里执行，DISPATCH 在 pass 外或里都行；UNIFORM 随处可以。
// 缓冲只增不减（满了翻倍），整个渲染器生命周期只有一块，不逐帧分配。

const CMD = {
  VIEWPORT: 1, SCISSOR: 2, BEGIN_OCC: 3, END_OCC: 4, DRAW: 5, DRAW_INDIRECT: 6, UNIFORM: 7, DISPATCH: 8, PATCH: 9, DRAW_LIST: 10, DRAW_SPAN: 11, PROJECTED: 12,
};

export const DRAW_INDEXED = 1, DRAW_INDEX16 = 2, DRAW_VIEWPORT = 4, DRAW_SLICE = 8, DRAW_FIRST_INSTANCE = 16;
const EMPTY_IDS = new Uint32Array(0), DIRECT = { patches: EMPTY_IDS }, NO_HEADS = Object.freeze([]);
const MIN_TEMPLATE_WORDS = 1 << 20;

// Both a recorded draw and a backend bind group can consist entirely of
// uniform buffers. Null marks that layout until the next explicit rebuild.
export function textureGenerationValid(entry, backend) {
  return entry.reallocGen === backend._texReallocGen || entry.reallocGen === null;
}

function sameIds(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) return false;
  return true;
}

// Draw sources can alternate in depth order. Store only immutable handles,
// sharing the snapshot across members of the same representative.
function sourceSnapshot(slot) {
  if (!sameIds(slot.spanSource, slot.ids)) slot.spanSource = slot.ids.slice();
  return slot.spanSource;
}

export function canProjectSpan(stream, count) {
  return stream.projectedSpans && count >= 16;
}

export function matchesSpanHeader(stream, span, count, ids, temporal) {
  return span && !span.projected && span.temporal === temporal && span.epoch === stream.templateEpoch &&
    span.count === count && sameIds(span.ids, ids);
}

// One membership check for both paths. RecordTable can do it alongside
// live draw checks. Temporal work validates afterwards, since evaluating
// history can change a packet. A partial match is never submitted.
export function matchesSpanMember(span, rec, j, gather, first) {
  const p = rec.packet;
  if (rec.span !== span || rec.projection !== rec.modelSlot || p.templateEpoch !== span.epoch ||
      rec.spanTemplate !== p.template) return false;
  if (!span.projected) return rec.ordinal === j && (span.ids !== null || sameIds(rec.spanSource, rec.slot.ids));
  if (rec.window || !gather.orderVersion || first < 0 || first + j >= gather.lastCount ||
      rec.modelSlot !== gather.slots[gather.outIdx[first + j]]) return false;
  const sources = span.sources;
  if (!sources) return true;
  if (!j) sources.fill(null);
  const col = rec.spanColumn, live = rec.slot.ids;
  if (live.length !== span.width) return false;
  if (sources[col] === null) sources[col] = live;
  else if (sources[col] !== live) return false;
  return true;
}

function sameModel(world, previous) {
  if (world === previous) return true;
  for (let i = 0; i < 16; ++i) if (!Object.is(world[i], previous[i])) return false;
  return true;
}

export function matchesDraw(draw, flags, pso, count, first, indexBuf, vb, groups, bindings) {
  if ((draw[1] & ~DRAW_FIRST_INSTANCE) !== flags || draw[2] !== pso || draw[3] !== count ||
      draw[5] !== first || draw[8] !== indexBuf || draw[9] !== vb.length || draw[10] !== bindings) return false;
  let k = 11;
  for (let j = 0; j < vb.length; j++) if (draw[k++] !== vb[j]) return false;
  for (let g = 0; g < groups.length; g++) {
    const ids = groups[g];
    for (let j = 0; j < ids.length; j++) if (draw[k++] !== ids[j]) return false;
  }
  return true;
}

// A cached DRAW may have been captured under a different camera or with
// culling disabled. Replace both fields, including the full-span case.
export function setRecordInstances(draw, first, count) {
  draw[1] = first ? draw[1] | DRAW_FIRST_INSTANCE : draw[1] & ~DRAW_FIRST_INSTANCE;
  draw[4] = count;
  draw[6] = first;
}

// DRAW_LIST bit 8 replaces the inline f64 matrix by a C++ projection slot.
// Bit 9 means the previous transform was bit-identical to that same model.
const MODEL_SLOT = 0x100, STILL = 0x200;

export class CommandStream {
  constructor(native, words = 1 << 16) {
    this.native = native;
    this._alloc(words);
    this.pos = 0;
    // 自上次 flush 起是否写过 draw/dispatch：只有 UNIFORM 时可以跨 pass 边界攒着，不必为它多跨一次界
    this.pendingGpu = false;
    // THREEDOG_NATIVE_DEBUG=1：每条 draw/dispatch 写完立刻 flush，同一个解码器单步，设备丢失时能定位到哪一条
    this.step = false;
    this.onPassAbandoned = null;
    this.onUniformRejected = null;
    this._uniformWrites = [];
    this.bank = native?.drawStoreCreate?.() ?? null;
    this.spans = !!this.bank && native.residentDrawSpans === true;
    this.rangeSpans = this.spans && native.residentRangeSpans === true;
    this.projectedSpans = this.spans && native.projectedDrawSpans === true;
    this.pendingScene = null;
    this.published = 0;
    this.templates = new Uint32Array(0);
    this.templateWords = 0;
    this.templateEpoch = 0;
    this.frameWords = 0;
    this.framed = false;
    this.listEnd = -1;
    this.listStart = 0;
    this.batchStats = { draws: 0, nonempty: 0, lists: 0, uploads: 0, maxLength: 0, matrices: 0, still: 0, inline: 0,
      spans: 0, spanDraws: 0, spanWords: 0, projected: 0 };
  }

  _alloc(words) {
    this.buf = new ArrayBuffer(words * 4);
    this.u32 = new Uint32Array(this.buf);
    this.i32 = new Int32Array(this.buf);
    this.f32 = new Float32Array(this.buf);
    this.view = new DataView(this.buf);
  }

  /** 保证还能再写 extra 个字 */
  reserve(extra) {
    const need = this.pos + extra;
    if (need <= this.u32.length) return;
    let cap = this.u32.length * 2;
    while (cap < need) cap *= 2;
    const old = this.u32, pos = this.pos;
    this._alloc(cap);
    this.u32.set(old.subarray(0, pos));
  }

  beginFrame() {
    this.framed = true;
    // Reclaim stale packets outside a pass. Size the budget to the last
    // frame's submitted descriptors, so a stable large scene never has
    // to re-upload the whole working set after crossing a fixed limit.
    const budget = Math.max(MIN_TEMPLATE_WORDS, 2 * this.frameWords);
    if (this.listEnd < 0 && this.templateWords > budget) {
      this.templateWords = this.published = 0;
      this.templateEpoch++;
      if (this.templates.length > 2 * budget) this.templates = EMPTY_IDS;
    }
    this.frameWords = 0;
  }

  /** 执行已编码的命令并清空。endPass=true 时随 endPass 一起交给原生（省一次跨界） */
  flush(endPass = false) {
    const n = this.pos, scene = this.pendingScene;
    const used = this.listEnd >= 0 ? this.templateWords : 0;
    this.pendingScene = null;
    this.pos = 0;
    this.pendingGpu = false;
    this.listEnd = -1;
    if (!endPass && !n) return;
    try {
      const run = endPass ? this.native.endPass : this.native.executeStream;
      if (used && this.bank) {
        // New packets form a suffix. Once accepted the staging area can
        // be overwritten without changing a single previously issued ID.
        run.call(this.native, this.u32, n, used > this.published ? this.templates : null, used,
          this.bank, this.published, scene);
        this.published = used;
      } else if (used) run.call(this.native, this.u32, n, this.templates, used);
      else run.call(this.native, this.u32, n);
    } catch (err) {
      // A rejected pass may have accepted any prefix. Never reuse it.
      this.discard(n);
      if (!endPass) this.onPassAbandoned?.();
      throw err;
    } finally {
      this._uniformWrites.length = 0;
    }
    if (!this.framed && this.templateWords > MIN_TEMPLATE_WORDS) {
      this.templateWords = this.published = 0;
      this.templateEpoch++;
    }
  }

  discard(n = this.pos) {
    this.pendingScene = null;
    this.pos = 0;
    this.pendingGpu = false;
    this.listEnd = -1;
    this.templateWords = this.published = 0;
    this.templateEpoch++;
    if (this._uniformWrites.length) this._recoverUniforms(n);
    this._uniformWrites.length = 0;
  }

  dispose() {
    this._uniformWrites.length = this.pos = 0;
    this.listEnd = -1;
    this.pendingGpu = false;
    if (this.bank) this.native.drawStoreRelease(this.bank);
    this.bank = this.pendingScene = null;
    this.templates = EMPTY_IDS;
    this.templateWords = this.published = 0;
    this.templateEpoch++;
  }

  viewport(x, y, w, h) {
    this.reserve(5);
    const p = this.pos;
    this.u32[p] = CMD.VIEWPORT;
    this.f32[p + 1] = x; this.f32[p + 2] = y; this.f32[p + 3] = w; this.f32[p + 4] = h;
    this.pos = p + 5;
  }

  scissor(x, y, w, h) {
    this.reserve(5);
    const p = this.pos;
    this.u32[p] = CMD.SCISSOR;
    this.i32[p + 1] = x | 0; this.i32[p + 2] = y | 0; this.i32[p + 3] = w | 0; this.i32[p + 4] = h | 0;
    this.pos = p + 5;
  }

  beginOcclusion(index) { this.reserve(2); this.u32[this.pos++] = CMD.BEGIN_OCC; this.u32[this.pos++] = index; }
  endOcclusion(index) { this.reserve(2); this.u32[this.pos++] = CMD.END_OCC; this.u32[this.pos++] = index; }

  /**
   * @param {number[]} vbIds 顶点缓冲句柄
   * @param {Uint32Array[]} groups 各 bind group 的句柄数组；overrideGroup>=0 时该组第 0 项换成 overrideId（多相机的相机索引缓冲）
   * @param {{x,y,z,w}|null} vp 单次 draw 的视口覆盖
   */
  draw(flags, pso, count, instances, first, firstInstance, slice, indexBuf, vp, vbIds, vbCount, groups, bindCount, overrideGroup, overrideId) {
    this.reserve(11 + (vp !== null ? 4 : 0) + vbCount + bindCount);
    this.pos = this._writeDraw(this.u32, this.pos, flags, pso, count, instances, first, firstInstance, slice, indexBuf, vp,
      vbIds, vbCount, groups, bindCount, overrideGroup, overrideId);
    this.pendingGpu = true;
    if (this.step) this.flush();
  }

  // Three has already refreshed bindings here (including custom nodes).
  // Compile once per actual PSO / geometry / binding layout. A new packet
  // never overwrites one which may still be referenced in a nested pass.
  direct(cache, flags, pso, count, instances, first, start, indexBuf, vb, groups, bindings, range) {
    let packet = cache.drawPacket;
    if (!packet || !matchesDraw(packet.draw, flags, pso, count, first, indexBuf, vb, groups, bindings)) {
      const draw = new Uint32Array(11 + vb.length + bindings);
      this._writeDraw(draw, 0, flags, pso, count, instances, first, 0, 0, indexBuf, null,
        vb, vb.length, groups, bindings, -1, 0);
      packet = cache.drawPacket = { draw, ids: EMPTY_IDS, cls: DIRECT, templateEpoch: -1, template: 0 };
    }
    setRecordInstances(packet.draw, start, instances);
    this.submit(packet, null, null, null, start, instances, range);
    return packet;
  }

  _writeDraw(u32, p, flags, pso, count, instances, first, firstInstance, slice, indexBuf, vp, vbIds, vbCount, groups, bindCount, overrideGroup, overrideId) {
    const hasVp = vp !== null;
    u32[p++] = CMD.DRAW;
    u32[p++] = flags | (hasVp ? DRAW_VIEWPORT : 0);
    u32[p++] = pso;
    u32[p++] = count;
    u32[p++] = instances;
    u32[p++] = first;
    u32[p++] = firstInstance;
    u32[p++] = slice;
    u32[p++] = indexBuf;
    u32[p++] = vbCount;
    u32[p++] = bindCount;
    if (hasVp) { const f = this.f32; f[p++] = vp.x; f[p++] = vp.y; f[p++] = vp.z; f[p++] = vp.w; }
    for (let k = 0; k < vbCount; k++) u32[p++] = vbIds[k];
    return this._writeGroups(p, groups, overrideGroup, overrideId, u32);
  }

  drawIndirect(flags, pso, indirectBuf, indirectOffset, indexBuf, vbIds, vbCount, groups, bindCount) {
    this.reserve(9 + vbCount + bindCount);
    const u32 = this.u32;
    let p = this.pos;
    u32[p++] = CMD.DRAW_INDIRECT;
    u32[p++] = flags;
    u32[p++] = pso;
    u32[p++] = indirectBuf;
    u32[p++] = indirectOffset;
    u32[p++] = 0;
    u32[p++] = indexBuf;
    u32[p++] = vbCount;
    u32[p++] = bindCount;
    for (let k = 0; k < vbCount; k++) u32[p++] = vbIds[k];
    p = this._writeGroups(p, groups, -1, 0);
    this.pos = p;
    this.pendingGpu = true;
    if (this.step) this.flush();
  }

  dispatch(pso, gx, gy, gz, indirectBuf, groups, bindCount) {
    this.reserve(7 + bindCount);
    const u32 = this.u32;
    let p = this.pos;
    u32[p++] = CMD.DISPATCH;
    u32[p++] = pso; u32[p++] = gx; u32[p++] = gy; u32[p++] = gz;
    u32[p++] = indirectBuf; u32[p++] = bindCount;
    p = this._writeGroups(p, groups, -1, 0);
    this.pos = p;
    this.pendingGpu = true;
    if (this.step) this.flush();
  }

  /** 把 data（TypedArray，一般是 Float32Array）整块写进 uniform 缓冲 id */
  uniform(id, data, owner = null) {
    const bytes = data.byteLength;
    const words = (bytes + 3) >> 2;
    this.reserve(3 + words);
    const p = this.pos;
    this.u32[p] = CMD.UNIFORM;
    this.u32[p + 1] = id;
    this.u32[p + 2] = bytes;
    // 同类型 TypedArray.set 是 memmove；其他类型按字节拷
    if (data instanceof Float32Array) this.f32.set(data, p + 3);
    else new Uint8Array(this.buf, (p + 3) * 4, bytes).set(new Uint8Array(data.buffer, data.byteOffset, bytes));
    this.pos = p + 3 + words;
    if (owner) this._uniformWrites.push(owner, p, bytes);
  }

  // Three already committed its values and cleared its dirty ranges. The
  // decoder may have stopped at any word. Restore the last writer of each
  // byte per live allocation, never retry a command or scan an invalid packet.
  _recoverUniforms(n) {
    const writes = this._uniformWrites, covered = new Map(), u = this.u32;
    for (let i = writes.length - 3; i >= 0; i -= 3) {
      const owner = writes[i], p = writes[i + 1], bytes = writes[i + 2];
      const start = covered.get(owner) ?? 0;
      if (bytes <= start || owner.id === undefined) continue;
      try {
        if (u[p] === CMD.UNIFORM && u[p + 1] === owner.id && u[p + 2] === bytes &&
            bytes <= owner.uniformCapacity && p + 3 + Math.ceil(bytes / 4) <= n && this.native?.writeBuffer) {
          // WriteBuffer on a uniform changes only the CPU shadow.
          this.native.writeBuffer(owner.id, start, new Uint8Array(this.buf, (p + 3) * 4 + start, bytes - start));
          covered.set(owner, bytes);
          continue;
        }
      } catch { /* preserve the original pass failure */ }
      covered.set(owner, Infinity);
      try { this.onUniformRejected?.(owner); } catch { /* likewise */ }
    }
  }

  /**
   * 捷径绘制（src/scene/records.js）：PATCH 后紧跟上次 three 原路径编出的 DRAW 字原样重放。
   * @param {Uint32Array} dst 本物体非共享 uniform 组的句柄  @param {Uint32Array} src 代表的同序句柄
   * @param {Int32Array} patches [组序号, 种类, 字节偏移]*
   * @param {number[]} world @param {number[]|null} previous Matrix4 elements
   * @param {Uint32Array} draw complete DRAW command
   */
  recordDraw(dst, src, patches, world, previous, draw) {
    const n = dst.length, np = patches.length / 3, matCount = previous === null ? 1 : 2;
    this.reserve(4 + n * 2 + patches.length + matCount * 32 + draw.length);
    const u32 = this.u32;
    let p = this.pos;
    u32[p++] = CMD.PATCH; u32[p++] = n; u32[p++] = np; u32[p++] = matCount;
    for (let i = 0; i < n; i++) { u32[p++] = dst[i]; u32[p++] = src[i]; }
    u32.set(patches, p); p += patches.length;
    // The stream is only four-byte aligned. Write doubles directly at either
    // alignment, without first packing a separate array and copying it again.
    const view = this.view;
    for (let i = 0; i < 16; i++, p += 2) view.setFloat64(p * 4, world[i], true);
    if (previous !== null) for (let i = 0; i < 16; i++, p += 2) view.setFloat64(p * 4, previous[i], true);
    u32.set(draw, p);
    this.pos = p + draw.length;
    this.pendingGpu = true;
  }

  _reserveBank(size) {
    const needed = this.templateWords + size - this.published;
    if (needed > this.templates.length) {
      const t = new Uint32Array(Math.max(4096, needed * 2));
      t.set(this.templates);
      this.templates = t;
    }
  }

  _storeTemplate(rec) {
    const ids = rec.ids, patches = rec.cls.patches, draw = rec.draw;
    let p = this.templateWords;
    const end = p + 2 + ids.length + patches.length + draw.length;
    this._reserveBank(end - p);
    rec.templateEpoch = this.templateEpoch;
    rec.template = p;
    rec.templateSize = end - p;
    p -= this.published;
    const t = this.templates;
    t[p++] = ids.length;
    t[p++] = patches.length / 3;
    t.set(ids, p); p += ids.length;
    t.set(patches, p); p += patches.length;
    t.set(draw, p);
    this.templateWords = end;
    this.batchStats.uploads++;
  }

  // Only consecutive submissions share a list. Every other stream write
  // advances pos, naturally preserving ordering with uploads and nested passes.
  submit(rec, src, world, previous, first, count, range, gather, object, checkedSlot) {
    if (rec.templateEpoch !== this.templateEpoch) this._storeTemplate(rec);
    this.frameWords += rec.templateSize;
    const matrices = world === null ? 0 : previous === null ? 1 : 2;
    const parts = range?.spans ?? 0;
    let slot = -1, flags = matrices;
    if (matrices && this.bank && gather?.db && (!this.pendingScene || this.pendingScene === gather.db.handle)) {
      slot = checkedSlot ?? gather.matrixSlot(object, world);
      if (slot >= 0) {
        this.pendingScene = gather.db.handle;
        this.batchStats.matrices++;
        flags |= MODEL_SLOT;
        if (previous !== null && sameModel(world, previous)) {
          flags |= STILL;
          this.batchStats.still++;
        }
      }
    }
    const dynamic = slot < 0 ? matrices * 32 : 1 + (matrices === 2 && !(flags & STILL) ? 32 : 0);
    this.reserve(6 + (parts ? parts * 4 - 2 : 0) + (matrices ? src.length : 0) + dynamic);
    const u32 = this.u32, stats = this.batchStats;
    let p = this.pos;
    if (p !== this.listEnd) {
      u32[p++] = CMD.DRAW_LIST;
      this.listStart = p;
      u32[p++] = 0;
      stats.lists++;
    }
    const length = ++u32[this.listStart];
    if (length > stats.maxLength) stats.maxLength = length;
    stats.draws += parts || 1;
    if (count > 0 && rec.draw[3] > 0) stats.nonempty += parts || 1;
    u32[p++] = rec.template;
    u32[p++] = first;
    u32[p++] = count;
    u32[p++] = flags | (parts << 16);
    if (parts) {
      const a = range.ranges, width = range.surface ? 4 : 2;
      for (let j = 0; j < parts * width; j += width) {
        if (j) { u32[p++] = a[j]; u32[p++] = a[j + 1]; }
        u32[p++] = width === 4 ? a[j + 2] : 0;
        u32[p++] = width === 4 ? a[j + 3] : rec.draw[3];
      }
    }
    if (matrices) {
      for (let j = 0; j < src.length; ++j) u32[p++] = src[j];
      const view = this.view;
      if (slot >= 0) u32[p++] = slot;
      else {
        stats.inline++;
        for (let j = 0; j < 16; ++j, p += 2) view.setFloat64(p * 4, world[j], true);
      }
      if (previous !== null && !(flags & STILL))
        for (let j = 0; j < 16; ++j, p += 2) view.setFloat64(p * 4, previous[j], true);
    }
    this.listEnd = this.pos = p;
    this.pendingGpu = true;
  }

  // Check before scanning a potential run, and again before touching history.
  canSubmitSpan(gather, temporal) {
    return this.spans && !!this.bank && !this.step && !!gather?.db?.handle &&
      (!temporal || this.native.residentVelocitySpans === true) &&
      (!this.pendingScene || this.pendingScene === gather.db.handle);
  }

  // Learn the exact output of submit() after two identical orderings. No
  // second packet encoder and no retained references to other scene objects.
  // A template epoch change invalidates the segment and all its members.
  submitSpan(records, n, ids, gather, previousFor = null, camera = null, first = -1, heads = NO_HEADS, checked = null) {
    const temporal = previousFor !== null;
    if (!this.canSubmitSpan(gather, temporal)) return false;
    // Committed from here. Three owns the history and reuses one scratch
    // matrix. Consume a mover before advancing it, never re-run a prefix.
    if (temporal) for (let i = 0; i < n; ++i) {
      const previous = previousFor(records[i], camera);
      if (sameModel(records[i].ro.object.matrixWorld.elements, previous)) continue;
      for (let j = 0; j < n; ++j) {
        const rec = records[j], o = rec.ro.object, world = o.matrixWorld.elements;
        const prior = j < i ? world : j === i ? previous : previousFor(rec, camera);
        const w = rec.window;
        this.submit(rec.packet, ids ?? rec.slot.ids, world, prior, w?.first ?? 0, w?.count ?? 1, w, gather, o, rec.modelSlot);
      }
      return true;
    }
    let span = records[0].span;
    let match = matchesSpanHeader(this, span, n, ids, temporal);
    if (temporal) checked = null;
    if (checked !== span) for (let j = 0; match && j < n; j++)
      match = matchesSpanMember(span, records[j], j, gather, first);
    if (match && span.offset >= 0) {
      this.reserve(4);
      this.pendingScene = gather.db.handle;
      this.listEnd = this.pos; // bank in use, next regular draw starts a fresh DRAW_LIST
      const u = this.u32;
      u[this.pos++] = CMD.DRAW_SPAN;
      u[this.pos++] = span.windows ? n | 0x80000000 : n;
      u[this.pos++] = span.offset;
      u[this.pos++] = span.words;
      this._spanStats(n, span.footprint, span.words - 4, temporal, span.draws, span.nonempty);
      return true;
    }
    if (!match && first >= 0 && canProjectSpan(this, n) &&
        this._projected(records, n, ids, gather, first, temporal, heads, checked)) return true;
    if (!match) span = { epoch: this.templateEpoch, temporal, count: n, ids: ids?.slice() ?? null, offset: -1, words: 0, footprint: 0 };
    const start = this.pos + (this.pos === this.listEnd ? 0 : 2);
    const before = this.frameWords, stats = this.batchStats;
    const draws = stats.draws, nonempty = stats.nonempty;
    for (let j = 0; j < n; j++) {
      const rec = records[j], o = rec.ro.object;
      const world = o.matrixWorld.elements;
      const w = rec.window;
      this.submit(rec.packet, ids ?? rec.slot.ids, world, temporal ? world : null, w?.first ?? 0, w?.count ?? 1, w, gather, o, rec.modelSlot);
      if (!match) {
        if (w) span.windows = true;
        rec.span = span; rec.ordinal = j; rec.projection = rec.modelSlot;
        rec.spanTemplate = rec.packet.template;
        rec.spanSource = ids === null ? sourceSnapshot(rec.slot) : null;
      }
    }
    if (!match) return true;
    span.draws = stats.draws - draws;
    span.nonempty = stats.nonempty - nonempty;
    span.words = this.pos - start;
    span.footprint = this.frameWords - before + span.words;
    this._reserveBank(span.words);
    span.offset = this.templateWords;
    this.templates.set(this.u32.subarray(start, this.pos), span.offset - this.published);
    this.templateWords += span.words;
    this.frameWords += span.words;
    return true;
  }

  _spanStats(n, footprint, saved, temporal, draws = n, nonempty = n) {
    this.frameWords += footprint;
    this.pendingGpu = true;
    const s = this.batchStats;
    s.draws += draws; s.nonempty += nonempty; s.matrices += n; s.lists++;
    if (temporal) s.still += n;
    s.spans++; s.spanDraws += n; s.spanWords += saved;
    if (n > s.maxLength) s.maxLength = n;
  }

  // Moving views can reorder an otherwise unchanged set every frame.
  // Learn one compact slot-to-template table only after seeing the same
  // members again. A sparse or unstable set stays on ordinary DRAW_LIST.
  _projected(records, n, ids, gather, first, temporal, heads, checked) {
    const prior = records[0].span ?? records[1].span ?? records[n-1].span;
    if (!prior || prior.temporal !== temporal || prior.epoch !== this.templateEpoch ||
        first + n > gather.lastCount) return false;
    gather.orderLife = 3;
    if (!gather.orderVersion) return false;
    const warm = prior.projected, mixed = ids === null;
    // Reapply the storage and command-size limits when zooming in.
    // A previously dense table can become much larger than this view.
    if (warm && (!!prior.sources !== mixed || prior.size > 4*n ||
        (mixed && prior.sources.length > (n >> 2)))) return false;
    const width = (ids ?? records[0].slot.ids).length;
    const palette = mixed && !warm ? new Map() : null;
    const sources = mixed ? warm ? prior.sources : [] : null;
    let low = Infinity, high = -1, footprint = 0, changed = 0;
    if (warm) {
      if (prior.width !== width) return false;
      if (checked !== prior) for (let j = 0; j < n; ++j)
        if (!matchesSpanMember(prior, records[j], j, gather, first)) return false;
    } else for (let j = 0; j < n; ++j) {
      const rec = records[j], slot = rec.modelSlot, p = rec.packet;
      if (rec.window || slot !== gather.slots[gather.outIdx[first+j]] || p.templateEpoch !== this.templateEpoch) return false;
      if (rec.span !== prior || rec.projection !== slot || rec.spanTemplate !== p.template) {
        if (++changed > (mixed ? n >> 2 : 1)) return false;
      }
      if (mixed) {
        // Columns refer only to this draw's numeric handles. Validate the
        // grouping again as either representative can have changed.
        const live = rec.slot.ids;
        if (live.length !== width) return false;
        if (!palette.has(rec.slot)) {
          if (sources.length >= Math.min(256, n >> 2)) return false;
          palette.set(rec.slot, sources.length);
          sources.push(live);
        }
      }
      low = Math.min(low, slot); high = Math.max(high, slot);
      footprint += p.templateSize;
    }
    const span = warm ? prior : this._storeProjection(records, n, heads, temporal, low, high, footprint, palette, sources, width);
    if (!span) return false;
    const columns = sources?.length ?? 1, words = 7 + columns * width;
    this.reserve(words);
    this.pendingScene = gather.db.handle;
    this.listEnd = this.pos;
    const u = this.u32;
    u[this.pos++] = CMD.PROJECTED;
    u[this.pos++] = n;
    u[this.pos++] = gather.orderVersion;
    u[this.pos++] = first;
    u[this.pos++] = span.offset;
    u[this.pos++] = temporal ? STILL | MODEL_SLOT | 2 : MODEL_SLOT | 1;
    u[this.pos++] = width | ((columns - 1) << 16);
    for (let j = 0; j < columns; ++j) {
      const src = ids ?? sources[j];
      if (src) u.set(src, this.pos);
      else u.fill(0, this.pos, this.pos + width); // no visible member in this column
      this.pos += width;
    }
    this._spanStats(n, span.footprint, n * (5 + width) - words, temporal);
    this.batchStats.projected += n;
    return true;
  }

  _storeProjection(records, n, heads, temporal, low, high, footprint, palette, sources, width) {
    for (const rec of heads) {
      if (palette && !palette.has(rec.slot)) continue;
      low = Math.min(low, rec.modelSlot); high = Math.max(high, rec.modelSlot);
      footprint += rec.packet.templateSize;
    }
    const size = high - low + 1, stride = palette ? 2 : 1;
    if (size > 4*n || (palette && sources.length < 2)) return null;
    const offset = this.templateWords, words = 2 + stride * size;
    const span = { epoch: this.templateEpoch, temporal, projected: true, offset, size, sources, width, footprint: footprint + words };
    this._reserveBank(words);
    const t = this.templates, base = offset - this.published;
    t[base] = low; t[base+1] = size;
    t.fill(0, base+2, base+words);
    for (let j = 0; j < n + heads.length; ++j) {
      const rec = j < n ? records[j] : heads[j-n];
      const col = palette?.get(rec.slot);
      if (palette && col === undefined) continue;
      rec.span = span; rec.projection = rec.modelSlot; rec.spanTemplate = rec.packet.template;
      const at = base + 2 + stride * (rec.modelSlot - low);
      t[at] = rec.spanTemplate + 1;
      if (palette) t[at+1] = rec.spanColumn = col;
    }
    this.templateWords += words;
    return span;
  }

  _writeGroups(p, groups, overrideGroup, overrideId, u32 = this.u32) {
    for (let i = 0; i < groups.length; i++) {
      const ids = groups[i], len = ids.length;
      if (i === overrideGroup) {
        u32[p++] = overrideId;
        for (let k = 1; k < len; k++) u32[p++] = ids[k];
      } else {
        for (let k = 0; k < len; k++) u32[p++] = ids[k];
      }
    }
    return p;
  }
}
