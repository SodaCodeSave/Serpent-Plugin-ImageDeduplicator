'use strict';

const params = new URLSearchParams(location.search);
const pluginId = location.hostname;
const instanceId = params.get('instanceId') || decodeURIComponent(location.pathname.split('/')[1] || '');
const contributionId = params.get('contributionId') || 'dedup-preview';
const libraryId = params.get('libraryId') || '';
const content = document.getElementById('content');
const lens = document.getElementById('lens');
const lensGrid = document.getElementById('lens-grid');
const lensTitle = document.getElementById('lens-title');
const lensZoom = document.getElementById('lens-zoom');
const cursorDot = document.getElementById('cursor-dot');

const PANE_SIZE = 240;
const lensImageCache = new Map();
const selection = new Set();
let currentData = null;
let selectionCountNode = null;
let removeCountNode = null;
let freedBytesNode = null;
const cardNodes = [];
const lensState = {
  active: false,
  hoverImg: null,
  panes: [],
  rx: 0.5,
  ry: 0.5,
  zoom: 3,
  clientX: 0,
  clientY: 0,
};

function request(message) {
  window.parent.postMessage(message, '*');
}

function mediaUrl(assetId, kind) {
  const url = new URL(`serpent-plugin://${pluginId}/${encodeURIComponent(instanceId)}/__library-media__/${kind}/${encodeURIComponent(assetId)}`);
  url.searchParams.set('libraryId', libraryId);
  url.searchParams.set('contributionId', contributionId);
  return url.toString();
}

function create(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createImage(assetId, kinds, alt) {
  const img = create('img');
  img.alt = alt;
  let index = 0;
  img.addEventListener('error', () => {
    index += 1;
    if (index < kinds.length) img.src = mediaUrl(assetId, kinds[index]);
    else img.replaceWith(create('span', '', '图片加载失败'));
  });
  img.src = mediaUrl(assetId, kinds[0]);
  return img;
}

function lensImage(assetId, name) {
  if (lensImageCache.has(assetId)) return lensImageCache.get(assetId);
  const img = create('img');
  img.alt = name;
  const kinds = ['source', 'preview', 'thumbnail'];
  let index = 0;
  img.addEventListener('error', () => {
    index += 1;
    if (index < kinds.length) img.src = mediaUrl(assetId, kinds[index]);
    else img.removeAttribute('src');
  });
  img.addEventListener('load', () => {
    if (lensState.active) positionLens();
  });
  img.src = mediaUrl(assetId, kinds[0]);
  lensImageCache.set(assetId, img);
  return img;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return value + ' B';
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
  return (value / (1024 * 1024)).toFixed(2) + ' MB';
}

function itemDetail(item) {
  return item.width + '×' + item.height + ' · ' + item.score + ' 分 · 锐度 '
    + Math.round(item.sharpness) + ' · ' + formatBytes(item.byteSize);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function imageBox(img) {
  const rect = img.getBoundingClientRect();
  const nw = img.naturalWidth || rect.width;
  const nh = img.naturalHeight || rect.height;
  if (nw <= 0 || nh <= 0 || rect.width <= 0 || rect.height <= 0) return null;
  const scale = Math.min(rect.width / nw, rect.height / nh);
  const width = nw * scale;
  const height = nh * scale;
  return {
    left: rect.left + (rect.width - width) / 2,
    top: rect.top + (rect.height - height) / 2,
    width,
    height,
  };
}

function positionPane(node, rx, ry) {
  const img = node.querySelector('img');
  if (!img) return;
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  if (!nw || !nh) return;
  const drawWidth = nw * lensState.zoom;
  const drawHeight = nh * lensState.zoom;
  img.style.width = drawWidth + 'px';
  img.style.height = drawHeight + 'px';
  img.style.transform = `translate(${PANE_SIZE / 2 - rx * drawWidth}px, ${PANE_SIZE / 2 - ry * drawHeight}px)`;
}

function positionLens() {
  if (!lensState.active) return;
  const box = lensState.hoverImg ? imageBox(lensState.hoverImg) : null;
  if (box) {
    lensState.rx = clamp((lensState.clientX - box.left) / box.width, 0, 1);
    lensState.ry = clamp((lensState.clientY - box.top) / box.height, 0, 1);
  }
  for (const pane of lensState.panes) positionPane(pane, lensState.rx, lensState.ry);
  lensZoom.textContent = '放大 ' + lensState.zoom.toFixed(1) + '× · 滚轮调倍率';

  const width = lens.offsetWidth || PANE_SIZE * 2 + 18;
  const height = lens.offsetHeight || PANE_SIZE + 32;
  let left = lensState.clientX + 20;
  if (left + width + 8 > window.innerWidth) left = lensState.clientX - width - 20;
  let top = lensState.clientY + 20;
  if (top + height + 8 > window.innerHeight) top = lensState.clientY - height - 20;
  lens.style.left = clamp(left, 8, Math.max(8, window.innerWidth - width - 8)) + 'px';
  lens.style.top = clamp(top, 8, Math.max(8, window.innerHeight - height - 8)) + 'px';
  cursorDot.style.left = lensState.clientX + 'px';
  cursorDot.style.top = lensState.clientY + 'px';
}

function hideLens() {
  lensState.active = false;
  lensState.hoverImg = null;
  lensState.panes = [];
  lens.classList.remove('active');
  cursorDot.classList.remove('active');
}

function showLens(thumb, item, group, event) {
  const keep = group.items.find((entry) => entry.keep) || group.items[0];
  const alternate = group.items.find((entry) => !entry.keep) || keep;
  const pair = item.keep ? [keep, alternate] : [keep, item];
  const roles = item.keep ? ['保留', '组内待删'] : ['保留', '移入回收站'];

  lensTitle.textContent = pair[0].name + '  /  ' + pair[1].name;
  lensState.panes = pair.map((entry, index) => {
    const pane = create('div', 'lens-pane');
    pane.append(create('span', 'lens-tag', roles[index]));
    pane.append(lensImage(entry.assetId, entry.name));
    return pane;
  });
  lensGrid.replaceChildren(...lensState.panes);
  lensState.hoverImg = thumb.querySelector('img');
  lensState.clientX = event.clientX;
  lensState.clientY = event.clientY;
  lensState.active = true;
  lens.classList.add('active');
  cursorDot.classList.add('active');
  positionLens();
}

function renderCard(item, group) {
  const card = create('div', 'card ' + (item.keep ? 'keep' : 'drop'));
  const checkLabel = create('label', 'card-check');
  const check = create('input');
  check.type = 'checkbox';
  check.checked = selection.has(item.assetId);
  check.addEventListener('change', () => {
    if (check.checked) selection.add(item.assetId);
    else selection.delete(item.assetId);
    updateSelection();
  });
  checkLabel.append(check, create('span', '', '纳入本次处理'));
  const thumb = create('div', 'thumb');
  thumb.append(createImage(item.assetId, ['thumbnail', 'preview', 'source'], item.name));
  const meta = create('div', 'meta');
  const line = create('div', 'line');
  line.append(create('span', 'badge', item.keep ? '保留' : '移入回收站'));
  line.append(create('span', '', item.keep ? '' : item.exact ? '完全相同（SHA-256）' : '距离 ' + item.hamming));
  const name = create('div', 'name', item.name);
  name.title = item.name;
  meta.append(name, line, create('div', 'line', item.width + '×' + item.height + ' · ' + item.score + ' 分'));
  meta.append(create('div', 'line', '锐度 ' + Math.round(item.sharpness) + ' · ' + formatBytes(item.byteSize)));
  card.append(checkLabel, thumb, meta);
  thumb.addEventListener('mouseenter', (event) => showLens(thumb, item, group, event));
  thumb.addEventListener('mouseleave', hideLens);
  cardNodes.push({ card, check, item });
  return card;
}

function updateSelection() {
  let total = 0;
  let removeCount = 0;
  let freedBytes = 0;
  for (const { card, check, item } of cardNodes) {
    const checked = selection.has(item.assetId);
    check.checked = checked;
    card.classList.toggle('unchecked', !checked);
    total += 1;
  }
  for (const group of currentData ? currentData.groups : []) {
    const keep = group.items.find((item) => item.keep) || group.items[0];
    if (!keep || !selection.has(keep.assetId)) continue;
    for (const item of group.items) {
      if (item === keep || !selection.has(item.assetId)) continue;
      removeCount += 1;
      freedBytes += Number(item.byteSize) || 0;
    }
  }
  if (selectionCountNode) selectionCountNode.textContent = '已勾选 ' + selection.size + ' / ' + total + ' 张';
  if (removeCountNode) removeCountNode.textContent = String(removeCount);
  if (freedBytesNode) freedBytesNode.textContent = formatBytes(freedBytes);
}

function render(data) {
  hideLens();
  lensImageCache.clear();
  selection.clear();
  cardNodes.length = 0;
  currentData = data;
  if (!data || !Array.isArray(data.groups) || data.groups.length === 0) {
    content.replaceChildren(create('div', 'error-box', '没有可显示的重复分组。'));
    return;
  }
  for (const group of data.groups) {
    for (const item of group.items) selection.add(item.assetId);
  }
  const summary = create('div', 'summary');
  summary.append(create('strong', '', '发现 ' + data.groups.length + ' 组重复'));
  const stats = create('span');
  stats.append('已分析 ' + data.summary.analyzed + ' 张 · 跳过 ' + data.summary.skipped + ' 张 · 将移入回收站 ');
  removeCountNode = create('strong', '', '0');
  stats.append(removeCountNode, ' 张 · 预计释放 ');
  freedBytesNode = create('strong', '', '0 B');
  stats.append(freedBytesNode);
  summary.append(stats);
  if (typeof data.summary.cacheHits === 'number') {
    summary.append(create('span', '', '缓存命中 ' + data.summary.cacheHits + ' 张 · 完全重复复用 '
      + data.summary.exactReuses + ' 张 · 实际解码 ' + data.summary.decoded + ' 张'
      + (data.summary.exactOnly ? ' · 仅完全重复模式' : '')
      + (!data.summary.cacheAvailable ? ' · 未启用持久缓存' : !data.summary.cacheSaved ? ' · 缓存写入失败' : '')));
  }

  const bar = create('div', 'selection-bar');
  const selectAll = create('button', '', '全选');
  selectAll.type = 'button';
  selectAll.addEventListener('click', () => {
    for (const { item } of cardNodes) selection.add(item.assetId);
    updateSelection();
  });
  const invert = create('button', '', '反选');
  invert.type = 'button';
  invert.addEventListener('click', () => {
    for (const { item } of cardNodes) {
      if (selection.has(item.assetId)) selection.delete(item.assetId);
      else selection.add(item.assetId);
    }
    updateSelection();
  });
  selectionCountNode = create('span', '', '');
  bar.append(selectAll, invert, selectionCountNode);

  content.replaceChildren(summary, bar);
  content.append(create('p', 'hint', '每张图可单独勾选或取消勾选；每组保留最清晰 1 张，取消勾选某张即可保住它。'
    + '鼠标悬浮任意图片，光标处会浮出双图放大镜同步显示「保留」与「待删」的同一位置，滚轮可调节倍率。'
    + '点击宿主窗口底部的「提交」确认移入回收站，「取消」不改变任何图片。'));

  for (const [index, group] of data.groups.entries()) {
    const section = create('div', 'group');
    const head = create('div', 'group-head');
    head.append(create('span', '', '第 ' + (index + 1) + ' 组'));
    head.append(create('small', '', group.items.length + ' 张 · 保留最清晰 1 张'));
    const cards = create('div', 'cards');
    for (const item of group.items) cards.append(renderCard(item, group));
    section.append(head, cards);
    content.append(section);
  }
  if (data.truncated) {
    content.append(create('p', 'hint', '预览达到展示数量上限；仅勾选并展示的图片会被处理。'));
  }
  updateSelection();
  reportSize();
}

function reportSize() {
  const width = Math.max(640, Math.min(document.documentElement.scrollWidth, 1600));
  const height = Math.max(360, Math.min(document.documentElement.scrollHeight, 4000));
  request({ type: 'plugin-ui.dialog-content-size', width, height });
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  if (event.origin !== 'null' && !event.origin.startsWith('serpent-plugin://')) return;
  const message = event.data;
  if (!message || typeof message !== 'object') return;

  if (message.type === 'plugin-ui.theme-changed') {
    for (const [name, value] of Object.entries(message.tokens || {})) {
      document.documentElement.style.setProperty('--serpent-' + name.slice(2), value);
    }
    return;
  }
  if (message.type === 'plugin-ui.dialog-payload') {
    const payload = message.payload;
    if (payload && Array.isArray(payload.groups)) render(payload);
    else content.replaceChildren(create('div', 'error-box', '预览数据为空或格式不正确。'));
    return;
  }
  if (message.type === 'plugin-ui.dialog-request-submit') {
    hideLens();
    request({
      type: 'plugin-ui.dialog-complete',
      result: { confirmed: true, selectedIds: [...selection] },
    });
  }
  if (message.type === 'plugin-ui.dialog-cancelled') {
    hideLens();
  }
});

document.addEventListener('mousemove', (event) => {
  if (!lensState.active) return;
  lensState.clientX = event.clientX;
  lensState.clientY = event.clientY;
  positionLens();
});
document.addEventListener('wheel', (event) => {
  if (!lensState.active) return;
  event.preventDefault();
  const delta = event.deltaY < 0 ? 0.5 : -0.5;
  lensState.zoom = clamp(Math.round((lensState.zoom + delta) * 2) / 2, 1.5, 8);
  positionLens();
}, { passive: false });
window.addEventListener('scroll', hideLens, true);
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && lensState.active) hideLens();
}, true);

request({
  type: 'plugin-ui.ready',
  contributionId,
  instanceId,
  viewType: 'dialog',
});
