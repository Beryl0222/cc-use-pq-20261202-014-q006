import type { Interval, Profile, Window } from './contracts.js';
import { toMillis } from './contracts.js';
import type { Peak } from './events.js';

export type Outcome = 'matched' | 'early' | 'review' | 'missing-touch' | 'missing-launch';

export interface Exchange {
  window: string;
  touch: string | null;
  launch: string | null;
  gapFrames: number | null;
  gapMillis: number | null;
  outcome: Outcome;
  reason: string;
}

interface EvidencePair {
  touchIndex: number;
  launchIndex: number;
  score: number;
}

function inWindow(peak: Peak, window: Interval): boolean {
  return window.start <= peak.center && peak.center < window.end;
}

function lowerBound(peaks: Peak[], value: number): number {
  let start = 0;
  let end = peaks.length;
  while (start < end) {
    const center = start + ((end - start) >> 1);
    if (peaks[center].center < value) {
      start = center + 1;
    } else {
      end = center;
    }
  }
  return start;
}

function windowPeers(touches: Peak[], launches: Peak[], window: Window,
                     timing: Profile['timing']): EvidencePair[] {
  const pairs: EvidencePair[] = [];
  for (let i = lowerBound(touches, window.start); i < touches.length && inWindow(touches[i], window); i++) {
    const touch = touches[i];
    const first = Math.max(window.start, touch.center + timing.minimumGap);
    const last = Math.min(window.end - 1, touch.center + timing.maximumGap);
    for (let j = lowerBound(launches, first); j < launches.length && launches[j].center <= last; j++) {
      const launch = launches[j];
      const clipped = Number(touch.boundary !== 'threshold') + Number(launch.boundary !== 'threshold');
      const distance = Math.abs(launch.center - touch.center - timing.preferredGap);
      pairs.push({
        touchIndex: i,
        launchIndex: j,
        score: touch.score + launch.score + 0.1 * (touch.coverage + launch.coverage)
          - 0.25 * clipped - 0.2 * distance / Math.max(1, timing.maximumGap - timing.minimumGap),
      });
      if (pairs.length > 10000) {
        throw new RangeError('交接窗口候选过多，请收窄窗口或提高事件阈值');
      }
    }
  }
  return pairs;
}

function choose(options: EvidencePair[]): EvidencePair | null {
  let best: EvidencePair | null = null;
  for (const option of options) {
    if (best === null || option.score > best.score + 1e-12) {
      best = option;
    }
  }
  return best;
}

function bestInWindow(events: Peak[], window: Window): Peak | null {
  let best: Peak | null = null;
  for (let i = lowerBound(events, window.start); i < events.length && inWindow(events[i], window); i++) {
    const event = events[i];
    if (!best || event.score > best.score || (event.score === best.score && event.coverage > best.coverage)) {
      best = event;
    }
  }
  return best;
}

function unmatched(window: Window, touches: Peak[], launches: Peak[]): Exchange {
  const touch = bestInWindow(touches, window);
  const launch = bestInWindow(launches, window);
  if (!touch) {
    return {
      window: window.id,
      touch: null,
      launch: launch?.id ?? null,
      gapFrames: null,
      gapMillis: null,
      outcome: 'missing-touch',
      reason: '窗口内未检测到触板候选',
    };
  }
  if (!launch) {
    return {
      window: window.id,
      touch: touch.id,
      launch: null,
      gapFrames: null,
      gapMillis: null,
      outcome: 'missing-launch',
      reason: '窗口内未检测到离台候选',
    };
  }
  return {
    window: window.id,
    touch: touch.id,
    launch: launch.id,
    gapFrames: null,
    gapMillis: null,
    outcome: 'review',
    reason: '窗口内候选无法在规定间隔内形成可信的交接配对',
  };
}

function matched(window: Window, touch: Peak, launch: Peak, profile: Profile): Exchange {
  const gapFrames = launch.center - touch.center;
  let outcome: Outcome = 'matched';
  let reason = '触板与离台形成可比较的交接证据';
  if (touch.boundary !== 'threshold' || launch.boundary !== 'threshold') {
    outcome = 'review';
    reason = '至少一个事件在采样中断或边界被截断';
  } else if (gapFrames < -profile.timing.earlyTolerance) {
    outcome = 'early';
    reason = '估计离台时间早于触板，且超过分析容差';
  }
  return {
    window: window.id,
    touch: touch.id,
    launch: launch.id,
    gapFrames,
    gapMillis: toMillis(gapFrames, profile.frequency),
    outcome,
    reason,
  };
}

export function assignExchanges(windows: Window[], touches: Peak[], launches: Peak[], profile: Profile): Exchange[] {
  const groups = windows.map(window => windowPeers(touches, launches, window, profile.timing));
  const selected = groups.map(choose);
  return windows.map((window, index) => {
    const pair = selected[index];
    return pair
      ? matched(window, touches[pair.touchIndex], launches[pair.launchIndex], profile)
      : unmatched(window, touches, launches);
  });
}

