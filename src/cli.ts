import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyze, examine, type Options } from './analysis.js';
import { InputError, type Kind, parseCapture, parseProfile, reject } from './contracts.js';
import { Journal } from './journal.js';
import { changedExchanges, checkReferences, readReferences } from './reference.js';
import { acquisitionHealth, evidenceView, nearby, timelineCsv } from './report.js';
import { readCalibrationPack, perLaneErrors, sweep } from './calibration.js';
import { operatorDistribution } from './distribution.js';
import { syntheticMeet, synthProfile } from './synthetic.js';

const commands={
  analyze:'--profile FILE --capture FILE [--block SIZE --budget BYTES]',
  inspect:'--profile FILE --capture FILE --lane ID --kind touch|launch --frame N',
  distribution:'--profile FILE --capture FILE --lane ID --kind touch|launch --start N --end N [--bins N]',
  assess:'--profile FILE --capture FILE --references FILE [--tolerance N]',
  calibrate:'--pack FILE [--tolerance N]',
  archive:'--profile FILE --capture FILE --journal FILE --run ID',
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
    return {
      meet:compact.meet,
      stableAcrossTiles:compact.analysisHash===whole.analysisHash,
      operatorEvidence:evidenceView(reopened),
      acquisition:acquisitionHealth(reopened),
      referenceErrors:perLaneErrors(quality),
      preferredProfile:calibrated.selectedProfile,
      archiveRecovered:new Journal(path).list().length===1,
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
      const {profile,capture}=inputs(args);
      const settings=options(args);
      args.done();
      return analyze(capture,profile,settings);
    }
    case 'inspect': {
      const {profile,capture}=inputs(args);
      const lane=args.take('--lane');
      const operator=kind(args.take('--kind'));
      const frame=args.number('--frame');
      args.done();
      return examine(capture,profile,lane,operator,frame);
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
      const {profile,capture}=inputs(args);
      const references=file(args.take('--references'));
      const tolerance=args.optionalInt('--tolerance',2)!;
      const settings=options(args);
      args.done();
      const report=analyze(capture,profile,settings);
      return checkReferences(report,readReferences(references,report),tolerance);
    }
    case 'calibrate': {
      const pack=readCalibrationPack(file(args.take('--pack')));
      const profiles=pack.profiles.map(parseProfile);
      const capture=parseCapture(pack.capture,profiles[0]);
      const tolerance=args.optionalInt('--tolerance',2)!;
      const settings=options(args);
      args.done();
      return sweep(capture,profiles,pack.references,tolerance,settings);
    }
    case 'archive': {
      const {profile,capture}=inputs(args);
      const journal=new Journal(args.take('--journal'));
      const id=args.take('--run');
      const settings=options(args);
      args.done();
      return journal.save(id,analyze(capture,profile,settings));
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

