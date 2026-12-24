'use strict';

const { spawn } = require('node:child_process');
const { openFeatureCache, sha256 } = require('./feature-cache');
const { hammingDistance, groupDuplicates } = require('./grouping');

const IMAGE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'jpe', 'jfif', 'png', 'webp', 'bmp', 'gif', 'avif', 'tif', 'tiff',
]);
const GRAY_SIZE = 256;
const DCT_SIZE = 32;
const PAGE_LIMIT = 200;
const MAX_PREVIEW_ROWS = 60;
const PREVIEW_DIALOG_ID = 'dedup-preview';
const MAX_PREVIEW_GROUPS = 40;
const MAX_PREVIEW_ITEMS = 8;
const DEFAULTS = {
  'similarity-threshold': 8,
  'min-pixels': 0,
  'max-image-bytes': 20,
  workers: 3,
  'include-linked': false,
  'use-cache': true,
  'exact-only': false,
  'force-rescan': false,
};

const DCT_COS = Array.from({ length: 8 }, (_, k) => Float64Array.from(
  { length: DCT_SIZE },
  (_, n) => Math.cos(((2 * n + 1) * k * Math.PI) / (2 * DCT_SIZE)),
));

const activeChildren = new Set();

function extensionOf(asset) {
  const name = String(asset && (asset.name || asset.relativeFilePath) || '');
  const match = name.toLowerCase().match(/\.([a-z0-9]+)$/u);
  return match ? match[1] : '';
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

function errorMessage(error) {
  const message = error && typeof error.message === 'string' ? error.message : String(error);
  return message.replace(/[A-Za-z]:[\\/][^\s]+/gu, '<path>').slice(0, 160);
}

function isCancelled(signal, error) {
  if (signal && signal.aborted) return true;
  return Boolean(error && /cancelled|aborted|SIGKILL/iu.test(String(error.message)));
}

function loadBinaries(serpent) {
  return serpent.media.getBinaryPaths();
}

async function loadOptions(serpent, overrides) {
  const options = { ...DEFAULTS };
  const storedEntries = await Promise.all(Object.keys(DEFAULTS).map(async (key) => {
    for (const scope of ['library', 'user']) {
      try {
        const stored = await serpent.storage.get(`settings.${key}`, { scope });
        if (stored !== null && stored !== undefined) return [key, stored];
      } catch {
        continue;
      }
    }
    return null;
  }));
  for (const entry of storedEntries) {
    if (entry) options[entry[0]] = entry[1];
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value !== undefined && value !== null) options[key] = value;
  }
  options['similarity-threshold'] = clampNumber(options['similarity-threshold'], 0, 24, DEFAULTS['similarity-threshold']);
  options['min-pixels'] = clampNumber(options['min-pixels'], 0, 100000000, DEFAULTS['min-pixels']);
  options['max-image-bytes'] = clampNumber(options['max-image-bytes'], 1, 100, DEFAULTS['max-image-bytes']);
  options.workers = Math.round(clampNumber(options.workers, 1, 6, DEFAULTS.workers));
  options['include-linked'] = Boolean(options['include-linked']);
  options['use-cache'] = options['use-cache'] !== false;
  options['exact-only'] = options['exact-only'] === true;
  options['force-rescan'] = overrides && overrides['force-rescan'] === true;
  return options;
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function runBinary(binaryPath, args, input, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('cancelled'));
      return;
    }
    const child = spawn(binaryPath, args, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    activeChildren.add(child);
    const stdoutChunks = [];
    const stderrChunks = [];
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      child.kill('SIGKILL');
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      activeChildren.delete(child);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('close', (code) => {
      cleanup();
      if (aborted || (signal && signal.aborted)) {
        reject(new Error('cancelled'));
        return;
      }
      if (code !== 0) {
        reject(new Error(stderrChunks.join('').trim().slice(0, 200) || `解码进程退出码 ${code}`));
        return;
      }
      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    child.stdin.end(input);
  });
}

async function probeDimensions(buffer, ffprobePath, signal) {
  const { stdout } = await runBinary(ffprobePath, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'json',
    'pipe:0',
  ], buffer, signal);
  const parsed = JSON.parse(stdout.toString('utf8'));
  const stream = (parsed.streams || [])[0];
  const width = Number(stream && stream.width);
  const height = Number(stream && stream.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('无法读取图片尺寸');
  }
  return { width, height };
}

async function decodeGray(buffer, ffmpegPath, signal) {
  const { stdout } = await runBinary(ffmpegPath, [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', 'pipe:0',
    '-vf', `scale=${GRAY_SIZE}:${GRAY_SIZE}:flags=lanczos,format=gray`,
    '-frames:v', '1',
    '-f', 'rawvideo',
    'pipe:1',
  ], buffer, signal);
  if (stdout.length !== GRAY_SIZE * GRAY_SIZE) {
    throw new Error('图片解码结果不完整');
  }
  return stdout;
}

function laplacianVariance(gray, size) {
  let sum = 0;
  let sumSquares = 0;
  let count = 0;
  for (let y = 1; y < size - 1; y += 1) {
    for (let x = 1; x < size - 1; x += 1) {
      const index = y * size + x;
      const laplace = 4 * gray[index]
        - gray[index - 1]
        - gray[index + 1]
        - gray[index - size]
        - gray[index + size];
      sum += laplace;
      sumSquares += laplace * laplace;
      count += 1;
    }
  }
  const mean = sum / count;
  return Math.max(0, sumSquares / count - mean * mean);
}

function lowFrequencyDct(gray) {
  const small = new Float64Array(DCT_SIZE * DCT_SIZE);
  const block = GRAY_SIZE / DCT_SIZE;
  for (let by = 0; by < DCT_SIZE; by += 1) {
    for (let bx = 0; bx < DCT_SIZE; bx += 1) {
      let sum = 0;
      for (let y = 0; y < block; y += 1) {
        const row = (by * block + y) * GRAY_SIZE + bx * block;
        for (let x = 0; x < block; x += 1) sum += gray[row + x];
      }
      small[by * DCT_SIZE + bx] = sum / (block * block);
    }
  }
  const coefficients = new Array(64);
  for (let v = 0; v < 8; v += 1) {
    const cosV = DCT_COS[v];
    for (let u = 0; u < 8; u += 1) {
      const cosU = DCT_COS[u];
      let sum = 0;
      for (let y = 0; y < DCT_SIZE; y += 1) {
        const row = y * DCT_SIZE;
        const cv = cosV[y];
        for (let x = 0; x < DCT_SIZE; x += 1) {
          sum += small[row + x] * cosU[x] * cv;
        }
      }
      const cu = u === 0 ? Math.SQRT1_2 : 1;
      const cv = v === 0 ? Math.SQRT1_2 : 1;
      coefficients[v * 8 + u] = 0.25 * cu * cv * sum;
    }
  }
  return coefficients;
}

function perceptualHash(gray) {
  const coefficients = lowFrequencyDct(gray);
  const sorted = [...coefficients].sort((left, right) => left - right);
  const median = (sorted[31] + sorted[32]) / 2;
  let hash = 0n;
  for (let index = 0; index < 64; index += 1) {
    if (coefficients[index] > median) hash |= 1n << BigInt(63 - index);
  }
  return hash.toString(16).padStart(16, '0');
}

function clarityScore(item, max) {
  const ratio = (value, ceiling) => {
    if (value <= 0 || ceiling <= 0) return 0;
    return Math.log10(1 + value) / Math.log10(1 + ceiling);
  };
  return Math.round(
    60 * ratio(item.pixels, max.pixels)
    + 30 * ratio(item.sharpness, max.sharpness)
    + 10 * ratio(item.byteSize, max.byteSize),
  );
}

function pageItems(page) {
  if (Array.isArray(page)) return page;
  if (page && Array.isArray(page.items)) return page.items;
  return [];
}

async function listAllImages(scoped) {
  const result = [];
  const seen = new Set();
  for (let offset = 0; ; offset += PAGE_LIMIT) {
    const page = await scoped.assets.list({ recursive: true, limit: PAGE_LIMIT, offset });
    const items = pageItems(page);
    for (const asset of items) {
      if (seen.has(asset.id)) continue;
      seen.add(asset.id);
      if (asset.mediaType === 'image' && IMAGE_EXTENSIONS.has(extensionOf(asset))) result.push(asset);
    }
    if (items.length === 0) break;
    if (page && typeof page.hasMore === 'boolean') {
      if (!page.hasMore) break;
    } else if (items.length < PAGE_LIMIT) {
      break;
    }
  }
  return result;
}

async function listByIDs(scoped, assetIds) {
  const result = [];
  for (let offset = 0; offset < assetIds.length; offset += PAGE_LIMIT) {
    const batch = assetIds.slice(offset, offset + PAGE_LIMIT);
    const page = await scoped.assets.list({ assetIds: batch, limit: PAGE_LIMIT });
    result.push(...pageItems(page));
  }
  return result;
}

async function mapWithConcurrency(items, limit, worker, signal) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      if (signal && signal.aborted) throw new Error('cancelled');
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  const settled = await Promise.allSettled(runners);
  const failed = settled.find(item => item.status === 'rejected');
  if (failed) throw failed.reason;
  return results;
}

async function analyzeAssets(scoped, assets, options, binaries, signal, reportProgress, cache, stats) {
  const skipped = [];
  let done = 0;
  let lastReport = 0;
  const known = new Map();
  const byDigest = new Map();

  // Prime SHA-256 reuse from verified revision cache hits before starting
  // concurrent decoders. A newly imported exact copy can reuse those features.
  for (const asset of assets) {
    if (Number(asset.byteSize) > options['max-image-bytes'] * 1024 * 1024) continue;
    const feature = cache.get(asset);
    if (feature) {
      known.set(asset.id, feature);
      byDigest.set(feature.digest, Promise.resolve(feature));
    }
  }

  const rows = await mapWithConcurrency(assets, options.workers, async (asset) => {
    const name = String(asset.name || asset.relativeFilePath || asset.id || '未知图片');
    try {
      if (options['include-linked'] === false && asset.locationKind === 'linked') {
        skipped.push({ name, reason: '链接资产' });
        return null;
      }
      if (IMAGE_EXTENSIONS.has(extensionOf(asset)) === false) {
        skipped.push({ name, reason: '格式不支持' });
        return null;
      }
      const limitBytes = Math.floor(options['max-image-bytes'] * 1024 * 1024);
      if (Number(asset.byteSize) > limitBytes) {
        skipped.push({ name, reason: '超过体积上限' });
        return null;
      }
      let feature = known.get(asset.id);
      let byteSize = Number(asset.byteSize) || 0;
      let revisionId = asset.currentRevisionId;
      if (feature) {
        stats.cacheHits += 1;
      } else {
        const content = await scoped.assets.readContent(asset.id);
        if (content.truncated) {
          skipped.push({ name, reason: '内容被截断' });
          return null;
        }
        const buffer = Buffer.from(content.dataBase64, 'base64');
        byteSize = buffer.length;
        revisionId = content.revisionId;
        if (byteSize > limitBytes) {
          skipped.push({ name, reason: '超过体积上限' });
          return null;
        }
        if (signal && signal.aborted) throw new Error('cancelled');
        const digest = sha256(buffer);
        let pending = byDigest.get(digest);
        if (pending) {
          stats.exactReuses += 1;
        } else {
          stats.decoded += 1;
          pending = (async () => {
            const { width, height } = await probeDimensions(buffer, binaries.ffprobePath, signal);
            const gray = await decodeGray(buffer, binaries.ffmpegPath, signal);
            return { width, height, sharpness: laplacianVariance(gray, GRAY_SIZE),
              hash: perceptualHash(gray), digest };
          })();
          byDigest.set(digest, pending);
        }
        try {
          feature = await pending;
        } catch (error) {
          // Do not keep failed entries; a future scan may retry.
          if (byDigest.get(digest) === pending) byDigest.delete(digest);
          throw error;
        }
        cache.remember(asset, revisionId, byteSize, feature);
      }
      if (signal && signal.aborted) throw new Error('cancelled');
      const pixels = feature.width * feature.height;
      if (pixels < options['min-pixels']) {
        skipped.push({ name, reason: '像素数过小' });
        return null;
      }
      return { id: asset.id, name, ...feature, pixels, byteSize, revisionId, locationKind: asset.locationKind };
    } catch (error) {
      if (isCancelled(signal, error)) throw error;
      skipped.push({ name, reason: errorMessage(error) });
      return null;
    } finally {
      done += 1;
      const now = Date.now();
      if (reportProgress && (now - lastReport > 200 || done === assets.length)) {
        lastReport = now;
        await reportProgress(done, assets.length);
      }
    }
  }, signal);

  return { features: rows.filter(Boolean), skipped };
}

// The host's trash API has no expected-revision parameter. Re-check the exact
// previewed IDs immediately before moving them; never delete a changed asset
// or any loser if its selected keeper changed. Linked/missing-revision assets
// require a fresh full-content digest, not a cached revision.
async function revalidateTargets(scoped, groups, selectedIds, signal) {
  const selectedGroups = groups.filter(group => selectedIds.has(group[0].id))
    .map(group => [group[0], ...group.slice(1).filter(item => selectedIds.has(item.id))])
    .filter(group => group.length > 1);
  const items = selectedGroups.flat();
  if (!items.length) return { targets: [], changed: 0 };
  const current = new Map((await listByIDs(scoped, items.map(item => item.id))).map(item => [item.id, item]));
  const validate = async item => {
    if (signal && signal.aborted) throw new Error('cancelled');
    const asset = current.get(item.id);
    if (!asset || Number(asset.byteSize) !== item.byteSize) return false;
    if (item.locationKind === 'managed' && asset.locationKind === 'managed'
      && typeof item.revisionId === 'string' && item.revisionId && asset.currentRevisionId) {
      return item.revisionId === asset.currentRevisionId;
    }
    try {
      const content = await scoped.assets.readContent(item.id);
      if (signal && signal.aborted) throw new Error('cancelled');
      return !content.truncated && sha256(Buffer.from(content.dataBase64, 'base64')) === item.digest;
    } catch (error) {
      if (isCancelled(signal, error)) throw error;
      return false;
    }
  };
  const targets = [];
  let changed = 0;
  for (const group of selectedGroups) {
    if (!await validate(group[0])) {
      changed += group.length - 1;
      continue;
    }
    for (const item of group.slice(1)) {
      if (await validate(item)) targets.push(item);
      else changed += 1;
    }
  }
  return { targets, changed };
}

function buildPreviewPayload(groups, summary) {
  const cappedGroups = groups.slice(0, MAX_PREVIEW_GROUPS);
  return {
    version: 2,
    summary,
    truncated: groups.length > cappedGroups.length || cappedGroups.some(group => group.length > MAX_PREVIEW_ITEMS),
    groups: cappedGroups.map((group) => {
      const max = {
        pixels: Math.max(...group.map((item) => item.pixels)),
        sharpness: Math.max(...group.map((item) => item.sharpness)),
        byteSize: Math.max(...group.map((item) => item.byteSize)),
      };
      const keep = group[0];
      return {
        items: group.slice(0, MAX_PREVIEW_ITEMS).map((item) => ({
          id: item.id,
          assetId: item.id,
          name: item.name,
          width: item.width,
          height: item.height,
          byteSize: item.byteSize,
          sharpness: item.sharpness,
          score: clarityScore(item, max),
          keep: item === keep,
          hamming: hammingDistance(keep.hash, item.hash),
          exact: keep.digest === item.digest,
        })),
      };
    }),
  };
}

async function confirmPreview(scoped, groups, summary, signal, serpent) {
  if (signal && signal.aborted) throw new Error('cancelled');
  const payload = buildPreviewPayload(groups, summary);
  try {
    const result = await scoped.ui.openDialog({
      dialogId: PREVIEW_DIALOG_ID,
      payload,
    });
    if (!result || result.confirmed !== true || !Array.isArray(result.selectedIds)) return null;
    // Never accept IDs not actually shown in the capped preview.
    const displayed = new Set(payload.groups.flatMap(group => group.items.map(item => item.id)));
    return { selectedIds: new Set(result.selectedIds.filter(id => displayed.has(id))) };
  } catch (error) {
    if (isCancelled(signal, error)) throw error;
    await serpent.ui.notify({
      severity: 'error',
      title: '图片去重预览',
      message: `图片预览打开失败：${errorMessage(error)}，已切换为文字列表。`,
    });
    return confirmPreviewFallback(scoped, groups, summary);
  }
}

async function confirmPreviewFallback(scoped, groups, summary) {
  const rows = [];
  const selectedIds = new Set();
  for (const group of groups) {
    const max = {
      pixels: Math.max(...group.map((item) => item.pixels)),
      sharpness: Math.max(...group.map((item) => item.sharpness)),
      byteSize: Math.max(...group.map((item) => item.byteSize)),
    };
    const keep = group[0];
    for (const item of group.slice(1)) {
      if (rows.length >= MAX_PREVIEW_ROWS) break;
      selectedIds.add(keep.id);
      selectedIds.add(item.id);
      rows.push([
        `${keep.name} (${keep.width}x${keep.height}, ${clarityScore(keep, max)}分)`,
        `${item.name} (${item.width}x${item.height}, ${clarityScore(item, max)}分)`,
        String(hammingDistance(keep.hash, item.hash)),
      ]);
    }
    if (rows.length >= MAX_PREVIEW_ROWS) break;
  }

  const result = await scoped.ui.openDialog({
    title: '图片去重预览',
    width: 'wide',
    submitLabel: `移入回收站（${rows.length} 张）`,
    render(ui) {
      return ui.column(
        ui.heading('重复图片分组'),
        ui.note(
          `已分析 ${summary.analyzed} 张图片，跳过 ${summary.skipped} 张，发现 ${summary.groups} 组重复。`
          + `每组保留分辨率与锐度最高的一张，本次仅处理下面展示的 ${rows.length} 张候选图片。`,
        ),
        ui.list({
          columns: ['保留', '移入回收站', '汉明距离'],
          rows,
          emptyText: '没有重复图片',
        }),
        ...(summary.totalRemove > rows.length
          ? [ui.note(`仅展示前 ${rows.length} 项，未展示的分组不会被处理。`)]
          : []),
        ui.note('移入回收站的图片可在 Serpent 回收站中恢复。'),
      );
    },
  });
  return result !== null && result !== undefined ? { selectedIds } : null;
}

async function trashLosers(scoped, items, signal, reportProgress) {
  const ids = items.map((item) => item.id);
  let trashedCount = 0;
  for (let offset = 0; offset < ids.length; offset += 100) {
    if (signal && signal.aborted) throw new Error('cancelled');
    const batch = ids.slice(offset, offset + 100);
    await scoped.assets.moveToTrash(batch);
    trashedCount += batch.length;
    if (reportProgress) await reportProgress(trashedCount, ids.length);
  }
  return trashedCount;
}

function assertLibrary(serpent, context) {
  const invocation = context && context.invocation ? context.invocation : context;
  const libraryId = (invocation && (invocation.libraryId || invocation.targetLibraryId))
    || (context && context.targetLibraryId)
    || null;
  if (!libraryId || libraryId === '__serpent_global_runtime__') return null;
  return libraryId;
}

async function enqueueDedup(serpent, libraryId, payload) {
  await serpent.forLibrary(libraryId).jobs.enqueue({
    handlerId: 'dedup',
    payload: { ...payload, libraryId },
    recoveryStrategy: 'idempotent',
  });
}

function registerCommand(serpent, id, handler) {
  serpent.commands.register(id, async (commandContext) => {
    try {
      await handler(commandContext);
    } catch (error) {
      await serpent.ui.notify({
        severity: 'error',
        title: '图片去重',
        message: `操作失败：${errorMessage(error)}`,
      });
    }
  });
}

exports.setup = async function setup(context) {
  const serpent = context.serpent || context;

  context.subscriptions?.add(() => {
    for (const child of activeChildren) child.kill('SIGKILL');
    activeChildren.clear();
  });
  context.signal?.addEventListener('abort', () => {
    for (const child of activeChildren) child.kill('SIGKILL');
    activeChildren.clear();
  });

  registerCommand(serpent, 'dedup-selection', async (commandContext) => {
    const libraryId = assertLibrary(serpent, commandContext);
    if (!libraryId) {
      await serpent.ui.notify({ severity: 'warning', title: '图片去重', message: '请先打开一个资源库。' });
      return;
    }
    const invocation = commandContext.invocation || commandContext;
    const selected = pageItems(invocation.selection && invocation.selection.assets);
    const images = selected
      .filter((asset) => asset.mediaType === 'image' && IMAGE_EXTENSIONS.has(extensionOf(asset)))
      .map((asset) => ({
        id: asset.id,
        name: asset.name,
        relativeFilePath: asset.relativeFilePath,
        mediaType: asset.mediaType,
        byteSize: asset.byteSize,
        locationKind: asset.locationKind,
        currentRevisionId: asset.currentRevisionId,
      }));
    if (images.length < 2) {
      await serpent.ui.notify({ severity: 'info', title: '图片去重', message: '请至少选中 2 张图片。' });
      return;
    }
    await enqueueDedup(serpent, libraryId, { mode: 'selection', assets: images });
  });

  registerCommand(serpent, 'dedup-library', async (commandContext) => {
    const libraryId = assertLibrary(serpent, commandContext);
    if (!libraryId) {
      await serpent.ui.notify({ severity: 'warning', title: '图片去重', message: '请先打开一个资源库。' });
      return;
    }
    const options = await loadOptions(serpent, {});
    const config = await serpent.ui.openDialog({
      title: '全库图片去重',
      width: 'medium',
      submitLabel: '开始扫描',
      render(ui) {
        const threshold = ui.state(options['similarity-threshold']);
        const minPixels = ui.state(options['min-pixels']);
        const includeLinked = ui.state(options['include-linked']);
        const exactOnly = ui.state(options['exact-only']);
        const cacheEnabled = ui.state(options['use-cache']);
        const forceRescan = ui.state(false);
        return ui.column(
          ui.heading('扫描设置'),
          ui.note('扫描整个资源库，保留更清晰的图片。缓存仅在本机保存未修改图片的特征；完全相同的文件只解码一次。删除前会弹出预览确认。'),
          ui.toggle({ id: 'exact-only', label: '仅查找完全相同的文件（SHA-256）', value: exactOnly.get(), onChange: exactOnly.set }),
          ui.toggle({ id: 'use-cache', label: '使用本机增量哈希缓存', value: cacheEnabled.get(), onChange: cacheEnabled.set }),
          ui.toggle({ id: 'force-rescan', label: '本次忽略旧缓存并重新计算', value: forceRescan.get(), onChange: forceRescan.set }),
          ui.slider({
            id: 'similarity-threshold',
            label: '相似度阈值（汉明距离，越小越严格）',
            value: threshold.get(),
            min: 0,
            max: 24,
            step: 1,
            onChange: threshold.set,
          }),
          ui.number({
            id: 'min-pixels',
            label: '最小像素数（0 表示不限）',
            value: minPixels.get(),
            min: 0,
            max: 100000000,
            step: 10000,
            onChange: minPixels.set,
          }),
          ui.toggle({
            id: 'include-linked',
            label: '包含链接资产',
            value: includeLinked.get(),
            onChange: includeLinked.set,
          }),
        );
      },
    });
    if (config === null || config === undefined) return;
    await enqueueDedup(serpent, libraryId, {
      mode: 'library',
      options: {
        'similarity-threshold': config['similarity-threshold'],
        'min-pixels': config['min-pixels'],
        'include-linked': config['include-linked'],
        'use-cache': config['use-cache'],
        'force-rescan': config['force-rescan'],
        'exact-only': config['exact-only'],
      },
    });
  });

  serpent.jobs.registerHandler('dedup', async (payload, job, signal) => {
    try {
      await runDedupJob(serpent, payload, job, signal);
    } catch (error) {
      if (isCancelled(signal, error)) throw error;
      await serpent.ui.notify({
        severity: 'error',
        title: '图片去重',
        message: `任务失败：${errorMessage(error)}`,
      });
      throw error;
    }
  });
};

async function runDedupJob(serpent, payload, job, signal) {
    const libraryId = (payload && payload.libraryId) || (job && job.targetLibraryId);
    if (!libraryId) throw new Error('缺少目标资源库');
    const scoped = serpent.forLibrary(libraryId);
    const options = await loadOptions(serpent, payload && payload.options);
    const report = (completed, total, phase, message) => scoped.jobs.reportProgress({
      jobId: job.jobId,
      completed,
      total,
      phase,
      message,
    });

    const binaries = await loadBinaries(serpent);
    // Re-read only the captured IDs, not the current UI selection. Queued
    // selection jobs may start after a content revision has changed.
    const selectionIds = [...new Set((Array.isArray(payload.assets)
      ? payload.assets.map(asset => asset.id) : payload.assetIds || []).filter(id => typeof id === 'string' && id))];
    const listed = payload.mode === 'selection' ? await listByIDs(scoped, selectionIds) : await listAllImages(scoped);
    const selected = payload.mode === 'selection' ? new Set(selectionIds) : null;
    const assets = [...new Map(listed.filter(asset => typeof asset.id === 'string'
      && (!selected || selected.has(asset.id))).map(asset => [asset.id, asset])).values()];

    if (assets.length === 0) {
      await serpent.ui.notify({ severity: 'info', title: '图片去重', message: '没有可分析的图片。' });
      return;
    }

    const cache = await openFeatureCache(serpent, libraryId, {
      enabled: options['use-cache'], forceRefresh: options['force-rescan'],
    });
    const stats = { cacheHits: 0, exactReuses: 0, decoded: 0, cacheAvailable: Boolean(cache.file), cacheSaved: true };
    let features, skipped;
    try {
      ({ features, skipped } = await analyzeAssets(
        scoped, assets, options, binaries, signal,
        (done) => report(done, assets.length, 'analyzing',
          `分析图片 · 缓存命中 ${stats.cacheHits} · 实际解码 ${stats.decoded}`),
        cache, stats,
      ));
      if (signal && signal.aborted) throw new Error('cancelled');
      if (payload.mode !== 'selection') cache.prune(assets);
    } finally {
      // Completed features are reusable even if a later item was cancelled.
      stats.cacheSaved = await cache.save();
    }

    const groups = groupDuplicates(features, options['similarity-threshold'], options['exact-only']);
    const totalRemove = groups.reduce((sum, group) => sum + group.length - 1, 0);
    const freedBytes = groups.reduce(
      (sum, group) => sum + group.slice(1).reduce((partial, item) => partial + item.byteSize, 0),
      0,
    );
    const summary = {
      analyzed: features.length,
      skipped: skipped.length,
      groups: groups.length,
      totalRemove,
      freedBytes,
      ...stats,
      exactOnly: options['exact-only'],
    };
    if (groups.length === 0) {
      await report(assets.length, assets.length, 'done', '未发现重复图片');
      await serpent.ui.notify({
        severity: 'info',
        title: '图片去重',
        message: `已分析 ${features.length} 张图片（缓存命中 ${stats.cacheHits}，实际解码 ${stats.decoded}），未发现重复。`,
      });
      return;
    }

    const confirmed = await confirmPreview(scoped, groups, summary, signal, serpent);
    const { targets, changed } = confirmed
      ? await revalidateTargets(scoped, groups, confirmed.selectedIds, signal)
      : { targets: [], changed: 0 };
    if (targets.length === 0) {
      await report(assets.length, assets.length, 'done', '已取消');
      await serpent.ui.notify({ severity: 'info', title: '图片去重', message: changed ? `有 ${changed} 张候选图片在扫描后发生变化，未移动，请重新扫描。` : '已取消，未移动任何图片。' });
      return;
    }

    const targetRemove = targets.length;
    await report(assets.length, assets.length + targetRemove, 'trashing', '正在移入回收站');
    const trashedCount = await trashLosers(scoped, targets, signal, (done, total) => {
      const percent = total > 0 ? Math.round((done / total) * 100) : 100;
      return report(assets.length + done, assets.length + targetRemove, 'trashing', `正在移入回收站（${percent}%）`);
    });
    await report(assets.length + trashedCount, assets.length + targetRemove, 'done', '去重完成');
    await serpent.ui.notify({
      severity: 'info',
      title: '图片去重',
      message: `已将 ${trashedCount} 张重复图片移入回收站，可恢复。${changed ? ` 跳过已变化的 ${changed} 张，请重新扫描。` : ''}`,
    });
}

exports.dispose = async function dispose() {
  for (const child of activeChildren) child.kill('SIGKILL');
  activeChildren.clear();
};
