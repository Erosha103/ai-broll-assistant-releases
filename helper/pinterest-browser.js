"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { ChromePipe } = require("./web-capture");
const { startGuardProxy } = require("./web-network-guard");

class PinterestError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "PinterestError";
    this.code = code;
    this.status = status;
  }
}

function pinIdentity(value) {
  try {
    const url = new URL(value);
    const match = /\/pin\/(?:[^/]*--)?(\d+)\/?$/.exec(url.pathname);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port && /(^|\.)pinterest\.(com|ru|co\.uk)$/.test(url.hostname) && match)
      return { id: match[1], url: "https://www.pinterest.com/pin/" + match[1] + "/" };
  } catch (_) {}
  return null;
}

function pinterestImage(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "i.pinimg.com" || url.username || url.password || url.port ||
        !/\.(jpe?g|png|webp)$/i.test(url.pathname)) return null;
    return { url: url.href, key: url.pathname.replace(/^\/(?:\d+x|originals)\//, "/") };
  } catch (_) { return null; }
}

// Accept 4:5 and taller source pictures; the panel's portrait frame is not
// evidence that an underlying landscape picture is portrait.
function isPortraitImage(width, height) {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 && width / height <= 0.8;
}
function waitForAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() { signal?.removeEventListener('abort', abort); resolve(); }
    function abort() { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason); }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
function transientBrowserError(error) {
  return ['WEB_TIMEOUT', 'WEB_BROWSER_EXIT', 'PINTEREST_BROWSER_FAILED'].includes(error?.code) ||
    error?.code === 'WEB_CDP_ERROR' && /context|session|target|closed|navigat/i.test(error.message || '');
}
function pinterestPage(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.port && /(^|\.)pinterest\.(com|ru|co\.uk)$/.test(url.hostname) ? url : null; }
  catch (_) { return null; }
}

function readPinterestPageState() {
  return { url: location.href, ready: document.readyState, hasBody: !!document.body,
    hasPins: !!document.querySelector('a[href*="/pin/"]') };
}

// Trusted DOM reader. The site supplies data only, never code or instructions.
function readPinterestResults() {
  const links = [...document.querySelectorAll('a[href*="/pin/"]')];
  const rows = [];
  const seen = new Set();
  let pendingImages = 0;
  for (const link of links) {
    const pinUrl = link.href;
    if (seen.has(pinUrl)) continue;
    const card = link.closest('[data-test-id="pin"]') || link.closest('[data-test-id="pinWrapper"]') || link;
    const image = card.querySelector("img");
    if (!image) continue;
    seen.add(pinUrl);
    const cardRect = card.getBoundingClientRect();
    const rect = cardRect.width && cardRect.height ? cardRect : image.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    if (!image.complete || !image.naturalWidth || !image.naturalHeight) {
      if (rect.top < innerHeight && rect.bottom > 0) pendingImages++;
      continue;
    }
    const thumbnailUrl = image.currentSrc || image.src;
    const sources = String(image.srcset || "").split(",").map(part => {
      const [url, size] = part.trim().split(/\s+/);
      return { url, width: parseInt(size, 10) || 0 };
    }).filter(value => value.url).sort((a, b) => b.width - a.width);
    rows.push({ pinUrl, title: String(image.alt || link.getAttribute("aria-label") || "Pinterest").slice(0, 240),
      thumbnailUrl, imageUrl: sources[0]?.url || thumbnailUrl, width: image.naturalWidth, height: image.naturalHeight });
    if (rows.length >= 80) break;
  }
  const login = [...document.querySelectorAll('button,a,[role="button"]')].some(element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && /^(Войти|Log in|Log In|Sign in)$/i.test(element.textContent.trim());
  });
  const text = String(document.body?.innerText || "").slice(0, 18000);
  return { url: location.href, rows, login, blocked: /captcha|verify you are human|подтвердите, что вы человек|проверка безопасности/i.test(text),
    pinLinks: links.length, images: document.images.length, loadedImages: [...document.images].filter(img => img.complete && img.naturalWidth).length,
    visibility: document.visibilityState, pendingImages,
    profileControl: !!document.querySelector('[data-test-id="header-profile"],[data-test-id="header-profile-link"],[aria-label="Your profile"],[aria-label="Ваш профиль"]'),
    loading: !!document.querySelector('[aria-label="Loading...."],[aria-label="Загрузка"]') };
}

function createPinterestBrowser({ profileDirectory, chromePath, spawnImpl = spawn, maxScrolls = 50, onDiagnostic,
  now = Date.now, pause = waitForAbort, pipeFactory = proc => new ChromePipe(proc) } = {}) {
  const profile = profileDirectory || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"),
    "AI-BRoll-Assistant", "pinterest", "chrome-profile");
  let cdp, proxy, sessionId, targetId, starting, headlessMode, busy = false, idleTimer;

  async function close() {
    clearTimeout(idleTimer);
    const current = cdp, currentProxy = proxy;
    cdp = null; proxy = null; sessionId = null; targetId = null; headlessMode = null;
    if (current) await current.close();
    if (currentProxy) await currentProxy.close();
  }

  function keepAlive() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { if (!busy) void close(); }, 30 * 60 * 1000);
    idleTimer.unref?.();
  }

  async function start(headless, signal) {
    if (cdp && cdp.proc.exitCode === null && !cdp.proc.killed && headlessMode === headless) { keepAlive(); return; }
    if (starting) return starting;
    starting = (async () => {
      await close();
      const executable = chromePath || process.env.AIBROLL_CHROME || [
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
      ].find(fs.existsSync);
      if (!executable || !fs.existsSync(executable))
        throw new PinterestError("PINTEREST_CHROME_MISSING", "Для Pinterest нужен установленный Google Chrome.", 503);
      if (!path.isAbsolute(profile)) throw new PinterestError("PINTEREST_PROFILE_INVALID", "Некорректный каталог профиля Pinterest.");
      await fsp.mkdir(profile, { recursive: true });
      if ((await fsp.lstat(profile)).isSymbolicLink()) throw new PinterestError("PINTEREST_PROFILE_INVALID", "Профиль Pinterest должен быть обычной папкой.");
      proxy = await startGuardProxy();
      const args = ["--remote-debugging-pipe", "--enable-automation", ...(headless ? ["--headless=new"] : ["--start-minimized"]), "--window-size=1280,900",
        "--user-data-dir=" + profile, "--proxy-server=http://127.0.0.1:" + proxy.port,
        "--proxy-bypass-list=<-loopback>", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--disable-quic", "--disable-extensions",
        "--no-first-run", "--no-default-browser-check", "about:blank"];
      cdp = pipeFactory(spawnImpl(executable, args, {
        stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: true, shell: false
      }));
      await command("Browser.getVersion", {}, { signal });
      await command("Browser.setDownloadBehavior", { behavior: "deny" }, { signal });
      headlessMode = headless;
      keepAlive();
    })().catch(async error => {
      onDiagnostic?.({ event: 'browser_start_failed', code: error.code, exitCode: cdp?.proc?.exitCode });
      await close();
      if (error instanceof PinterestError) throw error;
      throw new PinterestError("PINTEREST_BROWSER_FAILED", "Не удалось запустить браузер Pinterest. Закройте его отдельное окно и повторите подключение.", 503);
    }).finally(() => { starting = null; });
    return starting;
  }

  async function command(method, params, { signal, timeout = 5000, session = sessionId } = {}) {
    signal?.throwIfAborted();
    if (!cdp) throw new PinterestError('PINTEREST_BROWSER_FAILED', 'Браузер Pinterest недоступен.');
    let abort;
    try {
      const work = cdp.send(method, params, session, timeout);
      if (!signal) return await work;
      return await Promise.race([work, new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      })]);
    } catch (error) {
      if (signal?.aborted) { await close(); signal.throwIfAborted(); }
      throw error;
    } finally { if (abort) signal.removeEventListener('abort', abort); }
  }

  async function evaluate(expression, options) {
    const result = await command("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: false }, options);
    if (result.exceptionDetails) throw new PinterestError("PINTEREST_PAGE_FAILED", "Pinterest не дал прочитать результаты. Повторите поиск.");
    return result.result?.value;
  }

  async function navigate(url, { headless, signal, deadline, onRecovery, reset = false }) {
    const target = new URL(url), attempts = 2;
    if (reset) await close();
    for (let attempt = 1; attempt <= attempts && now() < deadline; attempt++) {
      signal?.throwIfAborted();
      try {
        await start(headless, signal);
        proxy.stats.bytes = 0;
        const browserOptions = { signal, session: null };
        const previousTarget = targetId;
        // Start the request when the tab is created. A stalled renderer command
        // on the previous tab can't block navigation or yield an old result.
        ({ targetId } = await command('Target.createTarget', { url }, browserOptions));
        if (previousTarget) await command('Target.closeTarget', { targetId: previousTarget }, browserOptions);
        ({ sessionId } = await command('Target.attachToTarget', { targetId, flatten: true }, browserOptions));
        await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, { signal });
        const attemptDeadline = Math.min(deadline, now() + (headless ? 28000 : 24000));
        while (now() < attemptDeadline) {
          signal?.throwIfAborted();
          let state;
          try {
            state = await evaluate('(' + readPinterestPageState.toString() + ')()',
              { signal, timeout: Math.min(2000, attemptDeadline - now()) });
          } catch (error) {
            signal?.throwIfAborted();
            if (!transientBrowserError(error) || error.code === 'WEB_BROWSER_EXIT') throw error;
            // Chrome replaces the execution context when navigation commits.
            // Retry the probe on the new document, not the whole browser.
            onDiagnostic?.({ event: 'navigation_probe_retry', attempt, code: error.code });
            await pause(350, signal);
            continue;
          }
          const page = pinterestPage(state?.url);
          const matches = page && (headless ? page.pathname === target.pathname && page.searchParams.get('q') === target.searchParams.get('q') : true);
          onDiagnostic?.({ event: 'navigation_state', attempt, matches: !!matches, ready: state?.ready,
            hasBody: !!state?.hasBody, hasPins: !!state?.hasPins, chromeError: state?.url?.startsWith('chrome-error:'), pagePath: page?.pathname || null });
          if (headless && page && /^\/login(?:\/|$)/.test(page.pathname))
            throw new PinterestError('PINTEREST_AUTH_REQUIRED', 'Войдите в Pinterest через кнопку в карточке, затем повторите поиск.', 401);
          if (matches && state.hasBody && (state.ready !== 'loading' || state.hasPins)) return;
          if (state?.url?.startsWith('chrome-error:')) break;
          await pause(350, signal);
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (!transientBrowserError(error)) throw error;
      }
      await close();
      if (attempt < attempts && now() < deadline) {
        onDiagnostic?.({ event: 'navigation_recovery', attempt });
        onRecovery?.({ attempt: attempt + 1 });
        await pause(350, signal);
      }
    }
    throw new PinterestError('PINTEREST_TEMPORARY_UNAVAILABLE', 'Pinterest не успел открыть страницу. Вход и предыдущая подборка сохранены. Повторите поиск чуть позже.', 503);
  }

  async function connect() {
    if (busy) throw new PinterestError("PINTEREST_BUSY", "Дождитесь окончания поиска Pinterest.");
    busy = true;
    try {
      await navigate('https://www.pinterest.com/login/', { headless: false, deadline: now() + 25000 });
      const { windowId } = await cdp.send("Browser.getWindowForTarget", { targetId });
      await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      await cdp.send("Page.bringToFront", {}, sessionId);
      return { opened: true, message: "Войдите в Pinterest в открывшемся Chrome. Затем вернитесь в панель и нажмите «Найти в Pinterest». Вход сохраняется для следующих запусков." };
    } finally { busy = false; keepAlive(); }
  }

  async function search({ query, excludeSources = [], excludeImageKeys = [], signal, onCandidates, onProgress, onRecovery } = {}) {
    if (busy) throw new PinterestError("PINTEREST_BUSY", "Дождитесь окончания поиска Pinterest.");
    if (typeof query !== "string" || !query.trim() || query.length > 300 || /[\x00-\x1f\x7f]/.test(query))
      throw new PinterestError("PINTEREST_QUERY_INVALID", "Введите тему для поиска в Pinterest.");
    signal?.throwIfAborted();
    busy = true;
    try {
      const deadline = now() + (onCandidates ? 120000 : 60000);
      const known = new Set(excludeSources.map(value => pinIdentity(value)?.id).filter(Boolean));
      const images = new Set(excludeImageKeys);
      const found = new Map(), observed = new Set();
      const url = new URL("https://www.pinterest.com/search/pins/");
      url.searchParams.set("q", query.trim());
      await navigate(url.href, { headless: true, signal, deadline, onRecovery });
      let recoveries = 0, loginSince = null;
      let scrolls = 0, lastScrollAt = now(), stableSince = now(), snapshot = '', lastScrollSeen = 0, stagnantScrolls = 0;
      while (now() < deadline && found.size < (onCandidates ? 240 : 24)) {
        try {
          signal?.throwIfAborted();
          const state = await evaluate("(" + readPinterestResults.toString() + ")()", { signal });
          onDiagnostic?.({ pinLinks: state?.pinLinks, images: state?.images, loadedImages: state?.loadedImages,
            visibility: state?.visibility, rows: state?.rows?.length || 0, scrolls, profileControl: !!state?.profileControl,
            login: !!state?.login, blocked: !!state?.blocked, loading: !!state?.loading });
          // Navigation can still expose the previous document for a few frames.
          if (state?.url === "about:blank") {
            if (now() - lastScrollAt > 10000) throw new PinterestError("PINTEREST_TEMPORARY_UNAVAILABLE", "Pinterest не загрузил страницу. Повторите поиск позже.", 503);
            await pause(350, signal);
            continue;
          }
          const documentUrl = pinterestPage(state?.url);
          if (!documentUrl)
            throw new PinterestError("PINTEREST_PAGE_FAILED", "Браузер вышел за пределы Pinterest. Откройте вход из панели.");
          if (state?.blocked) throw new PinterestError("PINTEREST_VERIFICATION_REQUIRED", "Pinterest просит проверку. Откройте браузер кнопкой «Войти в Pinterest» и завершите её вручную.");
          if (/^\/login(?:\/|$)/.test(documentUrl.pathname))
            throw new PinterestError("PINTEREST_AUTH_REQUIRED", "Нажмите «Войти в Pinterest» в карточке, завершите вход и повторите поиск.", 401);
          if (documentUrl.pathname !== "/search/pins/" || documentUrl.searchParams.get("q") !== query.trim()) {
            if (now() - lastScrollAt > 10000) throw new PinterestError("PINTEREST_PAGE_FAILED", "Pinterest не открыл нужную выдачу. Повторите поиск.");
            await pause(350, signal);
            continue;
          }
          // The sign-in control can flash before the persistent profile
          // loads. Re-read the same page without consuming pins or logging in.
          if (state?.login) {
            if (loginSince === null) loginSince = now();
            if (now() - loginSince >= 1400)
              throw new PinterestError("PINTEREST_AUTH_REQUIRED", "Нажмите «Войти в Pinterest» в карточке, завершите вход и повторите поиск.", 401);
            await pause(350, signal);
            continue;
          }
          loginSince = null;
          const batch = [];
          for (const row of state?.rows || []) {
            const pin = pinIdentity(row.pinUrl), thumbnail = pinterestImage(row.thumbnailUrl), image = pinterestImage(row.imageUrl);
            if (!pin || observed.has(pin.id)) continue;
            observed.add(pin.id);
            if (!thumbnail || !image || !isPortraitImage(row.width, row.height) || known.has(pin.id) || images.has(thumbnail.key) || images.has(image.key)) continue;
            const candidate = { pinId: pin.id, sourceUrl: pin.url, title: row.title, width: row.width, height: row.height,
              thumbnailUrl: thumbnail.url, imageUrl: image.url, imageKey: image.key };
            found.set(pin.id, candidate); images.add(image.key); batch.push(candidate);
          }
          if (batch.length && onCandidates && await onCandidates(batch) === true) break;
          onProgress?.({ scrolls, examined: observed.size, candidates: found.size });
          const currentSnapshot = (state?.rows || []).map(row => row.pinUrl).join('|') + ':' + (state?.pendingImages || 0);
          if (currentSnapshot !== snapshot) { snapshot = currentSnapshot; stableSince = now(); }
          // Pinterest virtualizes cards and loads their pictures lazily. Inspect
          // the settled viewport before advancing, including on the last scroll.
          const settled = now() - lastScrollAt >= 1200 && now() - stableSince >= 700 && !state?.pendingImages;
          if (settled || now() - lastScrollAt >= 10000) {
            if (scrolls >= maxScrolls || observed.size >= 600) break;
            stagnantScrolls = observed.size === lastScrollSeen ? stagnantScrolls + 1 : 0;
            lastScrollSeen = observed.size;
            if (stagnantScrolls >= 5) break;
            await evaluate("window.scrollBy(0,Math.round(innerHeight*0.85)); true", { signal });
            scrolls++; lastScrollAt = now(); stableSince = now();
          }
          await pause(350, signal);
        } catch (error) {
          signal?.throwIfAborted();
          if (!transientBrowserError(error)) throw error;
          if (++recoveries > 2 || now() >= deadline) {
            await close();
            throw new PinterestError('PINTEREST_TEMPORARY_UNAVAILABLE', 'Pinterest временно не отвечает. Уже найденные превью сохранены; повторите подбор позже.', 503);
          }
          onRecovery?.({ attempt: recoveries });
          await navigate(url.href, { headless: true, signal, deadline, onRecovery, reset: true });
          lastScrollAt = now(); stableSince = now(); snapshot = ''; stagnantScrolls = 0;
        }
      }
      return [...found.values()];
    } catch (error) {
      if (signal?.aborted) await close();
      throw error;
    } finally { busy = false; keepAlive(); }
  }
  return { search, connect, close };
}

module.exports = { createPinterestBrowser, PinterestError, pinIdentity, pinterestImage, isPortraitImage, readPinterestResults };
