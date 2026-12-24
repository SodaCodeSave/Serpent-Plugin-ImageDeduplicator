'use strict';

// Keep the existing greedy grouping and clarity order, but parse each hash only
// once. Two 32-bit popcounts replace millions of BigInt parses on large libraries.
function hashWords(hex) {
  return [parseInt(hex.slice(0, 8), 16) >>> 0, parseInt(hex.slice(8), 16) >>> 0];
}
function popcount32(value) {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
function distanceWords(left, right) {
  return popcount32(left[0] ^ right[0]) + popcount32(left[1] ^ right[1]);
}
function hammingDistance(left, right) {
  return distanceWords(hashWords(left), hashWords(right));
}
function compareClarity(left, right) {
  if (left.pixels !== right.pixels) return right.pixels - left.pixels;
  if (left.sharpness !== right.sharpness) return right.sharpness - left.sharpness;
  return right.byteSize - left.byteSize;
}
function groupDuplicates(features, threshold, exactOnly = false) {
  const sorted = [...features].sort(compareClarity);
  const groups = [];
  const exactMatches = new Map();
  const leaders = [];
  for (const item of sorted) {
    let target = exactMatches.get(item.digest);
    if (!target && !exactOnly) {
      const words = hashWords(item.hash);
      const candidate = leaders.find(leader => distanceWords(leader.words, words) <= threshold);
      if (candidate) target = candidate.group;
      else {
        target = [];
        groups.push(target);
        leaders.push({ words, group: target });
      }
    }
    if (!target) {
      target = [];
      groups.push(target);
    }
    target.push(item);
    if (item.digest) exactMatches.set(item.digest, target);
  }
  return groups.filter(group => group.length > 1);
}
module.exports = { hammingDistance, compareClarity, groupDuplicates };
