/**
 * [PLAY-04 #90] UGC API client, scoped media loader, and idempotent round telemetry helpers.
 */

import { compileEpisode, isUgcId } from "./timeline.mjs";

/**
 * [PLAY-04 #90] Perform a CORS-safe JSON request against the configured UGC API origin.
 */
export async function request(api, path, initData, method = "GET", body, signal, options = {}) {
  if (!api || typeof path !== "string" || !path.startsWith("/") || path.includes("..")) {
    throw new Error("api_path");
  }
  const headers = {};
  if (initData) headers["X-Telegram-Init-Data"] = initData;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(api + path, {
    method,
    signal,
    headers,
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    keepalive: Boolean(options?.keepalive),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    throw Object.assign(new Error("ugc_http"), { status: r.status });
  }
  return r.json();
}

/**
 * [PLAY-04 #90] Load and validate a UGC episode.json with strict origin and buildId checks.
 */
export async function loadPack(api, ref, signal, fetcher = fetch) {
  if (!api || !isUgcId(ref?.id)) throw new Error("ugc_id");
  const baseUrl = new URL(ref.previewBaseUrl || `${api}/packs/${ref.id}/`);
  if (
    baseUrl.origin !== new URL(api).origin ||
    baseUrl.search ||
    baseUrl.hash ||
    baseUrl.username ||
    baseUrl.password ||
    !baseUrl.pathname.endsWith("/") ||
    (ref.previewBaseUrl &&
      (!baseUrl.pathname.startsWith("/api/ugc/preview/") ||
        !baseUrl.pathname.endsWith(`/${ref.id}/${ref.buildId}/`)))
  ) {
    throw new Error("preview_origin");
  }
  const r = await fetcher(new URL("episode.json", baseUrl), {
    signal,
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
  });
  if (!r.ok) {
    throw Object.assign(new Error("ugc_http"), { status: r.status });
  }
  const raw = await r.json();
  const episode = compileEpisode(raw);
  if (
    raw.id !== ref.id ||
    !/^[a-f0-9]{24}$/.test(raw.buildId) ||
    (ref.buildId && raw.buildId !== ref.buildId) ||
    (ref.score !== undefined && ref.score > Math.round(episode.durationMs / 100))
  ) {
    throw new Error("stale");
  }
  return { episode, baseUrl, buildId: raw.buildId };
}

/**
 * [PLAY-07 #93] Create idempotent play/finish telemetry emitters with strict field allowlist.
 */
export function events(send, buildId, attemptId, mode, eligible) {
  let played = false;
  let finishSent = false;
  let finishInFlight = false;
  return {
    play() {
      if (played) return;
      played = true;
      void send("play", { buildId }).catch(() => {});
    },
    finish({ reason, scoreMs, scoreTenths }) {
      if (!played || !eligible || finishSent || finishInFlight || !["win", "smile"].includes(reason)) return;
      // [PLAY-07 #93] Invoke finish synchronously (safe in pagehide) and allow retry with same attemptId on failure.
      finishInFlight = true;
      let p;
      try {
        p = send("finish", { buildId, attemptId, mode, reason, scoreMs, scoreTenths });
      } catch {
        finishInFlight = false;
        return;
      }
      Promise.resolve(p).then(
        () => {
          finishSent = true;
          finishInFlight = false;
        },
        () => {
          finishInFlight = false;
        },
      );
    },
  };
}

/**
 * [UI-03 #96] Confirm first publication of a custom pack and purge private preview URLs from RAM.
 */
export async function publishOnce(x, post, confirm) {
  if (x.published) return true;
  if (!confirm("После создания ссылки изменить состав можно только в копии. Продолжить?")) {
    return false;
  }
  await post("publish", { buildId: x.buildId });
  x.published = true;
  delete x.previewBaseUrl;
  delete x.expiresAt;
  return true;
}

/**
 * [UI-03 #96] Share a blind challenge via savePreparedInlineMessage or copy verified public link.
 */
export async function sendBlind(x, post, confirm, share, copy, publicLink = null, isActive = null) {
  if (publicLink) {
    if (!x.published) throw new Error("private_pack");
    if (isActive && !isActive()) return "stale";
    await copy(publicLink);
    return "link";
  }
  if (!(await publishOnce(x, post, confirm))) return "cancelled";
  // [UI-03 #96] Abort before preparing inline card if screen or session changed during publish.
  if (isActive && !isActive()) return "stale";
  const r = await post("share-blind", {});
  if (isActive && !isActive()) return "stale";
  if (r.preparedMessageId) {
    const chosen = await share(r.preparedMessageId);
    if (chosen?.stale) return "stale";
    // [UI-03 #96] Only explicit user cancel returns "cancelled"; launch failure falls back to copying link.
    if (chosen.supported && !chosen.failed) return chosen.sent ? "sent" : "cancelled";
  }
  await copy(r.challengeUrl);
  return "link";
}

/**
 * [UI-04 #97] Permit UGC result link fallback only on explicit Telegram 502 delivery failure.
 */
export function allowResultFallback(ugc, response) {
  if (!ugc) return true;
  return response?.status === 502 && response.error === "telegram_send_failed";
}
