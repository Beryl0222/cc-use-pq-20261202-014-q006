
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, examine, readOptions, semanticResult } from '../src/analysis.js';
import { captureCells, parseCapture, parseMeet, parseProfile } from '../src/contracts.js';
import { operatorDistribution } from '../src/distribution.js';
import { correlate, SampleState } from '../src/kernel.js';
import { assemble, blockFootprint, blocks, measureCoverage, slicePlane } from '../src/samples.js';
import { synthProfile, syntheticMeet, touchWave } from '../src/synthetic.js';

test('packet retransmissions and arrival order do not change the detection result', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const first=analyze(capture,profile);
  const reordered={...capture,packets:[...capture.packets].reverse()};
  const second=analyze(reordered,profile,{blockSize:11});
  assert.equal(first.captureHash,second.captureHash);
  assert.equal(first.analysisHash,second.analysisHash);
  assert.deepEqual(second.duplicatePackets,['lane-1-0']);
  assert.deepEqual(second.lanes[0].packets,['lane-1-0','lane-1-34','lane-1-67','lane-1-112']);
  assert.equal(second.lanes[0].operators.touch.peaks[0].center,34);
  assert.equal(second.lanes[0].operators.launch.peaks[0].center,48);
  assert.equal(second.lanes[1].exchanges[0].gapMillis,-28);
});

test('a changed retransmission cannot replace the original ID', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const packet=capture.packets[0];
  const samples=structuredClone(packet.samples);
  samples.pad[0]=35;
  const amended={...packet,samples};
  assert.throws(() => assemble({...capture,packets:[...capture.packets,amended]},profile),
    /同编号数据包内容不一致/);
});

test('overlap is acceptable only if both packets agree on their concrete values', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const consistent={id:'pad-resend',lane:'lane-1',start:1,end:3,samples:{pad:[10,10]}};
  const assembled=assemble({...capture,packets:[...capture.packets,consistent]},profile);
  const lane=assembled.lanes[0];
  const pad=lane.channels.get('pad')!;
  assert.equal(pad.values[1],0);
  assert.equal(pad.mask[2],1);
  assert.ok(lane.packets.includes(consistent.id));
  assert.deepEqual(assembled.duplicatePackets,['lane-1-0']);
  const different={...consistent,samples:{pad:[null,12]}};
  assert.throws(() => assemble({...capture,packets:[different,...capture.packets]},profile),
    /pad 采样在帧 2 冲突/);
});

test('null and out-of-range readings have separate coverage and run counts', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const [a,b]=assemble(capture,profile).lanes;
  assert.deepEqual(a.coverage.find(x=>x.channel==='aux'),{
    channel:'aux',valid:169,missing:0,invalid:1,first:0,last:169,missingRuns:0,invalidRuns:1,
  });
  assert.deepEqual(b.coverage.find(x=>x.channel==='aux'),{
    channel:'aux',valid:169,missing:1,invalid:0,first:0,last:169,missingRuns:1,invalidRuns:0,
  });
  assert.equal(a.channels.get('aux')!.mask[111],2);
  assert.equal(b.channels.get('aux')!.mask[107],0);
  assert.equal(b.channels.get('pad')!.mask[107],1);
});

test('a missing sample may be filled by an independent consistent packet', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const repair={id:'aux-fill',lane:'lane-2',start:107,end:108,samples:{aux:[-5]}};
  const fixed=assemble({...capture,packets:[...capture.packets,repair]},profile);
  const lane=fixed.lanes[1];
  assert.equal(lane.channels.get('aux')!.mask[107],1);
  assert.equal(lane.channels.get('aux')!.values[107],0);
  assert.equal(lane.coverage.find(c=>c.channel==='aux')!.missing,0);
  assert.equal(lane.coverage.find(c=>c.channel==='pad')!.valid,170);
  assert.notEqual(fixed.captureHash,assemble(capture,profile).captureHash);
  assert.throws(() => assemble({...capture,packets:[...capture.packets,{
    ...repair,id:'replace-clipped',lane:'lane-1',start:111,end:112,
  }]},profile),/采样在帧 111 冲突/);
});

test('calibration applies signed gain and zero before correlation', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const [lane]=assemble(capture,profile).lanes;
  const launch=lane.channels.get('block')!;
  assert.ok(launch.values[20]===0);
  assert.equal(launch.values[49],5);
  assert.equal(launch.values[46],-2.5);
  assert.equal(launch.mask[49],1);
  const result=examine(capture,profile,'lane-1','launch',48);
  assert.equal(result.state,SampleState.Available);
  assert.ok(result.score>0.999);
  assert.equal(result.millis,192);
  assert.deepEqual(result.channels.map(c=>[c.id,c.polarity]),[['block',1],['aux',-1]]);
  assert.ok(result.channels.every(c=>c.response.score>0.999));
});

test('a flat valid window and an incomplete nonflat window stay distinguishable', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const flat=examine(capture,profile,'lane-1','touch',16);
  assert.equal(flat.state,SampleState.Flat);
  assert.equal(flat.support,0);
  assert.ok(flat.channels.every(c=>c.rawSamples.every(x=>x.valid)));
  const missing=examine(capture,profile,'lane-2','touch',108);
  assert.equal(missing.state,SampleState.Missing);
  assert.equal(missing.channels[0].response.state,SampleState.Available);
  assert.equal(missing.channels[1].response.state,SampleState.Missing);
  assert.deepEqual(missing.channels[1].rawSamples.find(p=>p.frame===107),
    {frame:107,template:0,valid:false,sample:null});
});

test('edge evidence shows unavailable taps rather than introducing zero padding', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  for (const [frame,outside] of [[0,[-3,-2,-1]],[169,[170,171,172]]] as const) {
    const view=examine(capture,profile,'lane-1','touch',frame);
    assert.equal(view.state,SampleState.Missing);
    for (const member of view.channels) {
      assert.deepEqual(member.rawSamples.filter(p=>!p.valid).map(p=>p.frame),outside);
      assert.equal(member.response.coverage,4/7);
    }
  }
  assert.throws(() => examine(capture,profile,'lane-1','touch',170),/frame/);
  assert.throws(() => examine(capture,profile,'unknown','touch',15),/泳道未登记/);
});

test('stable centered moments retain a shaped signal with a large fixed offset', () => {
  const template=synthProfile().templates.touch.channels[0];
  const offset=1e9;
  const values=Float64Array.from(touchWave,value=>offset+value*4+0.25);
  const mask=new Uint8Array(values.length).fill(1);
  const good=correlate({values,mask,origin:20},23,template,1);
  assert.equal(good.state,SampleState.Available);
  assert.ok(good.score>1-1e-10);
  const reverse=correlate({values,mask,origin:20},23,{...template,polarity:-1},1);
  assert.ok(reverse.score<-1+1e-10);
  const weak=correlate({values:Float64Array.from(touchWave,x=>0.001*x),mask,origin:20},23,template,1);
  assert.equal(weak.state,SampleState.Flat);
});

test('masked correlation compares only paired taps and enforces coverage at the boundary', () => {
  const template=synthProfile().templates.touch.channels[0];
  const mask=Uint8Array.of(1,1,1,0,1,1,1);
  const values=Float64Array.from(touchWave,(x,i)=>i===3?1e30:x*8);
  const input={values,mask,origin:9};
  const accepted=correlate(input,12,template,6/7);
  assert.equal(accepted.state,SampleState.Available);
  assert.equal(accepted.coverage,6/7);
  assert.ok(accepted.score>0.999999);
  const unavailable=correlate(input,12,template,.86);
  assert.equal(unavailable.state,SampleState.Missing);
  assert.equal(unavailable.coverage,6/7);
});

test('bounded tiles cover frames once and retain the exact halo at each end', () => {
  const plan=[...blocks(11,4,3)];
  assert.deepEqual(plan,[
    {start:0,end:4,inputStart:0,inputEnd:7},
    {start:4,end:8,inputStart:1,inputEnd:11},
    {start:8,end:11,inputStart:5,inputEnd:11},
  ]);
  const plane={values:Float64Array.from({length:11},(_,i)=>i*2),mask:new Uint8Array(11).fill(1)};
  const interior=slicePlane(plane,plan[1]);
  assert.equal(interior.origin,1);
  assert.equal(interior.values[0],2);
  assert.equal(interior.values[9],20);
  assert.equal(interior.mask.length,10);
  assert.equal(blockFootprint(plan[1],2),248);
});

test('a tight window budget changes execution tiling without changing detected evidence', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const full=analyze(capture,profile,{blockSize:170});
  const tiny=analyze(capture,profile,{blockSize:170,maxWindowBytes:150});
  const single=analyze(capture,profile,{blockSize:1});
  for (const report of [tiny,single]) {
    assert.equal(report.analysisHash,full.analysisHash);
    assert.deepEqual(semanticResult(report.lanes),semanticResult(full.lanes));
    assert.equal(report.lanes[0].operators.touch.kernel.positions,170);
    assert.ok(report.lanes[0].operators.touch.blockCount>full.lanes[0].operators.touch.blockCount);
    assert.deepEqual(report.lanes[1].operators.launch.detector,full.lanes[1].operators.launch.detector);
  }
  assert.ok(tiny.estimatedPeakTileBytes<=150);
  assert.throws(() => analyze(capture,profile,{maxWindowBytes:100}),/预算无法容纳/);
  assert.throws(() => readOptions({blockSize:0}),/blockSize/);
});

test('segment distributions agree with individual window observations and do not clip at segment ends', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const summary=operatorDistribution(capture,profile,'lane-1','touch',31,36,10,{blockSize:1});
  const details=Array.from({length:5},(_,i)=>examine(capture,profile,'lane-1','touch',31+i));
  const available=details.filter(x=>x.state===SampleState.Available);
  assert.equal(summary.states.available,available.length);
  assert.equal(summary.bins.reduce((n,b)=>n+b.count,0),available.length);
  assert.equal(summary.atOrAboveEnter,1);
  assert.ok(summary.moments!.maximum>0.999);
  assert.equal(summary.support.pad,available.length);
  const compact=operatorDistribution(capture,profile,'lane-1','touch',31,36,10,{blockSize:19});
  assert.deepEqual(compact.bins,summary.bins);
  assert.deepEqual(compact.moments,summary.moments);
  const noSignal=operatorDistribution(capture,profile,'lane-1','touch',0,8,4);
  assert.equal(noSignal.moments,null);
  assert.equal(noSignal.states.missing,3);
  assert.equal(noSignal.states.flat,5);
});

test('capture validation rejects bad lanes, windows, lengths and declared allocation', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const packet=capture.packets[0];
  assert.throws(() => parseCapture({...capture,packets:[{...packet,lane:'unknown'}]},profile),/未登记泳道/);
  assert.throws(() => parseCapture({...capture,packets:[{...packet,samples:{aux:[1]}}]},profile),/采样数/);
  assert.throws(() => parseCapture({...capture,packets:[{...packet,samples:{ghost:[1]}}]},profile),/未登记通道/);
  assert.throws(() => parseMeet({...capture.meet,lanes:[{
    ...capture.meet.lanes[0],finishWindows:[{id:'a',start:5,end:15},{id:'b',start:14,end:22}],
  }]}),/重叠/);
  const many={id:'max',frames:250000,lanes:Array.from({length:12},(_,i)=>({
    id:'lane-'+i,finishWindows:[{id:'incoming',start:0,end:10}],
  }))};
  assert.ok(many.frames*many.lanes.length*profile.channels.length>captureCells);
  assert.throws(() => parseCapture({meet:many,packets:[]},profile),/预算/);
});

test('profile rejects degeneracy before any sample buffers are allocated', () => {
  const profile=synthProfile();
  const touch=profile.templates.touch;
  const withTouch=(part:Partial<typeof touch>)=>({...profile,templates:{...profile.templates,touch:{...touch,...part}}});
  assert.throws(() => parseProfile(withTouch({channels:[{...touch.channels[0],taps:[1,1,1]},touch.channels[1]]})),
    /存在变化/);
  assert.throws(() => parseProfile(withTouch({channels:[touch.channels[0],touch.channels[0]]})),/重复/);
  assert.throws(() => parseProfile({...profile,gates:{...profile.gates,touch:{...profile.gates.touch,exit:.97}}}),
    /结束阈值/);
  assert.throws(() => parseProfile({...profile,channels:[{...profile.channels[0],gain:0},...profile.channels.slice(1)]}),
    /校准增益/);
});

test('coverage reports disjoint missing runs and actual first and last usable frames', () => {
  const values=new Float64Array(9);
  const mask=Uint8Array.of(0,0,2,1,0,1,2,2,0);
  const result=measureCoverage('sensor',{values,mask});
  assert.equal(result.valid,2);
  assert.equal(result.missing,4);
  assert.equal(result.invalid,3);
  assert.equal(result.first,3);
  assert.equal(result.last,5);
  assert.equal(result.missingRuns,3);
  assert.equal(result.invalidRuns,2);
});
