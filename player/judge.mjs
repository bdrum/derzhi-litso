/**
 * [VIS-02 #11] Personal 1-second neutral calibration and two-mode smile judge (Spec v0.5 §4).
 *
 * Pure deterministic logic with zero DOM/camera access. Both createCalibration and
 * createSmileJudge expose {observe, reset}; Round state ownership belongs to RND-01 (#14).
 */

import { isUsableQuality } from "./framing.mjs";

const EPS = 1e-9;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function createCalibration(cfg) {
  let samples = [];
  let lastNowMs = null;
  let baseline = null;

  function reset() {
    samples = [];
    lastNowMs = null;
    baseline = null;
  }

  function observe({ nowMs, left, right, quality }, gapMs = cfg.normalGapMs) {
    if (baseline !== null) {
      return { ready: true, baseline, hint: null, progress: 1 };
    }

    if (!Number.isFinite(nowMs)) {
      samples = [];
      lastNowMs = null;
      return { ready: false, baseline: null, hint: "return_face", progress: 0 };
    }

    // [VIS-02 #11] Time rollback clears calibration accumulation; repeated nowMs does not extend interval.
    if (lastNowMs !== null && nowMs < lastNowMs) {
      samples = [];
      lastNowMs = null;
    } else if (lastNowMs !== null && nowMs === lastNowMs) {
      const span = samples.length > 0 ? nowMs - samples[0].nowMs : 0;
      return {
        ready: false,
        baseline: null,
        hint: null,
        progress: Math.min(1, span / cfg.calibrateMs),
      };
    }

    // [VIS-02 #11] Neutral calibration strictly requires quality === "ok" (near_edge resets).
    if (quality !== "ok" || !Number.isFinite(left) || !Number.isFinite(right)) {
      samples = [];
      lastNowMs = nowMs;
      return {
        ready: false,
        baseline: null,
        hint: quality === "too_small" ? "closer" : "return_face",
        progress: 0,
      };
    }

    // Gap strictly greater than gapMs restarts the continuous calibration window.
    if (lastNowMs !== null && nowMs - lastNowMs > gapMs) {
      samples = [];
    }
    lastNowMs = nowMs;

    if (left > cfg.neutralMax + EPS || right > cfg.neutralMax + EPS) {
      samples = [];
      return { ready: false, baseline: null, hint: "not_neutral", progress: 0 };
    }

    samples.push({ nowMs, left, right });

    let minL = Infinity;
    let maxL = -Infinity;
    let minR = Infinity;
    let maxR = -Infinity;
    for (const s of samples) {
      if (s.left < minL) minL = s.left;
      if (s.left > maxL) maxL = s.left;
      if (s.right < minR) minR = s.right;
      if (s.right > maxR) maxR = s.right;
    }

    if (maxL - minL > cfg.neutralRange + EPS || maxR - minR > cfg.neutralRange + EPS) {
      samples = [];
      return { ready: false, baseline: null, hint: "not_neutral", progress: 0 };
    }

    const span = nowMs - samples[0].nowMs;
    if (samples.length >= 2 && span >= cfg.calibrateMs) {
      baseline = {
        left: median(samples.map(s => s.left)),
        right: median(samples.map(s => s.right)),
      };
      return { ready: true, baseline, hint: null, progress: 1 };
    }

    return {
      ready: false,
      baseline: null,
      hint: null,
      progress: Math.min(1, span / cfg.calibrateMs),
    };
  }

  return { observe, reset };
}

export function createSmileJudge(mode, baseline, cfg) {
  if (mode !== "easy" && mode !== "poker") {
    throw new Error(`Unsupported judge mode: ${mode}`);
  }
  const base = { left: baseline.left, right: baseline.right };
  let since = null;
  let lastNowMs = null;

  function reset() {
    since = null;
    lastNowMs = null;
  }

  function observe({ nowMs, left, right, quality }, gapMs = cfg.normalGapMs) {
    if (!Number.isFinite(nowMs)) {
      since = null;
      lastNowMs = null;
      return { tension: 0, confirmed: false };
    }

    const rolledBack = lastNowMs !== null && nowMs < lastNowMs;
    const gapExceeded = lastNowMs !== null && !rolledBack && nowMs - lastNowMs > gapMs;
    if (rolledBack || gapExceeded) {
      since = null;
    }

    // [VIS-02 #11] Scoring continues in both "ok" and "near_edge"; bad framing resets pending confirmation.
    if (!isUsableQuality(quality) || !Number.isFinite(left) || !Number.isFinite(right)) {
      since = null;
      lastNowMs = nowMs;
      return { tension: 0, confirmed: false };
    }

    const l = Math.max(0, left - base.left);
    const r = Math.max(0, right - base.right);
    const easy = Math.min(l, r) / cfg.easyMin;
    const asymmetric = Math.min(Math.max(l, r) / cfg.smirkPeak, Math.abs(l - r) / cfg.smirkAsym);
    const poker = Math.max((l + r) / (2 * cfg.pokerMean), asymmetric);
    const amount = mode === "easy" ? easy : poker;
    const tension = Math.min(1, Math.max(0, amount));

    if (lastNowMs !== null && nowMs === lastNowMs) {
      const confirmed = since !== null && amount >= 1 - EPS && nowMs - since >= cfg.confirmMs;
      return { tension, confirmed };
    }
    lastNowMs = nowMs;

    if (amount >= 1 - EPS) {
      if (since === null) since = nowMs;
      const confirmed = nowMs - since >= cfg.confirmMs;
      return { tension, confirmed };
    }

    since = null;
    return { tension, confirmed: false };
  }

  return { observe, reset };
}
