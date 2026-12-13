/**
 * [RND-02 #15] Four-scene episode media player synchronized strictly to round.state.activeMs.
 *
 * Keeps episode video/audio elements strictly separate from the front camera <video>,
 * applies silent state before every play() (honoring forceMute for QA-03 #29 Moto runs),
 * seeks only on scene entry / resume / drift > threshold, and maps load/autoplay failures
 * into recoverable UI states instead of scored losses.
 */

const DEFAULT_SYNC_THRESHOLD_S = 0.75;
const MIN_DRIFT_SEEK_INTERVAL_MS = 1500;

export function applySound(element, enabled, forceMute) {
  if (!element) return;
  const silent = Boolean(forceMute || !enabled);
  const targetVol = silent ? 0 : 1;
  // Avoid redundant CoreMedia/AVPlayer audio-property writes on every rAF tick (iOS WKWebView).
  if (element.defaultMuted !== silent) element.defaultMuted = silent;
  if (element.muted !== silent) element.muted = silent;
  if (element.volume !== targetVol) element.volume = targetVol;
}

function defaultElementFactory(tag) {
  if (typeof document === "undefined") {
    throw new Error(`No DOM document available to create <${tag}>`);
  }
  return document.createElement(tag);
}

function waitLoaded(el, eventNames, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const done = () => {
      cleanup();
      resolve(el);
    };
    const fail = () => {
      cleanup();
      // [PLAY-05 #91] Omit raw el.src so scoped preview URLs/tokens never appear in error strings.
      reject(new Error("media_load_failed"));
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("aborted"));
    };
    const cleanup = () => {
      for (const name of eventNames) el.removeEventListener?.(name, done);
      el.removeEventListener?.("error", fail);
      signal?.removeEventListener?.("abort", onAbort);
    };

    for (const name of eventNames) el.addEventListener?.(name, done, { once: true });
    el.addEventListener?.("error", fail, { once: true });
    signal?.addEventListener?.("abort", onAbort, { once: true });

    // Immediate resolution if already loaded (or test double).
    if ((el.tagName === "IMG" && el.complete && el.naturalWidth > 0) || el.readyState >= 2) {
      done();
    }
  });
}

function resolveAssetUrl(relPath, baseURL) {
  const base = baseURL instanceof URL ? baseURL.href : String(baseURL);
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  return new URL(relPath, normalizedBase).href;
}

export async function prepareMedia(
  episode,
  baseURL,
  {
    signal,
    forceMute = false,
    soundEnabled = true,
    createElement = defaultElementFactory,
    stage = null,
    onAutoplayBlocked = () => {},
    onMediaWait = () => {},
    onMediaReady = () => {},
    syncThresholdMs = DEFAULT_SYNC_THRESHOLD_S * 1000,
  } = {},
) {
  const internalAbort = new AbortController();
  const combinedSignal = internalAbort.signal;
  const onOuterAbort = () => internalAbort.abort();
  if (signal?.aborted) {
    internalAbort.abort();
    throw new Error("aborted");
  }
  signal?.addEventListener?.("abort", onOuterAbort, { once: true });

  const mediaByKey = new Map();
  const createdElements = [];
  let muted = forceMute ? true : !soundEnabled;
  let playing = false;
  let disposed = false;
  let currentScene = null;
  let needsSeek = true;
  let currentVideo = null;
  let currentAudio = null;
  const playPending = new WeakSet();
  const lastSeekAt = new WeakMap();
  const lastSeekTarget = new WeakMap();
  // [RND-02 #15, PR #36 review] Elements of the active scene that are currently stalled. Scoring
  // freezes while ANY of them waits and resumes only after ALL are ready again.
  const waitingEls = new Set();

  const isActiveEl = el => el !== null && (el === currentVideo || el === currentAudio);
  // Separate audio only gates scoring while it is audible: muted episodes keep their meaning
  // through mandatory captions (Spec v0.5 §5), so a stalled silent track must not freeze the round.
  const gatesScoring = el => el.tagName !== "AUDIO" || !muted;

  function markWaiting(el) {
    if (disposed || waitingEls.has(el)) return;
    const wasReady = waitingEls.size === 0;
    waitingEls.add(el);
    if (wasReady) onMediaWait();
  }

  function markReady(el) {
    if (disposed || !waitingEls.delete(el)) return;
    if (waitingEls.size === 0) onMediaReady();
  }

  function dropInactiveWaiters() {
    for (const el of [...waitingEls]) {
      if (!isActiveEl(el) || !gatesScoring(el)) markReady(el);
    }
  }

  function watchBuffering(el) {
    el.addEventListener?.("waiting", () => {
      if (!disposed && playing && isActiveEl(el) && gatesScoring(el)) markWaiting(el);
    });
    el.addEventListener?.("playing", () => {
      if (isActiveEl(el)) markReady(el);
    });
  }

  const syncThresholdSec = syncThresholdMs / 1000;

  function dispose() {
    if (disposed) return;
    disposed = true;
    internalAbort.abort();
    signal?.removeEventListener?.("abort", onOuterAbort);
    playing = false;
    currentScene = null;
    currentVideo = null;
    currentAudio = null;
    waitingEls.clear();
    for (const el of createdElements) {
      try {
        el.pause?.();
        if ("src" in el) el.src = "";
        el.load?.();
        el.remove?.();
      } catch {
        // Ignore teardown errors on already detached elements.
      }
    }
    createdElements.length = 0;
    mediaByKey.clear();
  }

  function safePlay(el) {
    if (!el || disposed || playPending.has(el)) return;
    // [RND-02 #15, QA-03 #29] Always enforce mute/volume state immediately BEFORE calling play().
    applySound(el, !muted, forceMute);
    const handleBlocked = err => {
      if (disposed || !playing || !isActiveEl(el) || !gatesScoring(el)) return;
      onAutoplayBlocked(err);
      markWaiting(el);
    };
    try {
      const p = el.play?.();
      if (p && typeof p.then === "function") {
        playPending.add(el);
        p.then(
          () => {
            playPending.delete(el);
          },
          err => {
            playPending.delete(el);
            if (err?.name === "NotAllowedError" || /autoplay/i.test(String(err?.message ?? ""))) {
              handleBlocked(err);
            }
          },
        );
      }
    } catch (err) {
      playPending.delete(el);
      handleBlocked(err);
    }
  }

  try {
    const loadPromises = [];
    for (const scene of episode.scenes) {
      if (scene.type === "image" && scene.src && !mediaByKey.has(`img:${scene.src}`)) {
        const img = createElement("img");
        img.alt = scene.alt ?? "";
        const url = resolveAssetUrl(scene.src, baseURL);
        createdElements.push(img);
        mediaByKey.set(`img:${scene.src}`, img);
        const p = waitLoaded(img, ["load"], combinedSignal);
        img.src = url;
        loadPromises.push(p);
      }
      if (scene.type === "video" && scene.src && !mediaByKey.has(`video:${scene.src}`)) {
        const video = createElement("video");
        // [RND-02 #15, Spec v0.5 §5] Plays inline without stealing fullscreen; silent before load/play.
        video.playsInline = true;
        video.setAttribute?.("playsinline", "");
        video.setAttribute?.("webkit-playsinline", "");
        video.preload = "auto";
        applySound(video, !muted, forceMute);
        const url = resolveAssetUrl(scene.src, baseURL);
        createdElements.push(video);
        mediaByKey.set(`video:${scene.src}`, video);
        watchBuffering(video);
        const p = waitLoaded(video, ["loadeddata", "canplay"], combinedSignal);
        video.src = url;
        video.load?.();
        loadPromises.push(p);
      }
      if (scene.audio && !mediaByKey.has(`audio:${scene.audio}`)) {
        const audio = createElement("audio");
        audio.preload = "auto";
        applySound(audio, !muted, forceMute);
        const url = resolveAssetUrl(scene.audio, baseURL);
        createdElements.push(audio);
        mediaByKey.set(`audio:${scene.audio}`, audio);
        watchBuffering(audio);
        const p = waitLoaded(audio, ["loadeddata", "canplay"], combinedSignal);
        audio.src = url;
        audio.load?.();
        loadPromises.push(p);
      }
    }

    await Promise.all(loadPromises);
    if (disposed || combinedSignal.aborted) {
      throw new Error("aborted");
    }
  } catch (error) {
    dispose();
    const wrapped = new Error(error?.message || "media_load_failed");
    wrapped.code = "media_load_failed";
    throw wrapped;
  }

  function syncElement(el, offsetMs, forceSeek) {
    if (!el) return;
    const targetSec = Math.max(0, offsetMs / 1000);
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null;
    const clampedSec = dur !== null ? Math.min(targetSec, Math.max(0, dur - 0.05)) : targetSec;
    const drift = Math.abs((el.currentTime ?? 0) - clampedSec);
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const isSeeking = Boolean(el.seeking);

    // Prevent iOS WKWebView/AVFoundation seek-storms: never re-seek while an async seek is already
    // in progress, skip no-op 0->0 seeks on scene entry, and rate-limit drift corrections.
    if (forceSeek) {
      const alreadyHeadingThere = isSeeking && Math.abs((lastSeekTarget.get(el) ?? -1) - clampedSec) < 0.05;
      if (drift >= 0.05 && !alreadyHeadingThere) {
        el.currentTime = clampedSec;
        lastSeekAt.set(el, now);
        lastSeekTarget.set(el, clampedSec);
      }
    } else if (!isSeeking && drift > syncThresholdSec && now - (lastSeekAt.get(el) ?? -Infinity) >= MIN_DRIFT_SEEK_INTERVAL_MS) {
      el.currentTime = clampedSec;
      lastSeekAt.set(el, now);
      lastSeekTarget.set(el, clampedSec);
    }

    if (playing) {
      if (dur !== null && targetSec >= dur) {
        if (!el.paused) el.pause?.();
      } else if (el.paused !== false) {
        safePlay(el);
      }
    } else if (!el.paused) {
      el.pause?.();
    }
  }

  function renderStage(scene, videoEl, imgEl) {
    if (!stage) return;
    stage.dataset.sceneType = scene.type;
    if (stage.textBox) {
      stage.textBox.hidden = scene.type !== "text";
      if (scene.type === "text") {
        // [RND-02 #15] Always render scenario text via textContent (never innerHTML).
        stage.textBox.textContent = scene.text ?? "";
      }
    }
    if (stage.imageBox) {
      stage.imageBox.hidden = scene.type !== "image";
      if (scene.type === "image" && imgEl) {
        if (stage.imageHost && stage.imageHost.firstChild !== imgEl) {
          stage.imageHost.replaceChildren(imgEl);
        }
        if (stage.imageCaption) {
          stage.imageCaption.textContent = scene.caption ?? "";
          stage.imageCaption.hidden = !scene.caption;
        }
      }
    }
    if (stage.videoBox) {
      stage.videoBox.hidden = scene.type !== "video";
      if (scene.type === "video" && videoEl && stage.videoHost && stage.videoHost.firstChild !== videoEl) {
        stage.videoHost.replaceChildren(videoEl);
      }
    }
    if (stage.cameraBadge) {
      const showBadge = scene.type === "camera" && Boolean(scene.badge);
      stage.cameraBadge.hidden = !showBadge;
      stage.cameraBadge.textContent = showBadge ? scene.badge : "";
    }
  }

  function show(scene, offsetMs) {
    if (disposed || !scene) return;
    const sceneChanged = currentScene !== scene;
    if (sceneChanged) {
      if (currentVideo && currentVideo !== mediaByKey.get(`video:${scene.src}`)) {
        currentVideo.pause?.();
      }
      if (currentAudio && currentAudio !== mediaByKey.get(`audio:${scene.audio}`)) {
        currentAudio.pause?.();
      }
      currentScene = scene;
      currentVideo = scene.type === "video" ? mediaByKey.get(`video:${scene.src}`) ?? null : null;
      currentAudio = scene.audio ? mediaByKey.get(`audio:${scene.audio}`) ?? null : null;
      const imgEl = scene.type === "image" ? mediaByKey.get(`img:${scene.src}`) ?? null : null;
      renderStage(scene, currentVideo, imgEl);
      // Stalls of the previous scene's elements no longer hold the round.
      dropInactiveWaiters();
    }

    const shouldSeek = sceneChanged || needsSeek;
    needsSeek = false;
    syncElement(currentVideo, offsetMs, shouldSeek);
    syncElement(currentAudio, offsetMs, shouldSeek);
  }

  function play() {
    if (disposed) return;
    playing = true;
    needsSeek = true;
    if (currentVideo) safePlay(currentVideo);
    if (currentAudio) safePlay(currentAudio);
  }

  function pause() {
    if (disposed) return;
    playing = false;
    needsSeek = true;
    currentVideo?.pause?.();
    currentAudio?.pause?.();
  }

  function setMuted(isMuted) {
    // [RND-02 #15, QA-03 #29] Under forceMute, user toggles cannot unmute media.
    muted = forceMute ? true : Boolean(isMuted);
    for (const el of createdElements) {
      if (el.tagName === "VIDEO" || el.tagName === "AUDIO") {
        applySound(el, !muted, forceMute);
      }
    }
    if (muted) {
      dropInactiveWaiters();
    } else if (playing && currentAudio && currentAudio.paused === false && currentAudio.readyState < 3) {
      // Unmuting over an already stalled line: the audible track now gates scoring.
      markWaiting(currentAudio);
    }
  }

  return {
    show,
    play,
    pause,
    setMuted,
    dispose,
    get activeScene() {
      return currentScene;
    },
    get muted() {
      return muted;
    },
  };
}
