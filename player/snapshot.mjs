/**
 * [UX-01 #20] Single HiDPI-safe ephemeral reaction frame stored strictly in tab RAM (Spec v0.5 §4-5).
 *
 * Allocates a single in-memory canvas at the physical pixel dimensions of maskCanvas
 * (`maskCanvas.width x maskCanvas.height`) so mirrored video and pre-rendered mask composite
 * 1:1 without DPR shift. Never persisted to disk or transmitted over the network.
 */

import { containRect } from "./masks.mjs";

function defaultCanvasFactory(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export class RamSnapshot {
  current = null;

  constructor({ createCanvas = defaultCanvasFactory } = {}) {
    this._createCanvas = createCanvas;
  }

  capture(video, maskCanvas) {
    if (this.current !== null) {
      return this.current;
    }
    if (!video || !video.videoWidth || !video.videoHeight) {
      return null;
    }

    // [UX-01 #20] Match physical DPR buffer of maskCanvas so overlay aligns 1:1.
    const width = maskCanvas?.width > 0 ? maskCanvas.width : video.videoWidth;
    const height = maskCanvas?.height > 0 ? maskCanvas.height : video.videoHeight;
    const canvas = this._createCanvas(width, height);
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d");
    if (ctx) {
      const rect = containRect(
        { width: video.videoWidth, height: video.videoHeight },
        { width, height },
      );
      if (rect) {
        ctx.save();
        ctx.translate(rect.x + rect.w, rect.y);
        ctx.scale(-1, 1);
        ctx.drawImage(video, 0, 0, rect.w, rect.h);
        ctx.restore();
      }
      if (maskCanvas && maskCanvas.width > 0 && maskCanvas.height > 0) {
        ctx.setTransform?.(1, 0, 0, 1, 0, 0);
        ctx.drawImage(maskCanvas, 0, 0);
      }
    }

    this.current = canvas;
    return canvas;
  }

  clear() {
    if (this.current !== null) {
      this.current.width = 0;
      this.current.height = 0;
      this.current = null;
    }
  }
}
