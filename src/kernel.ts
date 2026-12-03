import type { Template, TemplateChannel } from './contracts.js';
import type { Block, InputSlice, LaneData } from './samples.js';
import { blockFootprint, slicePlane } from './samples.js';

export enum SampleState {
  Missing = 0,
  Flat = 1,
  Available = 2,
}

export interface ChannelResponse {
  state: SampleState;
  score: number;
  coverage: number;
  energy: number;
}

export interface KernelCounters {
  positions: number;
  comparable: number;
  coverageRejected: number;
  flatRejected: number;
  acceptedChannelWindows: number;
  peakWindowBytes: number;
}

export interface Response {
  state: SampleState;
  score: number;
  coverage: number;
  support: number;
  /** True when the only support is a channel known to carry learned background. */
  background: boolean;
}

export interface Tile {
  start: number;
  end: number;
  scores: Float64Array;
  coverage: Float32Array;
  support: Uint32Array;
  state: Uint8Array;
  background: Uint8Array;
}

export function newCounters(): KernelCounters {
  return {
    positions: 0,
    comparable: 0,
    coverageRejected: 0,
    flatRejected: 0,
    acceptedChannelWindows: 0,
    peakWindowBytes: 0,
  };
}

interface CenteredMoments {
  count: number;
  sampleMean: number;
  templateMean: number;
  sampleEnergy: number;
  templateEnergy: number;
  coMoment: number;
}

function moments(): CenteredMoments {
  return {
    count: 0,
    sampleMean: 0,
    templateMean: 0,
    sampleEnergy: 0,
    templateEnergy: 0,
    coMoment: 0,
  };
}

function push(summary: CenteredMoments, sample: number, tap: number): void {
  summary.count++;
  const sampleDelta = sample - summary.sampleMean;
  const templateDelta = tap - summary.templateMean;
  summary.sampleMean += sampleDelta / summary.count;
  summary.templateMean += templateDelta / summary.count;
  summary.sampleEnergy += sampleDelta * (sample - summary.sampleMean);
  summary.templateEnergy += templateDelta * (tap - summary.templateMean);
  summary.coMoment += sampleDelta * (tap - summary.templateMean);
}

function clamp(score: number): number {
  return Math.min(1, Math.max(-1, score));
}

export function correlate(input: InputSlice, frame: number, channel: TemplateChannel,
                          minimumCoverage: number): ChannelResponse {
  const radius = channel.taps.length >> 1;
  const left = frame - radius - input.origin;
  const summary = moments();
  let sampleBase = 0;
  let templateBase = 0;
  for (let tapIndex = 0; tapIndex < channel.taps.length; tapIndex++) {
    const sampleIndex = left + tapIndex;
    if (input.mask[sampleIndex] === 1) {
      const value = input.values[sampleIndex];
      const tap = channel.taps[tapIndex];
      if (summary.count === 0) {
        sampleBase = value;
        templateBase = tap;
      }
      push(summary, value - sampleBase, tap - templateBase);
    }
  }
  const coverage = summary.count / channel.taps.length;
  const energy = summary.sampleEnergy;
  if (coverage < minimumCoverage || summary.count < 3) {
    return {
      state: SampleState.Missing,
      score: 0,
      coverage,
      energy,
    };
  }
  if (energy < channel.minEnergy || summary.templateEnergy <= 1e-14) {
    return {
      state: SampleState.Flat,
      score: 0,
      coverage,
      energy,
    };
  }
  const denominator = Math.sqrt(energy) * Math.sqrt(summary.templateEnergy);
  return {
    state: SampleState.Available,
    score: clamp(channel.polarity * summary.coMoment / denominator),
    coverage,
    energy,
  };
}

interface CompiledChannel {
  config: TemplateChannel;
  input: InputSlice;
  bit: number;
}

function combine(channels: CompiledChannel[], frame: number, template: Template,
                 counters: KernelCounters, background: Set<string>): Response {
  let weight = 0;
  let weightedScore = 0;
  let weightedCoverage = 0;
  let accepted = 0;
  let missing = 0;
  let support = 0;
  let supportWeight = 0;
  let backgroundWeight = 0;
  for (const { config, input, bit } of channels) {
    const response = correlate(input, frame, config, template.minCoverage);
    if (response.state === SampleState.Missing) {
      missing++;
    }
    if (response.state !== SampleState.Available) {
      continue;
    }
    accepted++;
    support |= bit;
    weightedScore += response.score * config.weight;
    weightedCoverage += response.coverage * config.weight;
    weight += config.weight;
    supportWeight += config.weight;
    if (background.has(config.id)) {
      backgroundWeight += config.weight;
    }
    counters.acceptedChannelWindows++;
  }
  const onlyBackground = supportWeight > 0 && backgroundWeight === supportWeight;
  if (accepted < template.minChannels) {
    const unknown = accepted + missing >= template.minChannels;
    counters[unknown ? 'coverageRejected' : 'flatRejected']++;
    return {
      state: unknown ? SampleState.Missing : SampleState.Flat,
      score: 0,
      coverage: 0,
      support,
      background: onlyBackground,
    };
  }
  counters.comparable++;
  return {
    state: SampleState.Available,
    score: weightedScore / weight,
    coverage: weightedCoverage / weight,
    support,
    background: onlyBackground,
  };
}

export function templateRadius(template: Template): number {
  return Math.max(...template.channels.map(c => c.taps.length >> 1));
}

function newTile(block: Block): Tile {
  const length = block.end - block.start;
  return {
    start: block.start,
    end: block.end,
    scores: new Float64Array(length),
    coverage: new Float32Array(length),
    support: new Uint32Array(length),
    state: new Uint8Array(length),
    background: new Uint8Array(length),
  };
}

export function computeTile(lane: LaneData, block: Block, template: Template, counters: KernelCounters,
                           background: Set<string> = new Set()): Tile {
  const views = template.channels.map((config, index) => ({
    config,
    input: slicePlane(lane.channels.get(config.id)!, block),
    bit: 1 << index,
  }));
  const tile = newTile(block);
  counters.peakWindowBytes = Math.max(counters.peakWindowBytes, blockFootprint(block, views.length));
  for (let frame = tile.start; frame < tile.end; frame++) {
    counters.positions++;
    const offset = frame - tile.start;
    const response = combine(views, frame, template, counters, background);
    tile.scores[offset] = response.score;
    tile.coverage[offset] = response.coverage;
    tile.support[offset] = response.support;
    tile.state[offset] = response.state;
    tile.background[offset] = response.background ? 1 : 0;
  }
  return tile;
}

export function supportingChannels(template: Template, bitset: number): string[] {
  return template.channels.filter((_, index) => (bitset & (1 << index)) !== 0)
    .map(channel => channel.id);
}

