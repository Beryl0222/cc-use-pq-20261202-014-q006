import { type Capture, type Kind, type Profile, kinds, integer, reject, toMillis } from './contracts.js';
import { assemble, blocks, hash, type Coverage, type LaneData } from './samples.js';
import { computeTile, correlate, newCounters, templateRadius, type KernelCounters } from './kernel.js';
import { Detector, type DetectorMetrics, type Peak } from './events.js';
import { assignExchanges, type Exchange, type Outcome } from './exchanges.js';

export interface Options {
  blockSize: number;
  maxWindowBytes: number;
}

export interface OperatorRun {
  kernel: KernelCounters;
  detector: DetectorMetrics;
  blockCount: number;
  peaks: Peak[];
}

export interface LaneRun {
  id: string;
  coverage: Coverage[];
  packets: string[];
  operators: Record<Kind, OperatorRun>;
  exchanges: Exchange[];
  unused: string[];
}

export interface Analysis {
  version: 1;
  meet: string;
  frequency: number;
  length: number;
  profile: string;
  profileHash: string;
  captureHash: string;
  analysisHash: string;
  duplicatePackets: string[];
  options: Options;
  estimatedPeakTileBytes: number;
  lanes: LaneRun[];
  counts: Record<Outcome, number>;
}

export const defaultOptions: Options = {
  blockSize: 128,
  maxWindowBytes: 8 * 1024 * 1024,
};

export function readOptions(input: Partial<Options>): Options {
  return {
    blockSize: integer(input.blockSize ?? defaultOptions.blockSize, 'blockSize', 1, 250000),
    maxWindowBytes: integer(input.maxWindowBytes ?? defaultOptions.maxWindowBytes, 'maxWindowBytes', 64, 64 * 1024 * 1024),
  };
}

export function effectiveBlock(frames: number, channels: number, radius: number, options: Options): number {
  const inputBytesPerPosition = channels * 9;
  const responseBytesPerPosition = 17;
  const fits = (count: number) =>
    Math.min(frames, count + 2 * radius) * inputBytesPerPosition + count * responseBytesPerPosition <= options.maxWindowBytes;
  if (!fits(1)) {
    reject('maxWindowBytes', '预算无法容纳单帧及模板所需的输入邻域');
  }
  let left = 1;
  let right = Math.min(frames, options.blockSize);
  while (left < right) {
    const middle = Math.ceil((left + right) / 2);
    if (fits(middle)) {
      left = middle;
    } else {
      right = middle - 1;
    }
  }
  return left;
}

function runOperator(lane: LaneData, kind: Kind, frames: number, profile: Profile, options: Options): OperatorRun {
  const template = profile.templates[kind];
  const radius = templateRadius(template);
  const blockSize = effectiveBlock(frames, template.channels.length, radius, options);
  const kernel = newCounters();
  const peaks: Peak[] = [];
  const detector = new Detector(lane.id, kind, template, profile.gates[kind], peak => {
    if (peaks.length >= 20000) {
      reject(lane.id, '事件候选超过本地处理上限');
    }
    peaks.push(peak);
  });
  let blockCount = 0;
  for (const block of blocks(frames, blockSize, radius)) {
    const tile = computeTile(lane, block, template, kernel);
    detector.consume(tile);
    blockCount++;
  }
  const detectorStats = detector.finish(frames);
  return {
    kernel,
    detector: detectorStats,
    blockCount,
    peaks,
  };
}

function emptyCounts(): Analysis['counts'] {
  return {
    matched: 0,
    early: 0,
    review: 0,
    'missing-touch': 0,
    'missing-launch': 0,
  };
}

export function semanticResult(lanes: LaneRun[]): object {
  return lanes.map(lane => ({
    id: lane.id,
    coverage: lane.coverage,
    exchanges: lane.exchanges,
    unused: lane.unused,
    touch: lane.operators.touch.peaks,
    launch: lane.operators.launch.peaks,
  }));
}

export function analyze(capture: Capture, profile: Profile, raw: Partial<Options> = {}): Analysis {
  const options = readOptions(raw);
  const prepared = assemble(capture, profile);
  const counts = emptyCounts();
  let estimatedPeakTileBytes = 0;
  const lanes = prepared.lanes.map((lane, index) => {
    const operators = {
      touch: runOperator(lane, 'touch', prepared.frames, profile, options),
      launch: runOperator(lane, 'launch', prepared.frames, profile, options),
    };
    const exchanges = assignExchanges(capture.meet.lanes[index].finishWindows,
      operators.touch.peaks, operators.launch.peaks, profile);
    const assigned = new Set<string>();
    for (const exchange of exchanges) {
      counts[exchange.outcome]++;
      if (exchange.touch) {
        assigned.add(exchange.touch);
      }
      if (exchange.launch) {
        assigned.add(exchange.launch);
      }
    }
    const unused = [];
    for (const kind of kinds) {
      estimatedPeakTileBytes = Math.max(estimatedPeakTileBytes, operators[kind].kernel.peakWindowBytes);
      for (const peak of operators[kind].peaks) {
        if (!assigned.has(peak.id)) {
          unused.push(peak.id);
        }
      }
    }
    return { id: lane.id, coverage: lane.coverage, packets: lane.packets, operators, exchanges, unused };
  });
  const profileHash = hash(profile);
  const analysisHash = hash({ capture: prepared.captureHash, profile: profileHash, result: semanticResult(lanes) });
  return {
    version: 1,
    meet: capture.meet.id,
    frequency: profile.frequency,
    length: prepared.frames,
    profile: profile.id,
    profileHash,
    captureHash: prepared.captureHash,
    analysisHash,
    duplicatePackets: prepared.duplicatePackets,
    options,
    estimatedPeakTileBytes,
    lanes,
    counts,
  };
}

export function examine(capture: Capture, profile: Profile, laneId: string, kind: Kind, frame: number) {
  const assembled = assemble(capture, profile);
  const lane = assembled.lanes.find(item => item.id === laneId);
  if (!lane) {
    reject('lane', '泳道未登记');
  }
  integer(frame,'frame',0,assembled.frames - 1);
  const template = profile.templates[kind];
  const radius = templateRadius(template);
  const block = {
    start: frame,
    end: frame + 1,
    inputStart: Math.max(0, frame - radius),
    inputEnd: Math.min(assembled.frames, frame + radius + 1),
  };
  const details = template.channels.map(channel => {
    const plane = lane.channels.get(channel.id)!;
    const response = correlate({ ...plane, origin: 0 },frame,channel,template.minCoverage);
    return {
      id: channel.id,
      weight: channel.weight,
      polarity: channel.polarity,
      response,
      rawSamples: Array.from({ length: channel.taps.length }, (_, index) => {
        const originalFrame = frame + index - (channel.taps.length >> 1);
        return {
          frame: originalFrame,
          template: channel.taps[index],
          valid: plane.mask[originalFrame] === 1,
          sample: plane.mask[originalFrame] === 1 ? plane.values[originalFrame] : null,
        };
      }),
    };
  });
  const result = computeTile(lane,block,template,newCounters());
  return {
    lane: laneId,
    kind,
    frame,
    millis: toMillis(frame,profile.frequency),
    score: result.scores[0],
    state: result.state[0],
    coverage: result.coverage[0],
    support: result.support[0],
    channels: details,
  };
}

