import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze, examine, type Options } from './analysis.js';
import {
  InputError, type Capture, type Kind, type Packet, type Profile, type Scalar,
  parseCapture, parseProfile, reject,
} from './contracts.js';
import { Journal } from './journal.js';
import { annotationCoverage, changedExchanges, checkReferences, readReferences } from './reference.js';
import { acquisitionHealth, evidenceView, nearby, timelineCsv } from './report.js';
import { readCalibrationPack, perLaneErrors, sweep } from './calibration.js';
import { operatorDistribution } from './distribution.js';
import { learnNoise, readNoisePack, type LearnedNoise } from './noise.js';
import { noisyMeet, noiseProfile, syntheticMeet, synthProfile } from './synthetic.js';

const commands={
  analyze:'--profile FILE --capture FILE [--noise FILE --reference ID --block SIZE --budget BYTES]',
  inspect:'--profile FILE --capture FILE --lane ID --kind touch|launch --frame N [--noise FILE --reference ID]',
  calibration:'--profile FILE --capture FILE [--noise FILE --reference ID]',
  noise:'--profile FILE --capture FILE --pack FILE [--reference ID]',
  distribution:'--profile FILE --capture FILE --lane ID --kind touch|launch --start N --end N [--bins N]',
  assess:'--profile FILE --capture FILE --references FILE [--noise FILE --reference ID --tolerance N]',
  calibrate:'--pack FILE [--tolerance N]',
  archive:'--profile FILE --capture FILE --journal FILE --run ID [--noise FILE --reference ID]',
  list:'--journal FILE [--meet ID]',
  show:'--journal FILE --run ID [--lane ID]',
  health:'--journal FILE --run ID',
  export:'--journal FILE --run ID [--lane ID]',
  neighbors:'--journal FILE --run ID --lane ID --window ID [--radius N]',
  compare:'--journal FILE --left ID --right ID',
  recover:'--journal FILE',
  demo:'',
};

type Command=keyof typeof commands;

class Arguments {
  readonly command: string;
  private readonly options = new Map<string,string>();
  constructor(raw:string[]) {
    this.command=raw[0] ?? '--help';
    for (let i=1; i<raw.length; i+=2) {
      const flag=raw[i];
      const value=raw[i+1];
      if (!/^--[a-z]+$/.test(flag) || !value || value.startsWith('--') || this.options.has(flag)) {
        reject(flag,'请提供不重复的选项和对应数值');
      }
      this.options.set(flag,value);
    }
  }

  take(flag:string):string;
  take(flag:string, fallback:string):string;
  take(flag:string, fallback?:string):string {
    const value=this.options.get(flag) ?? fallback;
    if (value===undefined) {
      reject(flag,'缺少该选项');
    }
    this.options.delete(flag);
    return value;
  }

  optionalInt(flag:string, fallback?:number):number|undefined {
    const value=this.take(flag,'');
    if (!value) {
      return fallback;
    }
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      reject(flag,'需要非负整数');
    }
    return Number(value);
  }

  number(flag:string):number {
    const result=this.optionalInt(flag);
    if (result===undefined) {
      reject(flag,'缺少该选项');
    }
    return result;
  }

  done():void {
    if (this.options.size) {
      reject(this.command,'不支持选项 '+[...this.options.keys()].join(', '));
    }
  }
}

function file(path:string):unknown {
  if (statSync(path).size>128*1024*1024) {
    reject(path,'输入文件超过 128 MiB');
  }
  try {
    return JSON.parse(readFileSync(path,'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) {
      reject(path,'输入必须是有效 JSON');
    }
    throw error;
  }
}

function inputs(args:Arguments) {
  const profile=parseProfile(file(args.take('--profile')));
  const capture=parseCapture(file(args.take('--capture')),profile);
  return {profile,capture};
}

function noiseInputs(args:Arguments): {profile:Profile; capture:Capture; learned:LearnedNoise|null} {
  const {profile,capture}=inputs(args);
  const path=args.take('--noise','');
  if (!path) {
    if (profile.noise) {
      reject('--noise','标定启用了噪声校正，分析需要参考包');
    }
    return {profile,capture,learned:null};
  }
  if (!profile.noise) {
    reject('--noise','标定未启用噪声校正');
  }
  const reference=args.take('--reference',profile.noise.reference);
  const pack=readNoisePack(file(path),profile,capture.meet);
  return {profile,capture,learned:learnNoise(pack,{...profile,noise:{...profile.noise,reference}},capture.meet)};
}

function options(args:Arguments):Partial<Options> {
  return {
    blockSize:args.optionalInt('--block'),
    maxWindowBytes:args.optionalInt('--budget'),
  };
}

function kind(value:string):Kind {
  if (value!=='touch' && value!=='launch') {
    reject('--kind','只支持 touch 或 launch');
  }
  return value;
}

/** Re-split the same reference samples at new boundaries and reverse transport order. */
function reblocked(packets:Packet[], frames:number):Packet[] {
  const lanes=new Map<string,Record<string,Scalar[]>>();
  for (const packet of packets) {
    const values=lanes.get(packet.lane)??{};
    lanes.set(packet.lane,values);
    for (const [channel,samples] of Object.entries(packet.samples)) {
      const target=values[channel]??=new Array<Scalar>(frames).fill(null);
      for (const [offset,value] of samples.entries()) {
        target[packet.start+offset]=value;
      }
    }
  }
  const cuts=[0,Math.floor(frames/3),Math.floor(2*frames/3),frames];
  const output:Packet[]=[];
  for (const [lane,channels] of lanes) {
    for (let index=1; index<cuts.length; index++) {
      const start=cuts[index-1];
      const end=cuts[index];
      output.push({
        id:'resplit-'+lane+'-'+index,
        lane,
        start,
        end,
        samples:Object.fromEntries(Object.entries(channels).map(([channel,values])=>
          [channel,values.slice(start,end)])),
      });
    }
  }
  return output.reverse();
}

/** Acceptance scenario for optional noise calibration. */
function calibrationDemo(legacyProfile:Profile) {
  const profile=noiseProfile();
  const {capture,references,referencesA,referencesB}=noisyMeet(profile);
  const off=analyze(capture,legacyProfile,{blockSize:17});
  const pack=readNoisePack({id:referencesA.id,references:[{...referencesA,id:referencesA.reference}]},profile,capture.meet);
  const first=learnNoise(pack,profile,capture.meet);
  const on=analyze(capture,profile,{blockSize:17},first);
  // The same samples are re-split at new boundaries and transported in reverse.
  const shuffled={
    id:referencesA.id,
    references:[{...referencesA,id:referencesA.reference,packets:reblocked(referencesA.packets,170).reverse()}],
  };
  const second=learnNoise(readNoisePack(shuffled,profile,capture.meet),profile,capture.meet);
  const again=analyze(capture,profile,{blockSize:131},second);
  assert.equal(first.summary.hash,second.summary.hash);
  assert.equal(on.analysisHash,again.analysisHash);
  // An independent reference set completes the short lane.
  const completed=readNoisePack({id:referencesB.id,references:[{...referencesB,id:referencesB.reference}]},profile,capture.meet);
  const third=learnNoise(completed,profile,capture.meet);
  const all=analyze(capture,profile,{blockSize:17},third);
  const full=analyze(capture,profile,{blockSize:17},first);
  const comparison=sweep(capture,[legacyProfile,profile],references,0,{blockSize:17},
    {id:referencesA.id,references:[{...referencesA,id:referencesA.reference}]},profile);
  const detail=examine(capture,profile,'lane-1','touch',60,first);
  const rawDetail=examine(capture,legacyProfile,'lane-1','touch',60);
  return {
    rawDetections:off.counts,
    correctedDetections:on.counts,
    firstReference:first.summary.lanes.map(lane=>({
      lane:lane.lane,status:lane.status,period:lane.period,reasons:lane.reasons,
      segments:lane.segments,excluded:lane.excluded.map(item=>item.id),
    })),
    independentReference:third.summary.lanes.map(lane=>({
      lane:lane.lane,status:lane.status,period:lane.period,segments:lane.segments,
    })),
    completedDetections:all.counts,
    coverage:comparison.trials.find(trial=>trial.profile===legacyProfile.id)!.coverage,
    commonWindows:comparison.commonWindows,
    ineligible:comparison.trials.find(trial=>trial.profile===legacyProfile.id)!.quality.ineligible,
    first:checkReferences(full,references,0),
    completed:checkReferences(all,references,0),
    singleFrame:{rawScore:rawDetail.score,correctedScore:detail.score,
      removed:detail.channels.map(channel=>({channel:channel.id,
        samples:channel.originalSamples.map(sample=>[sample.frame,+(sample.noise??0).toFixed(3)])}))},
  };
}

function demo() {
  const profile=synthProfile();
  const {capture,references}=syntheticMeet(profile);
  const compact=analyze(capture,profile,{blockSize:17,maxWindowBytes:550});
  const whole=analyze(capture,profile,{blockSize:170});
  assert.equal(compact.analysisHash,whole.analysisHash);
  assert.equal(compact.duplicatePackets[0],'lane-1-0');
  assert.equal(compact.counts.matched,1);
  assert.equal(compact.counts.early,1);
  assert.equal(compact.counts['missing-launch'],1);
  assert.equal(compact.counts['missing-touch'],1);
  const detail=examine(capture,profile,'lane-1','touch',34);
  assert.ok(detail.score>.999);
  assert.ok(detail.channels.every(c=>c.response.coverage===1));
  const quality=checkReferences(compact,references,0);
  assert.equal(quality.missing,1);
  assert.equal(quality.outsideTolerance,0);
  const directory=mkdtempSync(join(tmpdir(),'relay-demo-'));
  try {
    const path=join(directory,'journal.json');
    new Journal(path).save('relay-demo',compact);
    const reopened=new Journal(path).get('relay-demo');
    assert.equal(reopened.analysisHash,compact.analysisHash);
    assert.deepEqual(reopened.counts,compact.counts);
    assert.ok(timelineCsv(reopened).includes('"early"'));
    const lessStrict=parseProfile({...profile,id:'relay-tolerate-one-gap',
      templates:{...profile.templates,touch:{...profile.templates.touch,minCoverage:.85}}});
    const calibrated=sweep(capture,[profile,lessStrict],references,0,{blockSize:19});
    assert.equal(calibrated.selectedProfile,'relay-tolerate-one-gap');
    const noisy=calibrationDemo(profile);
    return {
      meet:compact.meet,
      stableAcrossTiles:compact.analysisHash===whole.analysisHash,
      operatorEvidence:evidenceView(reopened),
      acquisition:acquisitionHealth(reopened),
      referenceErrors:perLaneErrors(quality),
      preferredProfile:calibrated.selectedProfile,
      archiveRecovered:new Journal(path).list().length===1,
      noiseCalibration:noisy,
    };
  } finally {
    rmSync(directory,{recursive:true,force:true});
  }
}

export function run(raw:string[]):unknown {
  const args=new Arguments(raw);
  if (args.command==='--help' || args.command==='help') {
    args.done();
    return {
      usage:'relay-signal-lab <command> --option value',
      commands:Object.keys(commands),
      arguments:commands,
    };
  }
  switch (args.command as Command) {
    case 'analyze': {
      const {profile,capture,learned}=noiseInputs(args);
      const settings=options(args);
      args.done();
      return analyze(capture,profile,settings,learned);
    }
    case 'inspect': {
      const {profile,capture,learned}=noiseInputs(args);
      const lane=args.take('--lane');
      const operator=kind(args.take('--kind'));
      const frame=args.number('--frame');
      args.done();
      return examine(capture,profile,lane,operator,frame,learned);
    }
    case 'distribution': {
      const {profile,capture}=inputs(args);
      const lane=args.take('--lane');
      const operator=kind(args.take('--kind'));
      const start=args.number('--start');
      const end=args.number('--end');
      const bins=args.optionalInt('--bins',20)!;
      const settings=options(args);
      args.done();
      return operatorDistribution(capture,profile,lane,operator,start,end,bins,settings);
    }
    case 'assess': {
      const {profile,capture,learned}=noiseInputs(args);
      const references=file(args.take('--references'));
      const tolerance=args.optionalInt('--tolerance',2)!;
      const settings=options(args);
      args.done();
      const report=analyze(capture,profile,settings,learned);
      return checkReferences(report,readReferences(references,report),tolerance);
    }
    case 'calibrate': {
      const pack=readCalibrationPack(file(args.take('--pack')));
      const profiles=pack.profiles.map(parseProfile);
      const capture=parseCapture(pack.capture,profiles[0]);
      const tolerance=args.optionalInt('--tolerance',2)!;
      const settings=options(args);
      args.done();
      return sweep(capture,profiles,pack.references,tolerance,settings,pack.noise,
        profiles.find(profile => profile.noise) ?? profiles[0]);
    }
    case 'calibration': {
      const {profile,capture,learned}=noiseInputs(args);
      const references=file(args.take('--references'));
      const tolerance=args.optionalInt('--tolerance',2)!;
      const settings=options(args);
      args.done();
      const report=analyze(capture,profile,settings,learned);
      const refs=readReferences(references,report);
      return {quality:checkReferences(report,refs,tolerance),coverage:annotationCoverage(report,refs)};
    }
    case 'noise': {
      const {profile,capture}=inputs(args);
      if (!profile.noise) {
        reject('--profile','标定未启用噪声校正');
      }
      const path=args.take('--pack');
      const reference=args.take('--reference',profile.noise.reference);
      args.done();
      const pack=readNoisePack(file(path),profile,capture.meet);
      return learnNoise(pack,profile,capture.meet,{...profile.noise,reference}).summary;
    }
    case 'archive': {
      const {profile,capture,learned}=noiseInputs(args);
      const journal=new Journal(args.take('--journal'));
      const id=args.take('--run');
      const settings=options(args);
      args.done();
      return journal.save(id,analyze(capture,profile,settings,learned));
    }
    case 'list': {
      const journal=new Journal(args.take('--journal'));
      const meet=args.take('--meet','');
      args.done();
      return journal.list(meet);
    }
    case 'show':
    case 'health':
    case 'export': {
      const journal=new Journal(args.take('--journal'));
      const name=args.take('--run');
      const lane=args.command==='health' ? '' : args.take('--lane','');
      args.done();
      const report=journal.get(name);
      if (args.command==='export') {
        return timelineCsv(report,lane);
      }
      if (args.command==='health') {
        return acquisitionHealth(report);
      }
      return evidenceView(report,lane);
    }
    case 'neighbors': {
      const journal=new Journal(args.take('--journal'));
      const name=args.take('--run');
      const lane=args.take('--lane');
      const window=args.take('--window');
      const radius=args.optionalInt('--radius',20)!;
      args.done();
      return nearby(journal.get(name),lane,window,radius);
    }
    case 'compare': {
      const journal=new Journal(args.take('--journal'));
      const left=args.take('--left');
      const right=args.take('--right');
      args.done();
      return changedExchanges(journal.get(left),journal.get(right));
    }
    case 'recover': {
      const journal=new Journal(args.take('--journal'));
      args.done();
      return {recovered:journal.recover()};
    }
    case 'demo':
      args.done();
      return demo();
    default:
      reject(args.command,'不支持该操作，使用 --help 查看');
  }
}

try {
  const result=run(process.argv.slice(2));
  process.stdout.write(typeof result==='string' ? result : JSON.stringify(result,null,2)+'\n');
} catch (error) {
  const message=error instanceof Error ? error.message : String(error);
  process.stderr.write(message+'\n');
  process.exitCode=error instanceof InputError ? 2 : 1;
}

