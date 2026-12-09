/**
 * [SOC-01 #17] Local device progress, idempotent pilot counters and same-phone duel state.
 *
 * Uses namespace `tntl.v1` (customizable for isolated QA-03 Moto E2E runs), marks an episode
 * `shown` only on the first positive scored activeMs > 0 (Spec v0.5 §2), degrades seamlessly
 * to in-memory storage if localStorage throws, and never stores images or facial signals.
 */

import { keyOf, nextFresh } from "./catalog.mjs";

const MAX_DETAILED_ATTEMPTS = 100;

// [SOC-01 #17, PR #36 review] Compact attempt markers keep pilot counters across reloads.
// "1" stays backward compatible with earlier tntl.v1 data (started only).
const COMPACT_MARKERS = new Map([
  ["1", { completed: false, flagged: false }],
  ["2", { completed: true, flagged: false }],
  ["3", { completed: true, flagged: true }],
  ["4", { completed: false, flagged: true }],
]);

function compactMarker(record) {
  if (record.completed) return record.flagged ? "3" : "2";
  return record.flagged ? "4" : "1";
}

function defaultStorageProvider() {
  return globalThis.localStorage;
}

function createMemoryBacking() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return [...map.keys()][index] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

function safeBacking(provider) {
  try {
    const store = provider();
    if (!store || typeof store.getItem !== "function" || typeof store.setItem !== "function") {
      return createMemoryBacking();
    }
    // Probe access once to catch SecurityError on locked-down webviews.
    store.getItem("__tntl_probe__");
    return store;
  } catch {
    return createMemoryBacking();
  }
}

export function openProgress(provider = defaultStorageProvider, { namespace = "tntl.v1" } = {}) {
  let backing = safeBacking(provider);
  const fallback = createMemoryBacking();

  const prefix = `${namespace}:`;
  const settingsKey = `${prefix}settings`;
  const seenPrefix = `${prefix}seen:`;
  const attemptPrefix = `${prefix}attempt:`;

  function readRaw(key) {
    try {
      const v = backing.getItem(key);
      return v !== null ? v : fallback.getItem(key);
    } catch {
      backing = fallback;
      return fallback.getItem(key);
    }
  }

  function writeRaw(key, value) {
    fallback.setItem(key, value);
    try {
      backing.setItem(key, value);
    } catch {
      // [SOC-01 #17] Quota or privacy restriction -> transparently continue in RAM.
      backing = fallback;
    }
  }

  function removeRaw(key) {
    fallback.removeItem(key);
    try {
      backing.removeItem(key);
    } catch {
      backing = fallback;
    }
  }

  function listKeys() {
    const keys = new Set();
    try {
      const len = backing.length ?? 0;
      for (let i = 0; i < len; i += 1) {
        const k = backing.key(i);
        if (typeof k === "string" && k.startsWith(prefix)) keys.add(k);
      }
    } catch {
      backing = fallback;
    }
    for (let i = 0; i < fallback.length; i += 1) {
      const k = fallback.key(i);
      if (typeof k === "string" && k.startsWith(prefix)) keys.add(k);
    }
    return [...keys];
  }

  const defaultSettings = { mode: "easy", sound: true, packId: null };
  let settings = { ...defaultSettings };
  const shown = new Set();
  const attempts = new Map();
  const attemptOrder = [];

  // Hydrate existing state; corrupt entries reset locally without deleting sibling keys.
  const rawSettings = readRaw(settingsKey);
  if (rawSettings !== null) {
    try {
      const parsed = JSON.parse(rawSettings);
      if (parsed && typeof parsed === "object") {
        if (parsed.mode === "easy" || parsed.mode === "poker") settings.mode = parsed.mode;
        if (typeof parsed.sound === "boolean") settings.sound = parsed.sound;
        if (parsed.packId === null || typeof parsed.packId === "string") settings.packId = parsed.packId;
      } else {
        removeRaw(settingsKey);
      }
    } catch {
      removeRaw(settingsKey);
    }
  }

  for (const key of listKeys()) {
    if (key.startsWith(seenPrefix)) {
      shown.add(key.slice(seenPrefix.length));
    } else if (key.startsWith(attemptPrefix)) {
      const attemptId = key.slice(attemptPrefix.length);
      const raw = readRaw(key);
      const compactFlags = COMPACT_MARKERS.get(raw);
      if (compactFlags) {
        attempts.set(attemptId, { compact: true, ...compactFlags });
        attemptOrder.push(attemptId);
      } else if (raw !== null) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object") {
            attempts.set(attemptId, {
              compact: false,
              id: parsed.id ?? null,
              version: parsed.version ?? null,
              outcome: parsed.outcome ?? null,
              completed: Boolean(parsed.completed),
              flagged: Boolean(parsed.flagged),
              seq: parsed.seq ?? attemptOrder.length,
            });
            attemptOrder.push(attemptId);
          } else {
            removeRaw(key);
          }
        } catch {
          removeRaw(key);
        }
      }
    }
  }
  attemptOrder.sort((a, b) => (attempts.get(a)?.seq ?? 0) - (attempts.get(b)?.seq ?? 0));

  function persistAttempt(attemptId, record) {
    writeRaw(`${attemptPrefix}${attemptId}`, record.compact ? compactMarker(record) : JSON.stringify(record));
  }

  function compactOldAttempts() {
    // [SOC-01 #17] Keep details only for the latest 100 attempts; older keys shrink to a one-char
    // marker that still preserves the pilot counters (started / completed / flagged).
    let detailedCount = 0;
    for (let i = attemptOrder.length - 1; i >= 0; i -= 1) {
      const id = attemptOrder[i];
      const rec = attempts.get(id);
      if (!rec || rec.compact) continue;
      detailedCount += 1;
      if (detailedCount > MAX_DETAILED_ATTEMPTS) {
        rec.compact = true;
        delete rec.id;
        delete rec.version;
        delete rec.outcome;
        persistAttempt(id, rec);
      }
    }
  }

  function getSettings() {
    return { ...settings };
  }

  function saveSettings(patch) {
    if (!patch || typeof patch !== "object") return getSettings();
    if (patch.mode === "easy" || patch.mode === "poker") settings.mode = patch.mode;
    if (typeof patch.sound === "boolean") settings.sound = patch.sound;
    if (patch.packId === null || typeof patch.packId === "string") settings.packId = patch.packId;
    writeRaw(settingsKey, JSON.stringify(settings));
    return getSettings();
  }

  function markStarted(attemptId, ref, activeMs) {
    // [SOC-01 #17, Spec v0.5 §2] Episode becomes "shown" ONLY when activeMs > 0 in first scored scene.
    if (!attemptId || !ref || !Number.isFinite(activeMs) || activeMs <= 0) {
      return false;
    }
    if (attempts.has(attemptId)) {
      return false;
    }
    const epKey = keyOf(ref);
    shown.add(epKey);
    writeRaw(`${seenPrefix}${epKey}`, "1");

    const record = {
      compact: false,
      id: ref.id,
      version: ref.version,
      outcome: null,
      completed: false,
      flagged: false,
      seq: attemptOrder.length + 1,
    };
    attempts.set(attemptId, record);
    attemptOrder.push(attemptId);
    persistAttempt(attemptId, record);
    compactOldAttempts();
    return true;
  }

  function finish(attemptId, outcome) {
    const rec = attempts.get(attemptId);
    if (!rec || rec.completed) return false;
    rec.completed = true;
    rec.outcome = outcome ?? null;
    persistAttempt(attemptId, rec);
    return true;
  }

  function flag(attemptId) {
    const rec = attempts.get(attemptId);
    if (!rec || rec.flagged) return false;
    rec.flagged = true;
    persistAttempt(attemptId, rec);
    return true;
  }

  function summary() {
    let starts = 0;
    let completed = 0;
    let flags = 0;
    for (const rec of attempts.values()) {
      starts += 1;
      if (rec.completed) completed += 1;
      if (rec.flagged) flags += 1;
    }
    return { starts, completed, flags };
  }

  return {
    get settings() {
      return getSettings();
    },
    get shown() {
      return new Set(shown);
    },
    getSettings,
    saveSettings,
    markStarted,
    finish,
    flag,
    summary,
  };
}

/**
 * [SOC-01 #17] In-RAM state for "Передать телефон" two-player comparison on one device.
 */
export function createPassPhoneDuel(mode, firstPlayer) {
  let secondPlayer = null;

  return {
    mode,
    firstPlayer: { ...firstPlayer },
    requiresCalibration: true,
    pickNextEpisode(pack, shown) {
      return nextFresh(pack, shown);
    },
    recordSecond(result) {
      secondPlayer = { ...result };
      let winner = "tie";
      if (secondPlayer.scoreTenths > firstPlayer.scoreTenths) winner = "player2";
      else if (firstPlayer.scoreTenths > secondPlayer.scoreTenths) winner = "player1";
      return {
        mode,
        player1: { ...firstPlayer },
        player2: { ...secondPlayer },
        winner,
      };
    },
    get comparison() {
      if (!secondPlayer) return null;
      return this.recordSecond(secondPlayer);
    },
  };
}
