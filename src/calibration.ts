import { analyze, type Analysis, type Options } from './analysis.js';
import { type Capture, type Profile, integer, record, reject } from './contracts.js';
import { checkReferences, changedExchanges, readReferences, type Quality } from './reference.js';

interface Trial {
  profile: string;
  profileHash: string;
  reportHash: string;
  quality: Quality;
  outOfBand: number;
  cost: number;
  changes: ReturnType<typeof changedExchanges>;
}

interface Sweep {
  meet: string;
  captureHash: string;
  originalProfile: string;
  selectedProfile: string;
  trials: Trial[];
  narrative: string;
}

function checkProfiles(profiles: Profile[]): void {
  if (!profiles.length || profiles.length>16) {
    reject('profiles','比较需要 1 至 16 套标定');
  }
  const sampleRate=profiles[0].frequency;
  const channels=profiles[0].channels.map(c=>c.id).sort().join(',');
  const names=new Set<string>();
  for (const profile of profiles) {
    if (names.has(profile.id) || profile.frequency!==sampleRate ||
        profile.channels.map(c=>c.id).sort().join(',')!==channels) {
      reject(profile.id,'对照标定的编号、采样率或物理通道定义不一致');
    }
    names.add(profile.id);
  }
}

function score(quality:Quality, analysis:Analysis): {cost:number;outOfBand:number} {
  const outOfBand=quality.missing+quality.extra+quality.outsideTolerance;
  const reviews=quality.rows.filter(r=>r.outcome==='review').length;
  const cost=outOfBand*4+reviews*2+(quality.meanError??0);
  if (!Number.isFinite(cost) || quality.correct+outOfBand!==quality.rows.length*2) {
    throw new Error(analysis.profile+' 标注评价不一致');
  }
  return {cost,outOfBand};
}

export function sweep(capture:Capture, profiles:Profile[], rawReferences:unknown,
                      tolerance:number, options:Partial<Options>={}): Sweep {
  checkProfiles(profiles);
  integer(tolerance,'tolerance',0,1000);
  const baseline=analyze(capture,profiles[0],options);
  const refs=readReferences(rawReferences,baseline);
  const trials=profiles.map((p,index)=>{
    const analysis=index===0 ? baseline : analyze(capture,p,options);
    const quality=checkReferences(analysis,refs,tolerance);
    return {
      profile:p.id,
      profileHash:analysis.profileHash,
      reportHash:analysis.analysisHash,
      quality,
      ...score(quality,analysis),
      changes:changedExchanges(baseline,analysis),
    };
  });
  trials.sort((a,b)=>a.cost-b.cost || a.outOfBand-b.outOfBand || a.profile.localeCompare(b.profile));
  return {
    meet:capture.meet.id,
    captureHash:baseline.captureHash,
    originalProfile:profiles[0].id,
    selectedProfile:trials[0].profile,
    trials,
    narrative:'依据同一采集和公开标注比较。推荐结果只适用于加入比较的窗口。',
  };
}

export function readCalibrationPack(value: unknown): {capture: unknown; profiles:unknown[]; references: unknown} {
  const raw=record(value,'calibration');
  if (!Array.isArray(raw.profiles) || !raw.profiles.length || raw.profiles.length>16) {
    reject('profiles','标定文件需要一套或多套候选');
  }
  return {capture:raw.capture,profiles:raw.profiles,references:raw.references};
}

export function perLaneErrors(quality:Quality) {
  const lanes=new Map<string,{total:number;errors:number;missing:number;extra:number}>();
  for (const row of quality.rows) {
    if (!lanes.has(row.lane)) {
      lanes.set(row.lane,{total:0,errors:0,missing:0,extra:0});
    }
    const lane=lanes.get(row.lane)!;
    for (const measurement of [row.touch,row.launch]) {
      lane.total++;
      if (measurement.decision==='outside-tolerance') {
        lane.errors++;
      } else if (measurement.decision==='missing') {
        lane.missing++;
      } else if (measurement.decision==='false-positive') {
        lane.extra++;
      }
    }
  }
  return Object.fromEntries(lanes);
}

