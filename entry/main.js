'use strict';

const { spawn } = require('node:child_process');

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

function hammingDistance(leftHex, rightHex) {
  let bits = BigInt(`0x${leftHex}`) ^ BigInt(`0x${rightHex}`);
  let distance = 0;
  while (bits !== 0n) {
    bits &= bits - 1n;
    distance += 1;
  }
  return distance;
}

function compareClarity(left, right) {
  if (left.pixels !== right.pixels) return right.pixels - left.pixels;
  if (left.sharpness !== right.sharpness) return right.sharpness - left.sharpness;
  return right.byteSize - left.byteSize;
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

function groupDuplicates(features, threshold) {
  const sorted = [...features].sort(compareClarity);
  const groups = [];
  for (const item of sorted) {
    const target = groups.find((group) => hammingDistance(group[0].hash, item.hash) <= threshold);
    if (target) target.push(item);
    else groups.push([item]);
  }
  return groups.filter((group) => group.length > 1);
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
  await Promise.all(runners);
  return results;
}

async function analyzeAssets(scoped, assets, options, binaries, signal, reportProgress) {
  const features = [];
  const skipped = [];
  let done = 0;
  let lastReport = 0;

  await mapWithConcurrency(assets, options.workers, async (asset) => {
    const name = String(asset.name || asset.relativeFilePath || asset.id || '未知图片');
    try {
      if (options['include-linked'] === false && asset.locationKind === 'linked') {
        skipped.push({ name, reason: '链接资产' });
        return;
      }
      if (IMAGE_EXTENSIONS.has(extensionOf(asset)) === false) {
        skipped.push({ name, reason: '格式不支持' });
        return;
      }
      const byteSize = Number(asset.byteSize) || 0;
      if (byteSize > options['max-image-bytes'] * 1024 * 1024) {
        skipped.push({ name, reason: '超过体积上限' });
        return;
      }
      const content = await scoped.assets.readContent(asset.id);
      if (content.truncated) {
        skipped.push({ name, reason: '内容被截断' });
        return;
      }
      const buffer = Buffer.from(content.dataBase64, 'base64');
      if (signal && signal.aborted) throw new Error('cancelled');
      const { width, height } = await probeDimensions(buffer, binaries.ffprobePath, signal);
      const pixels = width * height;
      if (pixels < options['min-pixels']) {
        skipped.push({ name, reason: '像素数过小' });
        return;
      }
      const gray = await decodeGray(buffer, binaries.ffmpegPath, signal);
      features.push({
        id: asset.id,
        name,
        width,
        height,
        pixels,
        byteSize,
        sharpness: laplacianVariance(gray, GRAY_SIZE),
        hash: perceptualHash(gray),
      });
    } catch (error) {
      if (isCancelled(signal, error)) throw error;
      skipped.push({ name, reason: errorMessage(error) });
    } finally {
      done += 1;
      const now = Date.now();
      if (reportProgress && (now - lastReport > 200 || done === assets.length)) {
        lastReport = now;
        await reportProgress(done, assets.length);
      }
    }
  }, signal);

  return { features, skipped };
}

function buildPreviewPayload(groups, summary) {
  const cappedGroups = groups.slice(0, MAX_PREVIEW_GROUPS);
  return {
    version: 2,
    summary,
    truncated: groups.length > cappedGroups.length,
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
    if (!result || result.confirmed !== true) return null;
    return {
      selectedIds: Array.isArray(result.selectedIds) ? new Set(result.selectedIds) : null,
    };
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
    submitLabel: `移入回收站（${summary.totalRemove} 张）`,
    render(ui) {
      return ui.column(
        ui.heading('重复图片分组'),
        ui.note(
          `已分析 ${summary.analyzed} 张图片，跳过 ${summary.skipped} 张，发现 ${summary.groups} 组重复。`
          + `每组保留分辨率与锐度最高的一张，其余 ${summary.totalRemove} 张移入回收站，预计释放 ${formatBytes(summary.freedBytes)}。`,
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
        return ui.column(
          ui.heading('扫描设置'),
          ui.note('扫描整个资源库，按感知哈希分组并保留更清晰的图片。删除前会弹出预览确认。'),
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
    const assets = payload.mode === 'selection'
      ? (Array.isArray(payload.assets) ? payload.assets : await listByIDs(scoped, payload.assetIds || []))
      : await listAllImages(scoped);

    if (assets.length === 0) {
      await serpent.ui.notify({ severity: 'info', title: '图片去重', message: '没有可分析的图片。' });
      return;
    }

    const { features, skipped } = await analyzeAssets(
      scoped,
      assets,
      options,
      binaries,
      signal,
      (done) => report(done, assets.length, 'analyzing', '正在分析图片清晰度和特征'),
    );
    if (signal && signal.aborted) throw new Error('cancelled');

    const groups = groupDuplicates(features, options['similarity-threshold']);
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
    };
    if (groups.length === 0) {
      await report(assets.length, assets.length, 'done', '未发现重复图片');
      await serpent.ui.notify({
        severity: 'info',
        title: '图片去重',
        message: `已分析 ${features.length} 张图片，未发现重复。`,
      });
      return;
    }

    const confirmed = await confirmPreview(scoped, groups, summary, signal, serpent);
    const targets = confirmed ? groups.flatMap((group) => {
      const keep = group[0];
      if (confirmed.selectedIds && !confirmed.selectedIds.has(keep.id)) return [];
      return group.slice(1).filter((item) => !confirmed.selectedIds || confirmed.selectedIds.has(item.id));
    }) : [];
    if (targets.length === 0) {
      await report(assets.length, assets.length, 'done', '已取消');
      await serpent.ui.notify({ severity: 'info', title: '图片去重', message: '已取消，未移动任何图片。' });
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
      message: `已将 ${trashedCount} 张较模糊的重复图片移入回收站，可在回收站中恢复。`,
    });
}

exports.dispose = async function dispose() {
  for (const child of activeChildren) child.kill('SIGKILL');
  activeChildren.clear();
};
