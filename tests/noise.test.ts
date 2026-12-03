import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyze, examine } from '../src/analysis.js';
import { parseProfile } from '../src/contracts.js';
import { operatorDistribution } from '../src/distribution.js';
import { Journal } from '../src/journal.js';
import { learnNoise, readNoisePack } from '../src/noise.js';
import { annotationCoverage, checkReferences, commonWindows, readReferences } from '../src/reference.js';
import { sweep } from '../src/calibration.js';
import { noisyMeet, noiseProfile, noisePeriod, synthProfile } from '../src/synthetic.js';
import type { Packet } from '../src/contracts.js';

function packOf(set: {id: string; reference: string; segments: unknown[]; packets: Packet[]}, id = 'noise-pack') {
  return {id, references: [{...set, id: set.reference}]};
}

function fixture() {
  const profile = noiseProfile();
  const {capture, references, referencesA, referencesB} = noisyMeet(profile);
  return {profile, capture, references, referencesA, referencesB};
}

test('legacy captures without correction stay analysable and keep raw evidence', () => {
  const {profile, capture} = fixture();
  const legacy = {...profile, noise: undefined};
  const report = analyze(capture, legacy, {blockSize: 17});
  assert.equal(report.noise, null);
  assert.equal(report.counts.matched, 0);
  assert.equal(report.counts['missing-touch'], 4);
  const detail = examine(capture, legacy, 'lane-1', 'touch', 60);
  assert.ok(detail.score < 0.85);
  assert.equal(detail.channels[0].originalSamples[3].noise, null);
  assert.equal(detail.channels[0].originalSamples[3].original, detail.channels[0].rawSamples[3].sample);
  // A profile that enables calibration refuses to analyse without a reference.
  assert.throws(() => analyze(capture, profile), /未提供参考包/);
});

test('learned background removes periodic drift without touching the real short touch', () => {
  const {profile, capture, references, referencesA} = fixture();
  const learned = learnNoise(readNoisePack(packOf(referencesA), profile, capture.meet), profile, capture.meet);
  const lane = learned.summary.lanes.find(item => item.lane === 'lane-1')!;
  assert.equal(lane.status, 'qualified');
  assert.equal(lane.period, noisePeriod);
  assert.ok(!lane.segments.includes('lane-1-manual'));
  assert.ok(lane.excluded.some(item => item.id === 'lane-1-manual'));
  const corrected = analyze(capture, profile, {blockSize: 17}, learned);
  assert.equal(corrected.counts.matched, 1);
  assert.equal(corrected.counts['missing-touch'], 3);
  const quality = checkReferences(corrected, references, 0);
  assert.equal(quality.correct, 4);
  assert.equal(quality.missing, 0);
  assert.deepEqual(quality.qualifiedLanes, ['lane-1']);
  // Lane 2's short reference cannot teach a background.
  assert.equal(quality.ineligible.length, 2);
  assert.ok(quality.ineligible.every(item => item.lane === 'lane-2'));
  // The single-frame view keeps both the raw and the corrected waveform.
  const detail = examine(capture, profile, 'lane-1', 'touch', 60, learned);
  assert.ok(detail.score > .99);
  assert.ok(detail.channels.every(channel => channel.originalSamples.every(sample => sample.noise !== null)));
  for (const channel of detail.channels) {
    for (const sample of channel.originalSamples) {
      const correctedSample = channel.rawSamples.find(item => item.frame === sample.frame)!.sample!;
      assert.ok(Math.abs(correctedSample - (sample.original! - sample.noise!)) < 1e-12);
    }
  }
});

test('a missing gap is never spliced into a longer period', () => {
  const {profile, capture, referencesA} = fixture();
  const learned = learnNoise(readNoisePack(packOf(referencesA), profile, capture.meet), profile, capture.meet);
  const lane = learned.summary.lanes.find(item => item.lane === 'lane-1')!;
  assert.equal(lane.period, noisePeriod);
  const corrected = analyze(capture, profile, {blockSize: 13}, learned);
  const competition = analyze(capture, {...profile, noise: undefined}, {blockSize: 13});
  assert.equal(competition.noise, null);
  // The interruption in the aux reference segment is excluded from the phase
  // estimate rather than bridged: the estimate still finds the true period.
  assert.equal(lane.channels.find(item => item.channel === 'aux')!.period, noisePeriod);
  // The reference share of the competition capture is on record, and differs
  // from the competition capture's own span.
  const covered = corrected.calibration.find(item => item.lane === 'lane-1')!;
  assert.deepEqual(covered.ranges, [{start: 0, end: 16}, {start: 150, end: 170}]);
  assert.ok(!covered.ranges.some(range => range.start <= 60 && 60 < range.end));
  assert.throws(() => analyze(capture, profile, {blockSize: 13}), /未提供参考包/);
});

test('reordering, re-splitting and re-blocking the reference changes nothing', () => {
  const {profile, capture, referencesA} = fixture();
  const first = learnNoise(readNoisePack(packOf(referencesA), profile, capture.meet), profile, capture.meet);
  const frames = capture.meet.frames;
  const cuts = [0, 40, 90, frames];
  const rebuilt: Packet[] = [];
  for (const packet of referencesA.packets) {
    void packet;
  }
  const lanes = new Map<string, Record<string, (number | null)[]>>();
  for (const packet of referencesA.packets) {
    const values = lanes.get(packet.lane) ?? {};
    lanes.set(packet.lane, values);
    for (const [channel, samples] of Object.entries(packet.samples)) {
      const target = values[channel] ?? new Array(frames).fill(null);
      values[channel] = target;
      for (const [offset, value] of samples.entries()) {
        target[packet.start + offset] = value;
      }
    }
  }
  let n = 0;
  for (const [lane, channels] of lanes) {
    for (let index = 1; index < cuts.length; index++) {
      rebuilt.push({
        id: 'resplit-' + (n++),
        lane,
        start: cuts[index - 1],
        end: cuts[index],
        samples: Object.fromEntries(Object.entries(channels).map(([channel, values]) =>
          [channel, values.slice(cuts[index - 1], cuts[index])])),
      });
    }
  }
  const second = learnNoise(readNoisePack(packOf({...referencesA, packets: rebuilt.reverse()}),
    profile, capture.meet), profile, capture.meet);
  assert.equal(first.summary.hash, second.summary.hash);
  const one = analyze(capture, profile, {blockSize: 17}, first);
  const other = analyze(capture, profile, {blockSize: 131}, second);
  assert.equal(one.analysisHash, other.analysisHash);
});

test('comparison keeps per-profile coverage and only scores shared comparable windows', () => {
  const {profile, capture, references, referencesA} = fixture();
  const legacy = synthProfile();
  const comparison = sweep(capture, [legacy], references, 0, {blockSize: 17}, packOf(referencesA), profile);
  const trial = comparison.trials[0];
  const coverage = trial.coverage;
  assert.equal(coverage.length, 4);
  assert.deepEqual(coverage.map(item => [item.lane, item.comparable]),
    [['lane-1', true], ['lane-1', true], ['lane-2', false], ['lane-2', false]]);
  // The comparable lane is fully explained; the short lane is listed as ineligible
  // rather than counted as a missed real signal.
  assert.equal(trial.quality.missing, 0);
  assert.equal(trial.quality.correct, 4);
  assert.equal(trial.quality.ineligible.length, 2);
  assert.deepEqual(comparison.commonWindows, [
    {lane: 'lane-1', window: 'exchange-1'},
    {lane: 'lane-1', window: 'exchange-2'},
  ]);
  assert.match(comparison.narrative, /不可比/);
});

test('an independent reference set makes the other lane comparable', () => {
  const {profile, capture, references, referencesB} = fixture();
  const learned = learnNoise(readNoisePack(packOf(referencesB), profile, capture.meet), profile, capture.meet);
  const report = analyze(capture, profile, {blockSize: 17}, learned);
  assert.ok(learned.summary.lanes.every(lane => lane.status === 'qualified'));
  assert.equal(report.counts.matched, 2);
  const quality = checkReferences(report, references, 0);
  assert.equal(quality.correct, 8);
  assert.equal(quality.ineligible.length, 0);
  assert.deepEqual(quality.qualifiedLanes, ['lane-1', 'lane-2']);
  const refs = readReferences(references, report);
  assert.ok(annotationCoverage(report, refs).every(view => view.comparable));
  assert.equal(commonWindows([annotationCoverage(report, refs)]).length, 4);
});

test('reference packs are validated before any background is learned', () => {
  const {profile, capture, referencesA} = fixture();
  const base = {meet: capture.meet, packets: referencesA.packets};
  const set = (segments: unknown[]) => ({id: 'noise-pack', references: [{...referencesA, segments}]});
  const pack = (segments: unknown[]) => readNoisePack(set(segments), profile, capture.meet);
  assert.throws(() => readNoisePack({id: 'p', references: []}, profile, capture.meet), /1 至 16/);
  assert.throws(() => pack([{...referencesA.segments[0], end: 200}]), /end/);
  assert.throws(() => pack([{...referencesA.segments[0], lane: 'ghost'}]), /未登记泳道/);
  assert.throws(() => pack([referencesA.segments[0], referencesA.segments[0]]), /重复/);
  assert.throws(() => pack([{...referencesA.segments[2], manualTest: true, id: 'x'},
    {...referencesA.segments[2], manualTest: true, id: 'y'}]), /人工试击/);
  // Two learning segments that cover exactly the same frames are ambiguous.
  assert.throws(() => pack([{...referencesA.segments[0], id: 'a', start: 4, end: 12},
    {...referencesA.segments[0], id: 'b', start: 4, end: 12}]), /重叠/);
  // A manual test segment may overlap a learning segment without being learned.
  assert.ok(pack([{...referencesA.segments[0], id: 'quiet'},
    {...referencesA.segments[0], id: 'test', manualTest: true}]));
  assert.throws(() => learnNoise(readNoisePack(set(referencesA.segments), profile, capture.meet),
    {...profile, noise: undefined}, capture.meet), /未启用/);
  assert.throws(() => learnNoise(readNoisePack(set(referencesA.segments), profile, capture.meet),
    profile, capture.meet, {...profile.noise!, reference: 'absent'}), /没有/);
});

test('marked manual test frames are excluded even inside a learning segment', () => {
  const {profile, capture, referencesA} = fixture();
  const overlapped = {
    ...referencesA,
    segments: [...referencesA.segments.filter(segment => segment.id !== 'lane-1-manual'),
      {id: 'lane-1-full', lane: 'lane-1', start: 0, end: 170},
      {id: 'lane-1-test', lane: 'lane-1', start: 56, end: 66, manualTest: true}],
  };
  const learned = learnNoise(readNoisePack(packOf(overlapped), profile, capture.meet), profile, capture.meet);
  const lane = learned.summary.lanes.find(item => item.lane === 'lane-1')!;
  assert.equal(lane.status, 'qualified');
  assert.equal(lane.period, noisePeriod);
  // Residual against held-out reference frames shows what correction removes.
  assert.ok(lane.validation);
  assert.ok(lane.validation!.residual < lane.validation!.without);
  // With the manual hit excluded, a clean background still finds the real touch.
  const report = analyze(capture, profile, {blockSize: 17}, learned);
  assert.equal(report.counts.matched, 1);
});

test('the analysis hash changes with a different noise model but not with tiling', () => {
  const {profile, capture, referencesA, referencesB} = fixture();
  const a = learnNoise(readNoisePack(packOf(referencesA), profile, capture.meet), profile, capture.meet);
  const b = learnNoise(readNoisePack(packOf(referencesB), profile, capture.meet), profile, capture.meet);
  const one = analyze(capture, profile, {blockSize: 17}, a);
  const same = analyze(capture, profile, {blockSize: 131}, a);
  const other = analyze(capture, profile, {blockSize: 17}, b);
  assert.equal(one.analysisHash, same.analysisHash);
  assert.notEqual(one.analysisHash, other.analysisHash);
  assert.notEqual(one.noise!.hash, other.noise!.hash);
  assert.ok(one.calibration.every(item => item.ranges.every(range => range.end <= capture.meet.frames)));
});

test('a profile without correction can join the comparison but is scored on the shared model', () => {
  const {profile, capture, references, referencesA} = fixture();
  const legacy = {...profile, noise: undefined, id: 'relay-raw'};
  const comparison = sweep(capture, [legacy, profile], references, 0, {blockSize: 17},
    packOf(referencesA), profile);
  const [raw, corrected] = comparison.trials;
  // Same comparable windows and same error sample for both trials.
  assert.deepEqual(raw.coverage.map(item => item.comparable), corrected.coverage.map(item => item.comparable));
  assert.deepEqual(comparison.commonWindows, [
    {lane: 'lane-1', window: 'exchange-1'},
    {lane: 'lane-1', window: 'exchange-2'},
  ]);
  assert.equal(raw.common.rows.length, corrected.common.rows.length);
  assert.equal(raw.quality.ineligible.length, 2);
  assert.equal(corrected.quality.ineligible.length, 2);
  assert.equal(raw.common.missing, corrected.common.missing);
  // Without the reference model the raw trial must not be reported as corrected.
  assert.notEqual(raw.reportHash, corrected.reportHash);
});

test('a corrected report archives and reopens with the same model evidence', () => {
  const {profile, capture, referencesA} = fixture();
  const learned = learnNoise(readNoisePack(packOf(referencesA), profile, capture.meet), profile, capture.meet);
  const report = analyze(capture, profile, {blockSize: 17}, learned);
  const directory = mkdtempSync(join(tmpdir(), 'relay-noise-'));
  try {
    const path = join(directory, 'journal.json');
    const journal = new Journal(path);
    journal.save('denoised', report);
    const reopened = journal.get('denoised');
    assert.equal(reopened.analysisHash, report.analysisHash);
    assert.equal(reopened.noise!.hash, report.noise!.hash);
    assert.deepEqual(reopened.calibration, report.calibration);
    assert.deepEqual(reopened.counts, report.counts);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
