/**
 * [SOC-02 #18] Portable startapp challenge codec and exact-version link builder (Spec v0.5 §2).
 *
 * Encodes strictly `{v: 1, e, ver, m, s}` in unpadded base64url matching Telegram's
 * `[A-Za-z0-9_-]{1,512}` contract, never carrying images, facial data or user IDs.
 * Supports both configured Telegram `miniAppUrl` and local `fallbackHref` when `miniAppUrl === null`.
 */

import { VALID_ID_RE, isUgcId } from "./timeline.mjs";

const TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;
const ALLOWED_KEYS = ["v", "e", "ver", "m", "s"];

function bytesToBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(token) {
  if (token.length % 4 === 1) {
    throw new Error("Invalid base64url length");
  }
  const padded = token.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (token.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  // Reject non-canonical trailing bits in unpadded base64url.
  if (bytesToBase64Url(bytes) !== token) {
    throw new Error("Non-canonical base64url encoding");
  }
  return bytes;
}

function validatePayload(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("Challenge payload must be a JSON object");
  }
  const keys = Object.keys(obj);
  if (keys.length !== ALLOWED_KEYS.length || keys.some(k => !ALLOWED_KEYS.includes(k))) {
    throw new Error("Challenge payload must contain exact keys {v, e, ver, m, s}");
  }
  if (obj.v !== 1) throw new Error(`Unsupported challenge version: ${obj.v}`);
  if (typeof obj.e !== "string" || !VALID_ID_RE.test(obj.e)) {
    throw new Error(`Invalid challenge episode id: ${obj.e}`);
  }
  if (!Number.isInteger(obj.ver) || obj.ver < 1) {
    throw new Error(`Invalid challenge episode version: ${obj.ver}`);
  }
  if (obj.m !== "easy" && obj.m !== "poker") {
    throw new Error(`Invalid challenge mode: ${obj.m}`);
  }
  if (!Number.isInteger(obj.s) || obj.s < 0 || obj.s > 6000) {
    throw new Error(`Invalid challenge scoreTenths: ${obj.s}`);
  }
  return { v: 1, e: obj.e, ver: obj.ver, m: obj.m, s: obj.s };
}

export function encodeChallenge(ref, mode, scoreTenths) {
  if (!ref || typeof ref !== "object") {
    throw new Error("Challenge requires episode ref {id, version}");
  }
  const payload = validatePayload({
    v: 1,
    e: ref.id,
    ver: ref.version,
    m: mode,
    s: scoreTenths,
  });
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const token = bytesToBase64Url(bytes);
  if (!TOKEN_RE.test(token)) {
    throw new Error("Encoded challenge token exceeds Telegram startapp limits");
  }
  return token;
}

export function decodeChallenge(token) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) {
    throw new Error("Invalid startapp token format");
  }
  const bytes = base64UrlToBytes(token);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const parsed = JSON.parse(text);
  return validatePayload(parsed);
}

/**
 * [PLAY-03 #89] Parse direct UGC pack links, owner intents (own-/give-), and scored challenge tokens.
 */
export function parseStart(token) {
  if (typeof token !== "string") {
    throw new Error("Invalid startapp token format");
  }
  for (const [prefix, kind] of [
    ["own-", "own"],
    ["give-", "give"],
    ["", "blind"],
  ]) {
    const id = token.slice(prefix.length);
    if (token.startsWith(prefix) && isUgcId(id)) {
      return { screen: "ugc", kind, id, mode: "easy" };
    }
  }
  const c = decodeChallenge(token);
  if (!isUgcId(c.e)) return c;
  if (c.ver !== 1) throw new Error("ugc_version");
  return { screen: "ugc", kind: "score", id: c.e, mode: c.m, score: c.s };
}

/**
 * [SOC-02 #18] Read start parameter with strict precedence:
 *   1. Telegram WebApp initDataUnsafe.start_param
 *   2. URL query ?tgWebAppStartParam=
 *   3. Browser fallback ?startapp=
 */
export function readStartParam(webApp, search = "") {
  const fromTg = webApp?.initDataUnsafe?.start_param;
  if (typeof fromTg === "string" && fromTg.trim().length > 0) {
    return fromTg.trim();
  }
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const fromTgQuery = params.get("tgWebAppStartParam");
  if (fromTgQuery && fromTgQuery.trim().length > 0) {
    return fromTgQuery.trim();
  }
  const fromBrowser = params.get("startapp");
  if (fromBrowser && fromBrowser.trim().length > 0) {
    return fromBrowser.trim();
  }
  return null;
}

/**
 * [SOC-02 #18] Build shareable challenge URL.
 * Uses configured Telegram miniAppUrl when non-null, otherwise builds a clean
 * same-origin URL from fallbackHref with dev/test query parameters stripped.
 */
export function challengeURL(base, token, fallbackHref = "https://127.0.0.1:8000/player/") {
  // [PLAY-03 #89] Allow direct blind UGC pack IDs in public challengeURL while rejecting owner-only intents.
  if (!isUgcId(token)) {
    decodeChallenge(token);
  }
  if (typeof base === "string" && base.trim().length > 0) {
    const url = new URL(base);
    url.searchParams.set("startapp", token);
    return url.toString();
  }
  const url = new URL(fallbackHref);
  // [SOC-02 #18] Drop all transient/local query parameters before setting ?startapp=.
  url.search = "";
  url.hash = "";
  url.searchParams.set("startapp", token);
  return url.toString();
}
