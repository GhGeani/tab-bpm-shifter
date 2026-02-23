(() => {
  const state = {
    autoBpm: true,
    estimatedBpm: null,
    confidence: 'n/a',
    manualBpm: null,
    manualSourceBpm: null,
    tempoPercent: 0,
    effectiveBpm: null,
  };

  let audioCtx = null;
  let analyser = null;
  let sourceNode = null;
  let targetMedia = null;
  let monitorTimer = null;

  const frameHistory = [];
  const combinedOnset = [];
  const lowEnergyHistory = [];

  let beatPeriodMs = null;
  let lastBeatMs = 0;
  let lockedBpm = null;
  let lockStrength = 0;
  let analysisStartMs = 0;
  let lastReliableBpm = null;
  let noKickSinceMs = 0;
  let lastBpmUpdateMs = 0;

  const SAMPLE_MS = 20;
  const WINDOW_MS = 12000;
  const MIN_BPM = 60;
  const MAX_BPM = 220;
  const PRIOR_CENTER = 126;
  const PRIOR_SIGMA = 6;
  const BPM_SLEW_PER_SEC = 0.35;
  const BPM_DEADBAND = 0.55;

  function findBestMedia() {
    const medias = Array.from(document.querySelectorAll('audio, video'));
    if (!medias.length) return null;
    return medias.filter((m) => !m.paused && !m.muted && m.readyState >= 2).sort((a, b) => (b.volume || 1) - (a.volume || 1))[0] || medias[0];
  }

  function setPreservePitch(media) {
    media.preservesPitch = true;
    media.mozPreservesPitch = true;
    media.webkitPreservesPitch = true;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function applyTempoToMedia(media) {
    if (!media) return;
    const rate = 1 + state.tempoPercent / 100;
    setPreservePitch(media);
    media.playbackRate = Math.max(0.5, Math.min(2.0, rate));
  }

  function recalcEffectiveBpm() {
    if (state.manualBpm) {
      state.effectiveBpm = Number(state.manualBpm);
      return;
    }
    const base = state.autoBpm ? state.estimatedBpm : null;
    state.effectiveBpm = base ? base * (1 + state.tempoPercent / 100) : null;
  }

  function gaussianPrior(bpm) {
    const z = (bpm - PRIOR_CENTER) / PRIOR_SIGMA;
    return Math.exp(-0.5 * z * z);
  }

  function confidenceLabel(score) {
    if (score > 0.72) return 'high';
    if (score > 0.46) return 'medium';
    return 'low';
  }

  function syncTempoToTargetBpm() {
    if (!state.manualBpm || !state.manualSourceBpm) return;
    const target = Number(state.manualBpm);
    const source = Number(state.manualSourceBpm);
    if (!Number.isFinite(target) || !Number.isFinite(source) || source <= 0) return;
    const pct = ((target / source) - 1) * 100;
    state.tempoPercent = clamp(pct, -50, 100);
    applyTempoToMedia(targetMedia);
  }

  function buildOnset(low, mid, prevLow, prevMid, kickPresent) {
    const dLow = Math.max(0, low - prevLow);
    const dMid = Math.max(0, mid - prevMid);
    const lowWeight = kickPresent ? 0.78 : 0.45;
    const midWeight = kickPresent ? 0.22 : 0.55;
    return dLow * lowWeight + dMid * midWeight;
  }

  function resolveHalfDouble(bpm) {
    const cands = [
      bpm / 2,
      bpm * (2 / 3),
      bpm,
      bpm * (3 / 2),
      bpm * 2,
    ].filter((x) => x >= MIN_BPM && x <= MAX_BPM);

    const ref = lockedBpm || PRIOR_CENTER;
    let best = cands[0] ?? bpm;
    let bestScore = Infinity;
    for (const c of cands) {
      const score = Math.abs(c - ref) + Math.abs(c - PRIOR_CENTER) * 0.5;
      if (score < bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return best;
  }

  function autocorrelationTempo(nowMs) {
    if (nowMs - analysisStartMs < 8000) return null;
    const active = frameHistory.filter((f) => nowMs - f.t <= WINDOW_MS);
    const minFrames = Math.floor(8000 / SAMPLE_MS);
    if (active.length < minFrames) return null;

    const signal = active.map((f) => f.onset);
    const mean = signal.reduce((a, b) => a + b, 0) / signal.length;
    const centered = signal.map((v) => v - mean);

    const minLag = Math.floor((60000 / MAX_BPM) / SAMPLE_MS);
    const maxLag = Math.ceil((60000 / MIN_BPM) / SAMPLE_MS);

    const scores = [];

    for (let lag = minLag; lag <= maxLag; lag++) {
      let s = 0, eA = 0, eB = 0;
      for (let i = lag; i < centered.length; i++) {
        const a = centered[i];
        const b = centered[i - lag];
        s += a * b;
        eA += a * a;
        eB += b * b;
      }
      const norm = eA > 0 && eB > 0 ? s / Math.sqrt(eA * eB) : 0;
      const bpm = 60000 / (lag * SAMPLE_MS);
      if (bpm < MIN_BPM || bpm > MAX_BPM) continue;
      const weighted = norm * (0.60 + 0.40 * gaussianPrior(bpm));
      scores.push({ bpm, score: weighted });
    }

    if (!scores.length) return null;

    // Merge near-duplicate BPM bins to avoid peak fragmentation.
    const bins = new Map();
    for (const s of scores) {
      const key = Math.round(s.bpm * 2) / 2; // 0.5 BPM bins
      bins.set(key, (bins.get(key) || 0) + s.score);
    }

    const merged = [...bins.entries()].map(([bpm, score]) => ({ bpm: Number(bpm), score }));
    const sorted = merged.sort((a, b) => b.score - a.score);
    const topList = sorted.slice(0, 8);
    if (!topList.length) return null;

    // Harmonic resolver: score each candidate together with its 2x/0.5x support.
    const lookup = new Map(merged.map((x) => [Math.round(x.bpm * 2) / 2, x.score]));
    function binScore(bpm) {
      return lookup.get(Math.round(bpm * 2) / 2) || 0;
    }

    let best = { bpm: topList[0].bpm, score: -Infinity };
    for (const c of topList) {
      const b = c.bpm;
      const harmonicSupport =
        c.score +
        0.55 * binScore(b * 2) +
        0.45 * binScore(b / 2) +
        0.25 * binScore(b * 4) +
        0.20 * binScore(b / 4);

      const lockPenalty = lockedBpm ? Math.min(3, Math.abs(b - lockedBpm) * 0.08) : 0;
      const total = harmonicSupport - lockPenalty;

      if (total > best.score) best = { bpm: b, score: total };
    }

    const top = topList[0].score;
    const second = topList[1]?.score ?? 0;
    const dominance = top - second;
    const conf = Math.max(0, Math.min(1, top + dominance * 1.5 + 0.15));

    let candidate = resolveHalfDouble(best.bpm);
    if (lockedBpm && Math.abs(candidate - lockedBpm) > 8 && conf < 0.75) {
      candidate = lockedBpm;
    }

    return { bpm: candidate, confidenceScore: conf };
  }

  function dynamicBeatTrack(nowMs, onsetValue) {
    if (!state.estimatedBpm) return false;
    const period = 60000 / state.estimatedBpm;
    beatPeriodMs = period;
    const predicted = lastBeatMs ? lastBeatMs + period : nowMs;
    const delta = Math.abs(nowMs - predicted);
    const tolerance = Math.max(65, period * 0.18);
    if (delta <= tolerance && onsetValue > 0.8) {
      lastBeatMs = nowMs;
      return true;
    }
    if (!lastBeatMs && onsetValue > 1.2) {
      lastBeatMs = nowMs;
      return true;
    }
    return false;
  }

  function updateLock(newBpm, confScore, nowMs) {
    if (!newBpm) return;

    const high = confScore > 0.72;
    const medium = confScore > 0.46;

    if (!lockedBpm) {
      lockedBpm = newBpm;
      lockStrength = medium ? 0.45 : 0.25;
      lastBpmUpdateMs = nowMs || performance.now();
      return;
    }

    if (Math.abs(newBpm - lockedBpm) < BPM_DEADBAND) return;

    const now = nowMs || performance.now();
    const dtSec = Math.max(0.02, (now - (lastBpmUpdateMs || now)) / 1000);
    const maxStep = BPM_SLEW_PER_SEC * dtSec;
    const target = lockedBpm + Math.max(-maxStep, Math.min(maxStep, newBpm - lockedBpm));

    if (high) {
      lockStrength = Math.min(1, lockStrength + 0.10);
      lockedBpm = lockedBpm * 0.86 + target * 0.14;
    } else if (medium) {
      lockStrength = Math.max(0.25, lockStrength - 0.01);
      lockedBpm = lockedBpm * 0.92 + target * 0.08;
    } else {
      lockStrength = Math.max(0, lockStrength - 0.06);
      lockedBpm = lockedBpm * 0.97 + target * 0.03;
    }

    lockedBpm = Math.round(lockedBpm * 10) / 10;
    lastBpmUpdateMs = now;
  }

  function monitorEnergy() {
    if (!analyser || !audioCtx) return;

    const data = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(data);
    const nyquist = audioCtx.sampleRate / 2;

    const lowFrom = Math.floor((40 / nyquist) * data.length);
    const lowTo = Math.min(data.length - 1, Math.floor((130 / nyquist) * data.length));
    const midFrom = Math.floor((130 / nyquist) * data.length);
    const midTo = Math.min(data.length - 1, Math.floor((900 / nyquist) * data.length));

    let lowSum = 0;
    for (let i = lowFrom; i <= lowTo; i++) lowSum += data[i];
    const low = lowSum / Math.max(1, lowTo - lowFrom + 1);

    let midSum = 0;
    for (let i = midFrom; i <= midTo; i++) midSum += data[i];
    const mid = midSum / Math.max(1, midTo - midFrom + 1);

    const now = performance.now();

    lowEnergyHistory.push(low);
    if (lowEnergyHistory.length > 240) lowEnergyHistory.shift();
    const lowMean = lowEnergyHistory.reduce((a, b) => a + b, 0) / Math.max(1, lowEnergyHistory.length);
    const lowVar = lowEnergyHistory.reduce((acc, v) => acc + (v - lowMean) ** 2, 0) / Math.max(1, lowEnergyHistory.length);
    const lowStd = Math.sqrt(lowVar);

    const kickPresent = low > (lowMean + 0.35 * lowStd);
    if (kickPresent) noKickSinceMs = 0;
    else noKickSinceMs += SAMPLE_MS;

    const prev = frameHistory[frameHistory.length - 1];
    const onset = prev ? buildOnset(low, mid, prev.low, prev.mid, kickPresent) : 0;

    combinedOnset.push(onset);
    if (combinedOnset.length > 240) combinedOnset.shift();

    const onsetMean = combinedOnset.reduce((a, b) => a + b, 0) / Math.max(1, combinedOnset.length);
    const onsetStd = Math.sqrt(combinedOnset.reduce((acc, v) => acc + (v - onsetMean) ** 2, 0) / Math.max(1, combinedOnset.length));
    const onsetNorm = onsetStd > 0.0001 ? (onset - onsetMean) / onsetStd : 0;

    frameHistory.push({ t: now, low, mid, onset: onsetNorm, beat: false });
    while (frameHistory.length && now - frameHistory[0].t > WINDOW_MS) frameHistory.shift();

    if (state.autoBpm) {
      const est = autocorrelationTempo(now);
      if (est) {
        const label = confidenceLabel(est.confidenceScore);
        const inNoKickSection = noKickSinceMs > 1800;
        const allowUpdate = !inNoKickSection || label === 'high';

        if (allowUpdate) {
          updateLock(est.bpm, est.confidenceScore, now);
          state.estimatedBpm = lockedBpm ? Number(lockedBpm.toFixed(2)) : Number(est.bpm.toFixed(2));
          state.confidence = label;
          if (label !== 'low') lastReliableBpm = state.estimatedBpm;
        } else if (lastReliableBpm) {
          state.estimatedBpm = Number(lastReliableBpm.toFixed(2));
          state.confidence = 'low';
        }
      }

      const beat = dynamicBeatTrack(now, onsetNorm);
      if (beat && frameHistory.length) frameHistory[frameHistory.length - 1].beat = true;

      recalcEffectiveBpm();
    }
  }

  function ensureAudioGraph() {
    const media = findBestMedia();
    if (!media) return { ok: false, error: 'No active audio/video element found in this tab.' };

    if (targetMedia !== media) {
      cleanupGraphOnly();
      targetMedia = media;
      resetBpmEstimationState();
    }

    if (!audioCtx) audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') audioCtx.resume();

    if (!sourceNode) {
      analysisStartMs = performance.now();
      try {
        sourceNode = audioCtx.createMediaElementSource(targetMedia);
      } catch (e) {
        return { ok: false, error: `Media source error: ${e.message}` };
      }

      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.68;

      sourceNode.connect(analyser);
      analyser.connect(audioCtx.destination);
    }

    applyTempoToMedia(targetMedia);
    if (!monitorTimer) monitorTimer = setInterval(monitorEnergy, SAMPLE_MS);

    recalcEffectiveBpm();
    return { ok: true };
  }

  function resetBpmEstimationState() {
    frameHistory.length = 0;
    combinedOnset.length = 0;
    lowEnergyHistory.length = 0;
    beatPeriodMs = null;
    lastBeatMs = 0;
    lockedBpm = null;
    lockStrength = 0;
    analysisStartMs = performance.now();
    lastReliableBpm = null;
    noKickSinceMs = 0;
    lastBpmUpdateMs = 0;

    state.estimatedBpm = null;
    state.confidence = 'n/a';
    state.manualBpm = null;
    state.manualSourceBpm = null;
    recalcEffectiveBpm();
  }

  function cleanupGraphOnly() {
    if (monitorTimer) {
      clearInterval(monitorTimer);
      monitorTimer = null;
    }
    if (sourceNode) {
      try { sourceNode.disconnect(); } catch {}
      sourceNode = null;
    }
    if (analyser) {
      try { analyser.disconnect(); } catch {}
      analyser = null;
    }

    frameHistory.length = 0;
    combinedOnset.length = 0;
    lowEnergyHistory.length = 0;
    beatPeriodMs = null;
    lastBeatMs = 0;
    lockedBpm = null;
    lockStrength = 0;
    analysisStartMs = 0;
    lastReliableBpm = null;
    noKickSinceMs = 0;
    lastBpmUpdateMs = 0;
    state.manualSourceBpm = null;
  }

  function getPublicState() {
    return {
      autoBpm: state.autoBpm,
      estimatedBpm: state.estimatedBpm,
      confidence: state.confidence,
      manualBpm: state.manualBpm,
      tempoPercent: state.tempoPercent,
      effectiveBpm: state.effectiveBpm,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const initialized = ensureAudioGraph();
    if (!initialized.ok && msg.type !== 'GET_STATE') {
      sendResponse({ ok: false, error: initialized.error, state: getPublicState() });
      return true;
    }

    try {
      switch (msg.type) {
        case 'GET_STATE': {
          ensureAudioGraph();
          recalcEffectiveBpm();
          sendResponse({ ok: true, state: getPublicState() });
          break;
        }
        case 'SET_TEMPO': {
          state.tempoPercent = Number(msg.tempoPercent || 0);
          state.manualBpm = null;
          state.manualSourceBpm = null;
          applyTempoToMedia(targetMedia);
          recalcEffectiveBpm();
          sendResponse({ ok: true, state: getPublicState() });
          break;
        }
        case 'SET_AUTO_BPM': {
          state.autoBpm = !!msg.enabled;
          recalcEffectiveBpm();
          sendResponse({ ok: true, state: getPublicState() });
          break;
        }
        case 'SET_MANUAL_BPM': {
          if (!state.estimatedBpm) {
            sendResponse({ ok: false, error: 'Auto BPM is not ready yet. Let the track play for a few seconds.' });
            break;
          }
          state.manualBpm = Number(msg.manualBpm);
          state.manualSourceBpm = Number(state.estimatedBpm);
          syncTempoToTargetBpm();
          recalcEffectiveBpm();
          sendResponse({ ok: true, state: getPublicState() });
          break;
        }
        case 'CLEAR_MANUAL_BPM': {
          state.manualBpm = null;
          state.manualSourceBpm = null;
          state.tempoPercent = 0;
          applyTempoToMedia(targetMedia);
          recalcEffectiveBpm();
          sendResponse({ ok: true, state: getPublicState() });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message type.' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: e.message, state: getPublicState() });
    }

    return true;
  });

  const observer = new MutationObserver(() => {
    const media = findBestMedia();
    if (media && media !== targetMedia) ensureAudioGraph();
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });

  // YouTube is SPA: reset estimator when URL/video changes even without full reload.
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      resetBpmEstimationState();
      ensureAudioGraph();
    }
  }, 500);

  window.addEventListener('yt-navigate-finish', () => {
    resetBpmEstimationState();
    ensureAudioGraph();
  });
})();
