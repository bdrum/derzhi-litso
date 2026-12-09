/**
 * [VIS-01 #10] Face framing classifier, mirrored edge guidance and FPS policy (Spec v0.5 §3).
 *
 * Uses EPS = 1e-9 on all margin/height comparisons to eliminate IEEE-754 drift on the
 * right/bottom edges (e.g., 1 - 0.92 = 0.07999999999999996 < 0.08).
 */

const EPS = 1e-9;
const ANCHOR_INDICES = [10, 152, 234, 454];
const ARROWS = ["right", "left", "down", "up"];

export function isUsableQuality(state) {
  return state === "ok" || state === "near_edge";
}

export function frameQuality(points, luma, cfg) {
  const isDark = Number.isFinite(luma) && luma < cfg.minLuma;

  if (!Array.isArray(points) || points.length === 0) {
    return { state: "missing", arrow: null, hint: isDark ? "too_dark" : "return_face" };
  }

  const anchors = ANCHOR_INDICES.map(i => points[i]);
  if (anchors.some(p => !p || !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
    return { state: "out_of_frame", arrow: null, hint: isDark ? "too_dark" : "return_face" };
  }

  // [VIS-01 #10] Project into mirrored screen coordinates so arrow points toward the user's perceived center.
  const x = anchors.map(p => 1 - p.x);
  const y = anchors.map(p => p.y);
  const distances = [
    Math.min(...x),       // mirrored left edge  -> move right
    1 - Math.max(...x),   // mirrored right edge -> move left
    Math.min(...y),       // top edge            -> move down
    1 - Math.max(...y),   // bottom edge         -> move up
  ];
  const distance = Math.min(...distances);
  // Stable tie-breaking order: left, right, top, bottom of mirrored screen.
  const arrow = ARROWS[distances.indexOf(distance)];

  // 1. Hard edge boundary check (e.g. clipped forehead while mouth is still visible).
  if (distance + EPS < cfg.hardMargin) {
    return { state: "out_of_frame", arrow, hint: isDark ? "too_dark" : "return_face" };
  }

  // 2. Minimum face height check.
  const height = Math.max(...y) - Math.min(...y);
  if (height + EPS < cfg.minFaceHeight) {
    return { state: "too_small", arrow: null, hint: isDark ? "too_dark" : "closer" };
  }

  // 3. Warning belt [hardMargin, warnMargin): round continues with directional guidance.
  if (distance + EPS < cfg.warnMargin) {
    return { state: "near_edge", arrow, hint: "near_edge" };
  }

  return { state: "ok", arrow: null, hint: isDark ? "too_dark" : null };
}

/**
 * [VIS-01 #10] Unrounded analyzed FPS tiering (Spec v0.5 §3):
 *   >= 12 FPS      -> optimal  (maxFrameGapMs = normalGapMs = 200 ms)
 *   5 .. 11.99 FPS -> degraded (maxFrameGapMs = slowGapMs   = 350 ms)
 *   < 5 FPS        -> blocked  (scored round refused; demo allowed)
 */
export function fpsPolicy(fps, cfg) {
  if (!Number.isFinite(fps) || fps < 5) {
    return { tier: "blocked", gapMs: cfg.slowGapMs };
  }
  if (fps < 12) {
    return { tier: "degraded", gapMs: cfg.slowGapMs };
  }
  return { tier: "optimal", gapMs: cfg.normalGapMs };
}
