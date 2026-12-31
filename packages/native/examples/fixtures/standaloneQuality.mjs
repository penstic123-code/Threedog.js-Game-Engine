// Offline Quality experiments only. No export from the runtime or the CLI.
// These scripts inspect linear targets, internal tiers or the old RT passes.
// Their results cannot be used to certify a runGame frame.
import { createEngine } from '../../src/engine.js';
import { Quality, presetSettings } from '../../src/quality.js';

export function standaloneQuality(options) {
  const config=typeof options.quality==='string'?{preset:options.quality}:options.quality??{};
  let quality;
  const engine=createEngine({...options,draw(scene,camera) {
    if (quality?.prepared) quality.render(scene,camera);
  }});
  engine.use({
    name:'standaloneQualityFixture',
    install(e) {
      e.events.once('engine:ready',()=>{
        const preset=config.preset && config.preset!=='auto'?config.preset:'high';
        quality=new Quality(e.renderer,{...config,owner:e,settings:()=>presetSettings(preset)});
        e.quality=quality;
      });
    },
    dispose() { quality?.dispose(); }
  });
  return engine;
}
