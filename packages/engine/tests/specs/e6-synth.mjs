// E6 @threedog/synth browser WebAudio Playwright verification spec.
// Verifies single AudioContext iron law (exact reference equality for foley, weather, and Tone adaptive music),
// real engine.audio.addDsp() integration, SFX playback, footsteps, weather ambience, and leak-free disposal.
const READY = { timeout: 60000 };

export const specs = [
  {
    name: 'e6-synth: @threedog/synth SFX, footsteps, weather ambience, and Tone adaptive music share engine.audio single AudioContext with addDsp and clean disposal',
    url: '/tests/e6-synth/index.html',
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => {
        if (m.type() === 'error') errors.push(m.text());
      });

      await page.waitForFunction(() => window.engine?.ready, null, READY);
      await page.mouse.click(160, 100);
      const unlocked = await ev(() => __t.until(() => engine.audio.running, 5000).then(() => true, () => false));
      check('engine.audio unlocks on user click', unlocked === true);

      const r = await ev(() => window.runE6SynthSuite());
      check('e6-synth browser suite ran cleanly', r.ok === true, JSON.stringify(r));
      if (!r.ok) return;

      check('SINGLE AudioContext IRON LAW: exactly 1 AudioContext created across engine + sfx + foley + weather + tone music',
        r.audioCtxCountBefore === 1
        && r.audioCtxCountAfter === 1
        && r.singleAudioContextEnforced === true,
        JSON.stringify({
          before: r.audioCtxCountBefore,
          after: r.audioCtxCountAfter,
          enforced: r.singleAudioContextEnforced,
        }));

      check('ZzFX synthSfx + registerSfx + registerDefaultSfx produce real AudioBuffer and play through engine.audio + addDsp',
        r.jumpBufValid === true && r.sfxPlayed === true,
        JSON.stringify({ jumpBufValid: r.jumpBufValid, sfxPlayed: r.sfxPlayed }));

      check('createFootstepSynth (grass/stone/metal) and createWeatherAmbience (wind/rain) run on engine.audio.ctx',
        r.footstepsPlayed === true
        && r.footstepsSameCtx === true
        && r.weatherStarted === true
        && r.weatherSameCtx === true
        && r.weatherState?.wind === 0.75
        && r.weatherState?.rain === 0.6,
        JSON.stringify({
          footstepsPlayed: r.footstepsPlayed,
          footstepsSameCtx: r.footstepsSameCtx,
          weatherStarted: r.weatherStarted,
          weatherSameCtx: r.weatherSameCtx,
          weatherState: r.weatherState,
        }));

      check('@threedog/synth/music (tone@15.1.22) binds exact engine AudioContext (rawContext === engineCtx), plays, adapts mood/intensity, and stops cleanly',
        r.musicRawCtxMatchesBefore === true
        && r.musicRawCtxMatchesAfter === true
        && r.musicStarted === true
        && r.musicPlayingAfterStart === true
        && r.musicStateCombat?.mood === 'combat'
        && r.musicStateCombat?.intensity === 0.9
        && r.musicStateCombat?.bpm === 140
        && r.musicPlayingAfterStop === false
        && r.masterPeak > 0.001,
        JSON.stringify({
          rawBefore: r.musicRawCtxMatchesBefore,
          rawAfter: r.musicRawCtxMatchesAfter,
          started: r.musicStarted,
          playingAfterStart: r.musicPlayingAfterStart,
          playingAfterStop: r.musicPlayingAfterStop,
          masterPeak: r.masterPeak,
          combat: r.musicStateCombat,
        }));

      check('two concurrent createAdaptiveMusic instances share engine AudioContext; disposing m1 keeps m2 & engine.audio.ctx active',
        r.dualMusicOk === true && r.audioCtxCountAfter === 1,
        JSON.stringify({ dualMusicOk: r.dualMusicOk, audioCtxCountAfter: r.audioCtxCountAfter }));

      check('idempotent dispose() leaves engine.audio.ctx running, 0 manifest leftovers, and 0 DSP leftovers',
        r.engineCtxStillRunning === true
        && r.weatherRunningAfterStop === false
        && Array.isArray(r.manifestLeftovers) && r.manifestLeftovers.length === 0
        && r.dspLeftovers === false,
        JSON.stringify({
          engineCtxStillRunning: r.engineCtxStillRunning,
          weatherRunningAfterStop: r.weatherRunningAfterStop,
          manifestLeftovers: r.manifestLeftovers,
          dspLeftovers: r.dspLeftovers,
        }));

      check('zero console or page errors across all @threedog/synth features',
        errors.length === 0,
        errors.join(' | '));
    },
  },
];
