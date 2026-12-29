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
//
// 语义：流按顺序执行，UNIFORM 先于它后面的 DRAW/DISPATCH 生效，所以同一个 uniform 缓冲在一个 pass 里改多次也各自对。
// 绘制类命令只能在 render pass 里执行，DISPATCH 在 pass 外或里都行；UNIFORM 随处可以。
// 缓冲只增不减（满了翻倍），整个渲染器生命周期只有一块，不逐帧分配。

const CMD = {
  VIEWPORT: 1, SCISSOR: 2, BEGIN_OCC: 3, END_OCC: 4, DRAW: 5, DRAW_INDIRECT: 6, UNIFORM: 7, DISPATCH: 8, PATCH: 9,
};

export const DRAW_INDEXED = 1, DRAW_INDEX16 = 2, DRAW_VIEWPORT = 4, DRAW_SLICE = 8, DRAW_FIRST_INSTANCE = 16;

// A cached DRAW may have been captured under a different camera or with
// culling disabled. Replace both fields, including the full-span case.
export function setRecordInstances(draw, first, count) {
  draw[1] = first ? draw[1] | DRAW_FIRST_INSTANCE : draw[1] & ~DRAW_FIRST_INSTANCE;
  draw[4] = count;
  draw[6] = first;
}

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

  /** 执行已编码的命令并清空。endPass=true 时随 endPass 一起交给原生（省一次跨界） */
  flush(endPass = false) {
    const n = this.pos;
    this.pos = 0;
    this.pendingGpu = false;
    if (endPass) this.native.endPass(this.u32, n);
    else if (n > 0) {
      try {
        this.native.executeStream(this.u32, n);
      } catch (err) {
        this.onPassAbandoned?.();
        throw err;
      }
    }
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
    const hasVp = vp !== null;
    this.reserve(11 + (hasVp ? 4 : 0) + vbCount + bindCount);
    const u32 = this.u32;
    let p = this.pos;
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
    p = this._writeGroups(p, groups, overrideGroup, overrideId);
    this.pos = p;
    this.pendingGpu = true;
    if (this.step) this.flush();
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
  uniform(id, data) {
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

  _writeGroups(p, groups, overrideGroup, overrideId) {
    const u32 = this.u32;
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
