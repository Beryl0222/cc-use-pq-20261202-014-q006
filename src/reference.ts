import type { Analysis, LaneRun } from './analysis.js';
import { type Kind, integer, record, reject } from './contracts.js';
import type { Peak } from './events.js';
import type { Exchange } from './exchanges.js';

export interface Reference {
  lane: string;
  window: string;
  touch: number | null;
  launch: number | null;
}

type Probe = {
  expected: number | null;
  observed: number | null;
  error: number | null;
  decision: 'correct' | 'missing' | 'false-positive' | 'outside-tolerance';
};

export interface ReferenceRow {
  lane: string;
  window: string;
  outcome: Exchange['outcome'];
  touch: Probe;
  launch: Probe;
}

export interface Quality {
  framesTolerance: number;
  rows: ReferenceRow[];
  correct: number;
  missing: number;
  extra: number;
  outsideTolerance: number;
  measured: number;
  meanError: number | null;
  maxError: number | null;
}

function entity(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value || value.length > 64) {
    reject(field,'编号无效');
  }
  return value;
}

function expectedFrame(value: unknown, field: string, length: number): number | null {
  return value === null ? null : integer(value,field,0,length - 1);
}

export function readReferences(value: unknown, analysis: Analysis): Reference[] {
  if (!Array.isArray(value) || !value.length || value.length > 144) {
    reject('references','需要一个非空标注列表');
  }
  const lanes = new Map(analysis.lanes.map(lane => [lane.id,new Set(lane.exchanges.map(e => e.window))]));
  const seen = new Set<string>();
  return value.map(input => {
    const raw = record(input,'reference');
    const lane = entity(raw.lane,'reference.lane');
    const window = entity(raw.window,'reference.window');
    if (!lanes.get(lane)?.has(window)) {
      reject(lane + '/' + window,'未在分析中登记');
    }
    const key = lane + '/' + window;
    if (seen.has(key)) {
      reject(key,'标注重复');
    }
    seen.add(key);
    return {
      lane,
      window,
      touch: expectedFrame(raw.touch,'reference.touch',analysis.length),
      launch: expectedFrame(raw.launch,'reference.launch',analysis.length),
    };
  });
}

function observedFrame(peaks: Peak[], id: string | null): number | null {
  if (id === null) {
    return null;
  }
  const peak = peaks.find(value => value.id === id);
  if (!peak) {
    throw new Error('分析引用的事件不存在 ' + id);
  }
  return peak.center;
}

function compareFrame(expected: number | null, observed: number | null, tolerance: number): Probe {
  if (observed === null || expected === null) {
    const decision = expected === observed ? 'correct' : expected === null ? 'false-positive' : 'missing';
    return { expected, observed, error: null, decision };
  }
  const error = observed - expected;
  return {
    expected,
    observed,
    error,
    decision: Math.abs(error) <= tolerance ? 'correct' : 'outside-tolerance',
  };
}

export function checkReferences(analysis: Analysis, refs: Reference[], framesTolerance: number): Quality {
  integer(framesTolerance,'tolerance',0,1000);
  const lanes = new Map(analysis.lanes.map(lane => [lane.id,lane]));
  const quality: Quality = {
    rows: [],
    framesTolerance,
    correct: 0,
    missing: 0,
    extra: 0,
    outsideTolerance: 0,
    measured: 0,
    meanError: null,
    maxError: null,
  };
  let sum = 0;
  for (const ref of refs) {
    const lane = lanes.get(ref.lane);
    const exchange = lane?.exchanges.find(e => e.window===ref.window);
    if (!lane || !exchange) {
      reject(ref.lane + '/' + ref.window,'找不到当前对应窗口');
    }
    const row = {
      lane: ref.lane,
      window: ref.window,
      outcome: exchange.outcome,
      touch: compareFrame(ref.touch,observedFrame(lane.operators.touch.peaks,exchange.touch),framesTolerance),
      launch: compareFrame(ref.launch,observedFrame(lane.operators.launch.peaks,exchange.launch),framesTolerance),
    };
    quality.rows.push(row);
    for (const probe of [row.touch,row.launch]) {
      switch (probe.decision) {
        case 'correct':
          quality.correct++;
          break;
        case 'false-positive':
          quality.extra++;
          break;
        case 'missing':
          quality.missing++;
          break;
        case 'outside-tolerance':
          quality.outsideTolerance++;
          break;
      }
      if (probe.error !== null) {
        const absolute = Math.abs(probe.error);
        sum += absolute;
        quality.measured++;
        quality.maxError = Math.max(quality.maxError ?? 0,absolute);
      }
    }
  }
  quality.meanError = quality.measured ? sum / quality.measured : null;
  return quality;
}

interface Change {
  lane: string;
  window: string;
  before: Exchange['outcome'];
  after: Exchange['outcome'];
  touchDelta: number | null;
  launchDelta: number | null;
}

function delta(before: LaneRun, after: LaneRun, kind: Kind,
               left: string | null, right: string | null): number | null {
  const a = observedFrame(before.operators[kind].peaks,left);
  const b = observedFrame(after.operators[kind].peaks,right);
  return a === null || b === null ? null : b - a;
}

export function changedExchanges(before: Analysis, after: Analysis): Change[] {
  if (before.captureHash !== after.captureHash || before.frequency !== after.frequency) {
    reject('compare','比较必须使用同一份采样且频率一致');
  }
  const result: Change[] = [];
  const lanes = new Map(after.lanes.map(lane => [lane.id,lane]));
  for (const lane of before.lanes) {
    const updated = lanes.get(lane.id);
    if (!updated) {
      reject(lane.id,'新版报告没有相同泳道');
    }
    const windows = new Map(updated.exchanges.map(e => [e.window,e]));
    for (const old of lane.exchanges) {
      const next = windows.get(old.window);
      if (!next) {
        reject(old.window,'新版报告没有相同窗口');
      }
      if (old.outcome !== next.outcome || old.touch !== next.touch || old.launch !== next.launch) {
        result.push({
          lane: lane.id,
          window: old.window,
          before: old.outcome,
          after: next.outcome,
          touchDelta: delta(lane,updated,'touch',old.touch,next.touch),
          launchDelta: delta(lane,updated,'launch',old.launch,next.launch),
        });
      }
    }
  }
  return result;
}

