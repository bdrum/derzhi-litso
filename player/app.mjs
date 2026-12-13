/**
 * [UX-02 #21, UX-03 #22] Full player application: entry routing, catalog, invitations,
 * camera preparation, calibration, scored round loop, review ("Вне зачёта"), result,
 * RAM snapshot lifecycle, same-phone duels and Telegram Mini App bridge.
 *
 * Exports pure/injectable controllers (`openEntry`, `notifyTelegramReady`,
 * `createSessionController`, `mount`) so both Node unit tests and real browsers exercise
 * the exact same logic.
 */

import { compileEpisode, isUgcId, sceneAt, captionAt } from "./timeline.mjs";
import { episodeBaseDir, episodePath, keyOf, nextFresh, parseCatalog, resolveEpisode } from "./catalog.mjs";
import { frameQuality, fpsPolicy } from "./framing.mjs";
import { createCalibration, createSmileJudge } from "./judge.mjs";
import { openCamera, preloadMediaPipeAssets } from "./camera.mjs";
import { createRound } from "./round.mjs";
import { applySound, prepareMedia } from "./media.mjs";
import { createPassPhoneDuel, openProgress } from "./storage.mjs";
import { challengeURL, decodeChallenge, encodeChallenge, parseStart, readStartParam } from "./challenge.mjs";
import { drawMask, maskPose, smoothMaskPose } from "./masks.mjs";
import { RamSnapshot } from "./snapshot.mjs";
import {
  ensureTelegramWebApp,
  ensureWriteAccess,
  renderShareCard,
  sharePreparedMessage,
  submitPhotoShare,
} from "./share-card.mjs";
import { allowResultFallback, events, loadPack, publishOnce, request, sendBlind } from "./ugc.mjs";
import { listPacks } from "./ugc-ui.mjs";

const TELEGRAM_WEB_ORIGIN = "https://web.telegram.org";
const ARROW_GLYPHS = { left: "←", right: "→", up: "↑", down: "↓" };

export function formatTenths(tenths) {
  if (!Number.isFinite(tenths)) return "—";
  return `${(tenths / 10).toFixed(1).replace(".", ",")} с`;
}

export function formatRemaining(activeMs, durationMs = 60000) {
  const left = Math.max(0, durationMs - activeMs);
  if (left >= 60000) {
    const totalTenths = Math.round(left / 100);
    const mins = Math.floor(totalTenths / 600);
    const remTenths = totalTenths % 600;
    const secs = Math.floor(remTenths / 10);
    const tenths = remTenths % 10;
    return `${mins}:${String(secs).padStart(2, "0")},${tenths}`;
  }
  return `${(left / 1000).toFixed(1).replace(".", ",")} с`;
}

export function modeLabel(mode) {
  return mode === "poker" ? "Покерфейс" : "Смешок";
}

export function modeRule(mode) {
  return mode === "poker"
    ? "Сложность «Покерфейс»: вылет даже за ухмылку, ноль эмоций."
    : "Сложность «Смешок»: вылет за широкую улыбку, полуулыбка ок.";
}

/**
 * [UX-02 #21] Notify Telegram WebApp host safely without requiring external telegram-web-app.js.
 */
export function notifyTelegramReady(win = globalThis.window) {
  if (!win) return;
  const webApp = win.Telegram?.WebApp;
  if (webApp) {
    webApp.ready?.();
    webApp.expand?.();
    return;
  }
  if (win.TelegramWebviewProxy?.postEvent) {
    try {
      win.TelegramWebviewProxy.postEvent("web_app_ready", "");
      win.TelegramWebviewProxy.postEvent("web_app_expand", "");
      return;
    } catch {
      // Ignore host bridge errors.
    }
  }
  if (win.external?.notify) {
    try {
      win.external.notify(JSON.stringify({ eventType: "web_app_ready" }));
      win.external.notify(JSON.stringify({ eventType: "web_app_expand" }));
      return;
    } catch {
      // Ignore host bridge errors.
    }
  }
  // Safe parent postMessage ONLY when embedded inside official https://web.telegram.org.
  if (win.parent && win.parent !== win && typeof win.parent.postMessage === "function") {
    try {
      const refOrigin = win.document?.referrer ? new URL(win.document.referrer).origin : "";
      if (refOrigin === TELEGRAM_WEB_ORIGIN) {
        win.parent.postMessage(JSON.stringify({ eventType: "web_app_ready" }), TELEGRAM_WEB_ORIGIN);
        win.parent.postMessage(JSON.stringify({ eventType: "web_app_expand" }), TELEGRAM_WEB_ORIGIN);
      }
    } catch {
      // Ignore cross-origin errors in ordinary browser tabs.
    }
  }
}

/**
 * [SOC-01 #17, PR #36 review] Single owner of match context (solo / challenge / pass-phone duel).
 *
 * Preserves duel state when an exhausted pack routes through the catalog to pick a replay
 * or switch packs, keeps player 1's score intact if player 2 aborts and retries, and settles
 * each terminal attempt idempotently once (leaving renderResultScreen completely pure).
 */
export function createMatchContext() {
  let state = { kind: "solo" };
  const settledByAttempt = new Map();

  function startSolo() {
    state = { kind: "solo" };
    return state;
  }

  function startChallenge(invitation) {
    state = { kind: "challenge", invitation };
    return state;
  }

  function startDuel(mode, firstPlayer, pack, shown) {
    // [UI-04 #97] Preserve exact UGC episode ref for same-phone handoff instead of static pack nextFresh.
    const duel = createPassPhoneDuel(mode, firstPlayer);
    const next = isUgcId(firstPlayer.ref?.id)
      ? { kind: "fresh", ref: firstPlayer.ref }
      : duel.pickNextEpisode(pack, shown);
    state = { kind: "duel", duel, awaitingReplayPick: next.kind !== "fresh" };
    return next.kind === "fresh"
      ? { action: "prepare", ref: next.ref, mode }
      : { action: "pick_replay", mode, packId: pack.id };
  }

  function selectEpisodeFromCatalog(ref, defaultMode) {
    if (state.kind === "duel" && state.awaitingReplayPick) {
      const mode = state.duel.mode;
      state = { kind: "duel", duel: state.duel, awaitingReplayPick: false };
      return { ref, mode, duelPreserved: true };
    }
    state = { kind: "solo" };
    return { ref, mode: defaultMode, duelPreserved: false };
  }

  function settleAttempt({ attemptId, ref, scoreTenths, isAborted, isDemo }) {
    if (settledByAttempt.has(attemptId)) {
      return settledByAttempt.get(attemptId);
    }
    let outcome = null;
    if (!isAborted && !isDemo) {
      // [PLAY-05 #91] Compare friend score only when invitation carries a numeric target score.
      if (state.kind === "challenge" && Number.isInteger(state.invitation?.score)) {
        outcome = {
          kind: "challenge",
          friendScore: state.invitation.score,
          myScore: scoreTenths,
        };
      } else if (state.kind === "duel") {
        const comparison = state.duel.recordSecond({ ref, scoreTenths });
        outcome = { kind: "duel", comparison };
        state = { kind: "solo" };
      }
    }
    settledByAttempt.set(attemptId, outcome);
    return outcome;
  }

  return {
    get state() {
      return state;
    },
    startSolo,
    startChallenge,
    startDuel,
    selectEpisodeFromCatalog,
    settleAttempt,
  };
}

/**
 * [UX-02 #21, PLAY-03 #89] Resolve initial landing screen without ever opening the camera.
 */
export function openEntry({ webApp, search = "", catalog, progress }) {
  webApp?.ready?.();
  webApp?.expand?.();
  const token = readStartParam(webApp, search);
  if (!token) return { screen: "home" };
  try {
    const c = parseStart(token);
    if (c.screen === "ugc") return c;
    const target = resolveEpisode(catalog, c.e, c.ver);
    const maxTenths = Math.floor(((target.durationMs ?? 60000) + 50) / 100);
    return target.status === "available" && c.s <= maxTenths
      ? { screen: "invitation", target, mode: c.m, score: c.s, progress }
      : { screen: "unavailable" };
  } catch {
    return { screen: "unavailable" };
  }
}

function hintText(hint) {
  switch (hint) {
    case "too_dark":
      return "Слишком темно — добавь света";
    case "closer":
      return "Поднеси телефон ближе";
    case "not_neutral":
      return "Расслабь лицо перед стартом";
    case "near_edge":
      return "Лицо у края";
    case "return_face":
    default:
      return "Помести лицо в рамку";
  }
}

/**
 * [SOC-02 #18, PR #36 review] Deliver a challenge link via Telegram, Web Share or Clipboard.
 * Resolves to `telegram`, `shared`, `cancelled` (user closed the share sheet), `copied`
 * (writeText() actually succeeded) or `manual` (no working Clipboard API — show the link).
 */
export async function deliverChallengeLink({ link, shareText, webApp = null, nav = {} }) {
  if (typeof webApp?.openTelegramLink === "function") {
    const tgShare = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`;
    webApp.openTelegramLink(tgShare);
    return { status: "telegram" };
  }
  if (typeof nav.share === "function") {
    try {
      await nav.share({ title: "Держи лицо — вызов", text: shareText, url: link });
      return { status: "shared" };
    } catch (err) {
      if (err?.name === "AbortError") return { status: "cancelled" };
      // Any other Web Share failure falls back to the clipboard.
    }
  }
  if (typeof nav.clipboard?.writeText === "function") {
    try {
      await nav.clipboard.writeText(link);
      return { status: "copied" };
    } catch {
      // Permission denied / insecure context: fall through to manual copy.
    }
  }
  return { status: "manual" };
}

/**
 * [UX-03 #22] Headless single-session round coordinator (testable in Node & driven by mount() in browser).
 *
 * Owns round state machine, calibration, smile judge, framing updates, single-shot progress
 * recording, RAM snapshot capture/clear, onPhase transitions and idempotent cleanup.
 */
export function createSessionController({
  cfg,
  episode,
  ref,
  mode,
  progress,
  attemptId = globalThis.crypto?.randomUUID?.() ?? `att-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  snapshot = new RamSnapshot(),
  media = null,
  camera = null,
  video = null,
  maskCanvas = null,
  makeEvents = undefined,
  onPhase = () => {},
  onUiUpdate = () => {},
}) {
  const round = createRound(cfg, { durationMs: episode?.durationMs ?? 60000 });
  const calibration = createCalibration(cfg);
  // [PLAY-07 #93] Bind optional UGC play/finish telemetry once per attemptId.
  const eventsForRound = makeEvents?.(attemptId);
  let judge = null;

  let activeCamera = camera;
  let activeMedia = media;
  let mediaReady = Boolean(media);
  let lastPhase = round.state.phase;
  let lastQuality = { state: "missing", arrow: null, hint: "return_face" };
  let lastTension = 0;
  let lastFps = null;
  let lastP95Ms = null;
  let lastDelegate = null;
  let fpsTier = null;
  let activeGapMs = cfg.normalGapMs;
  let firstFrameWallMs = null;
  let startedRecorded = false;
  let finishedRecorded = false;
  let disposed = false;

  const notifyPhaseIfChanged = () => {
    const st = round.state;
    if (st.phase !== lastPhase) {
      const prev = lastPhase;
      lastPhase = st.phase;
      handlePhaseTransition(prev, st);
      onPhase(st.phase, st.activeMs);
    }
  };

  const handlePhaseTransition = (_prev, st) => {
    if (st.phase === "scored" || st.phase === "demo") {
      activeMedia?.play?.();
    } else if (st.phase === "paused") {
      activeMedia?.pause?.();
      judge?.reset();
    } else if (st.phase === "review") {
      // [UX-03 #22, Spec v0.5 §4] Lock single RAM reaction snapshot on smile bust; continue playback "Вне зачёта".
      if (video && maskCanvas) {
        snapshot.capture(video, maskCanvas);
      }
      // [PLAY-07 #93] Emit finish immediately upon bust lock so closing during review never drops the attempt.
      eventsForRound?.finish(st);
      activeMedia?.play?.();
    } else if (st.phase === "result") {
      if (st.reason === "win" && video && maskCanvas) {
        snapshot.capture(video, maskCanvas);
      }
      activeMedia?.pause?.();
      activeCamera?.close?.();
      activeCamera = null;
      if (!finishedRecorded && st.reason !== "demo_complete") {
        finishedRecorded = true;
        // [PLAY-07 #93] Emit single allowlisted UGC finish event on terminal scored outcome.
        eventsForRound?.finish(st);
        progress?.finish?.(attemptId, {
          scoreTenths: st.scoreTenths,
          reason: st.reason,
          mode,
          delegate: lastDelegate,
          fps: lastFps,
        });
      }
    } else if (st.phase === "aborted") {
      activeMedia?.pause?.();
      activeCamera?.close?.();
      activeCamera = null;
      // [UX-01 #20, UX-03 #22] Never keep a snapshot on aborted attempts.
      snapshot.clear();
      if (!finishedRecorded && startedRecorded) {
        finishedRecorded = true;
        progress?.finish?.(attemptId, {
          scoreTenths: null,
          reason: st.reason,
          mode,
          delegate: lastDelegate,
          fps: lastFps,
        });
      }
    }
  };

  function maybeStartCountdown(nowMs) {
    if (round.state.phase !== "prepare") return;
    if (!mediaReady || !judge) return;
    if (fpsTier === "blocked") return;
    if (fpsTier === null) return;
    round.dispatch({ type: "ready", gapMs: activeGapMs }, nowMs);
    notifyPhaseIfChanged();
  }

  function setMedia(m) {
    activeMedia = m;
    mediaReady = Boolean(m);
  }

  function setCamera(c) {
    activeCamera = c;
  }

  function handleFrame(frame) {
    if (disposed) return;
    const nowMs = frame.nowMs;
    if (firstFrameWallMs === null) firstFrameWallMs = nowMs;
    lastDelegate = frame.delegate ?? lastDelegate;

    if (Number.isFinite(frame.fps)) {
      lastFps = frame.fps;
      const pol = fpsPolicy(frame.fps, cfg);
      fpsTier = pol.tier;
      activeGapMs = pol.gapMs;
    }
    if (Number.isFinite(frame.p95Ms)) {
      lastP95Ms = Math.round(frame.p95Ms);
    }

    const quality = frameQuality(frame.points, frame.luma, cfg);
    lastQuality = quality;
    const st = round.state;

    if (st.phase === "prepare") {
      if (fpsTier === "blocked") {
        onUiUpdate(snapshotState(frame));
        return;
      }
      const cal = calibration.observe(
        { nowMs, left: frame.left, right: frame.right, quality: quality.state },
        activeGapMs,
      );
      if (cal.ready && !judge) {
        judge = createSmileJudge(mode, cal.baseline, cfg);
      }
      maybeStartCountdown(nowMs);
      onUiUpdate(snapshotState(frame, cal));
      return;
    }

    if (st.phase === "scored" || st.phase === "paused") {
      let confirmed = false;
      if (st.phase === "scored" && !st.mediaWaiting && judge) {
        const res = judge.observe(
          { nowMs, left: frame.left, right: frame.right, quality: quality.state },
          activeGapMs,
        );
        lastTension = res.tension;
        confirmed = res.confirmed;
      } else {
        lastTension = 0;
      }

      round.dispatch(
        { type: "frame", quality: quality.state, confirmed, gapMs: activeGapMs },
        nowMs,
      );
      // [PLAY-07 #93] Emit play before any terminal phase transition can emit finish.
      recordStartIfNeeded();
      notifyPhaseIfChanged();
      onUiUpdate(snapshotState(frame));
      return;
    }

    onUiUpdate(snapshotState(frame));
  }

  function recordStartIfNeeded() {
    const st = round.state;
    if (st.mediaWaiting || st.activeMs <= 0) return;
    if (st.phase === "demo") eventsForRound?.play();
    if (!startedRecorded && st.started) {
      startedRecorded = true;
      eventsForRound?.play();
      progress?.markStarted?.(attemptId, ref, st.activeMs);
    }
  }

  /**
   * [UX-03 #22] Single source of truth for playback time: dispatch tick FIRST,
   * then read strictly from round.state.activeMs (never bypassing round via RoundClock).
   */
  function step(nowMs) {
    if (disposed) return null;
    if (round.state.phase === "prepare" && firstFrameWallMs !== null && fpsTier === null) {
      // [VIS-01 #10] 2 seconds with no mature FPS window -> treat as insufficient stream (< 5 FPS).
      if (nowMs - firstFrameWallMs >= 2000 && lastFps === null) {
        fpsTier = "blocked";
      }
    }
    maybeStartCountdown(nowMs);

    round.dispatch({ type: "tick" }, nowMs);
    recordStartIfNeeded();
    notifyPhaseIfChanged();

    const st = round.state;
    const t = st.activeMs;
    let scene = null;
    let caption = "";
    if (st.phase === "scored" || st.phase === "paused" || st.phase === "review" || st.phase === "demo") {
      scene = sceneAt(episode, t);
      if (scene) {
        const offset = t - scene.startMs;
        activeMedia?.show?.(scene, offset);
        caption = captionAt(scene, offset);
      }
    }

    const ui = snapshotState(null, null, scene, caption);
    onUiUpdate(ui);
    return ui;
  }

  function startDemo(nowMs) {
    if (disposed) return;
    activeCamera?.close?.();
    activeCamera = null;
    snapshot.clear();
    round.dispatch({ type: "demo" }, nowMs);
    notifyPhaseIfChanged();
  }

  function skipReview(nowMs) {
    if (disposed) return;
    round.dispatch({ type: "skip_review" }, nowMs);
    notifyPhaseIfChanged();
  }

  function handleHide(nowMs) {
    if (disposed) return;
    const st = round.state;
    if (st.phase === "result") {
      // [UX-01 #20, UX-03 #22] Backgrounding on result clears RAM snapshot immediately.
      snapshot.clear();
      return;
    }
    if (st.phase === "review") {
      // [UX-03 #22, PR #36 review] Backgrounding during "Вне зачёта" review immediately clears
      // the RAM snapshot and closes the camera while preserving the locked scoreTenths and
      // recording finish() strictly once via review -> result.
      snapshot.clear();
      activeCamera?.close?.();
      activeCamera = null;
      activeMedia?.pause?.();
      round.dispatch({ type: "skip_review" }, nowMs);
      notifyPhaseIfChanged();
      onUiUpdate(snapshotState());
      return;
    }
    if (st.phase === "demo") {
      activeMedia?.pause?.();
      return;
    }
    if (st.phase === "prepare") {
      // Reopening the camera requires fresh calibration and FPS evidence.
      activeCamera?.close?.();
      activeCamera = null;
      activeMedia?.pause?.();
      snapshot.clear();
      calibration.reset();
      judge = null;
      firstFrameWallMs = null;
      fpsTier = null;
      activeGapMs = cfg.normalGapMs;
      lastFps = null;
      lastP95Ms = null;
      lastDelegate = null;
      lastTension = 0;
      lastQuality = { state: "missing", arrow: null, hint: "return_face" };
      onUiUpdate(snapshotState());
      return;
    }
    if (st.phase === "countdown" || st.phase === "scored" || st.phase === "paused") {
      round.dispatch({ type: "hide" }, nowMs);
      notifyPhaseIfChanged();
      activeCamera?.close?.();
      activeCamera = null;
      activeMedia?.pause?.();
      snapshot.clear();
      onUiUpdate(snapshotState());
    }
  }

  function mediaWait(nowMs) {
    if (disposed) return;
    const alreadyWaiting = round.state.mediaWaiting;
    round.dispatch({ type: "media_wait" }, nowMs);
    if (!alreadyWaiting && round.state.mediaWaiting) {
      judge?.reset();
      lastTension = 0;
    }
    notifyPhaseIfChanged();
  }

  function mediaReadySignal(nowMs) {
    if (disposed) return;
    round.dispatch({ type: "media_ready" }, nowMs);
    notifyPhaseIfChanged();
  }

  function flagJudge() {
    return progress?.flag?.(attemptId) ?? false;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    activeCamera?.close?.();
    activeCamera = null;
    activeMedia?.dispose?.();
    activeMedia = null;
    snapshot.clear();
  }

  function snapshotState(frame = null, cal = null, scene = null, caption = "") {
    return {
      attemptId,
      round: round.state,
      quality: lastQuality,
      tension: lastTension,
      fps: lastFps,
      p95Ms: lastP95Ms,
      fpsTier,
      delegate: lastDelegate,
      calibration: cal,
      scene: scene ?? sceneAt(episode, round.state.activeMs),
      caption,
      frame,
      snapshot: snapshot.current,
    };
  }

  return {
    attemptId,
    round,
    snapshot,
    setMedia,
    setCamera,
    handleFrame,
    step,
    startDemo,
    skipReview,
    handleHide,
    mediaWait,
    mediaReadySignal,
    flagJudge,
    dispose,
    get state() {
      return snapshotState();
    },
  };
}

/**
 * [UX-02 #21, UX-03 #22] Mount the full browser player UI.
 *
 * Accepts optional harness dependencies `{source, forceMute, report, onPhase, storageNamespace}`
 * injected only by the local development rig (never by player/main.mjs in dist/).
 */
export async function mount({
  source,
  forceMute = false,
  report = null,
  onPhase = null,
  storageNamespace,
  makeModel,
} = {}) {
  notifyTelegramReady(window);

  const el = id => document.getElementById(id);
  const appEl = el("app");
  const screens = {
    home: el("screen-home"),
    catalog: el("screen-catalog"),
    loading: el("screen-loading"),
    invitation: el("screen-invitation"),
    unavailable: el("screen-unavailable"),
    privacy: el("screen-privacy"),
    play: el("screen-play"),
    result: el("screen-result"),
  };

  // Load Telegram WebApp SDK (only inside Telegram host), config & catalog in parallel.
  const [, cfgRes, catRes] = await Promise.all([
    ensureTelegramWebApp(window),
    fetch(new URL("../config/mvp.json", import.meta.url), { cache: "no-store" }),
    fetch(new URL("./catalog.json", import.meta.url), { cache: "no-store" }),
  ]);
  notifyTelegramReady(window);
  if (!cfgRes.ok || !catRes.ok) {
    throw new Error("Failed to load config/mvp.json or player/catalog.json");
  }
  const cfg = await cfgRes.json();
  const catalog = parseCatalog(await catRes.json());

  const progress = openProgress(() => window.localStorage, {
    namespace: storageNamespace || "tntl.v1",
  });

  let selectedMode = progress.settings.mode || "easy";
  let soundEnabled = forceMute ? false : progress.settings.sound !== false;
  let activePackId =
    catalog.packs.some(p => p.id === progress.settings.packId)
      ? progress.settings.packId
      : catalog.packs[0].id;

  const match = createMatchContext();
  let activeSession = null;
  let settledMatchOutcome = null;
  let activeRaf = null;
  let prepareAbort = null;
  let prepareToken = 0;
  // The session does not get the camera handle until its model is ready.
  let cameraAbort = null;

  function cancelPendingCamera() {
    cameraAbort?.abort();
    cameraAbort = null;
  }
  let currentEpisode = null;
  let currentRef = null;
  let smoothedPose = null;
  let lastMetricsSentAt = 0;

  const mirrorVideo = el("mirror");
  // [QA-03 #29] Keep mirror video element strictly silent (defaultMuted, muted, volume=0) from mount.
  applySound(mirrorVideo, false, true);
  const maskCanvas = el("mask-canvas");
  const maskCtx = maskCanvas.getContext("2d");

  const stageRefs = {
    dataset: el("episode-stage").dataset,
    textBox: el("stage-text"),
    imageBox: el("stage-image"),
    imageHost: el("stage-image-host"),
    imageCaption: el("stage-image-caption"),
    videoBox: el("stage-video"),
    videoHost: el("stage-video-host"),
    cameraBadge: el("stage-camera-badge"),
  };

  function getActivePack() {
    return catalog.packs.find(p => p.id === activePackId) ?? catalog.packs[0];
  }

  // [UI-01 #94] Abortable private inventory loader and active-job refresh timer.
  let myPacksAbort = null;
  let myPacksTimer = null;
  let myPacksData = null;
  let navEpoch = 0;

  function clearMyPacks() {
    myPacksData = null;
    const btnMine = el("btn-mine");
    const mySection = el("my-packs");
    const myList = el("my-list");
    if (myList) myList.replaceChildren();
    if (btnMine) {
      btnMine.hidden = true;
      btnMine.setAttribute("aria-expanded", "false");
    }
    if (mySection) mySection.hidden = true;
  }

  function stopMyPacksRefresh() {
    myPacksAbort?.abort();
    myPacksAbort = null;
    if (myPacksTimer !== null) {
      clearTimeout(myPacksTimer);
      myPacksTimer = null;
    }
  }

  function showScreen(name) {
    navEpoch += 1;
    appEl.dataset.screen = name;
    for (const [key, section] of Object.entries(screens)) {
      if (section) section.hidden = key !== name;
    }
    if (name !== "catalog") {
      stopMyPacksRefresh();
    }
    if (name !== "result") {
      activeSession?.snapshot?.clear?.();
      el("snapshot-host").replaceChildren();
    }
    updatePilotSummaries();
  }

  function updatePilotSummaries() {
    const s = progress.summary();
    const text = `Попыток: ${s.starts} · Завершено: ${s.completed} · Отметок «Судья ошибся»: ${s.flags}`;
    el("pilot-home-summary").textContent = text;
    el("pilot-result-summary").textContent = text;
  }

  function syncModeButtons() {
    el("mode-easy").setAttribute("aria-pressed", String(selectedMode === "easy"));
    el("mode-poker").setAttribute("aria-pressed", String(selectedMode === "poker"));
  }

  function syncSoundButtons() {
    const effective = forceMute ? false : soundEnabled;
    const label = effective ? "Звук: вкл" : "Звук: выкл";
    for (const btn of [el("home-sound"), el("play-sound")]) {
      btn.textContent = label;
      btn.setAttribute("aria-pressed", String(effective));
      btn.disabled = Boolean(forceMute);
    }
    activeSession?.media?.setMuted?.(!effective);
  }

  function renderHome() {
    syncModeButtons();
    syncSoundButtons();
    const pack = getActivePack();
    const next = nextFresh(pack, progress.shown);
    el("home-pack-hint").textContent =
      next.kind === "fresh"
        ? `Набор «${pack.title}» · Следующий выпуск: ${next.ref.title ?? next.ref.id}`
        : `Все выпуски набора «${pack.title}» уже показаны — можно повторить или выбрать другой набор.`;
    showScreen("home");
  }

  function renderCatalog() {
    const container = el("catalog-list");
    container.replaceChildren();
    for (const pack of catalog.packs) {
      const card = document.createElement("article");
      card.className = "pack-card";
      card.dataset.active = String(pack.id === activePackId);

      const head = document.createElement("div");
      head.className = "pack-head";
      const h3 = document.createElement("h3");
      h3.style.margin = "0";
      h3.textContent = pack.title;
      const badge = document.createElement("span");
      badge.className = "badge-free";
      badge.textContent = "Бесплатно";
      head.append(h3, badge);

      const desc = document.createElement("p");
      desc.className = "muted-note";
      desc.textContent = pack.description;

      const list = document.createElement("div");
      list.className = "ep-list";
      for (const ref of pack.episodes) {
        const seen = progress.shown.has(keyOf(ref));
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ep-btn";
        btn.dataset.episodeId = ref.id;
        btn.dataset.episodeVersion = String(ref.version);
        const titleSpan = document.createElement("span");
        titleSpan.textContent = ref.title ?? ref.id;
        const tag = document.createElement("span");
        tag.className = "ep-tag";
        tag.dataset.seen = String(seen);
        tag.textContent = seen ? "Показан" : "Новый";
        btn.append(titleSpan, tag);
        btn.addEventListener("click", () => {
          activePackId = pack.id;
          progress.saveSettings({ packId: activePackId });
          const pick = match.selectEpisodeFromCatalog(ref, selectedMode);
          void openPrepare(pick.ref, pick.mode);
        });
        list.append(btn);
      }

      card.append(head, desc, list);
      container.append(card);
    }
    const duelBanner = el("catalog-duel-banner");
    if (duelBanner) {
      duelBanner.hidden = !(match.state.kind === "duel" && match.state.awaitingReplayPick);
    }
    showScreen("catalog");
    void refreshMyPacks();
  }

  // [UI-01 #94] Fetch /my-packs only when ugcApiUrl & Telegram initData are present; poll while jobs run.
  async function refreshMyPacks() {
    stopMyPacksRefresh();
    const api = cfg.ugcApiUrl;
    const initData = window.Telegram?.WebApp?.initData;
    const btnMine = el("btn-mine");
    const mySection = el("my-packs");
    const myList = el("my-list");
    if (!api || !initData || !btnMine || !mySection || !myList) {
      clearMyPacks();
      return;
    }
    myPacksAbort = new AbortController();
    const { signal } = myPacksAbort;
    try {
      const data = await request(api, "/my-packs", initData, "GET", undefined, signal);
      if (signal.aborted || appEl.dataset.screen !== "catalog" || window.Telegram?.WebApp?.initData !== initData) {
        return;
      }
      myPacksData = data;
      btnMine.hidden = false;
      listPacks(myList, data, api);
      const hasActive = data.packs.some(
        x => x.status === "queued" || x.status === "processing" || x.job === "queued" || x.job === "processing",
      );
      if (hasActive) {
        myPacksTimer = setTimeout(() => {
          if (appEl.dataset.screen === "catalog") void refreshMyPacks();
        }, 4000);
      }
    } catch (err) {
      // [UI-01 #94] Clear cached private inventory and DOM cards immediately upon 401 session loss.
      if (err?.status === 401) {
        clearMyPacks();
      }
      // Errors on /my-packs never block the static catalog.
    }
  }

  // [PLAY-05 #91] Abortable UGC entry loader and invitation view (blind, score, own, give).
  let entryRequest = null;

  // [UI-02 #95] Sync .ugc-report visibility and reset button state when target changes.
  function syncReportButtons(screenEl, target) {
    const canReport = Boolean(
      target && isUgcId(target.id) && !target.owner && window.Telegram?.WebApp?.initData,
    );
    for (const btn of screenEl?.querySelectorAll?.(".ugc-report") ?? []) {
      btn.hidden = !canReport;
      btn.disabled = false;
      btn.textContent = "Пожаловаться";
    }
  }

  // [UI-03 #96] Reset owner give-button and status feedback across invitation switches.
  function showGive(entry) {
    const btn = el("btn-give");
    const status = el("give-status");
    if (btn) {
      btn.hidden = entry?.kind !== "give";
      btn.disabled = false;
    }
    if (status) {
      status.hidden = true;
      status.textContent = "";
    }
  }

  function renderPackInvite(entry) {
    const selector = el("invite-mode");
    if (selector) {
      selector.hidden = entry.kind !== "blind" && entry.kind !== "own";
      selector.value = entry.mode === "poker" ? "poker" : "easy";
    }
    el("btn-accept-invite").hidden = entry.kind === "give";
    showGive(entry);
    el("invite-title").textContent = entry.target.title;
    el("invite-meta").textContent =
      formatRemaining(0, entry.durationMs) +
      (entry.kind === "score" ? ` · ${modeLabel(entry.mode)} · ${formatTenths(entry.score)}` : "");
    syncReportButtons(screens.invitation, entry.target);
    showScreen("invitation");
  }

  async function openPackEntry(entry) {
    entryRequest?.abort();
    const retry = el("btn-ugc-retry");
    if (retry) {
      retry.hidden = true;
      retry.onclick = null;
    }
    // [PLAY-05 #91] Show visible loading screen with catalog navigation and bounded timeout.
    showScreen("loading");
    const startEpoch = navEpoch;
    const req = new AbortController();
    entryRequest = req;
    const { signal } = req;
    let timedOut = false;
    const timeoutMs = Number.isFinite(cfg.ugcEntryTimeoutMs) ? cfg.ugcEntryTimeoutMs : 10000;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      req.abort();
    }, timeoutMs);
    try {
      const api = cfg.ugcApiUrl;
      const data = window.Telegram?.WebApp?.initData;
      const own = ["own", "give"].includes(entry.kind);
      const item = own
        ? (await request(api, "/my-packs", data, "GET", undefined, signal)).packs.find(
            x => x.id === entry.id && x.status === "ready",
          )
        : entry;
      if (!item) throw new Error("not_found");
      const { episode, buildId } = await loadPack(api, item, signal);
      if (signal.aborted || navEpoch !== startEpoch) return;
      const target = {
        ...item,
        id: entry.id,
        version: 1,
        owner: own,
        published: own ? item.published : true,
        buildId,
        title: episode.title,
      };
      renderInvitation({ ...entry, screen: "invitation", target, durationMs: episode.durationMs });
    } catch (err) {
      if ((signal.aborted && !timedOut) || navEpoch !== startEpoch) return;
      const transient = timedOut || err instanceof TypeError || err?.status >= 500;
      const heading = el("screen-unavailable")?.querySelector("h2");
      if (heading) {
        heading.textContent = transient ? "Не удалось загрузить. Попробуй ещё раз" : "Подборка недоступна";
      }
      if (retry) {
        retry.hidden = !transient;
        if (transient) retry.onclick = () => void openPackEntry(entry);
      }
      showScreen("unavailable");
    } finally {
      clearTimeout(timeoutId);
      if (entryRequest === req) entryRequest = null;
    }
  }

  function renderInvitation(entry) {
    match.startChallenge(entry);
    if (isUgcId(entry.target?.id)) {
      renderPackInvite(entry);
      return;
    }
    const selector = el("invite-mode");
    if (selector) selector.hidden = true;
    el("btn-accept-invite").hidden = false;
    showGive(null);
    syncReportButtons(screens.invitation, null);
    el("invite-title").textContent = `Сможешь продержаться дольше ${formatTenths(entry.score)}?`;
    el("invite-meta").textContent =
      `Выпуск: ${entry.target.id} (v${entry.target.version}) · Режим: ${modeLabel(entry.mode)} · Результат друга: ${formatTenths(entry.score)}`;
    showScreen("invitation");
  }

  function teardownSession() {
    prepareToken += 1;
    entryRequest?.abort();
    entryRequest = null;
    cancelPendingCamera();
    prepareAbort?.abort();
    prepareAbort = null;
    if (activeRaf !== null) {
      cancelAnimationFrame(activeRaf);
      activeRaf = null;
    }
    if (activeSession) {
      activeSession.controller.dispose();
      activeSession = null;
    }
    smoothedPose = null;
    clearMaskCanvas();
    appEl.dataset.phase = "idle";
  }

  function syncMaskCanvasSize() {
    const rect = mirrorVideo.getBoundingClientRect();
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const cssW = Math.max(1, Math.round(rect.width || mirrorVideo.videoWidth || 320));
    const cssH = Math.max(1, Math.round(rect.height || mirrorVideo.videoHeight || 240));
    const physW = Math.round(cssW * dpr);
    const physH = Math.round(cssH * dpr);
    if (maskCanvas.width !== physW || maskCanvas.height !== physH) {
      maskCanvas.width = physW;
      maskCanvas.height = physH;
    }
    return { width: physW, height: physH };
  }

  function clearMaskCanvas() {
    if (maskCtx && maskCanvas.width > 0 && maskCanvas.height > 0) {
      maskCtx.clearRect(0, 0, maskCanvas.width, maskCanvas.height);
    }
  }

  function renderMaskOverlay(points, maskName) {
    const box = syncMaskCanvasSize();
    maskCtx.clearRect(0, 0, box.width, box.height);
    if (!maskName || !mirrorVideo.videoWidth || !mirrorVideo.videoHeight) {
      smoothedPose = null;
      return;
    }
    const rawPose = maskPose(
      points,
      { width: mirrorVideo.videoWidth, height: mirrorVideo.videoHeight },
      box,
    );
    smoothedPose = smoothMaskPose(smoothedPose, rawPose, 0.5);
    if (smoothedPose) {
      drawMask(maskCtx, maskName, smoothedPose);
    }
  }

  function updatePlayUi(ui) {
    const st = ui.round;
    const totalMs = st.durationMs ?? currentEpisode?.durationMs ?? 60000;
    if (appEl.dataset.phase !== st.phase) appEl.dataset.phase = st.phase;
    const timerEl = el("hud-timer");
    const nextTimerText = formatRemaining(st.activeMs, totalMs);
    if (timerEl.textContent !== nextTimerText) timerEl.textContent = nextTimerText;
    const hudProgress = el("hud-progress");
    if (hudProgress) {
      const pct = Math.max(0, Math.min(100, (st.activeMs / totalMs) * 100));
      const nextWidth = `${pct.toFixed(1)}%`;
      if (hudProgress.style.width !== nextWidth) hudProgress.style.width = nextWidth;
    }

    const mirrorWrap = el("mirror-wrap");
    const stageEl = el("episode-stage");
    const preparePanel = el("prepare-panel");
    const countdownEl = el("countdown-overlay");
    const composureBox = el("composure-box");
    const framingArrow = el("framing-arrow");
    const framingText = el("framing-text");
    const framingIcon = el("framing-icon");
    const subtitleEl = el("stage-subtitle");

    el("banner-degraded").hidden = ui.fpsTier !== "degraded";
    el("banner-review").hidden = st.phase !== "review";
    if (st.phase === "review") {
      el("review-text").textContent = `Вне зачёта · Счёт: ${formatTenths(st.scoreTenths)}`;
    }
    el("banner-autoplay").hidden = !st.mediaWaiting;

    const inRound = st.phase === "scored" || st.phase === "paused" || st.phase === "review" || st.phase === "demo";
    const isCameraScene = inRound && ui.scene?.type === "camera";
    const largeMirror = st.phase === "prepare" || st.phase === "countdown" || st.phase === "paused" || isCameraScene;

    mirrorWrap.classList.toggle("mirror-large", largeMirror);
    mirrorWrap.classList.toggle("mirror-compact", !largeMirror);
    stageEl.hidden = !inRound || st.phase === "paused" || isCameraScene;
    if (isCameraScene) {
      // Camera scene puts mirror front-and-center while keeping badge & subtitle visible.
      stageEl.hidden = false;
      stageRefs.textBox.hidden = true;
      stageRefs.imageBox.hidden = true;
      stageRefs.videoBox.hidden = true;
      stageEl.style.minHeight = "0";
      stageEl.style.padding = ui.caption ? "36px 12px 48px" : "36px 12px 12px";
    } else {
      stageEl.style.minHeight = "";
      stageEl.style.padding = "";
    }

    preparePanel.hidden = st.phase !== "prepare";
    countdownEl.hidden = st.phase !== "countdown";
    if (st.phase === "countdown") {
      countdownEl.textContent = String(Math.max(1, Math.ceil(st.countdownLeftMs / 1000)));
    }

    // Subtitles
    subtitleEl.textContent = ui.caption || "";
    subtitleEl.hidden = !ui.caption;

    // Framing indicator (strictly framing only)
    const q = ui.quality;
    if (st.phase === "paused") {
      mirrorWrap.dataset.framing = "paused";
      framingIcon.textContent = "⏸";
      const extra = q.hint === "too_dark" ? " · Слишком темно — добавь света" : " · Верни лицо в рамку";
      framingText.textContent = `Пауза ${st.pauses} из ${cfg.maxPauses}${extra}`;
      framingArrow.hidden = !q.arrow;
      if (q.arrow) framingArrow.textContent = ARROW_GLYPHS[q.arrow] ?? "";
    } else if (q.state === "near_edge" && (st.phase === "scored" || st.phase === "prepare")) {
      mirrorWrap.dataset.framing = "near_edge";
      framingIcon.textContent = ARROW_GLYPHS[q.arrow] ?? "↔";
      framingText.textContent = "Лицо у края";
      framingArrow.hidden = !q.arrow;
      if (q.arrow) framingArrow.textContent = ARROW_GLYPHS[q.arrow] ?? "";
    } else if (q.state === "ok") {
      mirrorWrap.dataset.framing = "ok";
      framingIcon.textContent = "✓";
      framingText.textContent = st.phase === "prepare" ? "Лицо в рамке" : "В кадре";
      framingArrow.hidden = true;
    } else if (st.phase === "demo") {
      mirrorWrap.dataset.framing = "idle";
      framingIcon.textContent = "▶";
      framingText.textContent = "Демо без зачёта";
      framingArrow.hidden = true;
    } else {
      mirrorWrap.dataset.framing = "bad";
      framingIcon.textContent = "!";
      framingText.textContent = hintText(q.hint);
      framingArrow.hidden = true;
    }

    // Separate composure / smile tension meter (shape + icon + text)
    composureBox.hidden = st.phase !== "scored";
    if (st.phase === "scored") {
      const pct = Math.round(Math.min(1, Math.max(0, ui.tension)) * 100);
      el("composure-fill").style.width = `${pct}%`;
      const bar = composureBox.querySelector("[role='progressbar']");
      bar?.setAttribute("aria-valuenow", String(pct));
      if (ui.tension >= 0.7) {
        composureBox.dataset.level = "high";
        el("composure-icon").textContent = "▲";
        el("composure-label").textContent = "Сдержи улыбку!";
      } else if (ui.tension >= 0.35) {
        composureBox.dataset.level = "warn";
        el("composure-icon").textContent = "◆";
        el("composure-label").textContent = "Сдержи улыбку";
      } else {
        composureBox.dataset.level = "calm";
        el("composure-icon").textContent = "▬";
        el("composure-label").textContent = "Спокойно";
      }
    }

    // Calibration progress UI
    if (st.phase === "prepare") {
      if (ui.fpsTier === "blocked") {
        el("cal-progress-wrap").hidden = true;
        el("prepare-message").textContent =
          "Устройство обрабатывает камеру медленнее 5 кадров/с — честный зачёт невозможен.";
        el("btn-enable-camera").hidden = true;
        el("btn-demo").hidden = false;
        el("btn-back-pack").hidden = false;
      } else if (ui.calibration) {
        el("cal-progress-wrap").hidden = false;
        el("cal-fill").style.width = `${Math.round((ui.calibration.progress ?? 0) * 100)}%`;
        el("cal-hint").textContent = ui.calibration.hint
          ? hintText(ui.calibration.hint)
          : ui.calibration.ready
            ? "Нейтральное лицо зафиксировано — запускаем отсчёт…"
            : "Держи спокойное лицо 1 секунду…";
      }
    }

    // Draw 2D mask ONLY on camera scene with configured mask.
    if (ui.frame) {
      const activeMask = isCameraScene ? ui.scene?.mask ?? null : null;
      renderMaskOverlay(ui.frame.points, activeMask);
    }

    // Optional private local metrics callback (only present when injected by local rig [DST-01 #24]).
    if (report && ui.frame && Number.isFinite(ui.frame.fps) && Number.isFinite(ui.frame.p95Ms)) {
      if (ui.frame.nowMs - lastMetricsSentAt >= 5000) {
        lastMetricsSentAt = ui.frame.nowMs;
        try {
          report({
            fps: Number(ui.frame.fps.toFixed(2)),
            p95_ms: Math.round(ui.frame.p95Ms),
            delegate: ui.frame.delegate,
          });
        } catch {
          // Ignore dev reporting errors.
        }
      }
    }

    if (st.phase === "result" || st.phase === "aborted") {
      settledMatchOutcome = match.settleAttempt({
        attemptId: ui.attemptId,
        ref: currentRef,
        scoreTenths: st.scoreTenths,
        isAborted: st.phase === "aborted",
        isDemo: st.reason === "demo_complete",
      });
      renderResultScreen(ui, settledMatchOutcome);
    }
  }

  function renderResultScreen(ui, matchOutcome) {
    if (activeRaf !== null) {
      cancelAnimationFrame(activeRaf);
      activeRaf = null;
    }
    const st = ui.round;
    const isAborted = st.phase === "aborted";
    const isDemo = st.reason === "demo_complete";
    const isWin = st.reason === "win";

    el("share-feedback").hidden = true;
    el("share-feedback").textContent = "";

    const eyebrow = el("result-eyebrow");
    eyebrow.dataset.outcome = isAborted ? "aborted" : isDemo ? "demo" : isWin ? "win" : "smile";
    eyebrow.textContent = isAborted
      ? "Попытка прервана"
      : isDemo
        ? "Просмотр без зачёта"
        : isWin
          ? "Победа!"
          : "Улыбка поймана";

    el("result-headline").textContent = isAborted
      ? "Попытка прервана"
      : isDemo
        ? currentEpisode?.title ?? "Демо завершено"
        : isWin
          ? "Ты продержался до конца видео!"
          : "Судья зафиксировал улыбку";

    el("result-score").textContent = isAborted || isDemo ? "—" : formatTenths(st.scoreTenths);

    const reasonMap = {
      win: `${formatTenths(st.scoreTenths)} активного зачётного времени без срыва.`,
      smile: `Счёт зафиксирован на ${formatTenths(st.scoreTenths)} в режиме «${modeLabel(selectedMode)}».`,
      max_pauses: "Превышен лимит технических пауз (3-й выход лица из рабочей зоны).",
      pause_timeout: "Лицо отсутствовало в рабочей зоне более 15 секунд.",
      hidden: "Приложение было свёрнуто во время зачётного раунда.",
      demo_complete: "Выпуск просмотрен без зачёта.",
    };
    el("result-reason").textContent = reasonMap[st.reason] ?? "";

    // Pure rendering of already-settled challenge or pass-phone duel outcome [PR #36 review].
    const duelBox = el("result-duel-box");
    if (matchOutcome?.kind === "challenge") {
      const friend = matchOutcome.friendScore;
      const mine = matchOutcome.myScore;
      const verdict =
        mine > friend ? "Ты обошёл друга!" : mine < friend ? "Друг продержался дольше." : "Ничья до десятых секунды!";
      duelBox.textContent = `Вызов друга: ${formatTenths(friend)} · Твой результат: ${formatTenths(mine)} · ${verdict}`;
      duelBox.hidden = false;
    } else if (matchOutcome?.kind === "duel") {
      const cmp = matchOutcome.comparison;
      const verdict =
        cmp.winner === "player2"
          ? "Игрок 2 победил!"
          : cmp.winner === "player1"
            ? "Игрок 1 победил!"
            : "Ничья!";
      duelBox.textContent = `Игрок 1: ${formatTenths(cmp.player1.scoreTenths)} · Игрок 2: ${formatTenths(cmp.player2.scoreTenths)} · ${verdict}`;
      duelBox.hidden = false;
    } else {
      duelBox.hidden = true;
    }

    // RAM Snapshot rendering (never created for aborted or demo).
    const snapSlot = el("snapshot-slot");
    const snapHost = el("snapshot-host");
    snapHost.replaceChildren();
    const hasSnap = Boolean(!isAborted && !isDemo && ui.snapshot && ui.snapshot.width > 0);
    if (hasSnap) {
      snapHost.append(ui.snapshot);
      snapSlot.hidden = false;
    } else {
      snapSlot.hidden = true;
    }

    const canPhotoShare = Boolean(!isAborted && !isDemo && cfg.shareApiUrl && window.Telegram?.WebApp?.initData);
    const photoToggle = el("share-photo-toggle");
    if (photoToggle) photoToggle.hidden = !(canPhotoShare && hasSnap);
    const chkPhoto = el("chk-share-photo");
    if (chkPhoto) chkPhoto.checked = true;
    const saveBotBtn = el("btn-save-bot");
    if (saveBotBtn) {
      saveBotBtn.hidden = !canPhotoShare;
      saveBotBtn.disabled = false;
    }

    const isUgcResult = Boolean(currentRef && isUgcId(currentRef.id));
    labelChallenge(isUgcResult);
    const ugcForward = el("btn-ugc-forward");
    if (ugcForward) {
      ugcForward.hidden = !(isUgcResult && !isAborted && !isDemo);
      ugcForward.disabled = false;
    }
    const ugcCreate = el("btn-ugc-create");
    if (ugcCreate) {
      ugcCreate.hidden = !isUgcResult;
    }
    el("btn-challenge").hidden = isAborted || isDemo;
    el("btn-challenge").disabled = false;
    el("btn-pass-phone").hidden = isAborted || isDemo;
    el("btn-next-episode").hidden = isAborted;
    el("btn-next-episode").textContent = isUgcResult ? "Сыграть ещё раз" : "Новый выпуск";
    el("btn-retry-round").hidden = !isAborted;
    el("btn-flag-judge").hidden = isAborted || isDemo;
    el("btn-flag-judge").disabled = false;
    el("btn-flag-judge").textContent = "Судья ошибся";
    syncReportButtons(screens.result, currentRef);

    showScreen("result");
  }

  // [PLAY-05 #91] Load either UGC episode (with one my-packs refresh on 404 preview expiry) or static catalog episode.
  async function loadForPrepare(ref, signal) {
    if (isUgcId(ref.id)) {
      const api = cfg.ugcApiUrl;
      try {
        return await loadPack(api, ref, signal);
      } catch (err) {
        if (!ref.previewBaseUrl || err?.status !== 404) throw err;
        const data = window.Telegram?.WebApp?.initData;
        const fresh = (await request(api, "/my-packs", data, "GET", undefined, signal)).packs.find(
          x => x.id === ref.id && x.buildId === ref.buildId && x.status === "ready",
        );
        if (!fresh) throw new Error("stale");
        Object.assign(ref, fresh, { previewBaseUrl: fresh.previewBaseUrl });
        return loadPack(api, ref, signal);
      }
    }
    const baseUrl = new URL(`./${episodeBaseDir(ref.id, ref.version)}/`, import.meta.url);
    const res = await fetch(new URL("episode.json", baseUrl), { signal, cache: "no-store" });
    if (!res.ok) throw new Error(`episode_fetch_${res.status}`);
    return { episode: compileEpisode(await res.json()), baseUrl };
  }

  async function openPrepare(ref, mode) {
    teardownSession();
    const myToken = ++prepareToken;
    prepareAbort = new AbortController();
    const signal = prepareAbort.signal;

    selectedMode = mode;
    currentRef = ref;
    syncSoundButtons();

    el("hud-episode-title").textContent = ref.title ?? ref.id;
    el("hud-timer").textContent = "—";
    const hudProgress = el("hud-progress");
    if (hudProgress) hudProgress.style.width = "0%";
    el("prepare-panel").hidden = false;
    el("prepare-rule").textContent = modeRule(mode);
    el("prepare-message").textContent = "Загружаем материалы выпуска…";
    el("cal-progress-wrap").hidden = true;
    el("btn-enable-camera").hidden = true;
    el("btn-retry-camera").hidden = true;
    el("btn-retry-media").hidden = true;
    el("btn-demo").hidden = true;
    el("btn-back-pack").hidden = false;
    el("banner-degraded").hidden = true;
    el("banner-review").hidden = true;
    el("banner-autoplay").hidden = true;
    el("episode-stage").hidden = true;
    el("mirror-wrap").classList.add("mirror-large");
    el("mirror-wrap").classList.remove("mirror-compact");
    el("mirror-wrap").dataset.framing = "idle";
    el("framing-text").textContent = "Камера выключена";
    el("framing-arrow").hidden = true;
    el("composure-box").hidden = true;
    el("countdown-overlay").hidden = true;
    showScreen("play");
    onPhase?.("prepare", 0);

    try {
      const { episode, baseUrl } = await loadForPrepare(ref, signal);
      if (myToken !== prepareToken || signal.aborted) return;
      currentEpisode = episode;
      el("hud-episode-title").textContent = episode.title;
      el("hud-timer").textContent = formatRemaining(0, episode.durationMs);

      // [PLAY-07 #93] Wire idempotent UGC play/finish emitters (excluding owner, guest, and pass-phone duel).
      const initData = window.Telegram?.WebApp?.initData;
      const eligible = Boolean(initData && !ref.owner && match.state.kind !== "duel");
      const makeEvents = isUgcId(ref.id)
        ? attemptId =>
            events(
              (action, payload) =>
                request(cfg.ugcApiUrl, `/packs/${ref.id}/${action}`, initData, "POST", payload, undefined, {
                  keepalive: action === "finish",
                }),
              ref.buildId,
              attemptId,
              mode,
              eligible,
            )
        : undefined;

      const sessionController = createSessionController({
        cfg,
        episode,
        ref,
        mode,
        progress,
        video: mirrorVideo,
        maskCanvas,
        makeEvents,
        onPhase: (phase, activeMs) => onPhase?.(phase, activeMs),
        onUiUpdate: updatePlayUi,
      });

      const media = await prepareMedia(episode, baseUrl, {
        signal,
        forceMute,
        soundEnabled,
        stage: stageRefs,
        onMediaWait: () => sessionController.mediaWait(performance.now()),
        onMediaReady: () => sessionController.mediaReadySignal(performance.now()),
        onAutoplayBlocked: () => {
          el("banner-autoplay").hidden = false;
        },
      });
      if (myToken !== prepareToken || signal.aborted) {
        media.dispose();
        sessionController.dispose();
        return;
      }

      sessionController.setMedia(media);
      activeSession = { controller: sessionController, media, episode, ref, mode };
      el("prepare-message").textContent = "Включи камеру и держи спокойное лицо 1 секунду.";
      el("btn-enable-camera").hidden = false;
      el("btn-demo").hidden = false;
      // Warm MediaPipe WASM/model into browser HTTP cache while user reads prepare screen (camera stays OFF).
      if (!makeModel) preloadMediaPipeAssets();
    } catch (err) {
      if (myToken !== prepareToken || signal.aborted) return;
      el("prepare-message").textContent = "Не удалось загрузить материалы выпуска. Попытка не засчитана как поражение.";
      el("btn-retry-media").hidden = false;
      el("btn-back-pack").hidden = false;
      el("btn-enable-camera").hidden = true;
      el("btn-demo").hidden = true;
    }
  }

  async function enableCameraForActiveSession() {
    if (!activeSession || document.hidden) return;
    const myToken = prepareToken;
    const { controller } = activeSession;
    if (controller.round.state.phase !== "prepare") return;

    cancelPendingCamera();
    const launchAbort = new AbortController();
    cameraAbort = launchAbort;
    const signal = launchAbort.signal;

    el("btn-enable-camera").hidden = true;
    el("btn-retry-camera").hidden = true;
    el("mirror-wrap").dataset.framing = "idle";
    el("framing-icon").textContent = "…";
    el("framing-text").textContent = "Запрашиваем камеру…";
    el("prepare-message").textContent = "Запрашиваем доступ к фронтальной камере…";

    try {
      const cam = await openCamera({
        video: mirrorVideo,
        source,
        makeModel,
        signal,
        onStatus: stage => {
          if (myToken !== prepareToken || signal.aborted) return;
          if (stage === "model_loading") {
            el("framing-icon").textContent = "…";
            el("framing-text").textContent = "Камера включена · Загружаем модель…";
            el("prepare-message").textContent =
              "Камера включена. Загружаем модель распознавания (первый запуск может занять 15–30 секунд)…";
          }
        },
        onFrame: frame => {
          if (myToken !== prepareToken) return;
          controller.handleFrame(frame);
        },
        onError: () => {
          if (myToken !== prepareToken) return;
          el("framing-icon").textContent = "◎";
          el("framing-text").textContent = "Камера выключена";
          el("prepare-message").textContent = "Камера или модель остановились. Попробуй снова или смотри пример без зачёта.";
          el("btn-retry-camera").hidden = false;
          el("btn-demo").hidden = false;
        },
      });
      if (myToken !== prepareToken || signal.aborted || controller.round.state.phase !== "prepare") {
        cam.close();
        return;
      }
      controller.setCamera(cam);
      el("prepare-message").textContent = "";
      startLoop(myToken, controller);
    } catch (err) {
      // Aborted launches (teardown or backgrounding) already own their UI state.
      if (myToken !== prepareToken || signal.aborted) return;
      el("mirror-wrap").dataset.framing = "idle";
      el("framing-icon").textContent = "◎";
      el("framing-text").textContent = "Камера выключена";
      el("prepare-message").textContent =
        err?.name === "NotAllowedError"
          ? "Доступ к камере отклонён. Ты можешь посмотреть выпуск без зачёта или попробовать снова."
          : "Не удалось включить камеру или загрузить модель. Проверь сеть и разрешение и попробуй снова.";
      el("btn-retry-camera").hidden = false;
      el("btn-demo").hidden = false;
    }
  }

  function startLoop(token, controller) {
    if (activeRaf !== null) cancelAnimationFrame(activeRaf);
    const tick = () => {
      if (token !== prepareToken || !activeSession) return;
      controller.step(performance.now());
      const phase = controller.round.state.phase;
      if (phase !== "result" && phase !== "aborted") {
        activeRaf = requestAnimationFrame(tick);
      } else {
        activeRaf = null;
      }
    };
    activeRaf = requestAnimationFrame(tick);
  }

  // Wire buttons & global lifecycle listeners.
  el("mode-easy").addEventListener("click", () => {
    selectedMode = "easy";
    progress.saveSettings({ mode: "easy" });
    syncModeButtons();
  });
  el("mode-poker").addEventListener("click", () => {
    selectedMode = "poker";
    progress.saveSettings({ mode: "poker" });
    syncModeButtons();
  });

  const toggleSound = () => {
    if (forceMute) return;
    soundEnabled = !soundEnabled;
    progress.saveSettings({ sound: soundEnabled });
    syncSoundButtons();
  };
  el("home-sound").addEventListener("click", toggleSound);
  el("play-sound").addEventListener("click", toggleSound);

  el("btn-play").addEventListener("click", () => {
    match.startSolo();
    const pack = getActivePack();
    const next = nextFresh(pack, progress.shown);
    if (next.kind === "fresh") {
      void openPrepare(next.ref, selectedMode);
    } else {
      renderCatalog();
    }
  });

  el("btn-packs").addEventListener("click", () => {
    match.startSolo();
    renderCatalog();
  });
  el("btn-privacy").addEventListener("click", () => showScreen("privacy"));

  for (const btn of document.querySelectorAll("[data-nav]")) {
    btn.addEventListener("click", () => {
      teardownSession();
      match.startSolo();
      if (btn.dataset.nav === "catalog") renderCatalog();
      else renderHome();
    });
  }

  // [UI-01 #94] Toggle private UGC packs tab without breaking any active static duel.
  el("btn-mine")?.addEventListener("click", () => {
    const section = el("my-packs");
    const btn = el("btn-mine");
    if (!section || !btn) return;
    const open = section.hidden;
    section.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
  });

  // [UI-03 #96] Unified blind challenge flow (confirm publish -> share-blind -> fallback copy).
  async function offerBlind(x, { isStillCurrent = null } = {}) {
    const webApp = window.Telegram?.WebApp;
    const initAtStart = webApp?.initData;
    const active = () =>
      (!isStillCurrent || isStillCurrent()) && window.Telegram?.WebApp?.initData === initAtStart;
    const post = (op, body) =>
      request(cfg.ugcApiUrl, `/packs/${x.id}/${op}`, initAtStart, "POST", body);
    const copy = async link => {
      if (!active()) return "";
      try {
        await navigator.clipboard.writeText(link);
        return "Ссылка скопирована";
      } catch {
        return link;
      }
    };
    let feedback = "";
    let link = null;
    if (!initAtStart) {
      if (!x.published) throw new Error("login_required");
      await loadPack(cfg.ugcApiUrl, x);
      link = challengeURL(cfg.miniAppUrl, x.id, window.location.href);
    }
    const result = await sendBlind(
      x,
      post,
      msg => active() && window.confirm(msg),
      id => (active() ? sharePreparedMessage(webApp, id) : Promise.resolve({ supported: true, sent: false, stale: true })),
      async url => {
        feedback = await copy(url);
      },
      link,
      active,
    );
    if (!active() || result === "stale") return "";
    return result === "sent" ? "Вызов отправлен" : feedback;
  }

  el("btn-give")?.addEventListener("click", async () => {
    const inv = match.state.invitation;
    if (inv?.kind !== "give") return;
    const startEpoch = navEpoch;
    const btn = el("btn-give");
    const status = el("give-status");
    btn.disabled = true;
    try {
      const text = await offerBlind(inv.target, {
        isStillCurrent: () => navEpoch === startEpoch && match.state.invitation === inv,
      });
      if (navEpoch === startEpoch && match.state.invitation === inv) status.textContent = text;
    } catch (err) {
      if (navEpoch === startEpoch && match.state.invitation === inv) {
        status.textContent =
          err?.status === 409
            ? "Сборка изменилась, сыграй ещё раз"
            : "Не удалось отправить. Проверь доступ к набору.";
      }
    } finally {
      if (navEpoch === startEpoch && match.state.invitation === inv) {
        status.hidden = !status.textContent;
        btn.disabled = false;
      }
    }
  });

  // [UI-02 #95] Owner actions (create/bot/play/rename/delete) and recipient report flow.
  async function ownerAction(label, x) {
    const tg = window.Telegram?.WebApp;
    if (label === "Создать" || label === "Открыть бота") {
      const link = "https://t.me/try_not_to_laugh_bot" + (label === "Создать" ? "?start=newpack" : "");
      if (typeof tg?.openTelegramLink === "function") return tg.openTelegramLink(link);
      return window.location.assign(link);
    }
    if (!tg?.initData || !x?.id) return;
    const startEpoch = navEpoch;
    const startInit = tg.initData;
    const isStillCurrent = () =>
      navEpoch === startEpoch &&
      appEl.dataset.screen === "catalog" &&
      window.Telegram?.WebApp?.initData === startInit;
    const path = "/packs/" + x.id;
    if (label === "Играть") {
      match.startSolo();
      return openPrepare({ ...x, version: 1, owner: true }, selectedMode);
    }
    if (label === "Вызов") {
      const text = await offerBlind(x, { isStillCurrent });
      if (!isStillCurrent()) return;
      const fb = el("my-feedback");
      if (fb && text) fb.textContent = text;
      renderCatalog();
      return;
    }
    if (label === "Переименовать") {
      const title = window.prompt("Название набора", x.title)?.trim();
      if (title) await request(cfg.ugcApiUrl, path, startInit, "PATCH", { title });
    }
    if (label === "Удалить" && window.confirm("Удалить набор и отключить ссылки?")) {
      await request(cfg.ugcApiUrl, path, startInit, "DELETE");
    }
    if (label === "Пожаловаться") {
      return request(cfg.ugcApiUrl, path + "/report", startInit, "POST", {});
    }
    if (isStillCurrent()) {
      renderCatalog();
    }
  }

  el("btn-new-pack")?.addEventListener("click", () => {
    void ownerAction("Создать", null);
  });

  el("my-list")?.addEventListener("click", async ev => {
    const btn = ev.target?.closest?.("button[data-action]");
    if (!btn || btn.disabled) return;
    const pack = myPacksData?.packs?.find(p => p.id === btn.dataset.id);
    if (!pack) return;
    const fb = el("my-feedback");
    if (fb) fb.textContent = "";
    btn.disabled = true;
    try {
      await ownerAction(btn.dataset.action, pack);
    } catch (err) {
      if (err?.status === 401) {
        clearMyPacks();
      } else if (fb) {
        fb.textContent = "Не удалось выполнить действие. Попробуй снова.";
      }
    } finally {
      btn.disabled = false;
    }
  });

  function reportTarget(screen, m, ref) {
    return screen === "invitation" ? m.state.invitation?.target : ref;
  }

  for (const btn of document.querySelectorAll(".ugc-report")) {
    btn.addEventListener("click", async () => {
      const x = reportTarget(appEl.dataset.screen, match, currentRef);
      if (!x || x.owner || !window.Telegram?.WebApp?.initData) return;
      btn.disabled = true;
      try {
        await ownerAction("Пожаловаться", x);
        btn.textContent = "Жалоба принята";
      } catch {
        btn.disabled = false;
        btn.textContent = "Повторить жалобу";
      }
    });
  }

  el("btn-accept-invite").addEventListener("click", () => {
    if (match.state.kind !== "challenge") return;
    const inv = match.state.invitation;
    const selector = el("invite-mode");
    const chosen =
      selector && !selector.hidden
        ? selector.value === "poker"
          ? "poker"
          : "easy"
        : inv.mode;
    void openPrepare(inv.target, chosen);
  });

  el("btn-exit-play").addEventListener("click", () => {
    teardownSession();
    match.startSolo();
    renderHome();
  });
  el("btn-back-pack").addEventListener("click", () => {
    teardownSession();
    renderCatalog();
  });

  el("btn-enable-camera").addEventListener("click", () => void enableCameraForActiveSession());
  el("btn-retry-camera").addEventListener("click", () => void enableCameraForActiveSession());
  el("btn-retry-media").addEventListener("click", () => {
    if (currentRef) void openPrepare(currentRef, selectedMode);
  });

  el("btn-demo").addEventListener("click", () => {
    if (!activeSession) return;
    const myToken = prepareToken;
    cancelPendingCamera();
    activeSession.controller.startDemo(performance.now());
    startLoop(myToken, activeSession.controller);
  });

  el("btn-skip-review").addEventListener("click", () => {
    activeSession?.controller.skipReview(performance.now());
  });

  el("btn-resume-media").addEventListener("click", () => {
    activeSession?.media?.play?.();
  });

  async function deliverLinkOnly(link, shareText) {
    const outcome = await deliverChallengeLink({
      link,
      shareText,
      webApp: window.Telegram?.WebApp,
      nav: navigator,
    });
    const feedback = el("share-feedback");
    if (outcome.status === "cancelled") return;
    feedback.replaceChildren();
    if (outcome.status === "telegram") {
      feedback.textContent = "Открыто окно отправки вызова в Telegram.";
    } else if (outcome.status === "shared") {
      feedback.textContent = "Вызов отправлен.";
    } else {
      // [SOC-02 #18, PR #36 review] "Скопирована" only after a real writeText(); otherwise the
      // link is rendered as selectable text for a manual copy.
      feedback.append(outcome.status === "copied" ? "Ссылка скопирована: " : "Скопируй ссылку вручную: ");
      const linkEl = document.createElement("span");
      linkEl.className = "share-link";
      linkEl.textContent = link;
      feedback.append(linkEl);
    }
    feedback.dataset.shareStatus = outcome.status;
    feedback.hidden = false;
  }

  // [UI-04 #97] Keep challenge icon intact while switching label for UGC vs static episodes.
  function labelChallenge(ugc) {
    const span = el("btn-challenge")?.querySelector?.("span");
    if (span) span.textContent = ugc ? "Отправить результат другу" : "Бросить вызов другу";
  }

  function confirmHandoff(ref) {
    return (
      !isUgcId(ref?.id) ||
      window.confirm("Второй игрок увидит тот же ролик. Передай телефон для новой калибровки.")
    );
  }

  async function canSendResult() {
    const ref = currentRef;
    const session = activeSession;
    if (!session || !ref) return false;
    if (!isUgcId(ref.id) || ref.published) return true;
    const post = (op, payload) =>
      request(cfg.ugcApiUrl, `/packs/${ref.id}/${op}`, window.Telegram?.WebApp?.initData, "POST", payload);
    const ok = await publishOnce(ref, post, message => window.confirm(message));
    return ok && session === activeSession && ref === currentRef;
  }

  function wantsSharePhoto() {
    const toggle = el("share-photo-toggle");
    const chk = el("chk-share-photo");
    return Boolean(!toggle || toggle.hidden || chk?.checked);
  }

  async function runPhotoShare(
    shareMode,
    { fallbackLink = null, fallbackText = null, includeSnapshot = true } = {},
  ) {
    if (!activeSession || !currentRef) return;
    const ugc = isUgcId(currentRef.id);
    const refAtStart = currentRef;
    const webApp = window.Telegram?.WebApp;
    const initData = webApp?.initData;
    const feedback = el("share-feedback");
    const challengeBtn = el("btn-challenge");
    const saveBotBtn = el("btn-save-bot");

    const st = activeSession.controller.round.state;
    const score = st.scoreTenths ?? 0;
    const isWin = st.reason === "win";
    const token = encodeChallenge(refAtStart, selectedMode, score);
    const episodeTitle = currentEpisode?.title ?? refAtStart.title ?? refAtStart.id;

    if (!cfg.shareApiUrl || !initData) {
      if (fallbackLink) {
        if (ugc) await loadPack(cfg.ugcApiUrl, refAtStart);
        await deliverLinkOnly(fallbackLink, fallbackText);
      }
      return;
    }

    challengeBtn.disabled = true;
    if (saveBotBtn) saveBotBtn.disabled = true;
    feedback.replaceChildren();
    feedback.textContent = shareMode === "bot" ? "Отправляем карточку в чат с ботом…" : "Готовим карточку с фото…";
    feedback.hidden = false;

    try {
      const allowed = await ensureWriteAccess(webApp);
      if (!allowed) {
        feedback.textContent = "Нужно разрешение на сообщения от бота, чтобы отправлять карточки с фото.";
        if (fallbackLink) {
          if (ugc) await loadPack(cfg.ugcApiUrl, refAtStart);
          await deliverLinkOnly(fallbackLink, fallbackText);
        }
        return;
      }

      const imageDataUrl = renderShareCard({
        snapshotCanvas: includeSnapshot ? (activeSession.controller.snapshot?.current ?? null) : null,
        scoreText: formatTenths(score),
        modeText: modeLabel(selectedMode),
        episodeTitle,
        isWin,
      });

      const res = await submitPhotoShare({
        apiUrl: cfg.shareApiUrl,
        initData,
        mode: shareMode,
        token,
        episodeTitle,
        imageDataUrl,
      });

      if (!res.ok) {
        if (res.error === "bot_write_required") {
          feedback.textContent =
            "Открой чат @try_not_to_laugh_bot и нажми Start, чтобы бот мог отправлять карточки с фото.";
          return;
        }
        if (fallbackLink && allowResultFallback(ugc, res)) {
          await deliverLinkOnly(fallbackLink, fallbackText);
          return;
        }
        feedback.textContent = res.message || "Не удалось отправить карточку. Попробуй снова.";
        return;
      }

      if (shareMode === "bot") {
        feedback.textContent = "Карточка отправлена в чат с ботом @try_not_to_laugh_bot!";
        feedback.dataset.shareStatus = "bot_photo";
        return;
      }

      if (res.preparedMessageId && typeof webApp?.shareMessage === "function") {
        const shared = await sharePreparedMessage(webApp, res.preparedMessageId);
        feedback.textContent = shared.sent
          ? "Вызов с фото отправлен (копия сохранена в чате с ботом)."
          : "Карточка сохранена в чате с ботом — её можно переслать другу.";
        feedback.dataset.shareStatus = shared.sent ? "telegram_photo" : "bot_photo";
      } else {
        feedback.textContent = "Карточка сохранена в чате с ботом — перешли её другу!";
        feedback.dataset.shareStatus = "bot_photo";
      }
    } catch {
      if (fallbackLink && allowResultFallback(ugc, null)) {
        await deliverLinkOnly(fallbackLink, fallbackText);
      } else {
        feedback.textContent = "Ошибка сети при отправке карточки. Попробуй снова.";
      }
    } finally {
      challengeBtn.disabled = false;
      if (saveBotBtn) saveBotBtn.disabled = false;
    }
  }

  el("btn-challenge").addEventListener("click", async () => {
    if (!activeSession || !currentRef) return;
    const feedback = el("share-feedback");
    try {
      if (!(await canSendResult())) return;
    } catch (err) {
      feedback.textContent =
        err?.status === 409 ? "Сборка изменилась, сыграй ещё раз" : "Не удалось опубликовать набор.";
      feedback.hidden = false;
      return;
    }
    const ugc = isUgcId(currentRef.id);
    const score = activeSession.controller.round.state.scoreTenths ?? 0;
    const token = encodeChallenge(currentRef, selectedMode, score);
    const link = challengeURL(cfg.miniAppUrl, token, window.location.href);
    const shareText = `Я продержался ${formatTenths(score)} в «Держи лицо» (${modeLabel(selectedMode)})! Попробуй не улыбнуться:`;

    const wantPhoto = Boolean(cfg.shareApiUrl && window.Telegram?.WebApp?.initData && wantsSharePhoto());
    if (wantPhoto) {
      await runPhotoShare("challenge", { fallbackLink: link, fallbackText: shareText, includeSnapshot: true });
      return;
    }
    if (ugc) {
      try {
        await loadPack(cfg.ugcApiUrl, currentRef);
      } catch {
        feedback.textContent = "Подборка недоступна для отправки.";
        feedback.hidden = false;
        return;
      }
    }
    await deliverLinkOnly(link, shareText);
  });

  el("btn-save-bot")?.addEventListener("click", async () => {
    const feedback = el("share-feedback");
    try {
      if (!(await canSendResult())) return;
    } catch (err) {
      feedback.textContent =
        err?.status === 409 ? "Сборка изменилась, сыграй ещё раз" : "Не удалось опубликовать набор.";
      feedback.hidden = false;
      return;
    }
    await runPhotoShare("bot", { includeSnapshot: wantsSharePhoto() });
  });

  el("btn-ugc-forward")?.addEventListener("click", async () => {
    if (!currentRef || !isUgcId(currentRef.id)) return;
    const startEpoch = navEpoch;
    const refAtStart = currentRef;
    const btn = el("btn-ugc-forward");
    const feedback = el("share-feedback");
    btn.disabled = true;
    try {
      const text = await offerBlind(refAtStart, {
        isStillCurrent: () => navEpoch === startEpoch && currentRef === refAtStart,
      });
      if (navEpoch === startEpoch && text) {
        feedback.textContent = text;
        feedback.hidden = false;
      }
    } catch (err) {
      if (navEpoch === startEpoch) {
        feedback.textContent =
          err?.status === 409 ? "Сборка изменилась, сыграй ещё раз" : "Не удалось отправить вызов.";
        feedback.hidden = false;
      }
    } finally {
      btn.disabled = false;
    }
  });

  el("btn-ugc-create")?.addEventListener("click", () => {
    void ownerAction("Создать", null);
  });

  el("btn-pass-phone").addEventListener("click", () => {
    if (!activeSession || !currentRef) return;
    if (!confirmHandoff(currentRef)) return;
    const score = activeSession.controller.round.state.scoreTenths ?? 0;
    const pack = getActivePack();
    const step = match.startDuel(selectedMode, { ref: currentRef, scoreTenths: score }, pack, progress.shown);
    if (step.action === "prepare") {
      void openPrepare(step.ref, step.mode);
    } else {
      // [SOC-01 #17, PR #36 review] Exhausted pack opens catalog WITH duel preserved & replay warning banner.
      renderCatalog();
    }
  });

  el("btn-next-episode").addEventListener("click", () => {
    match.startSolo();
    if (currentRef && isUgcId(currentRef.id)) {
      void openPrepare(currentRef, selectedMode);
      return;
    }
    const pack = getActivePack();
    const next = nextFresh(pack, progress.shown);
    if (next.kind === "fresh") {
      void openPrepare(next.ref, selectedMode);
    } else {
      renderCatalog();
    }
  });

  el("btn-retry-round").addEventListener("click", () => {
    if (currentRef) void openPrepare(currentRef, selectedMode);
  });

  el("btn-result-packs").addEventListener("click", () => {
    teardownSession();
    match.startSolo();
    renderCatalog();
  });

  el("btn-flag-judge").addEventListener("click", () => {
    if (!activeSession) return;
    activeSession.controller.flagJudge();
    el("btn-flag-judge").disabled = true;
    el("btn-flag-judge").textContent = "Отмечено: судья ошибся";
    updatePilotSummaries();
  });

  // [UX-03 #22, Spec v0.5 §4] Backgrounding/pagehide immediately closes camera and clears RAM snapshot.
  const onBackground = () => {
    if (!activeSession) {
      cancelPendingCamera();
      return;
    }
    const { controller } = activeSession;
    const wasPrepare = controller.round.state.phase === "prepare";
    const hadCameraLaunch = cameraAbort !== null;
    // [UX-03 #22, PR #36 review] Cancel an in-flight camera start (stream may already be live
    // while the model is still loading) BEFORE the controller handles the hide.
    cancelPendingCamera();
    controller.handleHide(performance.now());
    if (wasPrepare && hadCameraLaunch) {
      if (activeRaf !== null) {
        cancelAnimationFrame(activeRaf);
        activeRaf = null;
      }
      smoothedPose = null;
      clearMaskCanvas();
      el("cal-progress-wrap").hidden = true;
      el("mirror-wrap").dataset.framing = "idle";
      el("framing-icon").textContent = "◎";
      el("framing-text").textContent = "Камера выключена";
      el("framing-arrow").hidden = true;
      el("prepare-message").textContent =
        "Камера выключилась, пока приложение было свёрнуто. Включи её снова, чтобы начать калибровку.";
      el("btn-enable-camera").hidden = true;
      el("btn-retry-camera").hidden = false;
      el("btn-demo").hidden = false;
    }
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) onBackground();
  });
  window.addEventListener("pagehide", onBackground);

  // Initial route resolution (camera stays strictly OFF).
  const entry = openEntry({
    webApp: window.Telegram?.WebApp,
    search: window.location.search,
    catalog,
    progress,
  });
  if (entry.screen === "ugc") {
    void openPackEntry(entry);
  } else if (entry.screen === "invitation") {
    renderInvitation(entry);
  } else if (entry.screen === "unavailable") {
    const retry = el("btn-ugc-retry");
    if (retry) retry.hidden = true;
    showScreen("unavailable");
  } else {
    renderHome();
  }

  return {
    catalog,
    progress,
    get session() {
      return activeSession?.controller ?? null;
    },
  };
}
