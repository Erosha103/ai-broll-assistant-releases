"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const assetsDefault = require("./photo-assets");
const { inspectPng } = require("./codex-images");
const { runProcess } = require("./broll-crop-preview");
const { createPinterestBrowser, PinterestError, pinIdentity, pinterestImage, isPortraitImage } = require("./pinterest-browser");

const isPinterestPreview = asset => asset?.provider === "pinterest" && asset.kind === "pinterest-preview";
const digest = data => crypto.createHash("sha256").update(data).digest("hex");

function similarFingerprint(a, b) {
  if (!/^[a-f0-9]{16}$/.test(a || "") || !/^[a-f0-9]{16}$/.test(b || "")) return false;
  let difference = BigInt("0x" + a) ^ BigInt("0x" + b), bits = 0;
  while (difference) { difference &= difference - 1n; bits++; }
  return bits <= 5;
}

function createPinterestPhotoService({ browser = createPinterestBrowser(), generatedService, assets = assetsDefault,
  cacheDirectory, run = runProcess, ffmpegPath = process.env.AIBROLL_FFMPEG || "ffmpeg" } = {}) {
  const cache = cacheDirectory || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"),
    "AI-BRoll-Assistant", "pinterest", "previews");
  let busy = false;

  function checkCandidate(candidate) {
    const pin = pinIdentity(candidate?.sourceUrl), image = pinterestImage(candidate?.imageUrl);
    if (!isPinterestPreview(candidate) || !pin || !image || pin.id !== candidate.pinId ||
        candidate.variantId !== "pinterest-" + pin.id || image.key !== candidate.imageKey ||
        !/^[a-f0-9]{64}$/.test(candidate.sha256 || ""))
      throw new PinterestError("PINTEREST_CANDIDATE_INVALID", "Этот вариант Pinterest больше недоступен. Замените подборку.");
    return candidate;
  }

  async function readPreview(candidate) {
    checkCandidate(candidate);
    const file = path.join(cache, candidate.sha256 + ".png");
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) throw new PinterestError("PINTEREST_PREVIEW_INVALID", "Превью изменилось. Повторите поиск.");
    const bytes = await fs.readFile(file);
    const dimensions = inspectPng(bytes);
    if (digest(bytes) !== candidate.sha256 || Math.max(dimensions.width, dimensions.height) > 768)
      throw new PinterestError("PINTEREST_PREVIEW_INVALID", "Превью изменилось. Повторите поиск.");
    return { dataUrl: "data:image/png;base64," + bytes.toString("base64"), ...dimensions };
  }

  async function prepare({ suggestion, projectFile, mode, excludeSources = [], pinterestHistory = {}, signal, onStage, ...options }) {
    if (mode === "generate" || suggestion.materialType === "imageGeneration")
      return generatedService.prepare({ suggestion, projectFile, mode: "generate", excludeSources, signal, onStage, ...options });
    if (busy) throw new PinterestError("PINTEREST_BUSY", "Дождитесь окончания текущего поиска Pinterest.");
    const sources = [...new Set([...excludeSources, ...(pinterestHistory.sources || [])])];
    if (sources.length >= 2000) throw new PinterestError("PINTEREST_HISTORY_FULL", "Для этой карточки уже просмотрено 2000 пинов. Создайте новую карточку с другой темой.");
    const query = String(suggestion.sourceQuery || suggestion.searchQueries?.[0] || suggestion.visualDescription || "").trim().slice(0, 240);
    busy = true;
    try {
      const variants = [], fingerprints = [...(pinterestHistory.fingerprints || [])];
      const previewDeadline = Date.now() + 120000, examined = new Set();
      let networkFailures = 0, interrupted = false, failedNetwork = false;
      const imageKeys = new Set(pinterestHistory.imageKeys || []), pins = new Set(sources.map(value => pinIdentity(value)?.id));
      await fs.mkdir(cache, { recursive: true });
      if ((await fs.lstat(cache)).isSymbolicLink()) throw new PinterestError("PINTEREST_CACHE_INVALID", "Папка превью Pinterest должна быть обычной папкой.");
      async function consume(rows) {
        for (const row of rows || []) {
          signal?.throwIfAborted();
          if (variants.length === 4) return true;
          if (Date.now() >= previewDeadline) { interrupted = true; break; }
          const pin = pinIdentity(row.sourceUrl), image = pinterestImage(row.imageUrl), thumbnail = pinterestImage(row.thumbnailUrl);
          if (!pin || !image || !thumbnail || examined.has(pin.id) || pins.has(pin.id) || imageKeys.has(image.key)) continue;
          examined.add(pin.id);
          if (row.width && row.height && !isPortraitImage(row.width, row.height)) continue;
          onStage?.({ stage: "PINTEREST_PREVIEW", message: "Проверяем вертикальное превью. Найдено " + variants.length + " из 4…" });
          try {
            const reply = await assets.fetchPublic(thumbnail.url, { signal, maxBytes: 4 * 1024 * 1024,
              timeoutMs: Math.min(15000, Math.max(1, previewDeadline - Date.now())) });
            networkFailures = 0;
            if (!["image/jpeg", "image/png", "image/webp"].includes(assets.imageMime(reply.data))) continue;
            const sourcePath = path.join(cache, digest(reply.data) + ".source");
            try { await fs.writeFile(sourcePath, reply.data, { flag: "wx" }); }
            catch (error) { if (error.code !== "EEXIST") throw error; }
            if ((await fs.lstat(sourcePath)).isSymbolicLink() || digest(await fs.readFile(sourcePath)) !== digest(reply.data)) continue;
            const meta = await assets.probeImage(sourcePath, { signal });
            if (!isPortraitImage(meta.width, meta.height)) continue;
            const scale = Math.min(1, 768 / Math.max(meta.width, meta.height));
            const resized = await run(ffmpegPath, ["-v", "error", "-i", sourcePath, "-frames:v", "1", "-vf",
              "scale=" + Math.max(1, Math.round(meta.width * scale)) + ":" + Math.max(1, Math.round(meta.height * scale)), "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
            { signal, timeoutMs: 15000, maxStdoutBytes: 4 * 1024 * 1024 });
            if (resized.code !== 0) continue;
            const dimensions = inspectPng(resized.stdout);
            if (!isPortraitImage(dimensions.width, dimensions.height)) continue;
            const fingerprintResult = await run(ffmpegPath, ["-v", "error", "-i", sourcePath, "-frames:v", "1", "-vf",
              "scale=9:8,format=gray", "-f", "rawvideo", "pipe:1"],
            { signal, timeoutMs: 15000, maxStdoutBytes: 4096 });
            if (fingerprintResult.code !== 0 || fingerprintResult.stdout.length !== 72) continue;
            let bits = 0n;
            for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++)
              bits = (bits << 1n) | (fingerprintResult.stdout[y * 9 + x] > fingerprintResult.stdout[y * 9 + x + 1] ? 1n : 0n);
            const fingerprint = bits.toString(16).padStart(16, "0");
            if (fingerprints.some(value => similarFingerprint(value, fingerprint))) continue;
            const sha256 = digest(resized.stdout);
            if ((options.excludeHashes || []).includes(sha256)) continue;
            const file = path.join(cache, sha256 + ".png");
            try { await fs.writeFile(file, resized.stdout, { flag: "wx" }); }
            catch (error) { if (error.code !== "EEXIST") throw error; }
            const candidate = { kind: "pinterest-preview", provider: "pinterest", variantId: "pinterest-" + pin.id,
              pinId: pin.id, sourceUrl: pin.url, sourceLabel: "Pinterest", title: String(row.title || "Pinterest").slice(0, 240),
              thumbnailUrl: thumbnail.url, imageUrl: image.url, imageKey: image.key, fingerprint, sha256, ...dimensions,
              generated: false, reason: "Найдено по запросу «" + query + "». Просмотрите изображение перед выбором." };
            await readPreview(candidate);
            variants.push(candidate); pins.add(pin.id); imageKeys.add(image.key); fingerprints.push(fingerprint);
            if (variants.length === 4) break;
          } catch (error) {
            signal?.throwIfAborted();
            if (["ENOENT", "PREVIEW_TOOL_UNAVAILABLE"].includes(error.code)) throw new PinterestError("PINTEREST_FFMPEG_MISSING", "Для подготовки превью нужны FFmpeg и FFprobe. Проверьте установку Helper.", 503);
            if (["IMAGE_SOURCE_RATE_LIMIT", "PINTEREST_CACHE_INVALID"].includes(error.code)) throw error;
            if (["IMAGE_TIMEOUT", "IMAGE_NETWORK_ERROR"].includes(error.code)) {
              failedNetwork = true;
              if (++networkFailures >= 4 && !variants.length) throw error;
            }
            // A broken image is a failed candidate, never a reason to repeat a previous pin.
          }
        }
        return variants.length === 4 || interrupted;
      }
      const progress = () => onStage?.({ stage: "PINTEREST_SEARCH",
        message: "Ищем вертикальные изображения в Pinterest. Найдено " + variants.length + " из 4; просматриваем выдачу дальше…" });
      progress();
      let rows = [];
      try {
        rows = await browser.search({ query, excludeSources: sources,
          excludeImageKeys: pinterestHistory.imageKeys || [], signal, onCandidates: consume, onProgress: progress,
          onRecovery: () => onStage?.({ stage: 'PINTEREST_RECOVERY', message: 'Pinterest отвечает медленно. Восстанавливаем браузер; найдено ' + variants.length + ' из 4…' }) });
      } catch (error) {
        if (error.code !== 'PINTEREST_TEMPORARY_UNAVAILABLE' || !variants.length || signal?.aborted) throw error;
        interrupted = true;
      }
      // Also support search adapters returning a batch; the production browser
      // streams each viewport and stops only when consume has four usable PNGs.
      if (variants.length < 4 && !interrupted) await consume(rows);
      return { variants, candidatesOnly: true, searchedSources: variants.map(value => value.sourceUrl),
        pinterestHistory: { sources: variants.map(value => value.sourceUrl), imageKeys: variants.map(value => value.imageKey),
          fingerprints: variants.map(value => value.fingerprint) },
        message: variants.length ? "Pinterest — " + variants.length + " из 4 новых вертикальных вариантов. Выберите изображение и скачайте его в проект." +
          (variants.length < 4 && (interrupted || failedNetwork) ? " Часть превью не загрузилась вовремя. Можно повторно заменить варианты." : "")
          : "Новых отличающихся вертикальных изображений по этой теме не найдено. Измените запрос и повторите поиск." };
    } finally { busy = false; }
  }

  async function download({ candidate, projectFile, signal, onStage }) {
    checkCandidate(candidate);
    if (!isPortraitImage(candidate.width, candidate.height))
      throw new PinterestError("PINTEREST_PORTRAIT_REQUIRED", "Нужен вертикальный исходник. Замените варианты Pinterest.");
    await readPreview(candidate);
    signal?.throwIfAborted();
    onStage?.({ stage: "PINTEREST_DOWNLOAD", message: "Скачиваем выбранное изображение в проект…" });
    const reply = await assets.fetchPublic(candidate.imageUrl, { signal });
    const mime = assets.imageMime(reply.data), ext = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" }[mime];
    if (!ext || reply.mime !== mime) throw new PinterestError("PINTEREST_IMAGE_INVALID", "Pinterest вернул неподдерживаемый файл. Выберите другой вариант.");
    const root = await assets.projectAssets(projectFile), originalDir = path.join(root, "originals");
    await fs.mkdir(originalDir, { recursive: true });
    if ((await fs.lstat(originalDir)).isSymbolicLink()) throw new PinterestError("IMAGE_PATH_INVALID", "Папка изображений должна быть обычной папкой.");
    const sha256 = digest(reply.data), file = path.join(originalDir, sha256 + ext);
    try { await fs.writeFile(file, reply.data, { flag: "wx" }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if ((await fs.lstat(file)).isSymbolicLink() || digest(await fs.readFile(file)) !== sha256)
      throw new PinterestError("IMAGE_ASSET_CHANGED", "Скачанное изображение изменилось.");
    const dimensions = await assets.probeImage(file, { signal });
    if (!isPortraitImage(dimensions.width, dimensions.height))
      throw new PinterestError("PINTEREST_PORTRAIT_REQUIRED", "Оригинал оказался горизонтальным или квадратным. Выберите другой вертикальный вариант.");
    onStage?.({ stage: "IMAGE_FRAMING", message: "Подготавливаем выбранное изображение для AE…" });
    // Keep the full picture selected by the editor. Use the established portrait fit.
    const final = await assets.preparePortrait({ sourcePath: file, projectFile, signal, framing: "fit" });
    await assets.verifyPhotoAsset(final, projectFile);
    return { ...final, provider: "pinterest", pinId: candidate.pinId, sourceUrl: candidate.sourceUrl,
      sourceLabel: "Pinterest", generated: false, reason: candidate.reason,
      original: { path: file, sha256, ...dimensions, mime },
      rights: { status: "not_provided", sourceUrl: candidate.sourceUrl },
      warning: [final.warning, "Источник — Pinterest. Сведения о лицензии не предоставлены."].filter(Boolean).join(" ") };
  }

  return { prepare, download, preview: readPreview, verifyCandidate: async candidate => { await readPreview(candidate); return true; },
    connect: () => browser.connect(), close: () => browser.close() };
}

module.exports = { createPinterestPhotoService, isPinterestPreview, similarFingerprint };
