import {
  type Capture, type Meet, type NoiseConfig, type Profile, integer, parseCapture, record, reject,
} from './contracts.js';
import { type LaneData, assemble, hash } from './samples.js';

export interface NoiseSegment {
  id: string;
  lane: string;
  start: number;
  end: number;
  manualTest: boolean;
}

export interface ReferenceSet {
  id: string;
  capture: Capture;
  segments: NoiseSegment[];
}

export interface NoisePack {
  id: string;
  sets: ReferenceSet[];
}

export interface NoiseChannelSummary {
  channel: string;
  status: 'qualified' | 'insufficient';
  period: number | null;
  periodicity: number | null;
  phaseCoverage: number | null;
  frames: number;
  segments: string[];
  excluded: { id: string; reason: string }[];
  reasons: string[];
  /** How the model scored on discarded reference frames; null when not validated. */
  residual: number | null;
  without: number | null;
}

export interface NoiseLaneSummary {
  lane: string;
  status: 'qualified' | 'insufficient';
  reference: string;
  period: number | null;
  periodicity: number | null;
  phaseCoverage: number | null;
  frames: number;
  segments: string[];
  excluded: { id: string; reason: string }[];
  reasons: string[];
  usable: { segments: string[]; frames: number; channels: string[] };
  channels: NoiseChannelSummary[];
  validation: { frames: number; residual: number; without: number } | null;
}

export interface NoiseSummary {
  pack: string;
  reference: string;
  hash: string;
  lanes: NoiseLaneSummary[];
}

export interface ChannelBackground {
  phase: Float64Array;
  summary: NoiseChannelSummary;
}

export interface LaneBackground {
  status: 'qualified' | 'insufficient';
  channels: Map<string, ChannelBackground>;
  summary: NoiseLaneSummary;
}

export interface LearnedNoise {
  summary: NoiseSummary;
  background: Map<string, LaneBackground>;
  /** Segments each background was learned from; used to state its span. */
  reference: Map<string, NoiseSegment[]>;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value)) {
    reject(field, '编号只允许字母、数字、下划线、点和横线');
  }
  return value;
}

function parseSegment(value: unknown, meet: Meet, set: string): NoiseSegment {
  const raw = record(value, 'noise segment');
  const lane = identifier(raw.lane, set + '.segment.lane');
  if (!meet.lanes.some(item => item.id === lane)) {
    reject(lane, '参考片段使用了未登记泳道');
  }
  const start = integer(raw.start, set + '.segment.start', 0, meet.frames - 1);
  const end = integer(raw.end, set + '.segment.end', start + 1, meet.frames);
  if (raw.manualTest !== undefined && typeof raw.manualTest !== 'boolean') {
    reject(set + '.segment.manualTest', '必须是布尔值');
  }
  return { id: identifier(raw.id, set + '.segment.id'), lane, start, end, manualTest: raw.manualTest === true };
}

function parseSet(value: unknown, profile: Profile, meet: Meet, pack: string): ReferenceSet {
  const raw = record(value, 'noise reference');
  const id = identifier(raw.id, pack + '.reference.id');
  if (!Array.isArray(raw.segments) || !raw.segments.length || raw.segments.length > 64) {
    reject(id, '参考片段需要 1 至 64 项');
  }
  const segments = raw.segments.map(item => parseSegment(item, meet, id));
  const seen = new Set<string>();
  const lanes = new Map<string, NoiseSegment[]>();
  for (const segment of segments) {
    if (seen.has(segment.id)) {
      reject(id, '参考片段编号重复 ' + segment.id);
    }
    seen.add(segment.id);
    const list = lanes.get(segment.lane) ?? [];
    list.push(segment);
    lanes.set(segment.lane, list);
  }
  for (const [lane, list] of lanes) {
    list.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    for (let index = 1; index < list.length; index++) {
      const left = list[index - 1];
      const right = list[index];
      const overlap = Math.min(left.end, right.end) - Math.max(left.start, right.start);
      if (overlap <= 0) {
        continue;
      }
      const usableOverlap = overlap === (left.end - left.start) && overlap === (right.end - right.start);
      // Only two disjoint (or identical) learning segments are truly ambiguous;
      // a short marked manual test may sit inside a background segment, which
      // is intentionally excluded from learning before phases are summed.
      if (!usableOverlap || left.manualTest || right.manualTest) {
        continue;
      }
      reject(lane, '参考片段发生重叠，无法确定归属');
    }
    if (!list.some(segment => !segment.manualTest)) {
      reject(lane, '参考片段全部标为人工试击，没有可用于学习背景的片段');
    }
  }
  // The same parser as a competition capture: packet order, retransmissions,
  // conflicts and the allocation budget behave identically.
  return { id, capture: parseCapture({ meet, packets: raw.packets }, profile), segments };
}

export function readNoisePack(value: unknown, profile: Profile, meet: Meet): NoisePack {
  const raw = record(value, 'noise');
  const id = identifier(raw.id, 'noise.id');
  if (!Array.isArray(raw.references) || !raw.references.length || raw.references.length > 16) {
    reject('noise.references', '参考包需要 1 至 16 套参考');
  }
  const sets = raw.references.map(item => parseSet(item, profile, meet, id));
  if (new Set(sets.map(set => set.id)).size !== sets.length) {
    reject('noise.references', '参考编号重复');
  }
  return { id, sets };
}

interface Run {
  start: number;
  end: number;
  mean: number;
}

function makeRun(plane: { values: Float64Array }, start: number, end: number): Run {
  let sum = 0;
  for (let frame = start; frame < end; frame++) {
    sum += plane.values[frame];
  }
  return { start, end, mean: sum / (end - start) };
}

function runs(plane: { values: Float64Array; mask: Uint8Array }, segment: NoiseSegment,
               skip: Uint8Array | null = null): Run[] {
  const result: Run[] = [];
  let start = -1;
  for (let frame = segment.start; frame < segment.end; frame++) {
    if (plane.mask[frame] === 1 && skip?.[frame] !== 1) {
      if (start < 0) {
        start = frame;
      }
    } else if (start >= 0) {
      result.push(makeRun(plane, start, frame));
      start = -1;
    }
  }
  if (start >= 0) {
    result.push(makeRun(plane, start, segment.end));
  }
  return result;
}

interface Estimate {
  period: number;
  correlation: number;
}

/** Per-model validation against unused reference frames of the same segment. */
interface Validation {
  frames: number;
  residual: number;
  before: number;
}

function periodOf(plane: { values: Float64Array }, segmentRuns: Run[], maxPeriod: number): Estimate | null {
  let best: Estimate | null = null;
  for (let lag = 2; lag <= maxPeriod; lag++) {
    let numerator = 0;
    let leftEnergy = 0;
    let rightEnergy = 0;
    let pairs = 0;
    for (const run of segmentRuns) {
      const length = run.end - run.start;
      // Pairs never cross a run boundary: a missing sample or a reference
      // segment edge is never spliced into a longer apparent period.
      for (let offset = 0; offset + lag < length; offset++) {
        const a = plane.values[run.start + offset] - run.mean;
        const b = plane.values[run.start + offset + lag] - run.mean;
        numerator += a * b;
        leftEnergy += a * a;
        rightEnergy += b * b;
        pairs++;
      }
    }
    if (pairs < 4 || leftEnergy <= 1e-18 || rightEnergy <= 1e-18) {
      continue;
    }
    const correlation = numerator / Math.sqrt(leftEnergy * rightEnergy);
    if (!best || correlation > best.correlation + 1e-12
      || (Math.abs(correlation - best.correlation) <= 1e-12 && lag < best.period)) {
      best = { period: lag, correlation };
    }
  }
  return best;
}

function requiredChannels(profile: Profile): string[] {
  const names = new Set<string>();
  for (const kind of ['touch', 'launch'] as const) {
    for (const channel of profile.templates[kind].channels) {
      names.add(channel.id);
    }
  }
  return [...names].sort();
}

function learnChannel(channel: string, profile: Profile, config: NoiseConfig, lane: LaneData,
                      segments: NoiseSegment[], skip: Uint8Array,
                      excluded: { id: string; reason: string }[]): ChannelBackground {
  const plane = lane.channels.get(channel);
  if (!plane) {
    return {
      phase: new Float64Array(0),
      summary: {
        channel, status: 'insufficient', period: null, periodicity: null, phaseCoverage: null,
        frames: 0, segments: [], excluded, reasons: ['通道未登记'], residual: null, without: null,
      },
    };
  }
  // Segments marked as manual test hits never teach the background.
  const usable = segments.filter(segment => !segment.manualTest);
  const reasons: string[] = [];
  const used: string[] = [];
  const estimates: Estimate[] = [];
  const localExcluded = [...excluded];
  let frames = 0;
  for (const segment of usable) {
    const segmentRuns = runs(plane, segment, skip);
    const valid = segmentRuns.reduce((total, run) => total + run.end - run.start, 0);
    if (valid === 0) {
      localExcluded.push({ id: segment.id, reason: '片段内没有可用采样' });
      continue;
    }
    used.push(segment.id);
    frames += valid;
    const estimate = periodOf(plane, segmentRuns, config.maxPeriod);
    if (!estimate) {
      localExcluded.push({ id: segment.id, reason: '片段太短，无法估计周期' });
    } else if (estimate.correlation >= config.minPeriodicity) {
      estimates.push(estimate);
    }
  }
  if (used.length < config.minSegments) {
    reasons.push('可用参考片段少于 ' + config.minSegments + ' 段');
  }
  if (frames < config.minFrames) {
    reasons.push('可用参考帧少于 ' + config.minFrames + ' 帧');
  }
  let period: number | null = null;
  let periodicity: number | null = null;
  let phaseCoverage: number | null = null;
  let phase = new Float64Array(0);
  const votes = new Map<number, Estimate[]>();
  for (const estimate of estimates) {
    const list = votes.get(estimate.period) ?? [];
    list.push(estimate);
    votes.set(estimate.period, list);
  }
  let winner: number | null = null;
  let winnerVotes: Estimate[] = [];
  for (const [candidate, list] of votes) {
    if (winner === null || list.length > winnerVotes.length
      || (list.length === winnerVotes.length && candidate < winner)) {
      winner = candidate;
      winnerVotes = list;
    }
  }
  if (winner === null) {
    reasons.push('可用参考片段中没有足够的周期性');
  } else {
    period = winner;
    periodicity = winnerVotes.reduce((total, item) => total + item.correlation, 0) / winnerVotes.length;
    const sums = new Float64Array(winner);
    const counts = new Uint32Array(winner);
    for (const segment of usable) {
      for (let frame = segment.start; frame < segment.end; frame++) {
        if (plane.mask[frame] !== 1 || skip[frame] === 1) {
          continue;
        }
        const phaseIndex = frame % winner;
        sums[phaseIndex] += plane.values[frame];
        counts[phaseIndex]++;
      }
    }
    let observed = 0;
    for (let index = 0; index < winner; index++) {
      if (counts[index] > 0) {
        observed++;
        sums[index] /= counts[index];
      }
    }
    phaseCoverage = observed / winner;
    if (phaseCoverage < config.minPhaseCoverage) {
      reasons.push('相位覆盖不足 ' + config.minPhaseCoverage);
    } else {
      phase = sums;
    }
  }
  const qualified = reasons.length===0 && period !== null && phase.length === period;
  let validation: Validation | null = null;
  if (qualified) {
    // A separate slice of the same learning frames never enters the average,
    // so the residual says how much this model still leaves in unused frames.
    const held: number[] = [];
    for (const segment of usable) {
      const length = segment.end - segment.start;
      const from = segment.start + Math.max(0, Math.floor(length * 2 / 3));
      for (let frame = from; frame < segment.end; frame++) {
        if (plane.mask[frame] === 1 && skip[frame] !== 1) {
          held.push(frame);
        }
      }
    }
    if (held.length >= 6) {
      let residual = 0;
      let before = 0;
      for (const frame of held) {
        const value = plane.values[frame];
        residual += Math.abs(value - phase[frame % phase.length]);
        before += Math.abs(value);
      }
      validation = {frames: held.length, residual: residual / held.length, before: before / held.length};
    }
  }
  return {
    phase,
    summary: {
      channel,
      status: qualified ? 'qualified' : 'insufficient',
      period,
      periodicity,
      phaseCoverage,
      frames,
      segments: used,
      excluded: localExcluded,
      reasons,
      residual: validation ? validation.residual : null,
      without: validation ? validation.before : null,
    },
  };
}

function learnLane(lane: LaneData, profile: Profile, config: NoiseConfig, set: ReferenceSet): LaneBackground {
  const segments = set.segments.filter(segment => segment.lane === lane.id)
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const manual = segments
    .filter(segment => segment.manualTest)
    .map(segment => ({ id: segment.id, reason: '人工试击片段，不用于学习背景' }));
  // Frames under a marked manual test hit never update any phase average,
  // even when an overlapping background segment covers the same frames.
  const skip = new Uint8Array(lane.channels.values().next().value?.values.length ?? 0);
  for (const segment of segments) {
    if (!segment.manualTest) {
      continue;
    }
    for (let frame = segment.start; frame < segment.end; frame++) {
      skip[frame] = 1;
    }
  }
  const required = requiredChannels(profile);
  const channels = new Map<string, ChannelBackground>();
  if (segments.some(segment => !segment.manualTest)) {
    for (const channel of required) {
      channels.set(channel, learnChannel(channel, profile, config, lane, segments, skip, manual));
    }
  } else {
    for (const channel of required) {
      channels.set(channel, {
        phase: new Float64Array(0),
        summary: {
          channel, status: 'insufficient', period: null, periodicity: null, phaseCoverage: null,
          frames: 0, segments: [], excluded: manual, reasons: ['没有可用的背景片段'], residual: null, without: null,
        },
      });
    }
  }
  const summaries = [...channels.values()].map(channel => channel.summary);
  const qualified = summaries.every(summary => summary.status === 'qualified');
  const periods = new Set(summaries.map(summary => summary.period));
  const frames = Math.max(0, ...summaries.map(summary => summary.frames));
  const usedSegments = [...new Set(summaries.flatMap(summary => summary.segments))].sort();
  const checks = summaries.filter(summary => summary.residual !== null);
  const validation = checks.length===summaries.length && checks.length
    ? {
      frames: Math.max(...checks.map(item => item.frames)),
      residual: Math.max(...checks.map(item => item.residual ?? 0)),
      without: Math.max(...checks.map(item => item.without ?? 0)),
    }
    : null;
  const summary: NoiseLaneSummary = {
    lane: lane.id,
    status: qualified ? 'qualified' : 'insufficient',
    reference: set.id,
    period: qualified && periods.size === 1 ? summaries[0].period : null,
    periodicity: qualified ? Math.min(...summaries.map(item => item.periodicity ?? 0)) : null,
    phaseCoverage: qualified ? Math.min(...summaries.map(item => item.phaseCoverage ?? 0)) : null,
    frames,
    segments: usedSegments,
    excluded: [...manual, ...summaries.flatMap(summary => summary.excluded)]
      .filter((item, index, all) => all.findIndex(other => other.id === item.id && other.reason === item.reason) === index),
    reasons: qualified ? [] : [...new Set(summaries.flatMap(summary => summary.reasons))],
    usable: {
      segments: usedSegments,
      frames,
      channels: summaries.filter(summary => summary.frames > 0).map(summary => summary.channel),
    },
    channels: summaries,
    validation,
  };
  return { status: summary.status, channels, summary };
}

export function learnNoise(pack: NoisePack, profile: Profile, meet: Meet,
                           config: NoiseConfig | undefined = profile.noise): LearnedNoise {
  if (!config) {
    reject('noise', '标定未启用噪声校正');
  }
  const set = pack.sets.find(item => item.id === config.reference);
  if (!set) {
    reject('noise.reference', '参考包中没有 ' + config.reference);
  }
  const assembled = assemble(set.capture, profile);
  const background = new Map<string, LaneBackground>();
  for (const lane of assembled.lanes) {
    background.set(lane.id, learnLane(lane, profile, config, set));
  }
  const summary: NoiseSummary = {
    pack: pack.id,
    reference: set.id,
    hash: noiseHash(pack, set, background),
    lanes: [...background.values()].map(item => item.summary),
  };
  const reference = new Map<string, NoiseSegment[]>();
  for (const lane of assembled.lanes) {
    reference.set(lane.id, set.segments.filter(segment => segment.lane === lane.id));
  }
  return { summary, background, reference };
}

function noiseHash(pack: NoisePack, set: ReferenceSet, background: Map<string, LaneBackground>): string {
  // Digest covers what was learned and from which segments, not how the
  // reference packets happened to be transported or split.
  return hash({
    pack: pack.id,
    reference: set.id,
    segments: set.segments,
    lanes: [...background.values()].map(item => item.summary.channels.map(channel => ({
      channel: channel.channel,
      status: channel.status,
      period: channel.period,
      phaseCoverage: channel.phaseCoverage,
      residual: channel.residual,
      frames: channel.frames,
    }))),
  });
}

export function laneBackground(learned: LearnedNoise, laneId: string): LaneBackground | null {
  return learned.background.get(laneId) ?? null;
}

export function applyBackground(lane: LaneData, background: LaneBackground | null): void {
  if (background?.status !== 'qualified') {
    return;
  }
  for (const [channel, learned] of background.channels) {
    const plane = lane.channels.get(channel);
    const correction = lane.corrections.get(channel);
    if (!plane || !learned.phase.length || !correction) {
      continue;
    }
    const period = learned.phase.length;
    for (let frame = 0; frame < plane.values.length; frame++) {
      if (plane.mask[frame] !== 1) {
        continue;
      }
      const value = learned.phase[frame % period];
      correction[frame] = value;
      plane.values[frame] -= value;
    }
  }
}
