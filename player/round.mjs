/**
 * [RND-01 #14] Single-owner round state machine built on RoundClock (Spec v0.5 §3-4).
 *
 * Separates frame-stall clamping from user technical pauses so phones running at 5-11.9 FPS
 * (or experiencing brief video-decoder jitter) never lose their maxPauses = 2 budget,
 * while also preventing a frozen camera stream at 59.9 s from awarding a false 60.0 s win.
 */

import { EPISODE_DURATION_MS, RoundClock } from "./timeline.mjs";
import { isUsableQuality } from "./framing.mjs";

const COUNTDOWN_MS = 3000;

export function createRound(cfg, { durationMs = EPISODE_DURATION_MS } = {}) {
  const clock = new RoundClock(durationMs);
  const winTenths = Math.round(durationMs / 100);

  let phase = "prepare";
  let activeMs = 0;
  let scoreTenths = null;
  let pauses = 0;
  let reason = null;
  let mediaWaiting = false;
  let started = false;
  let activeGapMs = cfg.normalGapMs;

  let countdownStartedMs = null;
  let countdownLeftMs = COUNTDOWN_MS;
  let pauseStartedMs = null;
  let okSinceMs = null;

  let lastValidFrameActiveMs = 0;
  let lastFrameWallMs = null;
  let frameClamped = false;

  function stallTimeoutMs() {
    // [RND-01 #14] Real stream stall pause triggers only after >= max(1000 ms, 3 * activeGapMs).
    return Math.max(1000, 3 * activeGapMs);
  }

  function enterTechnicalPause(nowMs, pauseReason) {
    clock.pause(nowMs);
    activeMs = clock.time(nowMs);
    frameClamped = false;
    pauses += 1;
    okSinceMs = null;
    if (pauses > cfg.maxPauses) {
      phase = "aborted";
      scoreTenths = null;
      reason = "max_pauses";
      pauseStartedMs = null;
    } else {
      phase = "paused";
      pauseStartedMs = nowMs;
      reason = pauseReason;
    }
  }

  function syncScoredTimeOnTick(nowMs) {
    if (mediaWaiting) return;
    if (lastFrameWallMs !== null && nowMs - lastFrameWallMs >= stallTimeoutMs()) {
      enterTechnicalPause(nowMs, "stream_stall");
      return;
    }

    // [RND-01 #14] Clamp unverified active time to lastValidFrameActiveMs + activeGapMs.
    // Never award a 60_000 ms win on tick alone (keep activeMs <= 59_999 until a valid frame confirms 60_000),
    // without falsely pausing the clock at 59_999 when frames are still arriving within activeGapMs.
    const maxUnverified = lastValidFrameActiveMs + activeGapMs;
    const raw = clock.time(nowMs);
    if (raw > maxUnverified) {
      const clamped = Math.min(durationMs - 1, maxUnverified);
      clock.pause(nowMs);
      clock.accumulated = clamped;
      activeMs = clamped;
      frameClamped = true;
    } else {
      activeMs = Math.min(durationMs - 1, raw);
    }

    if (activeMs > 0 && !started) {
      started = true;
    }
  }

  function dispatch(event, nowMs) {
    if (!event || typeof event.type !== "string" || !Number.isFinite(nowMs)) {
      return getState();
    }

    if (Number.isFinite(event.gapMs) && event.gapMs > 0) {
      activeGapMs = event.gapMs;
    }

    switch (event.type) {
      case "ready": {
        if (phase !== "prepare") break;
        phase = "countdown";
        countdownStartedMs = nowMs;
        countdownLeftMs = COUNTDOWN_MS;
        reason = null;
        break;
      }

      case "demo": {
        if (phase === "result" || phase === "aborted") break;
        phase = "demo";
        scoreTenths = null;
        reason = null;
        pauseStartedMs = null;
        okSinceMs = null;
        frameClamped = false;
        if (!mediaWaiting) clock.resume(nowMs);
        activeMs = clock.time(nowMs);
        break;
      }

      case "media_wait": {
        if (phase === "result" || phase === "aborted" || phase === "prepare") break;
        if (!mediaWaiting) {
          mediaWaiting = true;
          if (phase === "scored") {
            // [RND-01 #14, PR #36 review] Preserve the unverified/59_999ms cap on media_wait
            // so pausing for media right at 59.9s never promotes clock.accumulated to 60_000ms.
            const clamped = Math.min(
              durationMs - 1,
              lastValidFrameActiveMs + activeGapMs,
              clock.time(nowMs),
            );
            clock.pause(nowMs);
            clock.accumulated = clamped;
            activeMs = clamped;
          } else {
            clock.pause(nowMs);
            activeMs = clock.time(nowMs);
          }
        }
        break;
      }

      case "media_ready": {
        if (!mediaWaiting) break;
        mediaWaiting = false;
        // [RND-01 #14] If both paused and media_wait were active, resume only when both clear.
        if ((phase === "scored" && !frameClamped) || phase === "review" || phase === "demo") {
          clock.resume(nowMs);
        }
        break;
      }

      case "skip_review": {
        if (phase !== "review") break;
        clock.pause(nowMs);
        activeMs = clock.time(nowMs);
        phase = "result";
        break;
      }

      case "hide": {
        // [RND-01 #14, Spec v0.5 §4] Backgrounding during active attempt immediately aborts without score.
        if (phase === "countdown" || phase === "scored" || phase === "paused") {
          clock.pause(nowMs);
          activeMs = clock.time(nowMs);
          phase = "aborted";
          scoreTenths = null;
          reason = "hidden";
          pauseStartedMs = null;
          okSinceMs = null;
        }
        break;
      }

      case "tick": {
        if (phase === "countdown") {
          const elapsed = Math.max(0, nowMs - countdownStartedMs);
          countdownLeftMs = Math.max(0, COUNTDOWN_MS - elapsed);
          if (elapsed >= COUNTDOWN_MS) {
            phase = "scored";
            countdownLeftMs = 0;
            lastValidFrameActiveMs = 0;
            lastFrameWallMs = nowMs;
            frameClamped = false;
            if (!mediaWaiting) clock.resume(nowMs);
            activeMs = clock.time(nowMs);
          }
        } else if (phase === "scored") {
          syncScoredTimeOnTick(nowMs);
        } else if (phase === "paused") {
          if (nowMs - pauseStartedMs >= cfg.pauseMs) {
            phase = "aborted";
            scoreTenths = null;
            reason = "pause_timeout";
            pauseStartedMs = null;
            okSinceMs = null;
          }
        } else if (phase === "review") {
          if (!mediaWaiting) {
            activeMs = clock.time(nowMs);
            if (activeMs >= durationMs) {
              clock.pause(nowMs);
              phase = "result";
            }
          }
        } else if (phase === "demo") {
          if (!mediaWaiting) {
            activeMs = clock.time(nowMs);
            if (activeMs >= durationMs) {
              clock.pause(nowMs);
              phase = "result";
              reason = "demo_complete";
            }
          }
        }
        break;
      }

      case "frame": {
        const quality = event.quality;
        if (phase === "scored") {
          lastFrameWallMs = nowMs;
          if (!isUsableQuality(quality)) {
            enterTechnicalPause(nowMs, quality);
            break;
          }

          if (frameClamped) {
            frameClamped = false;
            if (!mediaWaiting) clock.resume(nowMs);
          }

          if (!mediaWaiting) {
            activeMs = clock.time(nowMs);
            if (activeMs > 0 && !started) {
              started = true;
            }
            lastValidFrameActiveMs = activeMs;

            // Win at 60_000 ms takes precedence; confirmed smile at/after 60_000 ms is ignored.
            // [RND-01 #14, PR #36 review] Never award a win while mediaWaiting === true.
            if (activeMs >= durationMs) {
              clock.pause(nowMs);
              phase = "result";
              scoreTenths = winTenths;
              reason = "win";
              break;
            }

            if (event.confirmed === true) {
              clock.lose(nowMs);
              if (clock.scoreMs !== null) {
                scoreTenths = Math.min(winTenths - 1, Math.floor(clock.scoreMs / 100));
                phase = "review";
                reason = "smile";
              }
            }
          }
        } else if (phase === "paused") {
          if (nowMs - pauseStartedMs >= cfg.pauseMs) {
            phase = "aborted";
            scoreTenths = null;
            reason = "pause_timeout";
            pauseStartedMs = null;
            okSinceMs = null;
            break;
          }
          // [RND-01 #14, Spec v0.5 §3] Hysteresis: continuous quality === "ok" for >= returnMs (300 ms).
          if (quality === "ok") {
            if (okSinceMs === null) {
              okSinceMs = nowMs;
            } else if (nowMs - okSinceMs >= cfg.returnMs) {
              phase = "scored";
              pauseStartedMs = null;
              okSinceMs = null;
              reason = null;
              lastFrameWallMs = nowMs;
              lastValidFrameActiveMs = activeMs;
              frameClamped = false;
              if (!mediaWaiting) clock.resume(nowMs);
            }
          } else {
            okSinceMs = null;
          }
        }
        break;
      }

      default:
        break;
    }

    return getState();
  }

  function getState() {
    // [PLAY-06 #92] Unrounded active time at win/smile decision; null for demo/abort/in-progress.
    const scoreMs =
      reason === "win"
        ? durationMs
        : reason === "smile" && clock.scoreMs !== null
          ? Math.floor(clock.scoreMs)
          : null;
    return {
      phase,
      activeMs,
      durationMs,
      scoreTenths,
      scoreMs,
      pauses,
      reason,
      mediaWaiting,
      started,
      countdownLeftMs,
      gapMs: activeGapMs,
    };
  }

  return {
    dispatch,
    get state() {
      return getState();
    },
  };
}
