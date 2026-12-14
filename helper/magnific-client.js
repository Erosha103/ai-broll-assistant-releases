"use strict";

// Only the local Node process imports this module. Keep the API key in its
// environment; never return it to the CEP panel or pass it to ExtendScript.
const API_ORIGIN = "https://api.magnific.com";

class MagnificApiError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = "MagnificApiError";
    this.code = code;
    this.status = status;
  }
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new MagnificApiError("INVALID_INPUT", `${field} должен быть целым числом больше нуля.`, 400);
  }
  return number;
}

function readProviderMessage(body) {
  if (!body || typeof body !== "object") return "";
  const candidates = [body.message, body.error?.message, body.error, body.detail];
  for (const value of candidates) {
    if (typeof value === "string" && value.length && value.length <= 300) return value;
  }
  return "";
}

function classifyHttpError(status, providerMessage) {
  const suffix = providerMessage ? ` (${providerMessage})` : "";
  if (status === 401 || status === 403) {
    return new MagnificApiError("AUTH_ERROR", `Magnific отклонил API-ключ или доступ.${suffix}`, status);
  }
  if (status === 402) {
    return new MagnificApiError("PAYMENT_REQUIRED", `Magnific сообщил о проблеме с оплатой или кредитами.${suffix}`, status);
  }
  if (status === 429) {
    return new MagnificApiError("RATE_LIMIT", `Magnific ограничил число запросов. Повторите позже.${suffix}`, status);
  }
  if (status === 404) {
    return new MagnificApiError("NOT_FOUND", `Видео не найдено в Magnific.${suffix}`, status);
  }
  return new MagnificApiError("MAGNIFIC_HTTP_ERROR", `Magnific вернул HTTP ${status}.${suffix}`, status);
}

function createMagnificClient(options) {
  const apiKey = options && options.apiKey;
  const fetchImpl = (options && options.fetchImpl) || globalThis.fetch;
  const timeoutMs = (options && options.timeoutMs) || 20000;
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    throw new MagnificApiError("MISSING_API_KEY", "Задайте MAGNIFIC_API_KEY в окружении локального помощника.", 503);
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("Требуется Node.js 20 или новее (глобальный fetch). ");
  }

  async function requestJson(pathname, params, externalSignal) {
    const url = new URL(pathname, API_ORIGIN);
    if (params) {
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: {
          "x-magnific-api-key": apiKey,
          "Accept": "application/json"
        },
        signal: externalSignal
          ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
        redirect: "error"
      });
    } catch (error) {
      if (externalSignal && externalSignal.aborted) {
        const cancelled = new Error("Поиск Magnific отменён пользователем.");
        cancelled.name = "AbortError";
        throw cancelled;
      }
      const reason = error && error.name === "TimeoutError" ? "Превышено время ожидания Magnific." : "Не удалось соединиться с Magnific.";
      throw new MagnificApiError("NETWORK_ERROR", reason, 502);
    }

    const contentType = response.headers.get("content-type") || "";
    const contentLength = Number(response.headers.get("content-length") || 0);
    if (contentLength > 2 * 1024 * 1024) {
      throw new MagnificApiError("BAD_RESPONSE", "Magnific вернул слишком большой JSON-ответ.", 502);
    }
    let raw;
    try {
      raw = await response.text();
      if (raw.length > 2 * 1024 * 1024) throw new Error("too large");
    } catch (_) {
      throw new MagnificApiError("BAD_RESPONSE", `Не удалось прочитать ответ Magnific (HTTP ${response.status}).`, 502);
    }
    let body;
    try { body = JSON.parse(raw); } catch (_) {
      if (!response.ok) throw classifyHttpError(response.status, "");
      throw new MagnificApiError("BAD_RESPONSE", `Magnific вернул некорректный JSON (HTTP ${response.status}).`, 502);
    }
    if (!response.ok) throw classifyHttpError(response.status, readProviderMessage(body));
    if (!contentType.toLowerCase().includes("json")) {
      throw new MagnificApiError("BAD_RESPONSE", "Magnific вернул ответ не в формате JSON.", 502);
    }
    if (!body || typeof body !== "object") {
      throw new MagnificApiError("BAD_RESPONSE", "Ответ Magnific пуст или имеет неверный формат.", 502);
    }
    return body;
  }

  return {
    async search(term, options) {
      if (typeof term !== "string" || !term.trim() || term.trim().length > 200) {
        throw new MagnificApiError("INVALID_INPUT", "Введите поисковый запрос длиной от 1 до 200 символов.", 400);
      }
      // `term` is the documented stock-video search parameter. No undocumented
      // filters, generation routes, or AI endpoints are called here.
      const body = await requestJson("/v1/videos", { term: term.trim() }, options && options.signal);
      if (!Array.isArray(body.data)) {
        throw new MagnificApiError("BAD_RESPONSE", "Magnific не вернул список видео.", 502);
      }
      return body;
    },

    async getVideo(id) {
      const body = await requestJson(`/v1/videos/${positiveInteger(id, "ID видео")}`);
      if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
        throw new MagnificApiError("BAD_RESPONSE", "Magnific не вернул описание видео.", 502);
      }
      return body.data;
    },

    async getDownloadTicket(id, optionId) {
      const videoId = positiveInteger(id, "ID видео");
      const endpoint = optionId == null
        ? `/v1/videos/${videoId}/download`
        : `/v1/videos/${videoId}/options/${positiveInteger(optionId, "ID варианта")}/download`;
      const body = await requestJson(endpoint);
      const filename = body.data && body.data.filename;
      const downloadUrl = body.data && body.data.url;
      if (typeof filename !== "string" || typeof downloadUrl !== "string") {
        throw new MagnificApiError("BAD_RESPONSE", "Magnific не вернул имя файла или ссылку скачивания.", 502);
      }
      let parsed;
      try { parsed = new URL(downloadUrl); } catch (_) { /* handled below */ }
      if (!parsed || parsed.protocol !== "https:") {
        throw new MagnificApiError("BAD_RESPONSE", "Magnific вернул небезопасную ссылку скачивания.", 502);
      }
      return { filename, url: downloadUrl };
    }
  };
}

module.exports = { createMagnificClient, MagnificApiError, positiveInteger };
