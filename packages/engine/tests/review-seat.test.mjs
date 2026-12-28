import test from 'node:test';
import assert from 'node:assert/strict';
import {Input} from '../core/input/Input.js';
import {Seat} from '../core/input/inputSeat.js';
import {initContexts,applyContexts,pushContext,readableMap} from '../core/input/inputContext.js';
import {pollPad} from '../core/input/inputPad.js';

function setup(same=false) {
  const input={seats:[],engine:{events:{emit(){}},mod:{get:()=>({value:()=>0.1})}},_pads:()=>[],
    padStick:{},analog:new Map(),_keyDown:Input.prototype._keyDown,_keyUp:Input.prototype._keyUp,
    actions:new Map([['use',{}],['exit',{context:'vehicle'}]]),keysOf:n=>[same||n==='use'?'KeyF':'KeyG']};
  for(const k of ['keys','justPressed','justReleased','_accP','_accR']) input[k]=new Set();
  initContexts(input);
  input.seats.push(new Seat(input,{pad:1,keys:{use:'KeyU',exit:same?'KeyV':'KeyU'}}));
  return input;
}
for(const same of [true,false]) test('switch clears only shadowed readers, default overlap='+same,()=>{
  const i=setup(same);
  i._keyDown('KeyF','keyboard');i._keyDown('KeyU','keyboard');
  pushContext(i,'vehicle',{pass:true});applyContexts(i);
  assert.deepEqual([...i.keys],[same?'KeyU':'KeyF']);
  assert.deepEqual([...i._accP],[same?'KeyU':'KeyF']);
});
test('tap from old layer cannot leak into the next seat action',()=>{
  const i=setup();
  i._keyDown('KeyU','keyboard');i._keyUp('KeyU');
  pushContext(i,'vehicle',{pass:true});applyContexts(i);
  assert.equal(i._accP.size+i._accR.size+i._muted.size,0);
});
test('seat removal forgets cached reader, analog state and queued pad edges',()=>{
  const i=setup(), s=i.seats[0];
  readableMap(i,s);
  i.analog.set('PadLT@1',0.2);i._muted.add('PadLT@1');
  i._keyDown('PadA@1','pad');i._keyDown('PadA@2','pad');
  s.remove();s.remove();
  assert.ok(!i._readable?.has(s));
  assert.equal(i.analog.size+i._muted.size,0);
  for (const k of ['keys','justPressed','justReleased','_accP','_accR']) assert.ok(!i[k].has('PadA@1'));
  assert.ok(i.keys.has('PadA@2'));
});
test('disconnect unblocks muted half triggers and sends one release per held key',()=>{
  const i=setup();
  i._padOn=i.seats[0]._padOn=true;
  for(const suffix of ['','@1']){
    i.analog.set('PadLT'+suffix,0.2);i._muted.add('PadLT'+suffix);
    i._keyDown('PadA'+suffix,'pad');
  }
  pollPad(i,0);
  assert.equal(i.analog.size+i._muted.size,0);
  assert.equal(i._accR.size,2);i._accR.clear();
  pollPad(i,0);assert.equal(i._accR.size,0);
});
