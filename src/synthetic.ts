import { type Capture, type Packet, type Profile, type Scalar, parseCapture, parseProfile } from './contracts.js';
import type { Reference } from './reference.js';

export const touchWave = [-1, -1, 0, 4, 1, -1, -1];
export const launchWave = [0, -2, -1, 1, 4, 1, -1];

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

export function syntheticMeet(profile: Profile): {capture:Capture; references:Reference[]} {
  const frames=170;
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

