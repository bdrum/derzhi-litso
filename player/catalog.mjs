/**
 * [CNT-02 #7] Versioned pack catalog and archived-episode resolver (Spec v0.5 §2).
 *
 * Keeps exact episode versions addressable at `episodes/<id>/v<version>/episode.json`
 * so previously shared challenge links stay valid after newer versions are published,
 * and returns `{status: "unpublished"}` instead of silently substituting another version.
 */

import { VALID_ID_RE } from "./timeline.mjs";

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateRef(ref, context) {
  if (!ref || typeof ref !== "object") {
    throw new Error(`${context}: episode ref must be an object`);
  }
  if (typeof ref.id !== "string" || !VALID_ID_RE.test(ref.id)) {
    throw new Error(`${context}: invalid episode id ${ref.id}`);
  }
  if (!Number.isInteger(ref.version) || ref.version < 1) {
    throw new Error(`${context}: invalid episode version ${ref.version}`);
  }
  const clean = { id: ref.id, version: ref.version };
  if (ref.title !== undefined) {
    if (!isNonEmptyString(ref.title)) throw new Error(`${context}: episode title must be non-empty`);
    clean.title = ref.title;
  }
  if (ref.durationMs !== undefined) {
    if (!Number.isInteger(ref.durationMs) || ref.durationMs <= 0) {
      throw new Error(`${context}: episode durationMs must be a positive integer`);
    }
    clean.durationMs = ref.durationMs;
  }
  return clean;
}

export function episodeBaseDir(id, version) {
  if (typeof id !== "string" || !VALID_ID_RE.test(id)) {
    throw new Error(`Invalid episode id: ${id}`);
  }
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Invalid episode version: ${version}`);
  }
  return `episodes/${id}/v${version}`;
}

export function episodePath(id, version) {
  return `${episodeBaseDir(id, version)}/episode.json`;
}

export function parseCatalog(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Catalog must be a JSON object");
  }
  if (!Array.isArray(raw.packs) || raw.packs.length === 0) {
    throw new Error("Catalog must contain at least one pack");
  }

  const seenPackIds = new Set();
  const activePairs = new Set();

  const packs = raw.packs.map((pack, idx) => {
    if (!pack || typeof pack !== "object") {
      throw new Error(`Pack #${idx} must be an object`);
    }
    if (typeof pack.id !== "string" || !VALID_ID_RE.test(pack.id)) {
      throw new Error(`Pack #${idx} invalid id: ${pack.id}`);
    }
    if (seenPackIds.has(pack.id)) {
      throw new Error(`Duplicate pack id: ${pack.id}`);
    }
    seenPackIds.add(pack.id);

    if (!isNonEmptyString(pack.title)) {
      throw new Error(`Pack ${pack.id}: title must be non-empty`);
    }
    if (!isNonEmptyString(pack.description)) {
      throw new Error(`Pack ${pack.id}: description must be non-empty`);
    }
    // [CNT-02 #7] MVP supports only free packs (Spec v0.5 §1-2).
    if (pack.access !== "free") {
      throw new Error(`Pack ${pack.id}: access must be "free" in MVP`);
    }
    if (!Array.isArray(pack.episodes) || pack.episodes.length === 0) {
      throw new Error(`Pack ${pack.id}: episodes must be a non-empty array`);
    }

    const packPairs = new Set();
    const episodes = pack.episodes.map((ref, eIdx) => {
      const clean = validateRef(ref, `Pack ${pack.id} episode #${eIdx}`);
      const pairKey = `${clean.id}@${clean.version}`;
      if (packPairs.has(pairKey)) {
        throw new Error(`Pack ${pack.id}: duplicate episode pair ${pairKey}`);
      }
      packPairs.add(pairKey);
      activePairs.add(pairKey);
      return clean;
    });

    return {
      id: pack.id,
      title: pack.title,
      description: pack.description,
      access: "free",
      episodes,
    };
  });

  const rawArchived = raw.archivedEpisodes ?? [];
  if (!Array.isArray(rawArchived)) {
    throw new Error("archivedEpisodes must be an array");
  }
  const archivedPairs = new Set();
  const archivedEpisodes = rawArchived.map((ref, idx) => {
    const clean = validateRef(ref, `archivedEpisodes #${idx}`);
    const pairKey = `${clean.id}@${clean.version}`;
    if (archivedPairs.has(pairKey)) {
      throw new Error(`Duplicate archived episode pair: ${pairKey}`);
    }
    if (activePairs.has(pairKey)) {
      throw new Error(`Archived episode pair overlaps active pack entry: ${pairKey}`);
    }
    archivedPairs.add(pairKey);
    return clean;
  });

  return { packs, archivedEpisodes };
}

export function resolveEpisode(catalog, id, version) {
  if (typeof id !== "string" || !VALID_ID_RE.test(id) || !Number.isInteger(version) || version < 1) {
    return { status: "unpublished" };
  }
  const refs = [...catalog.packs.flatMap(p => p.episodes), ...catalog.archivedEpisodes];
  const match = refs.find(r => r.id === id && r.version === version);
  return match
    ? { status: "available", id, version, path: episodePath(id, version), durationMs: match.durationMs ?? 60000 }
    : { status: "unpublished" };
}

// [SOC-01 #17] Canonical seen key and fresh episode selector (archived episodes excluded).
export const keyOf = ({ id, version }) => `${id}@${version}`;

export function nextFresh(pack, shown) {
  const ref = pack.episodes.find(e => !shown.has(keyOf(e)));
  return ref ? { kind: "fresh", ref } : { kind: "exhausted", pack: pack.id };
}
