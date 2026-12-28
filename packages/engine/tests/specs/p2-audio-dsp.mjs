// P2-4 Lightweight WebAudio DSP primitive regression suite (engine.audio.addDsp).
// Covers pre-unlock lazy allocation, all 8 declarative DSP kinds (biquad / compressor / gain),
// runtime AudioParam smoothing via set(), clean chain bypass(), idempotent remove(),
// coexistence with addNode() and reverb(), custom addBus() & dispose() zero-leak teardown,
// strict validation error codes, and live browser WebAudio signal verification.
const THREADS = '/tests/threads/';
const AUDIO_PAGE = '/tests/audio/index.html';
const READY = { timeout: 60000 };

export const specs = [
  {
    name: 'P2-4: audio.addDsp lazy allocation, smoothing, bypass, bus/dispose cleanup, and validation',
    url: THREADS,
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

      const r = await ev(async () => {
        const { createEngine } = threedogThreads;

        const makeParam = (initial = 0) => {
          const ops = [];
          const p = {
            value: initial,
            ops,
            cancelAndHoldAtTime(t) { ops.push(['hold', t]); return p; },
            cancelScheduledValues(t) { ops.push(['cancel', t]); return p; },
            setValueAtTime(v, t) { p.value = v; ops.push(['set', v, t]); return p; },
            setTargetAtTime(v, t, tc) { p.value = v; ops.push(['target', v, t, tc]); return p; },
            linearRampToValueAtTime(v, t) { p.value = v; ops.push(['ramp', v, t]); return p; },
          };
          return p;
        };

        const makeStubAudioHost = () => {
          const created = [];
          const edges = new Map();
          const addEdge = (a, b) => {
            if (!edges.has(a)) edges.set(a, new Set());
            edges.get(a).add(b);
          };
          const removeEdge = (a, b) => {
            if (!edges.has(a)) return;
            if (b === undefined) edges.get(a).clear();
            else edges.get(a).delete(b);
          };
          const makeNode = (kind, extra = {}) => {
            const node = {
              _kind: kind,
              disconnectedAll: 0,
              connect(dest) { addEdge(node, dest); return dest; },
              disconnect(dest) {
                if (dest === undefined) node.disconnectedAll++;
                removeEdge(node, dest);
              },
              ...extra,
            };
            created.push(node);
            return node;
          };
          let ctx = null;
          const host = {
            ...engine.host,
            audioContext() {
              const listeners = new Map();
              const destination = { _kind: 'destination' };
              ctx = {
                state: 'running',
                sampleRate: 44100,
                currentTime: 1.5,
                destination,
                resume: () => Promise.resolve(),
                suspend: () => Promise.resolve(),
                close: () => Promise.resolve(),
                addEventListener(evName, fn) {
                  if (!listeners.has(evName)) listeners.set(evName, new Set());
                  listeners.get(evName).add(fn);
                },
                createGain: () => makeNode('gain', { gain: makeParam(1) }),
                createBiquadFilter: () => makeNode('biquad', {
                  type: 'lowpass',
                  frequency: makeParam(350),
                  Q: makeParam(1),
                  gain: makeParam(0),
                  detune: makeParam(0),
                }),
                createDynamicsCompressor: () => makeNode('compressor', {
                  threshold: makeParam(-24),
                  knee: makeParam(30),
                  ratio: makeParam(12),
                  attack: makeParam(0.003),
                  release: makeParam(0.25),
                }),
                createConvolver: () => makeNode('convolver', { buffer: null }),
                createBuffer: (ch, len, rate) => ({
                  numberOfChannels: ch,
                  length: len,
                  sampleRate: rate,
                  copyToChannel() {},
                }),
              };
              return ctx;
            },
          };
          const hasEdge = (a, b) => !!(edges.get(a) && edges.get(a).has(b));
          return { host, created, hasEdge, getCtx: () => ctx };
        };

        const canvas = document.createElement('canvas');
        canvas.style.width = '160px';
        canvas.style.height = '120px';
        document.body.appendChild(canvas);
        const stub = makeStubAudioHost();
        let E = null;
        try {
          E = createEngine({
            canvas,
            headless: true,
            urlState: false,
            saveKey: 'p2-audio-dsp-stub',
            ui: { loading: false },
            host: stub.host,
          });
          const a = E.audio;
          if (typeof a.addDsp !== 'function') {
            return { ok: false, stage: 'api-missing', hasAddDsp: false };
          }

          // 1. Pre-unlock: zero WebAudio nodes created, params cached accurately
          const infoBefore = a.info;
          const hp = a.addDsp('sfx', { kind: 'highpass', frequency: 400 });
          const comp = a.addDsp('master', { kind: 'compressor', threshold: -18, ratio: 6 });
          const preUnlock = {
            ctxNull: a.ctx === null,
            nodesCreated: stub.created.length,
            noDspBefore: !('dsp' in infoBefore),
            hpKind: hp.kind,
            hpBus: hp.bus,
            hpBypassed: hp.bypassed,
            hpParams: hp.params,
            compKind: comp.kind,
            compBus: comp.bus,
            compParams: comp.params,
            infoDsp: a.info.dsp,
            hasByKey: !!(a.info.dsp && 'by' in a.info.dsp),
          };

          // Pre-unlock set() & bypass() only update cache
          hp.set({ frequency: 650 });
          hp.bypass(true);
          const preMutBypassed = hp.bypassed;
          const preInfoBypassed = a.info.dsp;
          hp.bypass(false);
          const preMut = {
            freq: hp.params.frequency,
            bypassedMid: preMutBypassed,
            activeMid: preInfoBypassed?.active,
            bypassedAfter: hp.bypassed,
            nodesCreated: stub.created.length,
          };

          // 2. Unlock audio and verify lazy instantiation + chain wiring
          a._init();
          const hpEntry = a._inserts.find(e => e.dsp && e.bus === 'sfx');
          const compEntry = a._inserts.find(e => e.dsp && e.bus === 'master');
          const hpNode = hpEntry?.node;
          const compNode = compEntry?.node;
          const unlocked = {
            hasCtx: !!a.ctx,
            hpType: hpNode?._kind === 'biquad' ? hpNode.type : null,
            hpFreq: hpNode?.frequency.value,
            hpQ: hpNode?.Q.value,
            compKind: compNode?._kind,
            compThreshold: compNode?.threshold.value,
            compRatio: compNode?.ratio.value,
            sfxWired: stub.hasEdge(a._duckNodes.sfx, hpNode) && stub.hasEdge(hpNode, a._tails.sfx),
            masterWired: stub.hasEdge(a.master, compNode) && stub.hasEdge(compNode, a.ctx.destination),
          };

          // Coexistence with addNode and reverb on the same bus
          let customNode = null;
          const customHandle = a.addNode('sfx', c => { customNode = c.createGain(); return customNode; });
          a.reverb({ sends: { sfx: 0.5 } });
          const coexistWired = stub.hasEdge(a._duckNodes.sfx, hpNode)
            && stub.hasEdge(hpNode, customNode)
            && stub.hasEdge(customNode, a._tails.sfx);

          // Runtime set() with fade > 0 and fade === 0
          hpNode.frequency.ops.length = 0;
          hp.set({ frequency: 900 }, { fade: 0.1 });
          const fadeOps = hpNode.frequency.ops.map(x => x.slice());
          const freqAfterFade = hp.params.frequency;
          hpNode.frequency.ops.length = 0;
          hp.set({ frequency: 1200 }, { fade: 0 });
          const instantOps = hpNode.frequency.ops.map(x => x.slice());
          const freqAfterInstant = hp.params.frequency;

          // bypass(true) detaches node from chain while preserving params; bypass(false) restores order
          hp.bypass(true);
          const bypassedState = {
            flag: hp.bypassed,
            freqKept: hp.params.frequency === 1200,
            directToCustom: stub.hasEdge(a._duckNodes.sfx, customNode),
            hpDetachedIn: !stub.hasEdge(a._duckNodes.sfx, hpNode),
            hpDetachedOut: !stub.hasEdge(hpNode, customNode),
            customToTail: stub.hasEdge(customNode, a._tails.sfx),
            activeCount: a.info.dsp?.active,
          };
          hp.bypass(false);
          const restoredState = {
            flag: hp.bypassed,
            chainRestored: stub.hasEdge(a._duckNodes.sfx, hpNode)
              && stub.hasEdge(hpNode, customNode)
              && stub.hasEdge(customNode, a._tails.sfx),
          };

          // remove() is idempotent and leaves addNode + reverb intact
          hp.remove();
          hp.remove();
          const afterRemove = {
            hpDisconnected: hpNode.disconnectedAll > 0 && !stub.hasEdge(hpNode, customNode),
            customIntact: stub.hasEdge(a._duckNodes.sfx, customNode) && stub.hasEdge(customNode, a._tails.sfx),
            reverbIntact: !!a._reverb?.nodes?.sends?.sfx,
            remainingSfxDsp: a._inserts.filter(e => e.dsp && e.bus === 'sfx').length,
          };
          // Post-remove set/bypass are safe no-ops
          hp.set({ frequency: 500 });
          hp.bypass(true);
          customHandle.remove();

          // All 8 DSP kinds instantiate their expected native node types
          const allKindsSpec = [
            ['lowpass', { kind: 'lowpass', frequency: 800, q: 1.2 }, 'biquad'],
            ['highpass', { kind: 'highpass', frequency: 300 }, 'biquad'],
            ['bandpass', { kind: 'bandpass', frequency: 1200, q: 3 }, 'biquad'],
            ['lowshelf', { kind: 'lowshelf', frequency: 200, gain: 4 }, 'biquad'],
            ['highshelf', { kind: 'highshelf', frequency: 6000, gain: -3 }, 'biquad'],
            ['peaking', { kind: 'peaking', frequency: 1500, q: 2, gain: 5, detune: 50 }, 'biquad'],
            ['compressor', { kind: 'compressor', threshold: -20, knee: 24, ratio: 8, attack: 0.01, release: 0.2 }, 'compressor'],
            ['gain', { kind: 'gain', gain: 1.5, bypassed: true }, 'gain'],
          ];
          const kindResults = {};
          for (const [k, spec, expectedNodeKind] of allKindsSpec) {
            const h = a.addDsp('music', spec);
            const entry = a._inserts[a._inserts.length - 1];
            const ok = entry?.node?._kind === expectedNodeKind
              && (expectedNodeKind !== 'biquad' || entry.node.type === k)
              && (spec.bypassed ? !stub.hasEdge(a._duckNodes.music, entry.node) : stub.hasEdge(a._duckNodes.music, entry.node));
            kindResults[k] = ok;
            h.remove();
          }

          // 3. Custom bus + addDsp + radio.remove() zero-residual cleanup
          const radio = a.addBus('radio', { level: 0.9 });
          const bp = a.addDsp('radio', { kind: 'bandpass', frequency: 1200, q: 3 });
          const bpEntry = a._inserts.find(e => e.dsp && e.bus === 'radio');
          const bpNode = bpEntry?.node;
          const radioWired = stub.hasEdge(a._duckNodes.radio, bpNode) && stub.hasEdge(bpNode, a._tails.radio);
          radio.remove();
          const radioCleaned = {
            radioWired,
            bpDisconnected: bpNode.disconnectedAll > 0,
            zeroRadioInserts: a._inserts.filter(e => e.bus === 'radio').length === 0,
            noRadioInInfo: !a.info.dsp?.buses?.radio,
          };
          // Safe no-ops after bus removal
          bp.set({ frequency: 900 });
          bp.bypass(true);
          bp.remove();

          // 4. Validation errors
          const errCode = fn => {
            try { fn(); return null; } catch (err) { return err?.code ?? String(err); }
          };
          const validation = {
            badBus: errCode(() => a.addDsp('nope', { kind: 'lowpass' })),
            nullSpec: errCode(() => a.addDsp('sfx', null)),
            missingKind: errCode(() => a.addDsp('sfx', {})),
            badKind: errCode(() => a.addDsp('sfx', { kind: 'flanger' })),
            unknownKey: errCode(() => a.addDsp('sfx', { kind: 'highpass', bogus: 1 })),
            freqLow: errCode(() => a.addDsp('sfx', { kind: 'highpass', frequency: 10 })),
            freqHigh: errCode(() => a.addDsp('sfx', { kind: 'highpass', frequency: 25000 })),
            freqNaN: errCode(() => a.addDsp('sfx', { kind: 'highpass', frequency: Number.NaN })),
            qZero: errCode(() => a.addDsp('sfx', { kind: 'bandpass', q: 0 })),
            biquadGainHigh: errCode(() => a.addDsp('sfx', { kind: 'peaking', gain: 50 })),
            detuneOut: errCode(() => a.addDsp('sfx', { kind: 'peaking', detune: 9000 })),
            compThresholdPos: errCode(() => a.addDsp('master', { kind: 'compressor', threshold: 5 })),
            compRatioLow: errCode(() => a.addDsp('master', { kind: 'compressor', ratio: 0.5 })),
            compAttackNeg: errCode(() => a.addDsp('master', { kind: 'compressor', attack: -0.1 })),
            gainNeg: errCode(() => a.addDsp('sfx', { kind: 'gain', gain: -0.1 })),
            gainHigh: errCode(() => a.addDsp('sfx', { kind: 'gain', gain: 5 })),
            badBypassed: errCode(() => a.addDsp('sfx', { kind: 'gain', bypassed: 'yes' })),
            setBadKey: errCode(() => comp.set({ frequency: 500 })),
            setBadVal: errCode(() => comp.set({ ratio: 99 })),
            setBadFade: errCode(() => comp.set({ ratio: 4 }, { fade: -1 })),
            bypassBadArg: errCode(() => comp.bypass('yes')),
          };

          // Prototype-chain keys must be rejected in addDsp() and handle.set() across all schema families
          const protoKeys = ['toString', 'valueOf', 'constructor', 'hasOwnProperty', '__proto__'];
          const protoFailures = [];
          const protoHandles = [
            ['highpass', a.addDsp('sfx', { kind: 'highpass', frequency: 500 })],
            ['compressor', comp],
            ['gain', a.addDsp('sfx', { kind: 'gain', gain: 1 })],
          ];
          for (const [kind, handle] of protoHandles) {
            for (const pk of protoKeys) {
              const specObj = pk === '__proto__' ? JSON.parse(`{"kind":"${kind}","__proto__":1}`) : { kind, [pk]: 1 };
              const cAdd = errCode(() => a.addDsp('sfx', specObj));
              if (cAdd !== 'audio-option') protoFailures.push(`addDsp(${kind},${pk})=${cAdd}`);
              const patchObj = pk === '__proto__' ? JSON.parse('{"__proto__":1}') : { [pk]: 1 };
              const cSet = errCode(() => handle.set(patchObj));
              if (cSet !== 'audio-option') protoFailures.push(`set(${kind},${pk})=${cSet}`);
              if (Object.hasOwn(handle.params, pk)) protoFailures.push(`polluted(${kind},${pk})`);
            }
          }
          protoHandles[0][1].remove();
          protoHandles[2][1].remove();

          // 5. engine.dispose() disconnects remaining DSP nodes and clears _inserts
          E.dispose();
          const disposed = {
            compDisconnected: compNode.disconnectedAll > 0,
            insertsEmpty: a._inserts.length === 0,
          };

          return {
            ok: true,
            preUnlock,
            preMut,
            unlocked,
            coexistWired,
            fadeOps,
            freqAfterFade,
            instantOps,
            freqAfterInstant,
            bypassedState,
            restoredState,
            afterRemove,
            kindResults,
            radioCleaned,
            validation,
            protoFailures,
            disposed,
          };
        } finally {
          if (E && E.phase !== 'disposed') E.dispose();
          canvas.remove();
        }
      });

      check('audio.addDsp API exists and test ran cleanly', r.ok === true, JSON.stringify(r));
      if (!r.ok) return;

      check('pre-unlock: zero native nodes allocated, params cached, concise audio.info.dsp without by key',
        r.preUnlock.ctxNull
        && r.preUnlock.nodesCreated === 0
        && r.preUnlock.noDspBefore
        && r.preUnlock.hpKind === 'highpass'
        && r.preUnlock.hpBus === 'sfx'
        && r.preUnlock.hpBypassed === false
        && r.preUnlock.hpParams.frequency === 400
        && Math.abs(r.preUnlock.hpParams.q - 0.7071) < 1e-6
        && r.preUnlock.compKind === 'compressor'
        && r.preUnlock.compBus === 'master'
        && r.preUnlock.compParams.threshold === -18
        && r.preUnlock.compParams.ratio === 6
        && r.preUnlock.infoDsp?.count === 2
        && r.preUnlock.infoDsp?.active === 2
        && !r.preUnlock.hasByKey,
        JSON.stringify(r.preUnlock));

      check('pre-unlock: set() and bypass() update cache only with zero node allocation',
        r.preMut.freq === 650
        && r.preMut.bypassedMid === true
        && r.preMut.activeMid === 1
        && r.preMut.bypassedAfter === false
        && r.preMut.nodesCreated === 0,
        JSON.stringify(r.preMut));

      check('post-unlock: nodes lazily built with cached params and wired into sfx and master chains',
        r.unlocked.hasCtx
        && r.unlocked.hpType === 'highpass'
        && r.unlocked.hpFreq === 650
        && r.unlocked.compKind === 'compressor'
        && r.unlocked.compThreshold === -18
        && r.unlocked.compRatio === 6
        && r.unlocked.sfxWired
        && r.unlocked.masterWired,
        JSON.stringify(r.unlocked));

      check('coexists in call order with addNode and reverb on the same bus', r.coexistWired);

      check('set() with fade > 0 uses cancelAndHoldAtTime + setTargetAtTime; fade === 0 uses setValueAtTime',
        r.freqAfterFade === 900
        && r.fadeOps.some(op => op[0] === 'hold')
        && r.fadeOps.some(op => op[0] === 'target' && op[1] === 900)
        && r.freqAfterInstant === 1200
        && r.instantOps.some(op => op[0] === 'set' && op[1] === 1200),
        JSON.stringify({ fadeOps: r.fadeOps, instantOps: r.instantOps }));

      check('bypass(true) detaches node from chain without losing params and bypass(false) restores order',
        r.bypassedState.flag === true
        && r.bypassedState.freqKept
        && r.bypassedState.directToCustom
        && r.bypassedState.hpDetachedIn
        && r.bypassedState.hpDetachedOut
        && r.bypassedState.customToTail
        && r.bypassedState.activeCount === 1
        && r.restoredState.flag === false
        && r.restoredState.chainRestored,
        JSON.stringify({ bypassedState: r.bypassedState, restoredState: r.restoredState }));

      check('remove() is idempotent, disconnects DSP node, and preserves addNode and reverb',
        r.afterRemove.hpDisconnected
        && r.afterRemove.customIntact
        && r.afterRemove.reverbIntact
        && r.afterRemove.remainingSfxDsp === 0,
        JSON.stringify(r.afterRemove));

      check('all 8 DSP kinds instantiate expected native nodes and respect initial bypassed flag',
        Object.values(r.kindResults).every(Boolean),
        JSON.stringify(r.kindResults));

      check('custom addBus("radio") + addDsp + radio.remove() cleans up with zero residual inserts',
        r.radioCleaned.radioWired
        && r.radioCleaned.bpDisconnected
        && r.radioCleaned.zeroRadioInserts
        && r.radioCleaned.noRadioInInfo,
        JSON.stringify(r.radioCleaned));

      const allowedErr = new Set(['audio-option', 'engine-misuse', 'unknown-name']);
      check('invalid bus, kind, fields, out-of-range values, and bad set/bypass args throw coded errors',
        r.validation.badBus === 'unknown-name'
        && Object.values(r.validation).every(c => allowedErr.has(c)),
        JSON.stringify(r.validation));

      check('prototype-chain keys (toString/valueOf/constructor/hasOwnProperty/__proto__) rejected in addDsp() and set() with zero params pollution',
        r.protoFailures.length === 0,
        r.protoFailures.join(', '));

      check('engine.dispose() disconnects remaining DSP nodes and clears _inserts',
        r.disposed.compDisconnected && r.disposed.insertsEmpty,
        JSON.stringify(r.disposed));

      check('zero page or console errors', errors.length === 0, errors.join(' | '));
    },
  },
  {
    name: 'P2-4: audio.addDsp live browser WebAudio signal path (gain, bypass, highpass, compressor)',
    url: AUDIO_PAGE,
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

      await page.waitForFunction(() => window.engine?.ready, null, READY);
      await page.mouse.click(400, 300);
      check('audio unlocks on first click', await ev(() => __t.until(() => engine.audio.running, 5000).then(() => true, () => false)));

      const r = await ev(async () => {
        const a = engine.audio, ctx = a.ctx;
        if (typeof a.addDsp !== 'function') return { ok: false, hasAddDsp: false };
        const wait = () => new Promise(res => setTimeout(res, 450));
        const probe = n => { const an = ctx.createAnalyser(); an.fftSize = 256; n.connect(an); return an; };
        const level = an => { const d = new Float32Array(an.fftSize); an.getFloatTimeDomainData(d); return Math.max(...d.map(Math.abs)); };

        engine.audio.music.rules(null);
        engine.audio.music.stop({ fade: 0 });
        a.reverb({ sends: { sfx: 1 } });
        const dry = probe(a.master), send = probe(a._reverb.nodes.input);
        const src = ctx.createConstantSource();
        src.connect(a.buses.sfx);
        src.start();
        await __t.until(() => level(dry) > 0.1, 4000).catch(() => {});
        const before = [level(dry), level(send)];

        const g = a.addDsp('sfx', { kind: 'gain', gain: 0 });
        await wait();
        const muted = [level(dry), level(send)];

        g.bypass(true);
        await wait();
        const bypassed = [level(dry), level(send)];

        g.bypass(false);
        g.set({ gain: 1 }, { fade: 0 });
        await wait();
        const restored = [level(dry), level(send)];

        const hp = a.addDsp('sfx', { kind: 'highpass', frequency: 400 });
        const comp = a.addDsp('master', { kind: 'compressor', threshold: -18, ratio: 6 });
        hp.set({ frequency: 900 }, { fade: 0.1 });
        const infoWith = a.info.dsp;

        g.remove();
        hp.remove();
        comp.remove();
        const hasDspAfter = 'dsp' in a.info;
        src.stop();
        return { ok: true, before, muted, bypassed, restored, infoWith, hasDspAfter };
      });

      check('live WebAudio addDsp API exists', r.ok === true, JSON.stringify(r));
      if (!r.ok) return;
      check('gain:0 DSP silences sfx at master and reverb send', r.before[0] > 0.1 && r.before[1] > 0.1 && r.muted[0] < 0.05 && r.muted[1] < 1e-4, JSON.stringify(r));
      check('bypass(true) passes signal cleanly; set({ gain: 1 }) restores unity', r.bypassed[0] > 0.1 && r.bypassed[1] > 0.1 && r.restored[0] > 0.1 && r.restored[1] > 0.1, JSON.stringify(r));
      check('audio.info.dsp reports active DSPs and disappears once all removed', r.infoWith?.count === 3 && r.infoWith?.active === 3 && r.hasDspAfter === false, JSON.stringify(r));
      check('zero page or console errors', errors.length === 0, errors.join(' | '));
    },
  },
];
