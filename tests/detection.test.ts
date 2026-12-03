
import assert from 'node:assert/strict';
import test from 'node:test';
import { Detector, type Peak } from '../src/events.js';
import { assignExchanges } from '../src/exchanges.js';
import type { Gate, Kind } from '../src/contracts.js';
import { SampleState, type Tile } from '../src/kernel.js';
import { analyze } from '../src/analysis.js';
import { synthProfile, syntheticMeet } from '../src/synthetic.js';

interface ResponseFrame {
  score: number;
  state: SampleState;
  support: number;
  coverage: number;
}
const gate: Gate={enter:.8,exit:.4,minWidth:2,maxWidth:5,refractory:3};

function reading(score:number,coverage=1,support=3,state=SampleState.Available): ResponseFrame {
  return {score,coverage,support,state};
}
function tile(start:number,frames:ResponseFrame[]): Tile {
  return {
    start,
    end:start+frames.length,
    scores:Float64Array.from(frames,x=>x.score),
    state:Uint8Array.from(frames,x=>x.state),
    coverage:Float32Array.from(frames,x=>x.coverage),
    support:Uint32Array.from(frames,x=>x.support),
    background:new Uint8Array(frames.length),
  };
}
function makeDetector(overrides:Partial<Gate>={}) {
  const peaks:Peak[]=[];
  const detector=new Detector('east','touch',synthProfile().templates.touch,
    {...gate,...overrides},peak=>peaks.push(peak));
  return {peaks,detector};
}
function detect(chunks:ResponseFrame[][],overrides:Partial<Gate>={}) {
  const {peaks,detector}=makeDetector(overrides);
  let position=0;
  for (const chunk of chunks) {
    detector.consume(tile(position,chunk));
    position+=chunk.length;
  }
  return {peaks,metrics:detector.finish(position)};
}

test('hysteresis and evidence tie-break carry across blocks', () => {
  const row=[reading(.2),reading(.8,.5),reading(.91,.5,1),reading(.6),reading(.91,.75,2),reading(.4)];
  const all=detect([row]);
  const split=detect([row.slice(0,2),row.slice(2,4),row.slice(4)]);
  assert.deepEqual(split,all);
  assert.deepEqual(split.peaks,[{
    id:'east:touch:4',
    kind:'touch',
    start:1,
    end:5,
    center:4,
    score:.91,
    coverage:.75,
    channels:['aux'],
    boundary:'threshold',
  }]);
  assert.equal(split.metrics.accepted,1);
  assert.equal(split.metrics.clipped,0);
});

test('missing frames close an active event without bridging a gap', () => {
  const hole=reading(.99,0,0,SampleState.Missing);
  const {peaks,metrics}=detect([
    [reading(.9),reading(.94)],
    [hole,reading(.99),reading(.87)],
    [reading(.3)],
  ],{refractory:1});
  assert.deepEqual(peaks.map(p=>[p.start,p.center,p.end,p.boundary]),[
    [0,1,2,'gap'],[3,3,5,'threshold'],
  ]);
  assert.equal(metrics.accepted,2);
  assert.equal(metrics.clipped,1);
  assert.equal(metrics.merged,0);
});

test('a narrower pulse is excluded and never suppresses a nearby viable event', () => {
  const {metrics,peaks}=detect([[reading(.99),reading(.1),reading(.85),reading(.82),reading(.1)]]);
  assert.equal(metrics.tooShort,1);
  assert.equal(metrics.accepted,1);
  assert.equal(metrics.merged,0);
  assert.equal(peaks[0].center,2);
  assert.equal(peaks[0].end,4);
});

test('a long plateau is clipped once and only a new rise can restart detection', () => {
  const {metrics,peaks}=detect([
    [reading(.9),reading(.89),reading(.91),reading(.92)],
    [reading(.93),reading(.94),reading(.99),reading(.91),reading(.4)],
    [reading(.97),reading(.89),reading(.2)],
  ]);
  assert.deepEqual(peaks.map(p=>[p.start,p.end,p.center,p.boundary]),[
    [0,5,4,'limit'],[9,11,9,'threshold'],
  ]);
  assert.equal(metrics.tooLong,1);
  assert.equal(metrics.clipped,1);
  assert.equal(metrics.accepted,2);
});

test('refractory proximity chooses the strongest original event and preserves its channels', () => {
  const {peaks,metrics}=detect([
    [reading(.87,.5,1),reading(.89,.5,1),reading(.2)],
    [reading(.94,1,2),reading(.9),reading(.3),reading(.2)],
  ]);
  assert.equal(metrics.merged,1);
  assert.equal(metrics.accepted,1);
  assert.equal(peaks[0].start,3);
  assert.equal(peaks[0].center,3);
  assert.equal(peaks[0].end,5);
  assert.deepEqual(peaks[0].channels,['aux']);
});

test('exact refractory spacing preserves both otherwise valid events', () => {
  const {peaks,metrics}=detect([[
    reading(.84),reading(.92),reading(.2),reading(.2),reading(.2),
    reading(.84),reading(.92),reading(.2),
  ]]);
  assert.equal(metrics.accepted,2);
  assert.equal(metrics.merged,0);
  assert.deepEqual(peaks.map(p=>p.center),[1,6]);
});

test('a capture ending above exit retains the event with a clipped boundary', () => {
  const {peaks,metrics}=detect([[reading(.3),reading(.95)],[reading(.62)]]);
  assert.equal(metrics.accepted,1);
  assert.equal(metrics.clipped,1);
  assert.equal(peaks[0].boundary,'end-of-capture');
  assert.equal(peaks[0].start,1);
  assert.equal(peaks[0].end,3);
});

test('a flat response closes an open event even if its score field is high', () => {
  const flat=reading(.999,1,0,SampleState.Flat);
  const {peaks,metrics}=detect([[reading(.9),reading(.92),flat,reading(.93),reading(.9),flat]],
    {refractory:1});
  assert.equal(metrics.clipped,0);
  assert.deepEqual(peaks.map(p=>[p.end,p.boundary]),[[2,'threshold'],[5,'threshold']]);
});

test('invalid tile coverage and incomplete finalization are rejected without advancing state', () => {
  const {detector,peaks}=makeDetector();
  assert.throws(()=>detector.consume(tile(1,[reading(.9)])),/连续顺序/);
  const broken={...tile(0,[reading(.9)]),coverage:new Float32Array(0)};
  assert.throws(()=>detector.consume(broken),/连续顺序/);
  detector.consume(tile(0,[reading(.90),reading(.89)]));
  assert.throws(()=>detector.finish(3),/完整覆盖/);
  detector.consume(tile(2,[reading(.2)]));
  assert.equal(detector.finish(3).accepted,1);
  assert.equal(peaks[0].center,0);
  assert.throws(()=>detector.consume(tile(3,[reading(.9)])),/连续顺序/);
});

function peak(kind:Kind,center:number,attributes:Partial<Peak>={}): Peak {
  return {
    id:kind+':'+center,
    kind,
    center,
    start:center,
    end:center+1,
    score:.96,
    coverage:1,
    channels:[kind==='touch'?'pad':'block'],
    boundary:'threshold',
    ...attributes,
  };
}

test('assignment includes the start, excludes the end, and never borrows across windows', () => {
  const profile=synthProfile();
  const windows=[{id:'one',start:10,end:30},{id:'two',start:30,end:52}];
  const touches=[peak('touch',9),peak('touch',10),peak('touch',30)];
  const launches=[peak('launch',22),peak('launch',52)];
  const result=assignExchanges(windows,touches,launches,profile);
  assert.equal(result[0].touch,'touch:10');
  assert.equal(result[0].launch,'launch:22');
  assert.equal(result[0].gapFrames,12);
  assert.equal(result[0].gapMillis,48);
  assert.equal(result[1].touch,'touch:30');
  assert.equal(result[1].launch,null);
  assert.equal(result[1].outcome,'missing-launch');
});

test('timing tolerance is inclusive at its boundary and uses signed milliseconds', () => {
  const profile=synthProfile();
  const windows=[{id:'opening',start:10,end:30},{id:'closing',start:40,end:70}];
  const touches=[peak('touch',20),peak('touch',50)];
  const launches=[peak('launch',18),peak('launch',47)];
  const [inside,early]=assignExchanges(windows,touches,launches,profile);
  assert.equal(inside.outcome,'matched');
  assert.equal(inside.gapFrames,-2);
  assert.equal(inside.gapMillis,-8);
  assert.equal(early.outcome,'early');
  assert.equal(early.gapFrames,-3);
  assert.equal(early.gapMillis,-12);
});

test('a plausible clipped candidate cannot certify an early launch', () => {
  const profile=synthProfile();
  const windows=[{id:'exchange',start:10,end:30}];
  const touches=[peak('touch',20,{boundary:'gap'})];
  const launches=[peak('launch',13)];
  const [result]=assignExchanges(windows,touches,launches,profile);
  assert.equal(result.gapFrames,-7);
  assert.equal(result.outcome,'review');
  assert.match(result.reason,/截断/);
  assert.equal(result.touch,'touch:20');
});

test('when no timed match exists, both evidence pointers remain available for manual review', () => {
  const profile=synthProfile();
  const [result]=assignExchanges([{id:'exchange',start:3,end:61}],
    [peak('touch',8)], [peak('launch',55)],profile);
  assert.equal(result.outcome,'review');
  assert.equal(result.touch,'touch:8');
  assert.equal(result.launch,'launch:55');
  assert.equal(result.gapMillis,null);
  assert.match(result.reason,/规定间隔/);
});

test('candidate ranking favors an intact preferred gap over a stronger but clipped pulse', () => {
  const profile=synthProfile();
  const windows=[{id:'exchange',start:7,end:30}];
  const launches=[peak('launch',23,{score:.89}),peak('launch',26,{score:1,boundary:'limit'})];
  const [result]=assignExchanges(windows,[peak('touch',11)],launches,profile);
  assert.equal(result.outcome,'matched');
  assert.equal(result.launch,'launch:23');
});

test('same-shaped signals on two lanes yield separate events and a missing side stays visible', () => {
  const profile=synthProfile();
  const {capture}=syntheticMeet(profile);
  const result=analyze(capture,profile,{blockSize:13});
  assert.deepEqual(result.counts,{matched:1,early:1,review:0,'missing-touch':1,'missing-launch':1});
  assert.deepEqual(result.lanes[0].exchanges.map(e=>e.touch),['lane-1:touch:34','lane-1:touch:96']);
  assert.deepEqual(result.lanes[1].exchanges.map(e=>e.launch),['lane-2:launch:42','lane-2:launch:121']);
  assert.equal(result.lanes[1].exchanges[1].touch,null);
  assert.equal(result.lanes[1].exchanges[1].gapMillis,null);
});
