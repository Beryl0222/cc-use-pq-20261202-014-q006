import { type Capture, type Packet, type Profile, type Scalar, parseCapture, parseProfile } from './contracts.js';
import type { Reference } from './reference.js';

export const touchWave = [-1, -1, 0, 4, 1, -1, -1];
export const launchWave = [0, -2, -1, 1, 4, 1, -1];
export const noisePeriod = 7;

export function synthProfile(): Profile {
  return parseProfile({
    id:'relay-default',
    frequency:250,
    channels:[
      {id:'pad',gain:0.5,zero:10,validMin:-100,validMax:100},
      {id:'block',gain:-0.5,zero:10,validMin:-100,validMax:100},
      {id:'aux',gain:1,zero:-5,validMin:-100,validMax:100},
    ],
    templates:{
      touch:{minCoverage:1,minChannels:2,channels:[
        {id:'pad',taps:touchWave,weight:1,polarity:1,minEnergy:2},
        {id:'aux',taps:touchWave,weight:0.5,polarity:1,minEnergy:2},
      ]},
      launch:{minCoverage:1,minChannels:2,channels:[
        {id:'block',taps:launchWave,weight:1,polarity:1,minEnergy:2},
        {id:'aux',taps:launchWave,weight:0.5,polarity:-1,minEnergy:2},
      ]},
    },
    gates:{
      touch:{enter:.97,exit:.64,minWidth:1,maxWidth:12,refractory:5},
      launch:{enter:.97,exit:.64,minWidth:1,maxWidth:12,refractory:5},
    },
    timing:{minimumGap:-8,maximumGap:20,preferredGap:12,earlyTolerance:2},
  });
}

function embed(samples: Scalar[], wave: number[], center: number, signedAmplitude: number): void {
  const left=center-(wave.length>>1);
  for (const [offset,sample] of wave.entries()) {
    samples[left+offset]=(samples[left+offset]??0)+signedAmplitude*sample;
  }
}

function groups(frames: number): Record<'pad'|'block'|'aux',Scalar[]> {
  return {
    pad:new Array<Scalar>(frames).fill(10),
    block:new Array<Scalar>(frames).fill(10),
    aux:new Array<Scalar>(frames).fill(-5),
  };
}

function synthTouch(data: ReturnType<typeof groups>, midpoint: number, scale: number): void {
  embed(data.pad,touchWave,midpoint,2*scale);
  embed(data.aux,touchWave,midpoint,scale);
}

function synthLaunch(data: ReturnType<typeof groups>, midpoint: number, scale: number): void {
  embed(data.block,launchWave,midpoint,-2*scale);
  embed(data.aux,launchWave,midpoint,-scale);
}

function partition(name: string, data: ReturnType<typeof groups>, points: number[]): Packet[] {
  const [first,...ends]=points;
  let start=first;
  return ends.map(end => {
    const packet={
      id:name+'-'+start,
      lane:name,
      start,
      end,
      samples:Object.fromEntries(Object.entries(data).map(([channel, values]) => [channel,values.slice(start,end)])),
    };
    start=end;
    return packet;
  });
}

export function syntheticMeet(profile: Profile): {capture:Capture; references:Reference[]} {  const frames=170;
  const a=groups(frames);
  const b=groups(frames);
  synthTouch(a,34,1.6);
  synthLaunch(a,48,1.25);
  synthTouch(a,96,1.9);
  a.aux[111]=110;
  synthTouch(b,49,2);
  synthLaunch(b,42,1.6);
  synthTouch(b,108,1);
  synthLaunch(b,121,1.25);
  b.aux[107]=null;
  const sequences=[
    ...partition('lane-1',a,[0,34,67,112,170]),
    ...partition('lane-2',b,[0,41,79,122,170]),
  ];
  const capture=parseCapture({meet:{
    id:'relay-local',
    frames,
    lanes:[
      {id:'lane-1',finishWindows:[{id:'exchange-1',start:24,end:70},{id:'exchange-2',start:87,end:141}]},
      {id:'lane-2',finishWindows:[{id:'exchange-1',start:21,end:74},{id:'exchange-2',start:89,end:148}]},
    ],
  },packets:[...sequences].reverse().concat(sequences[0])},profile);
  const references: Reference[]=[
    {lane:'lane-1',window:'exchange-1',touch:34,launch:48},
    {lane:'lane-1',window:'exchange-2',touch:96,launch:null},
    {lane:'lane-2',window:'exchange-1',touch:49,launch:42},
    {lane:'lane-2',window:'exchange-2',touch:108,launch:121},
  ];
  return {capture,references};
}

export function noiseProfile(): Profile {
  return parseProfile({...JSON.parse(JSON.stringify(synthProfile())),id:'relay-denoise',gates:{
    ...JSON.parse(JSON.stringify(synthProfile().gates)),
    touch:{...synthProfile().gates.touch,backgroundRefractory:200},
  },noise:{
    reference:'clean-1',minSegments:2,minFrames:30,minPhaseCoverage:.9,minPeriodicity:.7,maxPeriod:12,
  }});
}

const noiseGain = {pad:2,block:1,aux:1.5};

// The pad fits the touch template most closely at this phase; a one-frame
// offset against a seven-frame period keeps score-balanced noise from
// reaching the enter gate on any single crest.
const noisePadPhase=[0,-1,0.3,-0.9,0.6,-0.7,0.9];

function noiseWave(frame:number, channel:'pad'|'block'|'aux'):number {
  const table=channel==='aux'?[0,-1,0.3,-0.9,0.6,-0.7,0.9]:noisePadPhase;
  const unit=table[frame%noisePeriod];
  return noiseGain[channel]*unit;
}

function addNoise(data:ReturnType<typeof groups>, channel:'pad'|'block'|'aux', start:number, end:number):void {
  for (let frame=start; frame<end; frame++) {
    data[channel][frame]=(data[channel][frame]??0)+noiseWave(frame,channel);
  }
}

function noisyLane(frames:number):ReturnType<typeof groups> {
  const data=groups(frames);
  addNoise(data,'pad',0,frames);
  addNoise(data,'block',0,frames);
  addNoise(data,'aux',0,frames);
  return data;
}

/**
 * Acceptance fixture: periodic instrument noise plus a real short touch on the
 * same lane and frame as a noise crest, a second lane with too little clean
 * reference, then an independent reference set that qualifies it.
 */
export function noisyMeet(profile: Profile): {
  capture:Capture;
  references:Reference[];
  referencesA:{id:string;reference:string;segments:{id:string;lane:string;start:number;end:number;manualTest?:boolean}[];packets:Packet[]};
  referencesB:{id:string;reference:string;segments:{id:string;lane:string;start:number;end:number;manualTest?:boolean}[];packets:Packet[]};
} {
  const frames=170;
  const a=noisyLane(frames);
  const b=noisyLane(frames);
  // Noise crest at 60 coincides with a genuine, short, weak touch on each lane.
  synthTouch(a,60,.55);
  synthLaunch(a,72,1.25);
  synthTouch(b,60,.55);
  synthLaunch(b,72,1.25);
  // Second windows only exercise the launch decision, never touch.
  synthLaunch(a,144,1.25);
  synthLaunch(b,144,1.25);
  // Instrument interruption inside a reference segment for lane 1.
  for (let frame=8; frame<=11; frame++) {
    a.aux[frame]=null;
  }
  // A single manual test hit marked separately and never used for learning.
  // It sits outside every finish window so it cannot enter the review result,
  // and its amplitude is below the template enter gate in this fixture.
  synthTouch(b,20,.55);
  const packets=[
    ...partition('lane-1',a,[0,30,58,90,130,170]),
    ...partition('lane-2',b,[0,30,58,90,130,170]),
  ];
  const capture=parseCapture({meet:{
    id:'relay-noisy',
    frames,
    lanes:[
      {id:'lane-1',finishWindows:[{id:'exchange-1',start:44,end:96},{id:'exchange-2',start:116,end:168}]},
      {id:'lane-2',finishWindows:[{id:'exchange-1',start:44,end:96},{id:'exchange-2',start:116,end:168}]},
    ],
  },packets},profile);
  const references:Reference[]=[
    {lane:'lane-1',window:'exchange-1',touch:60,launch:72},
    {lane:'lane-1',window:'exchange-2',touch:null,launch:144},
    {lane:'lane-2',window:'exchange-1',touch:60,launch:72},
    {lane:'lane-2',window:'exchange-2',touch:null,launch:144},
  ];
  const referencesA={
    id:'noise-pack',
    reference:'clean-1',
    segments:[
      {id:'lane-1-quiet',lane:'lane-1',start:0,end:16},
      {id:'lane-1-back',lane:'lane-1',start:150,end:170},
      {id:'lane-1-manual',lane:'lane-1',start:56,end:68,manualTest:true},
      {id:'lane-2-short',lane:'lane-2',start:0,end:14},
      {id:'lane-2-manual',lane:'lane-2',start:14,end:28,manualTest:true},
    ],
    packets,
  };
  const referencesB={
    id:'noise-pack',
    reference:'clean-1',
    segments:[
      {id:'lane-1-quiet',lane:'lane-1',start:0,end:16},
      {id:'lane-1-back',lane:'lane-1',start:150,end:170},
      {id:'lane-1-manual',lane:'lane-1',start:56,end:68,manualTest:true},
      {id:'lane-2-a',lane:'lane-2',start:0,end:30},
      {id:'lane-2-b',lane:'lane-2',start:150,end:170},
      {id:'lane-2-manual',lane:'lane-2',start:14,end:28,manualTest:true},
    ],
    packets,
  };
  return {capture,references,referencesA,referencesB};
}

