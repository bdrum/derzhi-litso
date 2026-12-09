/**
 * [UX-01 #20] Built-in 2D face mask projection and overlay rendering (Spec v0.5 §5).
 *
 * Uses object-fit: contain projection with a single horizontal mirror and fixed mirrored
 * eye order (`points[263]` left on screen -> `points[33]` right on screen) so head-tilt
 * angle stays centered near 0 rad instead of flipping by 180 deg. Drawn strictly on a
 * separate overlay canvas that is never fed into FaceLandmarker.
 */

const REQUIRED_INDICES = [1, 10, 33, 152, 234, 263, 454];

export function containRect(videoSize, box) {
  if (!videoSize?.width || !videoSize?.height || !box?.width || !box?.height) {
    return null;
  }
  const scale = Math.min(box.width / videoSize.width, box.height / videoSize.height);
  const w = videoSize.width * scale;
  const h = videoSize.height * scale;
  const x = (box.width - w) / 2;
  const y = (box.height - h) / 2;
  return { x, y, w, h, scale };
}

export function maskPose(points, videoSize, box) {
  if (!Array.isArray(points) || points.length === 0) return null;
  const rect = containRect(videoSize, box);
  if (!rect) return null;

  for (const idx of REQUIRED_INDICES) {
    const p = points[idx];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
  }

  const project = p => ({
    x: rect.x + (1 - p.x) * rect.w,
    y: rect.y + p.y * rect.h,
  });

  // [UX-01 #20] Fixed mirrored eye order prevents 180-degree angle inversion.
  const leftEye = project(points[263]);
  const rightEye = project(points[33]);
  const forehead = project(points[10]);
  const chin = project(points[152]);
  const cheekA = project(points[234]);
  const cheekB = project(points[454]);
  const nose = project(points[1]);

  const angle = Math.atan2(rightEye.y - leftEye.y, rightEye.x - leftEye.x);
  const eyeDistance = Math.hypot(rightEye.x - leftEye.x, rightEye.y - leftEye.y);
  const faceWidth = Math.hypot(cheekB.x - cheekA.x, cheekB.y - cheekA.y);
  const faceHeight = Math.hypot(chin.x - forehead.x, chin.y - forehead.y);

  return {
    rect,
    project,
    leftEye,
    rightEye,
    eyeCenter: { x: (leftEye.x + rightEye.x) / 2, y: (leftEye.y + rightEye.y) / 2 },
    forehead,
    chin,
    nose,
    angle,
    eyeDistance,
    faceWidth,
    faceHeight,
  };
}

function lerp(a, b, alpha) {
  return a + (b - a) * alpha;
}

function lerpPoint(a, b, alpha) {
  return { x: lerp(a.x, b.x, alpha), y: lerp(a.y, b.y, alpha) };
}

/**
 * Light exponential smoothing applied ONLY in the mask rendering layer [UX-01 #20].
 */
export function smoothMaskPose(previous, next, alpha = 0.5) {
  if (!next) return null;
  if (!previous) return next;
  // Normalize angle delta to [-pi, pi] to avoid wrap jumps.
  let deltaAngle = next.angle - previous.angle;
  while (deltaAngle > Math.PI) deltaAngle -= Math.PI * 2;
  while (deltaAngle < -Math.PI) deltaAngle += Math.PI * 2;

  return {
    ...next,
    leftEye: lerpPoint(previous.leftEye, next.leftEye, alpha),
    rightEye: lerpPoint(previous.rightEye, next.rightEye, alpha),
    eyeCenter: lerpPoint(previous.eyeCenter, next.eyeCenter, alpha),
    forehead: lerpPoint(previous.forehead, next.forehead, alpha),
    chin: lerpPoint(previous.chin, next.chin, alpha),
    nose: lerpPoint(previous.nose, next.nose, alpha),
    angle: previous.angle + deltaAngle * alpha,
    eyeDistance: lerp(previous.eyeDistance, next.eyeDistance, alpha),
    faceWidth: lerp(previous.faceWidth, next.faceWidth, alpha),
    faceHeight: lerp(previous.faceHeight, next.faceHeight, alpha),
  };
}

export function drawMask(ctx, name, pose) {
  if (!ctx || !name || !pose) return;

  if (name === "cat") {
    const earW = pose.faceWidth * 0.28;
    const earH = pose.faceHeight * 0.28;
    const earSpread = pose.faceWidth * 0.34;
    ctx.save();
    ctx.translate(pose.forehead.x, pose.forehead.y);
    ctx.rotate(pose.angle);

    // Cat ears above forehead (10).
    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(dir * (earSpread - earW * 0.55), 0);
      ctx.lineTo(dir * (earSpread + earW * 0.1), -earH);
      ctx.lineTo(dir * (earSpread + earW * 0.65), earH * 0.15);
      ctx.closePath();
      ctx.fillStyle = "#1d2228";
      ctx.fill();
      ctx.lineWidth = Math.max(2, pose.faceWidth * 0.02);
      ctx.strokeStyle = "#f7d488";
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(dir * (earSpread - earW * 0.3), -earH * 0.05);
      ctx.lineTo(dir * (earSpread + earW * 0.08), -earH * 0.65);
      ctx.lineTo(dir * (earSpread + earW * 0.42), earH * 0.05);
      ctx.closePath();
      ctx.fillStyle = "#f29cb0";
      ctx.fill();
    }
    ctx.restore();

    // Whiskers & cat nose anchored at nose tip (1).
    ctx.save();
    ctx.translate(pose.nose.x, pose.nose.y);
    ctx.rotate(pose.angle);
    const wLen = pose.faceWidth * 0.45;
    const wStart = pose.faceWidth * 0.14;
    ctx.strokeStyle = "#fff8ec";
    ctx.lineWidth = Math.max(2, pose.faceWidth * 0.018);
    ctx.lineCap = "round";
    for (const dir of [-1, 1]) {
      for (const tilt of [-0.16, 0, 0.16]) {
        ctx.beginPath();
        ctx.moveTo(dir * wStart, tilt * wLen * 0.3);
        ctx.lineTo(dir * (wStart + wLen), tilt * wLen);
        ctx.stroke();
      }
    }
    ctx.beginPath();
    ctx.moveTo(-pose.faceWidth * 0.06, -pose.faceHeight * 0.02);
    ctx.lineTo(pose.faceWidth * 0.06, -pose.faceHeight * 0.02);
    ctx.lineTo(0, pose.faceHeight * 0.045);
    ctx.closePath();
    ctx.fillStyle = "#f29cb0";
    ctx.fill();
    ctx.restore();
    return;
  }

  if (name === "glasses") {
    const lensR = Math.max(8, pose.eyeDistance * 0.34);
    const halfSpan = pose.eyeDistance * 0.5;
    ctx.save();
    ctx.translate(pose.eyeCenter.x, pose.eyeCenter.y);
    ctx.rotate(pose.angle);
    ctx.lineWidth = Math.max(3, pose.eyeDistance * 0.06);
    ctx.strokeStyle = "#14181f";
    ctx.fillStyle = "rgba(20, 24, 31, 0.55)";

    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(dir * halfSpan, 0, lensR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    // Bridge between lenses.
    ctx.beginPath();
    ctx.moveTo(-halfSpan + lensR, 0);
    ctx.lineTo(halfSpan - lensR, 0);
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (name === "mustache") {
    const halfW = pose.faceWidth * 0.3;
    const h = pose.faceHeight * 0.1;
    const yOffset = pose.faceHeight * 0.08;
    ctx.save();
    ctx.translate(pose.nose.x, pose.nose.y);
    ctx.rotate(pose.angle);
    ctx.fillStyle = "#2b1d14";
    for (const dir of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(0, yOffset);
      ctx.quadraticCurveTo(dir * halfW * 0.45, yOffset - h * 0.9, dir * halfW, yOffset + h * 0.35);
      ctx.quadraticCurveTo(dir * halfW * 0.55, yOffset + h * 1.05, 0, yOffset + h * 0.45);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }
}
