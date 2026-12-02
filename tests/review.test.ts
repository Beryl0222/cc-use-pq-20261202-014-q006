
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyze } from '../src/analysis.js';
import { perLaneErrors, readCalibrationPack, sweep } from '../src/calibration.js';
import { parseProfile } from '../src/contracts.js';
import { Journal } from '../src/journal.js';
import { changedExchanges, checkReferences, readReferences } from '../src/reference.js';
import { acquisitionHealth, evidenceView, nearby, timelineCsv } from '../src/report.js';
import { synthProfile, syntheticMeet } from '../src/synthetic.js';

function fixture() {
  const profile=synthProfile();
  const {capture,references}=syntheticMeet(profile);
  const report=analyze(capture,profile,{blockSize:19});
  return {profile,capture,references,report};
}
function directory(t:TestContext) {
  const path=mkdtempSync(join(tmpdir(),'relay-test-'));
  t.after(()=>rmSync(path,{recursive:true,force:true}));
  return path;
}

test('human reference assessment distinguishes drift, extra detections, and missed events', () => {
  const {report,references}=fixture();
  const comments=readReferences(references.map((r,i)=>i===0
    ? {...r,touch:32,launch:null}
    : r),report);
  const quality=checkReferences(report,comments,1);
  assert.deepEqual([quality.correct,quality.outsideTolerance,quality.extra,quality.missing],[5,1,1,1]);
  assert.equal(quality.maxError,2);
  assert.equal(quality.measured,5);
  assert.equal(quality.meanError,0.4);
  assert.equal(quality.rows[0].touch.error,2);
  assert.equal(quality.rows[0].launch.observed,48);
  assert.equal(quality.rows[3].touch.observed,null);
  assert.deepEqual(perLaneErrors(quality),{
    'lane-1':{total:4,errors:1,missing:0,extra:1},
    'lane-2':{total:4,errors:0,missing:1,extra:0},
  });
  const inclusive=checkReferences(report,comments,2);
  assert.equal(inclusive.outsideTolerance,0);
  assert.equal(inclusive.correct,6);
});

test('reference ingestion rejects duplicate, unknown, and off-capture references', () => {
  const {report,references}=fixture();
  const first=references[0];
  assert.throws(()=>readReferences([first,first],report),/标注重复/);
  assert.throws(()=>readReferences([{...first,window:'absent'}],report),/未在分析中登记/);
  assert.throws(()=>readReferences([{...first,touch:170}],report),/reference.touch/);
  assert.throws(()=>readReferences([{...first,launch:12.2}],report),/reference.launch/);
  assert.throws(()=>readReferences([],report),/非空标注列表/);
});

test('a lower coverage threshold recovers an annotated touch, with an auditable trial difference', () => {
  const {profile,capture,references,report}=fixture();
  const adjusted=parseProfile({...profile,id:'single-gap',
    templates:{...profile.templates,touch:{...profile.templates.touch,minCoverage:.85}}});
  const comparison=sweep(capture,[profile,adjusted],references,0,{blockSize:12});
  assert.equal(comparison.originalProfile,profile.id);
  assert.equal(comparison.selectedProfile,'single-gap');
  assert.equal(comparison.captureHash,report.captureHash);
  const [selected,original]=comparison.trials;
  assert.equal(selected.quality.correct,8);
  assert.equal(selected.outOfBand,0);
  assert.equal(original.outOfBand,1);
  assert.equal(original.reportHash,report.analysisHash);
  assert.deepEqual(selected.changes,[{
    lane:'lane-2',window:'exchange-2',before:'missing-touch',after:'matched',touchDelta:null,launchDelta:0,
  }]);
  assert.equal(original.changes.length,0);
  assert.throws(()=>sweep(capture,[profile,profile],references,0),/对照标定/);
  assert.throws(()=>sweep(capture,[profile,{...adjusted,frequency:251}],references,0),/对照标定/);
  assert.throws(()=>readCalibrationPack({profiles:[]}),/候选/);
});

test('comparison rejects a different input even when the same rules run', () => {
  const {profile,capture,report}=fixture();
  const changed=analyze({...capture,meet:{...capture.meet,id:'another-meet'}},profile);
  assert.notEqual(changed.captureHash,report.captureHash);
  assert.throws(()=>changedExchanges(report,changed),/同一份采样/);
  assert.deepEqual(changedExchanges(report,analyze(capture,profile,{blockSize:36})),[]);
});

test('report views retain selected channels, signed intervals and unavailable evidence', () => {
  const {report}=fixture();
  const evidence=evidenceView(report,'lane-2');
  assert.equal(evidence.length,2);
  assert.equal(evidence[0].state,'early');
  assert.equal(evidence[0].gap,-28);
  assert.deepEqual(evidence[0].launch!.channels,['block','aux']);
  assert.equal(evidence[1].touch,null);
  assert.equal(evidence[1].launch!.center,121);
  const near=nearby(report,'lane-2','exchange-1',6);
  assert.deepEqual(near.map(p=>[p.frame,p.kind,p.relation,p.isSelected]),[
    [42,'launch','overlap',true],[49,'touch','overlap',true],
  ]);
  assert.throws(()=>evidenceView(report,'missing'),/报告中不存在/);
  assert.throws(()=>nearby(report,'lane-2','exchange-1',0),/reach/);
});

test('health and CSV report invalid readings separately and preserve empty cells', () => {
  const {report}=fixture();
  const [first,second]=acquisitionHealth(report);
  assert.equal(first.incomplete,1);
  assert.equal(second.incomplete,1);
  assert.equal(second.early,1);
  assert.equal(first.channels.find(c=>c.channel==='aux')!.invalidRatio,1/170);
  assert.equal(second.channels.find(c=>c.channel==='aux')!.invalidRatio,0);
  assert.equal(second.channels.find(c=>c.channel==='aux')!.unavailableSegments,1);
  assert.ok(second.work.unobservedTouch>first.work.unobservedTouch);
  const csv=timelineCsv(report,'lane-2').trimEnd().split('\n');
  assert.equal(csv.length,3);
  assert.match(csv[0],/^lane,window,outcome,touch_frame,launch_frame/);
  assert.match(csv[1],/"early","49","42","-28"/);
  assert.match(csv[2],/"missing-touch",,"121",,,"lane-2:launch:121"/);
});

test('save retries return the original header and reopen the same immutable report', t => {
  const {report}=fixture();
  const path=join(directory(t),'reports.json');
  const first=new Journal(path);
  assert.deepEqual(first.list(),[]);
  const time=new Date('2026-01-02T03:04:05Z');
  const header=first.save('relay-1',report,time);
  const reopened=new Journal(path);
  assert.equal(header.createdAt,time.toISOString());
  assert.equal(header.number,1);
  assert.deepEqual(reopened.get('relay-1'),report);
  assert.deepEqual(reopened.save('relay-1',report,new Date('2026-01-02T03:05:05Z')),header);
  assert.equal(reopened.list('relay-local').length,1);
  assert.equal(reopened.list('another-meet').length,0);
  assert.equal(reopened.save('relay-2',report).number,2);
  assert.throws(()=>reopened.get('unregistered'),/没有该运行/);
  assert.equal(existsSync(path+'.lock'),false);
});

test('a same-name report conflict leaves the first entry and releases the writer lock', t => {
  const {profile,capture,report}=fixture();
  const path=join(directory(t),'reports.json');
  const journal=new Journal(path);
  journal.save('unique',report);
  const alternative=analyze({...capture,meet:{...capture.meet,id:'other'}},profile);
  assert.throws(()=>journal.save('unique',alternative),/已保存另一份报告/);
  assert.equal(journal.get('unique').captureHash,report.captureHash);
  assert.equal(journal.list().length,1);
  assert.equal(existsSync(path+'.lock'),false);
  assert.equal(journal.save('separate',alternative).number,2);
});

test('a damaged journal rejects further writes and keeps the damaged data for inspection', t => {
  const {report}=fixture();
  const path=join(directory(t),'reports.json');
  const journal=new Journal(path);
  journal.save('first',report);
  const corrupted=readFileSync(path,'utf8').replace('"relay-local"','"relay-edited"');
  writeFileSync(path,corrupted);
  assert.throws(()=>journal.list(),/完整性校验失败/);
  assert.throws(()=>journal.save('later',report),/完整性校验失败/);
  assert.equal(readFileSync(path,'utf8'),corrupted);
  assert.equal(existsSync(path+'.lock'),false);
});

test('recovery respects a live writer and releases an exited writer after verifying the archive', t => {
  const {report}=fixture();
  const path=join(directory(t),'reports.json');
  const journal=new Journal(path);
  journal.save('first',report);
  const lock=path+'.lock';
  writeFileSync(lock,JSON.stringify({pid:process.pid,token:'live'}));
  assert.throws(()=>journal.save('busy',report),/保存操作在运行/);
  assert.throws(()=>journal.recover(),/持锁程序仍在运行/);
  assert.equal(existsSync(lock),true);
  const exited=spawnSync(process.execPath,['-e','process.exit(0)']);
  assert.equal(exited.status,0);
  writeFileSync(lock,JSON.stringify({pid:exited.pid,token:'finished'}));
  assert.equal(journal.recover(),true);
  assert.equal(journal.recover(),false);
  assert.equal(journal.save('resumed',report).number,2);
});

test('CLI exits unsuccessfully on malformed input and supports an offline archive round trip', t => {
  const {profile,capture}=fixture();
  const path=directory(t);
  const capturePath=join(path,'capture.json');
  const profilePath=join(path,'profile.json');
  const archivePath=join(path,'register.json');
  const cli=(...args:string[])=>spawnSync(process.execPath,['dist/src/cli.js',...args],{encoding:'utf8'});
  writeFileSync(capturePath,'[');
  writeFileSync(profilePath,JSON.stringify(profile));
  const rejected=cli('analyze','--capture',capturePath,'--profile',profilePath);
  assert.notEqual(rejected.status,0);
  assert.match(rejected.stderr,/capture/);
  writeFileSync(capturePath,JSON.stringify(capture));
  const saved=cli('archive','--capture',capturePath,'--profile',profilePath,
    '--journal',archivePath,'--run','offline');
  assert.equal(saved.status,0,saved.stderr);
  const read=cli('health','--journal',archivePath,'--run','offline');
  assert.equal(read.status,0,read.stderr);
  assert.equal(JSON.parse(read.stdout)[1].early,1);
});
