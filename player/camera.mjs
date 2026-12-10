/**
 * [VIS-03 #12] Camera lifecycle, monotonic MediaPipe packet clock and GPU -> CPU fallback.
 *
 * Uses canonical runtime base URL `new URL("../vendor/mediapipe-1.3.0/", import.meta.url)`
 * so the exact same module works under dev_server.py and inside the built dist/ bundle.
 * Keeps all frames, landmarks and luma buffers strictly in transient tab RAM (Spec v0.5 §5).
 */

import { createPacketClock } from "../experiments/face-signal/signal.mjs";

export const MEDIAPIPE_BASE_URL = new URL("../vendor/mediapipe-1.3.0/", import.meta.url);

function makeAbortError() {
  if (typeof DOMException === "function") {
    return new DOMException("cancelled", "AbortError");
  }
  const err = new Error("cancelled");
  err.name = "AbortError";
  return err;
}

export function extractSmileScores(result) {
  const categories = result?.faceBlendshapes?.[0]?.categories;
  if (!Array.isArray(categories) || categories.length === 0) {
    return { left: null, right: null };
  }
  let left = null;
  let right = null;
  for (const cat of categories) {
    if (cat.categoryName === "mouthSmileLeft" && Number.isFinite(cat.score)) left = cat.score;
    if (cat.categoryName === "mouthSmileRight" && Number.isFinite(cat.score)) right = cat.score;
  }
  return { left, right };
}

/**
 * [VIS-03 #12] Measure average frame luma on a tiny 32x24 offscreen RAM buffer
 * using Rec.709 weights: 0.2126*R + 0.7152*G + 0.0722*B.
 * Throttled to at most once every 500 ms so iOS Metal/WebKit never suffers per-frame GPU->CPU readback stalls.
 */
export function createLumaSampler({ intervalMs = 500, nowFn = () => performance.now() } = {}) {
  let canvas = null;
  let ctx = null;
  let lastSampleAt = -Infinity;
  let lastLuma = 128;
  return video => {
    if (typeof document === "undefined" || !video || !video.videoWidth || !video.videoHeight) {
      return 128;
    }
    const now = nowFn();
    if (now - lastSampleAt < intervalMs) {
      return lastLuma;
    }
    lastSampleAt = now;
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.width = 32;
      canvas.height = 24;
      ctx = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!ctx) return lastLuma;
    ctx.drawImage(video, 0, 0, 32, 24);
    const data = ctx.getImageData(0, 0, 32, 24).data;
    let sum = 0;
    const pixels = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    }
    lastLuma = pixels > 0 ? sum / pixels : 0;
    return lastLuma;
  };
}

export function createDefaultCameraSource() {
  return async ({ video, signal }) => {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("getUserMedia_unavailable");
    }
    // [VIS-03 #12, Spec v0.5 §5] Request camera ONLY (audio: false).
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", close);
      stream.getTracks().forEach(track => track.stop());
      if (video.srcObject === stream) video.srcObject = null;
    }

    try {
      if (signal?.aborted) throw makeAbortError();
      signal?.addEventListener("abort", close, { once: true });
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play();
      if (signal?.aborted) throw makeAbortError();
      return { stream, close };
    } catch (error) {
      close();
      throw error;
    }
  };
}

export function preloadMediaPipeAssets(baseUrl = MEDIAPIPE_BASE_URL) {
  if (typeof fetch !== "function") return;
  const urls = [
    new URL("vision_bundle.mjs", baseUrl).href,
    new URL("wasm/vision_wasm_internal.js", baseUrl).href,
    new URL("wasm/vision_wasm_internal.wasm", baseUrl).href,
    new URL("face_landmarker.task", baseUrl).href,
  ];
  for (const url of urls) {
    fetch(url).catch(() => {});
  }
}

export function createDefaultModelFactory(baseUrl = MEDIAPIPE_BASE_URL) {
  let resolverPromise = null;
  let modelBufferPromise = null;
  const bundleUrl = new URL("vision_bundle.mjs", baseUrl).href;
  const wasmUrl = new URL("wasm", baseUrl).href;
  const modelUrl = new URL("face_landmarker.task", baseUrl).href;

  return async delegate => {
    if (!resolverPromise) {
      resolverPromise = import(bundleUrl).then(async mod => {
        const fileset = await mod.FilesetResolver.forVisionTasks(wasmUrl);
        return { FaceLandmarker: mod.FaceLandmarker, fileset };
      });
    }
    if (!modelBufferPromise && typeof fetch === "function") {
      modelBufferPromise = fetch(modelUrl)
        .then(res => (res.ok ? res.arrayBuffer() : null))
        .catch(() => null);
    }
    const [{ FaceLandmarker, fileset }, modelBuf] = await Promise.all([
      resolverPromise,
      modelBufferPromise ?? Promise.resolve(null),
    ]);
    const baseOptions = modelBuf
      ? { modelAssetBuffer: new Uint8Array(modelBuf.slice(0)), delegate }
      : { modelAssetPath: modelUrl, delegate };
    return FaceLandmarker.createFromOptions(fileset, {
      baseOptions,
      runningMode: "VIDEO",
      numFaces: 1,
      outputFaceBlendshapes: true,
    });
  };
}

async function waitForFirstVideoFrame(video, signal) {
  if (signal?.aborted) throw makeAbortError();
  if (video.readyState >= 2 && (video.videoWidth ?? 1) > 0) return;

  await new Promise((resolvePromise, rejectPromise) => {
    const cleanup = () => {
      video.removeEventListener?.("loadeddata", onReady);
      video.removeEventListener?.("canplay", onReady);
      video.removeEventListener?.("error", onError);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const onReady = () => {
      if (video.readyState >= 2 && (video.videoWidth ?? 1) > 0) {
        cleanup();
        resolvePromise();
      }
    };
    const onError = () => {
      cleanup();
      rejectPromise(new Error("video_source_error"));
    };
    const onAbort = () => {
      cleanup();
      rejectPromise(makeAbortError());
    };
    video.addEventListener?.("loadeddata", onReady);
    video.addEventListener?.("canplay", onReady);
    video.addEventListener?.("error", onError);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    // Re-check synchronously in case state flipped before listener registration.
    onReady();
  });
}

/**
 * [VIS-03 #12] Single GPU -> CPU selection spanning model creation AND the first detectForVideo call.
 */
export async function selectDelegate(makeModel, video, packetTime, signal, nowFn = () => performance.now()) {
  for (const delegate of ["GPU", "CPU"]) {
    let candidate;
    try {
      candidate = await makeModel(delegate);
      if (signal?.aborted) throw makeAbortError();
      const result = candidate.detectForVideo(video, packetTime(nowFn()));
      return { model: candidate, delegate, firstResult: result };
    } catch (error) {
      try {
        candidate?.close?.();
      } catch {
        // Ignore cleanup failure on broken delegate.
      }
      if (signal?.aborted || delegate === "CPU") throw error;
    }
  }
  throw new Error("delegate_selection_failed");
}

function normalizeSourceResult(rawSource, video) {
  if (!rawSource) return { close() {} };
  if (typeof rawSource.getTracks === "function") {
    video.srcObject = rawSource;
    return {
      stream: rawSource,
      close() {
        rawSource.getTracks().forEach(t => t.stop());
        if (video.srcObject === rawSource) video.srcObject = null;
      },
    };
  }
  return {
    stream: rawSource.stream ?? null,
    close() {
      rawSource.close?.();
    },
  };
}

export async function openCamera({
  video,
  source = createDefaultCameraSource(),
  makeModel = createDefaultModelFactory(),
  onFrame = () => {},
  onError = () => {},
  onStatus = () => {},
  signal,
  measureLuma = createLumaSampler(),
  nowFn = () => performance.now(),
  minFrameIntervalMs = 50,
}) {
  const internalAbort = new AbortController();
  const combinedSignal = internalAbort.signal;

  let closed = false;
  let sourceHandle = null;
  let model = null;
  let delegate = null;
  let switchedToCpu = false;
  let pendingHandle = null;
  let pendingKind = null;

  function cancelPending() {
    if (pendingHandle === null) return;
    if (pendingKind === "rvfc") {
      video.cancelVideoFrameCallback?.(pendingHandle);
    } else if (pendingKind === "raf" && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pendingHandle);
    } else if (pendingKind === "timer") {
      clearTimeout(pendingHandle);
    }
    pendingHandle = null;
    pendingKind = null;
  }

  function close() {
    if (closed) return;
    closed = true;
    internalAbort.abort();
    cancelPending();
    try {
      model?.close?.();
    } finally {
      model = null;
      try {
        sourceHandle?.close?.();
      } finally {
        sourceHandle = null;
        signal?.removeEventListener?.("abort", close);
      }
    }
  }

  if (signal?.aborted) {
    close();
    throw makeAbortError();
  }
  signal?.addEventListener?.("abort", close, { once: true });

  try {
    onStatus("camera_starting");
    const rawSource = await source({ video, signal: combinedSignal });
    sourceHandle = normalizeSourceResult(rawSource, video);
    if (closed) {
      sourceHandle.close();
      sourceHandle = null;
      throw makeAbortError();
    }

    if (typeof video.play === "function" && video.paused) {
      await video.play();
    }
    await waitForFirstVideoFrame(video, combinedSignal);
    if (closed) throw makeAbortError();

    onStatus("model_loading");
    const packetTime = createPacketClock();
    const selected = await selectDelegate(makeModel, video, packetTime, combinedSignal, nowFn);
    if (closed) {
      selected.model?.close?.();
      throw makeAbortError();
    }

    model = selected.model;
    delegate = selected.delegate;
    switchedToCpu = delegate === "CPU";
    onStatus("ready", { delegate });

    // [VIS-03 #12] Rolling window over last 60 processed frames, excluding cold first frame of selectDelegate.
    const samples = [];

    const emitResult = (result, startTime, durationMs, recordSample) => {
      if (recordSample) {
        samples.push({ time: startTime, duration: durationMs });
        if (samples.length > 60) samples.shift();
      }
      let fps = null;
      let p95Ms = null;
      if (samples.length >= 2) {
        const span = samples[samples.length - 1].time - samples[0].time;
        if (span >= 1000) {
          fps = ((samples.length - 1) * 1000) / span;
        }
      }
      if (samples.length > 0) {
        const sorted = samples.map(s => s.duration).sort((a, b) => a - b);
        p95Ms = sorted[Math.ceil(sorted.length * 0.95) - 1];
      }

      const { left, right } = extractSmileScores(result);
      onFrame({
        nowMs: startTime,
        points: result?.faceLandmarks?.[0] ?? [],
        left,
        right,
        luma: measureLuma(video),
        fps,
        p95Ms,
        delegate,
      });
    };

    // Emit the initial warm-up detection without counting its cold latency in rolling fps/p95.
    emitResult(selected.firstResult, nowFn(), 0, false);

    const scheduleNext = () => {
      if (closed) return;
      if (typeof video.requestVideoFrameCallback === "function") {
        pendingKind = "rvfc";
        pendingHandle = video.requestVideoFrameCallback(step);
      } else if (typeof requestAnimationFrame === "function") {
        pendingKind = "raf";
        pendingHandle = requestAnimationFrame(step);
      } else {
        pendingKind = "timer";
        pendingHandle = setTimeout(step, 33);
      }
    };

    let lastDetectStart = -Infinity;

    const step = async () => {
      pendingHandle = null;
      pendingKind = null;
      if (closed || !model) return;
      const startTime = nowFn();
      // Cap FaceLandmarker inference to ~20 FPS (well above Spec >= 12 FPS) so 60/120 Hz iPhones
      // keep main thread & GPU headroom free for smooth H.264 video playback.
      if (minFrameIntervalMs > 0 && startTime - lastDetectStart < minFrameIntervalMs) {
        scheduleNext();
        return;
      }
      lastDetectStart = startTime;
      try {
        if (video.readyState >= 2 && (video.videoWidth ?? 1) > 0) {
          const result = model.detectForVideo(video, packetTime(startTime));
          const durationMs = Math.max(0, nowFn() - startTime);
          emitResult(result, startTime, durationMs, true);
        }
        scheduleNext();
      } catch (error) {
        // [VIS-03 #12] One-time mid-round GPU -> CPU fallback on WebGL context loss.
        if (delegate === "GPU" && !switchedToCpu && !closed) {
          switchedToCpu = true;
          try {
            model?.close?.();
          } catch {
            // ignore
          }
          model = null;
          try {
            const cpuModel = await makeModel("CPU");
            if (closed) {
              cpuModel?.close?.();
              return;
            }
            model = cpuModel;
            delegate = "CPU";
            scheduleNext();
            return;
          } catch (cpuError) {
            close();
            onError(cpuError);
            return;
          }
        }
        close();
        onError(error);
      }
    };

    scheduleNext();
    return {
      close,
      get delegate() {
        return delegate;
      },
      get stream() {
        return sourceHandle?.stream ?? null;
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
