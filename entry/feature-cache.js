'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

// Local, disposable cache. Bump the schema whenever feature extraction changes.
const CACHE_VERSION = 1;
const MAX_ENTRIES = 30000;
const MAX_BYTES = 12 * 1024 * 1024;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const validRevision = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256;
const validId = validRevision;
const validSize = (value) => Number.isSafeInteger(value) && value >= 0;
const validFeatures = (value) => value && typeof value === 'object'
  && Number.isSafeInteger(value.width) && value.width > 0
  && Number.isSafeInteger(value.height) && value.height > 0
  && Number.isSafeInteger(value.width * value.height)
  && Number.isFinite(value.sharpness) && value.sharpness >= 0
  && typeof value.hash === 'string' && /^[0-9a-f]{16}$/.test(value.hash)
  && typeof value.digest === 'string' && /^[0-9a-f]{64}$/.test(value.digest);

function usableAsset(asset) {
  // Linked assets may be edited externally without changing a host revision.
  return asset.locationKind === 'managed' && validId(asset.id)
    && validRevision(asset.currentRevisionId) && validSize(asset.byteSize);
}

class FeatureCache {
  constructor(file, entries, forceRefresh = false) {
    this.file = file;
    this.entries = entries;
    this.forceRefresh = forceRefresh;
    this.dirty = false;
  }

  get(asset) {
    if (!this.file || this.forceRefresh || !usableAsset(asset)) return null;
    const entry = this.entries.get(asset.id);
    if (!entry || entry.revision !== asset.currentRevisionId || entry.byteSize !== asset.byteSize) return null;
    // LRU order; never expose a mutable internal entry to the caller.
    this.entries.delete(asset.id);
    this.entries.set(asset.id, entry);
    return { ...entry.features };
  }

  remember(asset, actualRevision, actualSize, features) {
    if (!this.file || !usableAsset(asset) || actualRevision !== asset.currentRevisionId
      || actualSize !== asset.byteSize || !validFeatures(features)) return;
    this.entries.delete(asset.id);
    this.entries.set(asset.id, {
      id: asset.id, revision: actualRevision, byteSize: actualSize,
      features: { width: features.width, height: features.height, sharpness: features.sharpness,
        hash: features.hash, digest: features.digest },
    });
    this.dirty = true;
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value);
  }

  // Only prune after a complete full-library scan, never after a selected or
  // cancelled scan. Filters do not prune valid entries for skipped assets.
  prune(assets) {
    const live = new Set(assets.map(asset => asset.id));
    for (const id of this.entries.keys()) {
      if (!live.has(id)) { this.entries.delete(id); this.dirty = true; }
    }
  }

  async save() {
    if (!this.file || !this.dirty) return true;
    let temporary;
    try {
      let contents = JSON.stringify({ version: CACHE_VERSION, entries: [...this.entries.values()] });
      if (Buffer.byteLength(contents) > MAX_BYTES) {
        // Bound disk use; keep the most recently touched entries.
        const entries = [...this.entries.values()].slice(-Math.floor(MAX_ENTRIES / 2));
        contents = JSON.stringify({ version: CACHE_VERSION, entries });
        if (Buffer.byteLength(contents) > MAX_BYTES) return false;
      }
      temporary = this.file + '.' + randomUUID() + '.tmp';
      await fs.writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, this.file);
      this.dirty = false;
      return true;
    } catch {
      return false; // Cache I/O must never fail a scan.
    } finally {
      if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }
}

async function openFeatureCache(serpent, libraryId, { enabled = true, forceRefresh = false } = {}) {
  if (!enabled) return new FeatureCache(null, new Map());
  let file;
  try {
    // Public SDK owns this directory (user scope is local-only, no WebDAV sync).
    const local = await serpent.data.getDirectory({ scope: 'user' });
    if (!local || local.scope !== 'user' || typeof local.path !== 'string' || !path.isAbsolute(local.path)) {
      throw new Error('invalid plugin data directory');
    }
    await fs.mkdir(local.path, { recursive: true });
    file = path.join(local.path, 'dedup-features-' + sha256(String(libraryId)) + '.json');
  } catch {
    return new FeatureCache(null, new Map());
  }
  const entries = new Map();
  try {
    const stat = await fs.lstat(file);
    if (stat.isFile() && stat.size <= MAX_BYTES) {
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      if (data.version === CACHE_VERSION && Array.isArray(data.entries)) {
        for (const entry of data.entries.slice(-MAX_ENTRIES)) {
          if (entry && validId(entry.id) && validRevision(entry.revision)
            && validSize(entry.byteSize) && validFeatures(entry.features)) {
            entries.set(entry.id, entry);
          }
        }
      }
    }
  } catch { /* absent, corrupt or unreadable cache: decode normally */ }
  return new FeatureCache(file, entries, forceRefresh);
}

module.exports = { openFeatureCache, sha256 };
