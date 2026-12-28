import test from 'node:test';
import assert from 'node:assert/strict';
import {SoundHandle,playFile} from '../core/audio/audioVoice.js';
import {Audio} from '../core/audio/Audio.js';
function setup(){
  const held=new Set(),ctx={currentTime:0,createGain:()=>({gain:{},connect(){}}),createBufferSource:()=>({playbackRate:{},connect(){},start(){}})};
  return {ctx,held,engine:{_runtime:{adopt(h){held.add(h);return true;},release(h){held.delete(h);}}},
    _live:new Set(),_spatial:new Set(),_init(){},_bus(){},voiceCap:1,_admit:Audio.prototype._admit,_balance:Audio.prototype._balance};
}
for(const dist of [0,100]) test('voice priority with a non-spatial first voice, distance='+dist,()=>{
  const a=setup(),lost=[];
  const first=new SoundHandle(a,'ui',{}),second=new SoundHandle(a,'effect',{});
  first._stop=()=>lost.push('ui');second._stop=()=>lost.push('effect');second._dist=dist;
  a._admit(first);a._admit(second);
  assert.deepEqual(lost,[dist?'effect':'ui']);
});
for(const mode of ['silence','cancel','ok']) test('file loop admission: '+mode,async()=>{
  const a=setup(),buf={duration:2};
  a.load=async()=>{if(mode==='cancel')for(const h of a.held)h.remove();return mode==='silence'?null:buf;};
  const v=await playFile(a,'effect',{loop:true},true);
  if(mode==='ok'){assert.equal(v.source.buffer,buf);assert.ok(v.source.loop);assert.ok(a.held.has(v));}
  else {assert.equal(v,null);assert.equal(a.held.size+a._live.size,0);}
});
