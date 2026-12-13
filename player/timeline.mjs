/**
 * [CNT-01 #6] Versioned 60-second episode contract, scene/caption lookup and RoundClock.
 *
 * Exports RoundClock alongside compileEpisode/sceneAt/captionAt already in CNT-01 so
 * player/timeline.test.mjs turns green immediately and RND-01 (#14) builds directly on it.
 */

export const EPISODE_DURATION_MS = 60000;
export const MIN_EPISODE_DURATION_MS = 10000;
export const MAX_EPISODE_DURATION_MS = 600000;
export const VALID_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// [PLAY-02 #88] Recognize canonical UGC pack identifiers (u- + 24 lowercase hex digits).
export const isUgcId = id => typeof id === "string" && /^u-[a-f0-9]{24}$/.test(id);
export const VALID_MASKS = new Set(["cat", "glasses", "mustache"]);
const SAFE_SEGMENT_RE = /^[A-Za-z0-9 _.-]+$/;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * [CNT-01 #6] Strict relative asset path validator (Spec v0.5 §5).
 * Allows only local relative segments with letters, digits, spaces, `-`, `_`, `.`;
 * rejects empty segments, `.` / `..`, `%`, `\`, URL schemes, query and fragment.
 */
export function validateAssetPath(rawPath, fieldName = "path") {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error(`Invalid ${fieldName}: must be a non-empty relative path`);
  }
  if (/[%\\:?#]/.test(rawPath) || rawPath.startsWith("/") || rawPath.endsWith("/")) {
    throw new Error(`Invalid ${fieldName}: forbidden characters or absolute path (${rawPath})`);
  }
  const segments = rawPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_SEGMENT_RE.test(seg) || seg.trim().length === 0) {
      throw new Error(`Invalid ${fieldName}: unsafe path segment (${rawPath})`);
    }
  }
  return rawPath;
}

function validateCaptions(captions, durationMs, requireNonEmpty) {
  if (captions === undefined) {
    if (requireNonEmpty) {
      throw new Error("Audio scene requires non-empty captions");
    }
    return [];
  }
  if (!Array.isArray(captions)) {
    throw new Error("captions must be an array");
  }
  if (requireNonEmpty && captions.length === 0) {
    throw new Error("Audio scene requires non-empty captions");
  }
  let prevEnd = 0;
  return captions.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`Caption #${idx} must be an object`);
    }
    const { startMs, endMs, text } = item;
    if (!Number.isInteger(startMs) || !Number.isInteger(endMs)) {
      throw new Error(`Caption #${idx} boundaries must be integers`);
    }
    if (startMs < 0 || endMs <= startMs || endMs > durationMs) {
      throw new Error(`Caption #${idx} out of scene bounds [0, ${durationMs}]`);
    }
    // [CNT-01 #6] Sequential non-overlapping half-open caption intervals [startMs, endMs).
    if (startMs < prevEnd) {
      throw new Error(`Caption #${idx} overlaps or precedes previous caption`);
    }
    if (!isNonEmptyString(text)) {
      throw new Error(`Caption #${idx} must have non-empty text`);
    }
    prevEnd = endMs;
    return { startMs, endMs, text };
  });
}

function validateScene(scene, index) {
  if (!scene || typeof scene !== "object") {
    throw new Error(`Scene #${index} must be an object`);
  }
  const { type, durationMs } = scene;
  if (!Number.isInteger(durationMs) || durationMs <= 0) {
    throw new Error(`Scene #${index} durationMs must be a positive integer`);
  }

  const base = { type, durationMs };

  if (type === "text") {
    if (!isNonEmptyString(scene.text)) throw new Error(`Text scene #${index} requires non-empty text`);
    base.text = scene.text;
    if (scene.audio !== undefined) base.audio = validateAssetPath(scene.audio, "audio");
    base.captions = validateCaptions(scene.captions, durationMs, scene.audio !== undefined);
    return base;
  }

  if (type === "image") {
    base.src = validateAssetPath(scene.src, "src");
    if (!isNonEmptyString(scene.alt)) throw new Error(`Image scene #${index} requires non-empty alt`);
    base.alt = scene.alt;
    if (scene.caption !== undefined) {
      if (!isNonEmptyString(scene.caption)) throw new Error(`Image scene #${index} caption must be non-empty`);
      base.caption = scene.caption;
    }
    if (scene.audio !== undefined) base.audio = validateAssetPath(scene.audio, "audio");
    base.captions = validateCaptions(scene.captions, durationMs, scene.audio !== undefined);
    return base;
  }

  if (type === "video") {
    base.src = validateAssetPath(scene.src, "src");
    // [CNT-01 #6] Silent video clips are allowed in pure JSON; voiced videos are enforced in CNT-03 (#8).
    base.captions = validateCaptions(scene.captions, durationMs, false);
    return base;
  }

  if (type === "camera") {
    if (scene.mask !== undefined) {
      if (typeof scene.mask !== "string" || !VALID_MASKS.has(scene.mask)) {
        throw new Error(`Camera scene #${index} unknown mask: ${scene.mask}`);
      }
      base.mask = scene.mask;
    }
    if (scene.badge !== undefined) {
      if (!isNonEmptyString(scene.badge)) throw new Error(`Camera scene #${index} badge must be non-empty`);
      base.badge = scene.badge;
    }
    if (scene.audio !== undefined) base.audio = validateAssetPath(scene.audio, "audio");
    base.captions = validateCaptions(scene.captions, durationMs, scene.audio !== undefined);
    return base;
  }

  throw new Error(`Scene #${index} unsupported type: ${type}`);
}

export function compileEpisode(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Episode must be an object");
  }
  if (typeof raw.id !== "string" || !VALID_ID_RE.test(raw.id)) {
    throw new Error(`Invalid episode id: ${raw.id}`);
  }
  if (!Number.isInteger(raw.version) || raw.version < 1) {
    throw new Error(`Invalid episode version: ${raw.version}`);
  }
  if (!isNonEmptyString(raw.title)) {
    throw new Error("Episode title must be non-empty");
  }
  if (!Array.isArray(raw.scenes) || raw.scenes.length === 0) {
    throw new Error("Episode must contain at least one scene");
  }

  const expectedDurationMs = raw.durationMs === undefined ? EPISODE_DURATION_MS : raw.durationMs;
  // [PLAY-02 #88] UGC episodes use 5..60s single video scene; static episodes retain 10..600s bounds.
  const ugc = isUgcId(raw.id);
  const lo = ugc ? 5000 : MIN_EPISODE_DURATION_MS;
  const hi = ugc ? 60000 : MAX_EPISODE_DURATION_MS;
  if (!Number.isInteger(expectedDurationMs) || expectedDurationMs < lo || expectedDurationMs > hi) {
    throw new Error(`Invalid episode durationMs: expected integer in [${lo}, ${hi}], got ${expectedDurationMs}`);
  }
  if (
    ugc &&
    (raw.version !== 1 ||
      raw.scenes.length !== 1 ||
      raw.scenes[0]?.type !== "video" ||
      raw.scenes[0].src !== "assets/video.mp4" ||
      raw.durationMs === undefined)
  ) {
    throw new Error("Invalid UGC layout");
  }

  let end = 0;
  const scenes = raw.scenes.map((scene, idx) => {
    const clean = validateScene(scene, idx);
    const startMs = end;
    end += clean.durationMs;
    return { ...clean, startMs, endMs: end };
  });

  if (end !== expectedDurationMs) {
    throw new Error(`Episode duration must equal ${expectedDurationMs}ms, got ${end}ms`);
  }

  return {
    id: raw.id,
    version: raw.version,
    title: raw.title,
    durationMs: expectedDurationMs,
    scenes,
  };
}

export function sceneAt(episode, ms) {
  const limit = episode?.durationMs ?? EPISODE_DURATION_MS;
  if (!Number.isFinite(ms) || ms < 0 || ms >= limit) return null;
  for (const scene of episode.scenes) {
    if (ms >= scene.startMs && ms < scene.endMs) return scene;
  }
  return null;
}

export function captionAt(scene, offsetMs) {
  if (!scene || !Array.isArray(scene.captions) || !Number.isFinite(offsetMs) || offsetMs < 0) {
    return "";
  }
  for (const cap of scene.captions) {
    if (offsetMs >= cap.startMs && offsetMs < cap.endMs) return cap.text;
  }
  return "";
}

/**
 * [CNT-01 #6] Monotonic scored clock with pause accumulation and immutable early-loss scoreMs.
 * Keeps timeline running through 60_000 ms for "Вне зачёта" review while scoreMs stays frozen.
 */
export class RoundClock {
  accumulated = 0;
  since = null;
  scoreMs = null;

  constructor(durationMs = EPISODE_DURATION_MS) {
    this.durationMs = durationMs;
  }

  time(now) {
    return Math.min(
      this.durationMs,
      this.accumulated + (this.since === null ? 0 : Math.max(0, now - this.since)),
    );
  }

  resume(now) {
    if (this.since === null) this.since = now;
  }

  pause(now) {
    this.accumulated = this.time(now);
    this.since = null;
  }

  lose(now) {
    const t = this.time(now);
    if (this.since !== null && t < this.durationMs && this.scoreMs === null) {
      this.scoreMs = t;
    }
  }
}
