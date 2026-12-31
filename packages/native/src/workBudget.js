// Admission only. Never wait for a render, change a worker pool size, or
// delay a fixed-tick commit. The device owns PSO dispatch and delivery.
export const READS = 4;
const SLICE = 1, LATE = 2, BUSY = 4;
export class WorkBudget {
  constructor(engine, cores, photos, dataCompileStats, activePipelines) {
    this.engine = engine;
    this.photos = photos;
    this.dataCompileStats = dataCompileStats;
    this.activePipelines = activePipelines;
    this.capacity = Math.max(1, cores - 1);
    this.frameMs = this.spentMs = this.elapsed = 0;
    this.stepped = this.closed = this.pumping = false;
    this.activeModels = this.deferredModels = this.deferredExpansions = 0;
    this.lastDataWorkerLimit = null;
    this.dataLimitRequests = 0;
    this.queue = [];
    this.serial = 0;
    this.models = { requested: 0, started: 0, completed: 0, publishing: 0, published: 0,
      failed: 0, cancelled: 0, discarded: 0, maxWaitFrames: 0, maxPublishFrames: 0 };
    this._reloads = new Set();
    this._queuedReloads = 0;
  }
  get realtime() {
    const e = this.engine, r = e._runtime;
    return !this.closed && !this.stepped && e.ready && !r.headless && !r.stepping && !e.jobs?._wide &&
      (e.jobs ? e.jobs.live : e._looping && e.page?.visible && !r.closed && !r.halted && !r.replacing);
  }
  // Jobs owns measured and declared costs. Idle frames still clear pressure.
  frame(stepped, elapsed, slice, spent) {
    this.serial++;
    this.stepped = stepped;
    this.elapsed = elapsed;
    this.frameMs = slice;
    this.spentMs = Math.min(slice, spent);
    if (this.queue.length) this._pump();
  }
  get busyWorkers() {
    let busy = 0;
    const lanes = this.engine.threads?.lanes;
    if (lanes) for (const lane of lanes) if (lane.tasks.size)
      for (const worker of lane.workers) if (worker.busy) busy++;
    return busy;
  }
  // Leave capacity to the same workers already serving streaming and data.
  // One request always progresses during startup, even with a single core.
  get pipelineLimit() {
    if (this.pressure) return 1;
    return Math.max(1,this.capacity-this.busyWorkers-this.pendingPipelines-
      Number(this.baking)-Number(this.encoding)-(this.dataCompileStats?.()?.active??0));
  }
  get pendingPipelines() { return this.engine.renderer.backend._pendingPipelines.size; }
  get baking() { return !!this.engine.assets?.baking; }
  get encoding() { return !!this.photos?.()?.encoding; }
  get late() { return this.elapsed > 1100 / (this.engine.view?.adaptive?.target || 55); }
  // A synchronous numeric step is on the critical path. Do not subtract
  // queued PSOs or a worker per competing job. Lend one background slot only
  // on a late realtime frame with actual concurrent demand.
  get dataWorkerLimit() {
    if (!this.realtime || this.engine.time?.stepping || !this.late) return null;
    if (this.baking || this.encoding || this.busyWorkers || this.dataCompileStats?.()?.active ||
        (this.pendingPipelines && this.activePipelines?.() > 0)) return this.capacity - 1;
    return null;
  }
  requestDataWorkers() {
    this.lastDataWorkerLimit = this.dataWorkerLimit;
    if (this.lastDataWorkerLimit !== null) this.dataLimitRequests++;
    return this.lastDataWorkerLimit;
  }
  get pressure() {
    return this.realtime ? this._pressure(this.busyWorkers, this.dataCompileStats?.()) : 0;
  }
  _pressure(busyWorkers, dataCompiler) {
    const jobs = this.engine.jobs;
    const spent = this.spentMs + (jobs?._prepareMs ?? 0);
    let flags = this.frameMs > 0 && spent >= this.frameMs ? SLICE : 0;
    if (this.late) flags |= LATE;
    // Pending pipelines are an admission signal, not an estimate of CPU
    // utilization. Idle allocated workers and past Data invocations don't count.
    if (this.pendingPipelines + busyWorkers + this.baking + this.encoding + (dataCompiler?.active ?? 0) >= this.capacity) flags |= BUSY;
    return flags;
  }
  deferExpansion() {
    if (!this.pressure) return false;
    this.deferredExpansions++;
    return true;
  }
  // Model requests and mip reads borrow unused I/O slots from each other.
  // A floor of one per source keeps long decodes from blocking texture progress.
  _limit(flags, used) { return flags ? 1 : Math.max(1, Math.min(READS, this.capacity) - used); }
  get modelLimit() { return this.realtime ? this._limit(this.pressure, this.engine.assets?.streamer?.reading ?? 0) : Infinity; }
  get mipLimit() { return this.realtime ? this._limit(this.pressure, this.activeModels) : READS; }
  get uploadLimit() { return this.pressure ? 1 : null; }
  streamLimits() {
    const live = this.realtime;
    const flags = live ? this._pressure(this.busyWorkers, this.dataCompileStats?.()) : 0;
    return { mipLimit: live ? this._limit(flags, this.activeModels) : READS, uploadLimit: flags ? 1 : null };
  }
  model(start, reloadCurrent = null, publish = null) {
    if (this.closed) return Promise.reject(Error('Model queue closed'));
    const task = Promise.withResolvers();
    task.start = start;
    task.reloadCurrent = reloadCurrent;
    task.publish = publish;
    task.requested = this.serial;
    this.models.requested++;
    if (reloadCurrent) this._queuedReloads++;
    this.queue.push(task);
    this._pump();
    if (task.start) this.deferredModels++;
    return task.promise;
  }
  _pump() {
    // A rejected synchronous start can release its slot in this call.
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length) {
        const limit = this.modelLimit;
        let index = 0;
        if (this.activeModels >= limit) {
          // A reload must be able to supersede an outstanding source read.
          // Lend at most one extra slot, never one per file or watcher event.
          if (!this._queuedReloads || this.activeModels > limit) break;
          let live = false;
          for (const active of this._reloads) if (active.reloadCurrent()) { live = true; break; }
          if (live) break;
          index = this.queue.findIndex(t => t.reloadCurrent);
        }
        const task = index ? this.queue.splice(index, 1)[0] : this.queue.shift(), start = task.start;
        if (task.reloadCurrent) {
          this._queuedReloads--;
          if (!task.reloadCurrent()) {
            task.start = null;
            this.models.cancelled++;
            task.resolve(null);
            continue;
          }
          this._reloads.add(task);
        }
        task.start = null;
        this.activeModels++;
        this.models.started++;
        this.models.maxWaitFrames = Math.max(this.models.maxWaitFrames, this.serial - task.requested);
        this._run(start, task);
      }
    } finally { this.pumping = false; }
  }
  async _run(start, task) {
    const models = this.models;
    let result;
    try { result = await start(); models.completed++; }
    catch (error) { models.failed++; task.reject(error); return; }
    finally {
      if (task.reloadCurrent) this._reloads.delete(task);
      this.activeModels--;
      this._pump();
    }
    // A deferred swap can await another source or a tick. Its owner
    // retains the generation check and releases a discarded candidate.
    if (task.publish && result != null) {
      models.publishing++;
      try { result = await task.publish(result); }
      catch (error) { models.failed++; task.reject(error); return; }
      finally { models.publishing--; }
    }
    if (result === false || result === null) models.discarded++;
    else {
      models.published++;
      models.maxPublishFrames = Math.max(models.maxPublishFrames, this.serial - task.requested);
    }
    task.resolve(result);
  }
  dispose() {
    this.closed = true;
    this.models.cancelled += this.queue.length;
    for (const task of this.queue) task.reject(Error('Model queue closed'));
    this.queue.length = 0;
    this._queuedReloads = 0;
  }
  // Recording is opt-in. Snapshot scalar owners only. Never recalculate
  // pressure or walk the pending queues to explain a slow frame.
  sample() {
    const backend = this.engine.renderer.backend, stream = this.engine.assets?.streamer;
    return { serial: this.serial, frameMs: this.frameMs, spentMs: this.spentMs, activeModels: this.activeModels,
      queuedModels: this.queue.length, oldestModelFrames: this.queue.length ? this.serial - this.queue[0].requested : 0,
      publishing: this.models.publishing, pendingPipelines: this.pendingPipelines,
      readyMips: stream?.ready?.length ?? null, readingMips: stream?.reading ?? null,
      mipDebtBytes: stream?.uploadDebtBytes ?? null, textureUploadBytesTotal: backend.textureUploadBytes ?? null };
  }
  describe() {
    const realtime = !!this.realtime, busyWorkers = this.busyWorkers, dataCompiler = this.dataCompileStats?.() ?? null;
    const flags = realtime ? this._pressure(busyWorkers, dataCompiler) : 0, pressure = [];
    if (flags & SLICE) pressure.push('jobs');
    if (flags & LATE) pressure.push('frame');
    if (flags & BUSY) pressure.push('workers');
    const backend = this.engine.renderer.backend;
    const oldest = backend._pendingPipelines.values().next().value;
    return { ...this.sample(), realtime, stepped: this.stepped, pressure,
      models: { ...this.models },
      pipelines: backend.pipelineWork ? { ...backend.pipelineWork, admission:this.pipelineLimit,
        oldestFrames: oldest ? (this.engine.renderer.info?.frame ?? 0) - oldest.requestFrame : 0 } : null,
      modelLimit: realtime ? this._limit(flags, this.engine.assets?.streamer?.reading ?? 0) : null,
      activeReloads: this._reloads.size, queuedReloads: this._queuedReloads,
      mipLimit: realtime ? this._limit(flags, this.activeModels) : READS, uploadLimit: flags ? 1 : null,
      deferredModels: this.deferredModels, deferredExpansions: this.deferredExpansions, busyWorkers, dataCompiler,
      lastDataWorkerLimit: this.lastDataWorkerLimit, dataLimitRequests: this.dataLimitRequests,
      baking: this.baking, encoding: this.encoding };
  }
}
