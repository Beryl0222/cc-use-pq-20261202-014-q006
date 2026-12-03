import type { Gate, Kind, Template } from './contracts.js';
import { SampleState, supportingChannels, type Tile } from './kernel.js';

export type Boundary = 'threshold' | 'gap' | 'limit' | 'end-of-capture';

export interface Peak {
  id: string;
  kind: Kind;
  start: number;
  end: number;
  center: number;
  score: number;
  coverage: number;
  channels: string[];
  boundary: Boundary;
  /** Only residual background supported this candidate. */
  background?: boolean;
}

export interface DetectorMetrics {
  accepted: number;
  tooShort: number;
  tooLong: number;
  clipped: number;
  merged: number;
}

interface OpenPeak {
  start: number;
  center: number;
  score: number;
  coverage: number;
  support: number;
  background: boolean;
}

function stronger(left: Peak, right: Peak): Peak {
  if (left.score !== right.score) {
    return left.score > right.score ? left : right;
  }
  if (left.coverage !== right.coverage) {
    return left.coverage > right.coverage ? left : right;
  }
  return left.center <= right.center ? left : right;
}

export class Detector {
  private next = 0;
  private current: OpenPeak | null = null;
  private pending: Peak | null = null;
  private suppressed = false;
  private finished = false;
  readonly metrics: DetectorMetrics = {
    accepted: 0,
    tooShort: 0,
    tooLong: 0,
    clipped: 0,
    merged: 0,
  };

  constructor(private readonly lane: string, private readonly kind: Kind,
              private readonly template: Template, private readonly gate: Gate,
              private readonly output: (peak: Peak) => void) {}

  private flush(frame: number): void {
    if (this.pending && frame - this.pending.end >= this.gate.refractory) {
      // A candidate whose only support is residual background is held back
      // over the wider background spacing before it can look like a real hit.
      const reached = frame - this.pending.end >= this.backgroundSpacing();
      if (this.isBackground(this.pending) && !reached) {
        return;
      }
      this.output(this.pending);
      this.metrics.accepted++;
      this.pending = null;
    }
  }

  private backgroundSpacing(): number {
    return this.gate.backgroundRefractory ?? this.gate.refractory;
  }

  private isBackground(peak: Peak): boolean {
    return peak.background === true;
  }

  private finishPeak(end: number, boundary: Boundary): void {
    if (!this.current) {
      return;
    }
    const peak = this.current;
    this.current = null;
    const width = end - peak.start;
    if (boundary !== 'threshold') {
      this.metrics.clipped++;
    }
    if (width < this.gate.minWidth) {
      this.metrics.tooShort++;
      return;
    }
    if (boundary === 'limit') {
      this.metrics.tooLong++;
    }
    const event: Peak = {
      id: this.lane + ':' + this.kind + ':' + peak.center,
      kind: this.kind,
      start: peak.start,
      end,
      center: peak.center,
      score: peak.score,
      coverage: peak.coverage,
      channels: supportingChannels(this.template, peak.support),
      boundary,
    };
    if (peak.background) {
      event.background = true;
    }
    if (!this.pending || event.start - this.pending.end >= this.gate.refractory) {
      this.flush(event.start);
      this.pending = event;
    } else {
      // Only the strongest event survives, with its own original evidence.
      // The refractory interval is measured from the surviving event.
      this.pending = stronger(this.pending, event);
      this.metrics.merged++;
    }
  }

  private frame(index: number, state: number, score: number, coverage: number, support: number,
                background = false): void {
    if (this.current === null) {
      this.flush(index);
    }
    if (state === SampleState.Missing) {
      this.finishPeak(index, 'gap');
      this.suppressed = false;
      return;
    }
    if (state === SampleState.Flat || score <= this.gate.exit) {
      this.finishPeak(index, 'threshold');
      this.suppressed = false;
      return;
    }
    if (this.suppressed) {
      return;
    }
    if (this.current && index - this.current.start >= this.gate.maxWidth) {
      this.finishPeak(index, 'limit');
      this.suppressed = true;
      return;
    }
    if (!this.current) {
      if (score >= this.gate.enter) {
        this.current = { start: index, center: index, score, coverage, support, background };
      }
      return;
    }
    if (score > this.current.score || (score === this.current.score && coverage > this.current.coverage)) {
      this.current.center = index;
      this.current.score = score;
      this.current.coverage = coverage;
      this.current.support = support;
      this.current.background = background;
    }
  }

  consume(tile: Tile): void {
    const length = tile.end - tile.start;
    if (this.finished || tile.start !== this.next || length < 1 ||
        [tile.scores, tile.state, tile.coverage, tile.support].some(array => array.length !== length)) {
      throw new RangeError('响应区块未按连续顺序提供');
    }
    for (let offset = 0; offset < length; offset++) {
      this.frame(tile.start + offset, tile.state[offset], tile.scores[offset],
        tile.coverage[offset], tile.support[offset], tile.background?.[offset] === 1);
    }
    this.next = tile.end;
  }

  finish(frames: number): DetectorMetrics {
    if (this.finished || this.next !== frames) {
      throw new RangeError('响应区块未完整覆盖采集范围');
    }
    this.finished = true;
    this.finishPeak(frames, 'end-of-capture');
    this.flush(Infinity);
    return { ...this.metrics };
  }
}

