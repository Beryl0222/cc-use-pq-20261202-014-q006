import { analyze, type Analysis, type Options } from './analysis.js';
import { type Capture, type Profile, type Meet, integer, record, reject } from './contracts.js';
import {
  annotationCoverage, checkReferences, changedExchanges, commonWindows, readReferences,
  type CoverageView, type Quality,
} from './reference.js';
import { learnNoise, readNoisePack, type NoisePack, type NoiseSummary } from './noise.js';

interface Trial {
  profile: string;
  profileHash: string;
  reportHash: string;
  quality: Quality;
  outOfBand: number;
  cost: number;
  changes: ReturnType<typeof changedExchanges>;
  coverage: CoverageView[];
  /** Marked windows every trial shares, scored separately from the full set. */
  common: Quality;
  noise: NoiseSummary | null;
}

interface Sweep {
  meet: string;
  captureHash: string;
  originalProfile: string;
  selectedProfile: string;
  trials: Trial[];
  commonWindows: { lane: string; window: string }[];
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
  // Only comparable rows form the error sample; ineligible annotations are
  // reported separately and never scored as a missed real signal.
  const outOfBand=quality.missing+quality.extra+quality.outsideTolerance;
  const reviews=quality.rows.filter(r=>r.outcome==='review').length;
  const cost=outOfBand*4+reviews*2+(quality.meanError??0);
  if (!Number.isFinite(cost) || quality.correct+outOfBand!==quality.rows.length*2) {
    throw new Error(analysis.profile+' 标注评价不一致');
  }
  return {cost,outOfBand};
}

function commonRows(quality:Quality, common:{lane:string;window:string}[]): Quality {
  const keys=new Set(common.map(item => item.lane+'/'+item.window));
  const rows=quality.rows.filter(row => keys.has(row.lane+'/'+row.window));
  const probes=rows.flatMap(row=>[row.touch,row.launch]);
  return {...quality,rows,
    correct:probes.filter(p=>p.decision==='correct').length,
    missing:probes.filter(p=>p.decision==='missing').length,
    extra:probes.filter(p=>p.decision==='false-positive').length,
    outsideTolerance:probes.filter(p=>p.decision==='outside-tolerance').length,
  };
}

export function sweep(capture:Capture, profiles:Profile[], rawReferences:unknown,
                      tolerance:number, options:Partial<Options>={}, rawNoise?:unknown,
                      referenceProfile?:Profile): Sweep {
  checkProfiles(profiles);
  integer(tolerance,'tolerance',0,1000);
  const configProfile=referenceProfile ?? profiles[0];
  // A trial set may contain a profile that opted out of correction, but it must
  // still use the same reference model so all trials share the same evidence
  // and the same set of comparable windows.
  const noiseEnabled=configProfile.noise!==undefined;
  if (!noiseEnabled && rawNoise!==undefined) {
    reject('noise','没有启用噪声校正的标定，参考包无处可用');
  }
  let pack: NoisePack | null = null;
  if (noiseEnabled) {
    if (rawNoise===undefined) {
      reject('noise','启用噪声校正的对照需要参考包');
    }
    if (!configProfile.noise) {
      reject('noise','参考包所需的噪声标定未启用');
    }
    pack=readNoisePack(rawNoise,configProfile,capture.meet);
  }
  const baseline=analyze(capture,profiles[0],options,
    pack ? learnNoise(pack,profiles[0],capture.meet,configProfile.noise) : null);
  const refs=readReferences(rawReferences,baseline);
  const trials=profiles.map((p,index)=>{
    const learned=pack ? learnNoise(pack,p,capture.meet,configProfile.noise) : null;
    const analysis=index===0 ? baseline : analyze(capture,p,options,learned);
    const quality=checkReferences(analysis,refs,tolerance);
    const trial:Trial={
      profile:p.id,
      profileHash:analysis.profileHash,
      reportHash:analysis.analysisHash,
      quality,
      ...score(quality,analysis),
      changes:changedExchanges(baseline,analysis),
      coverage:annotationCoverage(analysis,refs),
      noise:analysis.noise,
      common:quality,
    };
    return trial;
  });
  const common=commonWindows(trials.map(trial => trial.coverage));
  const shared=trials.map(trial => commonRows(trial.quality,common));
  trials.forEach((trial,index)=>{
    trial.common=shared[index];
  });
  trials.sort((a,b)=>a.cost-b.cost || a.outOfBand-b.outOfBand || a.profile.localeCompare(b.profile));
  return {
    meet:capture.meet.id,
    captureHash:baseline.captureHash,
    originalProfile:profiles[0].id,
    selectedProfile:trials[0].profile,
    trials,
    commonWindows:common,
    narrative:'依据同一采集和公开标注比较。只有各套标定都具备合格背景的窗口进入共同可比结果；'
      +'参考不足的泳道标注列为不可比，不计为漏检。',
  };
}

export function readCalibrationPack(value: unknown): {
  capture: unknown; profiles:unknown[]; references: unknown; noise: unknown;
} {
  const raw=record(value,'calibration');
  if (!Array.isArray(raw.profiles) || !raw.profiles.length || raw.profiles.length>16) {
    reject('profiles','标定文件需要一套或多套候选');
  }
  return {capture:raw.capture,profiles:raw.profiles,references:raw.references,noise:raw.noise};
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

