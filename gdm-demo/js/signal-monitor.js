// Audio Signal Monitor for gdm-demo: tracks captured display/system audio
// levels over the full lifetime of a stream using a silent-sink AnalyserNode
// and a debounced 3-state FSM (signal / noise_floor / exact_silence), logging
// only initial status, confirmed state transitions, and a final summary on stop.

import { logLifecycleEvent } from './lifecycle-log.js?v=8';

// Matches VISUALIZER_DB_FLOOR in visualizer.js (-60 dBFS).
const SIGNAL_THRESHOLD_DBFS = -60;
const POLL_INTERVAL_MS = 100;
// Fast confirmation when audio appears (catches brief ringtones/chimes),
// longer confirmation when audio drops (ignores inter-word speech pauses).
const SIGNAL_ENTER_POLLS = 3;   // 0.3s
const SILENCE_EXIT_POLLS = 15;  // 1.5s
const FLOOR_SWITCH_POLLS = 15;  // 1.5s
const INITIAL_CHECK_MS = 1500;
const MAX_TRANSITION_LOGS = 20;

let activeMonitor = null;
let lastCompletedSummary = null;

function toDbfs(rms) {
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function formatDbfs(rms) {
  if (!(rms > 0)) return '-∞ dBFS';
  return `${(20 * Math.log10(rms)).toFixed(1)} dBFS`;
}

function formatPeak(peak) {
  if (!(peak > 0)) return '0';
  return peak >= 0.001 ? peak.toFixed(4) : Number(peak.toPrecision(3)).toString();
}

function readTrackStats(track) {
  const st = track?.stats || null;
  if (!st) return { deliveredFrames: null, totalFrames: null, droppedFrames: null };
  const deliveredFrames = typeof st.deliveredFrames === 'number' ? st.deliveredFrames : null;
  const totalFrames = typeof st.totalFrames === 'number' ? st.totalFrames : null;
  const droppedFrames = (totalFrames !== null && deliveredFrames !== null)
    ? (totalFrames - deliveredFrames) : null;
  return { deliveredFrames, totalFrames, droppedFrames };
}

function framesLabel(stats) {
  return stats.deliveredFrames !== null ? `deliveredFrames=${stats.deliveredFrames}` : 'track.stats=n/a';
}

function stateLabel(state) {
  if (state === 'signal') return 'active signal';
  if (state === 'noise_floor') return 'noise floor';
  return 'exact digital silence';
}

function requiredPollsForTransition(fromState, toState) {
  if (toState === 'signal') return SIGNAL_ENTER_POLLS;
  if (fromState === 'signal') return SILENCE_EXIT_POLLS;
  return FLOOR_SWITCH_POLLS;
}

/**
 * Starts monitoring the captured audio track using the shared silent-sink
 * AudioContext and AnalyserNode from visualizer.js. Automatically stops any
 * previous monitor first.
 * @param {AudioContext} ctx Shared AudioContext owned by visualizer.js.
 * @param {AnalyserNode} analyser Shared AnalyserNode fed by the audio track.
 * @param {MediaStreamTrack} track Captured audio track.
 */
export function startAudioSignalMonitor(ctx, analyser, track) {
  stopAudioSignalMonitor(/* logSummary= */ false);
  lastCompletedSummary = null;

  if (!ctx || !analyser || !track) {
    logLifecycleEvent(
      'Audio Signal',
      'Could not initialize signal monitor: missing analyser or track',
      'warning',
    );
    return;
  }

  const buf = new Float32Array(analyser.fftSize);
  const startMs = performance.now();

  let stopped = false;
  let pollTimer = null;
  let initialTimer = null;

  // Cumulative totals over the whole capture session.
  let totalPolls = 0;
  let activePolls = 0;
  let noiseFloorPolls = 0;
  let exactSilencePolls = 0;
  let samplesChecked = 0;
  let nonZeroSamples = 0;
  let overallPeak = 0;
  let overallMaxRms = 0;
  let activeSumSq = 0;
  let activeSampleCount = 0;
  let transitions = 0;
  let transitionLogs = 0;
  let suppressionLogged = false;

  // FSM state for debounced transition logging.
  let confirmedState = null;  // null | 'signal' | 'noise_floor' | 'exact_silence'
  let segmentStartMs = startMs;
  let segmentPeak = 0;
  let segmentMaxRms = 0;

  let pendingState = null;
  let pendingPolls = 0;
  let pendingStartMs = startMs;
  let pendingPeak = 0;
  let pendingMaxRms = 0;

  function buildSummary(now = performance.now()) {
    const durationSec = round1(Math.max(0, (now - startMs) / 1000));
    const activeSec = round1((activePolls * POLL_INTERVAL_MS) / 1000);
    const noiseFloorSec = round1((noiseFloorPolls * POLL_INTERVAL_MS) / 1000);
    const exactSilenceSec = round1((exactSilencePolls * POLL_INTERVAL_MS) / 1000);
    const activeMeanRms = activeSampleCount > 0 ? Math.sqrt(activeSumSq / activeSampleCount) : 0;
    const stats = readTrackStats(track);
    const ctxState = ctx ? ctx.state : 'closed';

    let classification;
    if (track.readyState !== 'live' && totalPolls === 0) {
      classification = 'ended_before_probe';
    } else if (stats.deliveredFrames === 0 || (track.muted && track.enabled && overallPeak === 0)) {
      classification = 'stalled_or_muted';
    } else if (ctxState !== 'running' && totalPolls === 0) {
      classification = `probe_context_${ctxState}`;
    } else if (overallPeak === 0) {
      classification = 'exact_digital_silence';
    } else if (activePolls === 0) {
      classification = 'noise_floor_only';
    } else if (noiseFloorPolls === 0 && exactSilencePolls === 0) {
      classification = 'active_signal';
    } else if (activePolls / Math.max(1, totalPolls) >= 0.95 && transitions <= 1) {
      classification = 'active_signal';
    } else {
      classification = 'intermittent_signal';
    }

    return {
      durationSec,
      classification,
      thresholdDbfs: SIGNAL_THRESHOLD_DBFS,
      activeSec,
      noiseFloorSec,
      exactSilenceSec,
      activePct: totalPolls > 0 ? Math.round((activePolls / totalPolls) * 100) : 0,
      transitions,
      samplesChecked,
      nonZeroSamples,
      overallPeak: overallPeak > 0 ? Number(overallPeak.toPrecision(4)) : 0,
      overallMaxRmsDbfs: overallMaxRms > 0 ? round1(toDbfs(overallMaxRms)) : null,
      activeMeanRmsDbfs: activeMeanRms > 0 ? round1(toDbfs(activeMeanRms)) : null,
      readyState: track.readyState,
      muted: track.muted,
      enabled: track.enabled,
      deliveredFrames: stats.deliveredFrames,
      totalFrames: stats.totalFrames,
      droppedFrames: stats.droppedFrames,
      probeContextState: ctxState,
      _overallMaxRms: overallMaxRms,
      _activeMeanRms: activeMeanRms,
    };
  }

  function publicSummary(raw) {
    if (!raw) return null;
    const copy = { ...raw };
    delete copy._overallMaxRms;
    delete copy._activeMeanRms;
    return copy;
  }

  function logTransition(fromState, toState, priorSec, priorPeak, priorMaxRms, newPeak, newMaxRms) {
    transitions++;
    if (transitionLogs >= MAX_TRANSITION_LOGS) {
      if (!suppressionLogged) {
        suppressionLogged = true;
        logLifecycleEvent(
          'Audio Signal',
          `Further state transitions suppressed after ${MAX_TRANSITION_LOGS} events; full totals will be logged on stop`,
          'info',
        );
      }
      return;
    }
    transitionLogs++;
    const stats = readTrackStats(track);
    const fStr = framesLabel(stats);

    if (toState === 'signal') {
      const priorText = fromState ? `; prior ${stateLabel(fromState)} ${priorSec.toFixed(1)}s` : '';
      logLifecycleEvent(
        'Audio Signal',
        `Active signal detected (rms=${formatDbfs(newMaxRms)}, peak=${formatPeak(newPeak)}${priorText}, ${fStr})`,
        'success',
        {
          state: 'signal',
          rmsDbfs: round1(toDbfs(newMaxRms)),
          peak: Number(newPeak.toPrecision(4)),
          ...(fromState ? { priorState: fromState, priorSec: round1(priorSec) } : {}),
          deliveredFrames: stats.deliveredFrames,
        },
      );
    } else if (toState === 'exact_silence') {
      const priorText = fromState === 'signal'
        ? `; prior active ${priorSec.toFixed(1)}s, maxRms=${formatDbfs(priorMaxRms)}, peak=${formatPeak(priorPeak)}`
        : (fromState ? `; prior ${stateLabel(fromState)} ${priorSec.toFixed(1)}s` : '');
      logLifecycleEvent(
        'Audio Signal',
        `Dropped to exact digital silence (-∞ dBFS${priorText}, ${fStr})`,
        fromState === 'signal' ? 'warning' : 'info',
        {
          state: 'exact_silence',
          rmsDbfs: null,
          peak: 0,
          ...(fromState ? {
            priorState: fromState,
            priorSec: round1(priorSec),
            ...(fromState === 'signal' ? {
              priorMaxRmsDbfs: round1(toDbfs(priorMaxRms)),
              priorPeak: Number(priorPeak.toPrecision(4)),
            } : {}),
          } : {}),
          deliveredFrames: stats.deliveredFrames,
        },
      );
    } else {
      // noise_floor
      const priorText = fromState === 'signal'
        ? `; prior active ${priorSec.toFixed(1)}s, maxRms=${formatDbfs(priorMaxRms)}, peak=${formatPeak(priorPeak)}`
        : (fromState ? `; prior ${stateLabel(fromState)} ${priorSec.toFixed(1)}s` : '');
      logLifecycleEvent(
        'Audio Signal',
        `Dropped to noise floor (rms=${formatDbfs(newMaxRms)}, peak=${formatPeak(newPeak)}, below ${SIGNAL_THRESHOLD_DBFS} dBFS${priorText}, ${fStr})`,
        fromState === 'signal' ? 'warning' : 'info',
        {
          state: 'noise_floor',
          rmsDbfs: newMaxRms > 0 ? round1(toDbfs(newMaxRms)) : null,
          peak: newPeak > 0 ? Number(newPeak.toPrecision(4)) : 0,
          ...(fromState ? {
            priorState: fromState,
            priorSec: round1(priorSec),
            ...(fromState === 'signal' ? {
              priorMaxRmsDbfs: round1(toDbfs(priorMaxRms)),
              priorPeak: Number(priorPeak.toPrecision(4)),
            } : {}),
          } : {}),
          deliveredFrames: stats.deliveredFrames,
        },
      );
    }
  }

  function poll() {
    if (stopped || !analyser || !ctx) return;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
      return;
    }
    if (ctx.state !== 'running') return;
    const now = performance.now();
    analyser.getFloatTimeDomainData(buf);

    let sumSq = 0;
    let framePeak = 0;
    let frameNonZero = 0;
    for (let i = 0; i < buf.length; i++) {
      const s = Math.abs(buf[i]);
      if (s > 0) {
        frameNonZero++;
        if (s > framePeak) framePeak = s;
        sumSq += s * s;
      }
    }
    const frameRms = Math.sqrt(sumSq / buf.length);
    const frameDb = toDbfs(frameRms);

    totalPolls++;
    samplesChecked += buf.length;
    nonZeroSamples += frameNonZero;
    if (framePeak > overallPeak) overallPeak = framePeak;
    if (frameRms > overallMaxRms) overallMaxRms = frameRms;

    let pollState;
    if (frameDb > SIGNAL_THRESHOLD_DBFS) {
      pollState = 'signal';
      activePolls++;
      activeSumSq += sumSq;
      activeSampleCount += buf.length;
    } else if (framePeak > 0) {
      pollState = 'noise_floor';
      noiseFloorPolls++;
    } else {
      pollState = 'exact_silence';
      exactSilencePolls++;
    }

    if (pollState === confirmedState) {
      pendingState = null;
      pendingPolls = 0;
      if (framePeak > segmentPeak) segmentPeak = framePeak;
      if (frameRms > segmentMaxRms) segmentMaxRms = frameRms;
      return;
    }

    // Track consecutive polls in a candidate new state.
    if (pendingState !== pollState) {
      pendingState = pollState;
      pendingPolls = 1;
      pendingStartMs = now;
      pendingPeak = framePeak;
      pendingMaxRms = frameRms;
    } else {
      pendingPolls++;
      if (framePeak > pendingPeak) pendingPeak = framePeak;
      if (frameRms > pendingMaxRms) pendingMaxRms = frameRms;
    }

    // Before initial checkpoint fires, only promote immediately on 'signal';
    // initial silence/floor is reported cleanly by the 1.5s timer.
    if (confirmedState === null && pollState !== 'signal') return;

    const needed = requiredPollsForTransition(confirmedState, pollState);
    if (pendingPolls >= needed) {
      const priorState = confirmedState;
      const priorSec = Math.max(0, (pendingStartMs - segmentStartMs) / 1000);
      const priorPeak = segmentPeak;
      const priorMaxRms = segmentMaxRms;

      confirmedState = pollState;
      segmentStartMs = pendingStartMs;
      segmentPeak = pendingPeak;
      segmentMaxRms = pendingMaxRms;
      pendingState = null;
      pendingPolls = 0;

      logTransition(priorState, pollState, priorSec, priorPeak, priorMaxRms,
        segmentPeak, segmentMaxRms);
    }
  }

  pollTimer = setInterval(poll, POLL_INTERVAL_MS);

  initialTimer = setTimeout(() => {
    if (stopped || confirmedState !== null) return;
    const raw = buildSummary();
    const s = publicSummary(raw);
    const fStr = framesLabel(s);

    if (s.classification === 'stalled_or_muted') {
      logLifecycleEvent(
        'Audio Signal (1.5s)',
        `No active frames yet (readyState=${s.readyState}, muted=${s.muted}, ${fStr})`,
        'warning',
        s,
      );
      return;
    }
    if (s.probeContextState !== 'running') {
      logLifecycleEvent(
        'Audio Signal (1.5s)',
        `Probe inconclusive (AudioContext state="${s.probeContextState}", ${fStr})`,
        'info',
        s,
      );
      return;
    }
    if (overallPeak === 0) {
      confirmedState = 'exact_silence';
      segmentStartMs = startMs;
      segmentPeak = 0;
      segmentMaxRms = 0;
      logLifecycleEvent(
        'Audio Signal (1.5s)',
        `Exact digital silence (-∞ dBFS, 0/${samplesChecked} non-zero samples, ${fStr})`,
        'warning',
        {
          state: 'exact_silence',
          samplesChecked,
          nonZeroSamples: 0,
          deliveredFrames: s.deliveredFrames,
          muted: s.muted,
        },
      );
    } else if (activePolls === 0) {
      confirmedState = 'noise_floor';
      segmentStartMs = startMs;
      segmentPeak = overallPeak;
      segmentMaxRms = overallMaxRms;
      logLifecycleEvent(
        'Audio Signal (1.5s)',
        `Noise floor only (maxRms=${formatDbfs(overallMaxRms)}, peak=${formatPeak(overallPeak)}, below ${SIGNAL_THRESHOLD_DBFS} dBFS, ${fStr})`,
        'warning',
        {
          state: 'noise_floor',
          maxRmsDbfs: s.overallMaxRmsDbfs,
          peak: s.overallPeak,
          deliveredFrames: s.deliveredFrames,
          muted: s.muted,
        },
      );
    }
  }, INITIAL_CHECK_MS);

  activeMonitor = {
    getSnapshot() {
      return publicSummary(buildSummary());
    },
    stop(logSummary = true) {
      if (stopped) return lastCompletedSummary;
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      if (initialTimer) clearTimeout(initialTimer);
      const raw = buildSummary();
      const summary = publicSummary(raw);
      lastCompletedSummary = summary;

      if (logSummary) {
        const parts = [];
        if (summary.activeSec > 0) parts.push(`active ${summary.activeSec.toFixed(1)}s (${summary.activePct}%)`);
        if (summary.noiseFloorSec > 0) {
          const pct = totalPolls > 0 ? Math.round((noiseFloorPolls / totalPolls) * 100) : 0;
          parts.push(`noise floor ${summary.noiseFloorSec.toFixed(1)}s (${pct}%)`);
        }
        if (summary.exactSilenceSec > 0) {
          const pct = totalPolls > 0 ? Math.round((exactSilencePolls / totalPolls) * 100) : 0;
          parts.push(`exact silence ${summary.exactSilenceSec.toFixed(1)}s (${pct}%)`);
        }
        const breakdown = parts.length ? parts.join(', ') : 'no samples probed';
        const activeMeanPart = summary.activeMeanRmsDbfs !== null
          ? `, activeMeanRms=${formatDbfs(raw._activeMeanRms)}` : '';
        const level = summary.classification === 'active_signal'
          ? 'success'
          : (summary.classification === 'intermittent_signal' ? 'info' : 'warning');

        logLifecycleEvent(
          'Audio Summary',
          `${summary.durationSec.toFixed(1)}s captured — ${breakdown}, ` +
          `peak=${formatPeak(summary.overallPeak)}, maxRms=${formatDbfs(raw._overallMaxRms)}` +
          `${activeMeanPart}, ${framesLabel(summary)}`,
          level,
          summary,
        );
      }
      return summary;
    },
  };
}

/** Stops the active signal monitor and (by default) logs the final Audio Summary. */
export function stopAudioSignalMonitor(logSummary = true) {
  if (!activeMonitor) return lastCompletedSummary;
  const monitor = activeMonitor;
  activeMonitor = null;
  return monitor.stop(logSummary);
}

/** Returns the live signal summary while capturing, or the last completed summary. */
export function getLatestAudioSignalSummary() {
  if (activeMonitor) return activeMonitor.getSnapshot();
  return lastCompletedSummary;
}
