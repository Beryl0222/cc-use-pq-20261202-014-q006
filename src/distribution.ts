import { type Capture, type Kind, type Profile, integer, reject } from './contracts.js';
import { assemble, blocks } from './samples.js';
import { computeTile, newCounters, SampleState, supportingChannels, templateRadius } from './kernel.js';
import { effectiveBlock, readOptions, type Options } from './analysis.js';

export interface HistogramBin {
  lower: number;
  upper: number;
  count: number;
}

interface Moments {
  count: number;
  mean: number;
  squares: number;
  min: number;
  max: number;
}

function add(state: Moments, value: number): void {
  state.count++;
  const delta=value-state.mean;
  state.mean+=delta/state.count;
  state.squares+=delta*(value-state.mean);
  state.min=Math.min(state.min,value);
  state.max=Math.max(state.max,value);
}

export function operatorDistribution(capture: Capture, profile: Profile, laneId: string, kind: Kind,
                                     start: number, end: number, binCount: number, raw:Partial<Options>={}) {
  integer(start,'start',0,capture.meet.frames-1);
  integer(end,'end',start+1,capture.meet.frames);
  integer(binCount,'bins',2,100);
  const template=profile.templates[kind];
  const lane=assemble(capture,profile).lanes.find(item=>item.id===laneId);
  if (!lane) {
    reject('lane','泳道未登记');
  }
  const radius=templateRadius(template);
  const opts=readOptions(raw);
  const blockSize=effectiveBlock(capture.meet.frames,template.channels.length,radius,opts);
  const counters=newCounters();
  const statistics:Moments={count:0,mean:0,squares:0,min:Infinity,max:-Infinity};
  const bins:HistogramBin[]=Array.from({length:binCount},(_,i)=>({
    lower:-1+2*i/binCount,
    upper:-1+2*(i+1)/binCount,
    count:0,
  }));
  const supports=new Map<string,number>();
  const states={missing:0,flat:0,available:0};
  let overEnter=0;
  for (const block of blocks(end-start,blockSize,radius)) {
    const tile=computeTile(lane,{
      start:start+block.start,
      end:start+block.end,
      inputStart:Math.max(0,start+block.start-radius),
      inputEnd:Math.min(capture.meet.frames,start+block.end+radius),
    },template,counters);
    for (let i=0; i<tile.state.length; i++) {
      const state=tile.state[i];
      if(state===SampleState.Missing) {
        states.missing++;
        continue;
      }
      if(state===SampleState.Flat) {
        states.flat++;
        continue;
      }
      const value=tile.scores[i];
      states.available++;
      add(statistics,value);
      const bin=Math.max(0,Math.min(binCount-1,Math.floor((value+1)*binCount/2)));
      bins[bin].count++;
      if (value>=profile.gates[kind].enter) {
        overEnter++;
      }
      for (const channel of supportingChannels(template,tile.support[i])) {
        supports.set(channel,(supports.get(channel)??0)+1);
      }
    }
  }
  return {
    lane:laneId,
    kind,
    interval:{start,end},
    states,
    bins,
    support:Object.fromEntries(supports),
    atOrAboveEnter:overEnter,
    moments:statistics.count ? {
      minimum:statistics.min,
      maximum:statistics.max,
      mean:statistics.mean,
      variance:Math.max(0,statistics.squares/statistics.count),
    } : null,
    counters,
  };
}

