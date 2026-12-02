import type { Analysis, LaneRun } from './analysis.js';
import { type Kind, integer, reject, toMillis } from './contracts.js';
import type { Peak } from './events.js';
import type { Exchange } from './exchanges.js';

export interface EvidenceView {
  lane: string;
  window: string;
  state: Exchange['outcome'];
  touch: Peak | null;
  launch: Peak | null;
  gap: number | null;
  reason: string;
}

function peakFor(lane: LaneRun, kind: Kind, id: string | null): Peak | null {
  if (id===null) {
    return null;
  }
  const peak=lane.operators[kind].peaks.find(item => item.id===id);
  if (!peak) {
    throw new Error(lane.id+' 存在无对应事件的报告引用');
  }
  return peak;
}

export function evidenceView(analysis: Analysis, laneId?: string): EvidenceView[] {
  const lanes=laneId ? analysis.lanes.filter(lane => lane.id===laneId) : analysis.lanes;
  if (!lanes.length) {
    reject('lane','报告中不存在该泳道');
  }
  return lanes.flatMap(lane => lane.exchanges.map(exchange => ({
    lane:lane.id,
    window:exchange.window,
    state:exchange.outcome,
    touch:peakFor(lane,'touch',exchange.touch),
    launch:peakFor(lane,'launch',exchange.launch),
    gap:exchange.gapMillis,
    reason:exchange.reason,
  })));
}

interface ChannelRow {
  channel: string;
  validRatio: number;
  invalidRatio: number;
  firstMillis: number | null;
  lastMillis: number | null;
  unavailableSegments: number;
}

interface Health {
  lane: string;
  channels: ChannelRow[];
  work: {
    touch: number;
    launch: number;
    unobservedTouch: number;
    unobservedLaunch: number;
  };
  review: number;
  early: number;
  incomplete: number;
}

export function acquisitionHealth(analysis: Analysis): Health[] {
  return analysis.lanes.map(lane => {
    const channels=lane.coverage.map(source => ({
      channel:source.channel,
      validRatio:source.valid/analysis.length,
      invalidRatio:source.invalid/analysis.length,
      firstMillis:source.first===null ? null : toMillis(source.first,analysis.frequency),
      lastMillis:source.last===null ? null : toMillis(source.last,analysis.frequency),
      unavailableSegments:source.missingRuns+source.invalidRuns,
    }));
    const {touch,launch}=lane.operators;
    return {
      lane:lane.id,
      channels,
      work:{
        touch:touch.kernel.comparable,
        launch:launch.kernel.comparable,
        unobservedTouch:touch.kernel.coverageRejected,
        unobservedLaunch:launch.kernel.coverageRejected,
      },
      review:lane.exchanges.filter(e=>e.outcome==='review').length,
      early:lane.exchanges.filter(e=>e.outcome==='early').length,
      incomplete:lane.exchanges.filter(e=>e.touch===null || e.launch===null).length,
    };
  });
}

function cell(value: string|number|null): string {
  if (value===null) {
    return '';
  }
  return '"'+String(value).replaceAll('"','""')+'"';
}

export function timelineCsv(analysis: Analysis, lane?: string): string {
  const rows=evidenceView(analysis,lane);
  const header=['lane','window','outcome','touch_frame','launch_frame','gap_millis','touch_evidence','launch_evidence'];
  return [header.join(','),...rows.map(row => [
      row.lane,
      row.window,
      row.state,
      row.touch?.center ?? null,
      row.launch?.center ?? null,
      row.gap,
      row.touch?.id ?? null,
      row.launch?.id ?? null,
    ].map(cell).join(','))].join('\n')+'\n';
}

export interface Neighborhood {
  frame: number;
  millis: number;
  kind: Kind;
  relation: 'overlap' | 'upstream' | 'downstream';
  id: string;
  score: number;
  supports: string[];
  isSelected: boolean;
}

export function nearby(analysis: Analysis, laneId: string, window: string, reach: number): Neighborhood[] {
  integer(reach,'reach',1,5000);
  const lane=analysis.lanes.find(item=>item.id===laneId);
  const record=lane?.exchanges.find(item=>item.window===window);
  if (!lane || !record) {
    reject('window','报告中不存在该交接');
  }
  const touch=peakFor(lane,'touch',record.touch);
  const launch=peakFor(lane,'launch',record.launch);
  if (!touch && !launch) {
    return [];
  }
  const left=Math.min(touch?.center ?? launch!.center,launch?.center ?? touch!.center);
  const right=Math.max(touch?.center ?? launch!.center,launch?.center ?? touch!.center);
  return [...lane.operators.touch.peaks,...lane.operators.launch.peaks]
    .filter(p=>p.center>=left-reach && p.center<=right+reach)
    .sort((a,b)=>a.center-b.center || a.kind.localeCompare(b.kind)).map(p=>({
      frame:p.center,
      millis:toMillis(p.center,analysis.frequency),
      kind:p.kind,
      relation:p.center<left?'upstream':p.center>right?'downstream':'overlap',
      id:p.id,
      score:p.score,
      supports:p.channels,
      isSelected:p.id===record.touch || p.id===record.launch,
    }));
}

