import { createHash } from 'node:crypto';
import type { Capture, Channel, Interval, Packet, Profile } from './contracts.js';
import { reject } from './contracts.js';

export interface Plane {
  values: Float64Array;
  mask: Uint8Array;
}

export interface Coverage {
  channel: string;
  valid: number;
  missing: number;
  invalid: number;
  first: number | null;
  last: number | null;
  missingRuns: number;
  invalidRuns: number;
}

export interface LaneData {
  id: string;
  channels: Map<string, Plane>;
  /** Engineering-unit waveform after optional noise correction. */
  original: Map<string, Float64Array>;
  /** Per-frame noise estimate removed from each channel; absent when correction is off. */
  corrections: Map<string, Float64Array>;
  /** Raw physical readings exactly as received, before gain and zero. */
  raw: Map<string, Float64Array>;
  coverage: Coverage[];
  packets: string[];
}

export interface Assembled {
  lanes: LaneData[];
  frames: number;
  captureHash: string;
  duplicatePackets: string[];
}

export function stable(value: unknown): string {
  return JSON.stringify(value, (_, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return item;
    }
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
}

export function hash(value: unknown): string {
  return createHash('sha256').update(stable(value)).digest('hex');
}

type MutableLane = {
  data: Map<string, Plane>;
  raw: Map<string, Float64Array>;
  packets: string[];
};

function newLane(frames: number, channels: Channel[]): MutableLane {
  const data = new Map<string, Plane>();
  const raw = new Map<string, Float64Array>();
  for (const channel of channels) {
    data.set(channel.id, {
      values: new Float64Array(frames),
      mask: new Uint8Array(frames),
    });
    raw.set(channel.id, new Float64Array(frames));
  }
  return { data, raw, packets: [] };
}

function applyChannel(packet: Packet, channel: Channel, plane: Plane, raw: Float64Array): void {
  const samples = packet.samples[channel.id];
  if (!samples) {
    return;
  }
  for (let offset = 0; offset < samples.length; offset++) {
    const frame = packet.start + offset;
    const value = samples[offset];
    if (value === null) {
      continue;
    }
    if (plane.mask[frame] !== 0) {
      if (raw[frame] !== value) {
        reject(packet.id, '与现有 ' + channel.id + ' 采样在帧 ' + frame + ' 冲突');
      }
      continue;
    }
    raw[frame] = value;
    if (value < channel.validMin || value > channel.validMax) {
      plane.mask[frame] = 2;
      continue;
    }
    plane.values[frame] = (value - channel.zero) * channel.gain;
    plane.mask[frame] = 1;
  }
}

export function measureCoverage(name: string, plane: Plane): Coverage {
  let previous = -1;
  const result: Coverage = {
    channel: name,
    valid: 0,
    missing: 0,
    invalid: 0,
    first: null,
    last: null,
    missingRuns: 0,
    invalidRuns: 0,
  };
  for (let frame = 0; frame < plane.mask.length; frame++) {
    const type = plane.mask[frame];
    if (type === 1) {
      result.valid++;
      result.first ??= frame;
      result.last = frame;
    } else if (type === 2) {
      result.invalid++;
      if (previous !== type) {
        result.invalidRuns++;
      }
    } else {
      result.missing++;
      if (previous !== type) {
        result.missingRuns++;
      }
    }
    previous = type;
  }
  return result;
}

function orderedUnique(packets: Packet[]): { packets: Packet[]; duplicates: string[] } {
  const seen = new Map<string, { packet: Packet; fingerprint: string }>();
  const duplicates = new Set<string>();
  for (const packet of packets) {
    const signature = hash(packet);
    const prior = seen.get(packet.id);
    if (prior) {
      if (prior.fingerprint !== signature) {
        reject(packet.id, '同编号数据包内容不一致');
      }
      duplicates.add(packet.id);
    } else {
      seen.set(packet.id, { packet, fingerprint: signature });
    }
  }
  const ordered = [...seen.values()].map(item => item.packet)
    .sort((a, b) => a.lane.localeCompare(b.lane) || a.start - b.start || a.id.localeCompare(b.id));
  return { packets: ordered, duplicates: [...duplicates].sort() };
}

export function assemble(capture: Capture, profile: Profile): Assembled {
  const unique = orderedUnique(capture.packets);
  const working = new Map<string, MutableLane>();
  for (const lane of capture.meet.lanes) {
    working.set(lane.id, newLane(capture.meet.frames, profile.channels));
  }
  for (const packet of unique.packets) {
    const lane = working.get(packet.lane)!;
    lane.packets.push(packet.id);
    for (const channel of profile.channels) {
      applyChannel(packet, channel, lane.data.get(channel.id)!, lane.raw.get(channel.id)!);
    }
  }
  const lanes = capture.meet.lanes.map(lane => {
    const workingLane = working.get(lane.id)!;
    const coverage = [...workingLane.data].map(([name, plane]) => measureCoverage(name, plane));
    const original = new Map<string, Float64Array>();
    const raw = new Map<string, Float64Array>();
    const corrections = new Map<string, Float64Array>();
    for (const [name, plane] of workingLane.data) {
      original.set(name, plane.values.slice());
      raw.set(name, workingLane.raw.get(name)!);
      corrections.set(name, new Float64Array(capture.meet.frames));
    }
    return {
      id: lane.id,
      channels: workingLane.data,
      original,
      corrections,
      raw,
      coverage,
      packets: workingLane.packets,
    };
  });
  return {
    lanes,
    frames: capture.meet.frames,
    captureHash: hash({ meet: capture.meet, packets: unique.packets }),
    duplicatePackets: unique.duplicates,
  };
}

export interface Block extends Interval {
  inputStart: number;
  inputEnd: number;
}

export function* blocks(frames: number, size: number, radius: number): Iterable<Block> {
  for (let start = 0; start < frames; start += size) {
    const end = Math.min(start + size, frames);
    yield {
      start,
      end,
      inputStart: Math.max(0, start - radius),
      inputEnd: Math.min(frames, end + radius),
    };
  }
}

export interface InputSlice {
  values: Float64Array;
  mask: Uint8Array;
  origin: number;
}

export function slicePlane(plane: Plane, block: Block): InputSlice {
  return {
    values: plane.values.subarray(block.inputStart, block.inputEnd),
    mask: plane.mask.subarray(block.inputStart, block.inputEnd),
    origin: block.inputStart,
  };
}

export function blockFootprint(block: Block, channels: number): number {
  return (block.inputEnd - block.inputStart) * channels * 9
    + (block.end - block.start) * (8 + 4 + 4 + 1);
}

