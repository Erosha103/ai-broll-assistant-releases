"use strict";

// Search only stock metadata. Downloading a video requires a separate,
// explicitly approved operation.
const MAX_QUERIES = 3;
const MAX_ITEMS = 5;
// Keep a bounded pool for "find other" without making another provider call
// for every page of the same Magnific response.
const MAX_POOL_ITEMS = 40;
const CACHE_ENTRIES = 32;
const CACHE_TTL_MS = 10 * 60 * 1000;

function abortIfRequested(signal) {
  if (signal && signal.aborted) {
    const error = new Error("Поиск видеоматериалов отменён.");
    error.name = "AbortError";
    throw error;
  }
}

function normalizedQueries(queries) {
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new TypeError("Передайте хотя бы один поисковый запрос.");
  }
  const result = [];
  const seen = new Set();
  for (const value of queries) {
    if (typeof value !== "string") {
      throw new TypeError("Поисковый запрос должен быть строкой.");
    }
    const term = value.trim().replace(/\s+/g, " ");
    if (!term || term.length > 200) {
      throw new TypeError("Поисковый запрос должен содержать от 1 до 200 символов.");
    }
    const key = term.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ term, key });
    }
    if (result.length === MAX_QUERIES) break;
  }
  return result;
}

function mediaIdentity(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.pathname === "/") return null;
    // Signed preview URLs may differ only by an expiring query string.
    return url.origin + url.pathname;
  } catch (_) { return null; }
}

function titleTokens(value) {
  if (typeof value !== "string") return [];
  return [...new Set(value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])]
    .filter(token => !["a", "an", "and", "at", "by", "for", "from", "in", "of", "on", "out", "the", "to", "with"].includes(token));
}

function nearIdenticalTitle(first, second) {
  const left = titleTokens(first);
  const right = titleTokens(second);
  // Short stock titles such as "Video 17" are too generic to compare safely.
  if (left.length < 4 || right.length < 4) return false;
  const rightSet = new Set(right);
  const shared = left.filter(token => rightSet.has(token)).length;
  return shared >= 4 && 2 * shared / (left.length + right.length) >= 0.8;
}

function nearIdenticalItem(first, second) {
  for (const field of ["previewUrl", "thumbnailUrl", "sourceUrl"]) {
    const left = mediaIdentity(first[field]);
    if (left && left === mediaIdentity(second[field])) return true;
  }
  return nearIdenticalTitle(first.name, second.name);
}

function limitItems(items, maxItems) {
  if (!Array.isArray(items)) {
    throw new TypeError("Поиск Magnific вернул неожиданный формат результатов.");
  }
  const result = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || !Number.isSafeInteger(item.id) || item.id < 1 || seen.has(item.id)) continue;
    seen.add(item.id);
    if (result.some(previous => nearIdenticalItem(previous, item))) continue;
    result.push({ ...item });
    if (result.length === maxItems) break;
  }
  return result;
}

function readCache(cache, key) {
  if (!cache || !cache.has(key)) return null;
  const entry = cache.get(key);
  if (!entry || !Array.isArray(entry.items) || entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  // Refresh the insertion order to keep recently used entries in the bounded cache.
  cache.delete(key);
  cache.set(key, entry);
  return entry.items.map(item => ({ ...item }));
}

function writeCache(cache, key, items) {
  if (!cache) return;
  cache.delete(key);
  cache.set(key, { items: items.map(item => ({ ...item })), expiresAt: Date.now() + CACHE_TTL_MS });
  while (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value);
}

async function searchCandidates({ queries, search, maxItems = MAX_ITEMS, signal, cache,
  excludeItems = [] }) {
  if (typeof search !== "function") throw new TypeError("Не передана функция поиска Magnific.");
  if (!Number.isSafeInteger(maxItems) || maxItems < 1) {
    throw new TypeError("Число результатов должно быть целым и положительным.");
  }
  if (cache && !(cache instanceof Map)) throw new TypeError("Кэш поиска должен быть Map.");
  if (!Array.isArray(excludeItems) || excludeItems.length > MAX_ITEMS) {
    throw new TypeError("Список предыдущих результатов поиска некорректен.");
  }
  const limit = Math.min(maxItems, MAX_ITEMS);
  const terms = normalizedQueries(queries);
  const attemptedQueries = [];

  for (const { term, key } of terms) {
    abortIfRequested(signal);
    attemptedQueries.push(term);
    let items = readCache(cache, key);
    if (items === null) {
      const response = await search(term, signal);
      abortIfRequested(signal);
      items = limitItems(response && response.items, MAX_POOL_ITEMS);
      writeCache(cache, key, items);
    }
    const fresh = items.filter(item => !excludeItems.some(previous =>
      previous && (previous.id === item.id || nearIdenticalItem(previous, item))));
    if (fresh.length > 0) {
      return { items: fresh.slice(0, limit), queryUsed: term, attemptedQueries, status: "found" };
    }
  }
  return { items: [], queryUsed: null, attemptedQueries, status: "empty" };
}

module.exports = { searchCandidates };
