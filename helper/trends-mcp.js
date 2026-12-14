"use strict";
const https = require('node:https');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { resolveCodexExecutable } = require('./codex-app-server');
const { publicUrl, resolvePublic } = require('./web-network-guard');
const run = promisify(execFile);
const ALLOWED = new Set(['trends_list_playbooks', 'trends_my_clients', 'trends_client_media', 'trends_client_media_links']);
class TrendsError extends Error {
  constructor(code, message, status = 409) { super(message); this.name = 'TrendsError'; this.code = code; this.status = status; }
}
async function loadTrendsConnection() {
  try {
    const executable = resolveCodexExecutable();
    // Read only the existing named connection. stdout may contain credentials:
    // it is parsed in memory and must never enter diagnostics or project files.
    const { stdout } = await run(executable.path, ['mcp', 'get', 'trends', '--json'], {
      windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024,
      env: { ...process.env, CODEX_HOME: process.env.AIBROLL_TRENDS_CODEX_HOME || path.join(os.homedir(), '.codex') }
    });
    const value = JSON.parse(stdout), transport = value.transport;
    if (value.enabled === false || transport?.type !== 'streamable_http') throw Error('unsupported');
    const url = publicUrl(transport.url);
    if (url.protocol !== 'https:') throw Error('https');
    const headers = { ...(transport.http_headers || {}) };
    for (const [header, envName] of Object.entries(transport.env_http_headers || {})) {
      if (process.env[envName]) headers[header] = process.env[envName];
    }
    if (transport.bearer_token_env_var && process.env[transport.bearer_token_env_var])
      headers.Authorization = 'Bearer ' + process.env[transport.bearer_token_env_var];
    return { url: url.href, headers };
  } catch (_) {
    throw new TrendsError('TRENDS_NOT_CONNECTED', 'Подключите Trends MCP в Codex на этом компьютере, затем повторите подключение библиотеки.', 503);
  }
}
async function rpcHttp(connection, body, { session, protocol, signal, timeoutMs = 45000 } = {}) {
  const url = publicUrl(connection.url), ip = await resolvePublic(url.hostname);
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    let settled = false, response, bytes = 0, text = '';
    const finish = (error, value) => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) { req.destroy(); response?.destroy(); reject(error); } else { resolve(value); response?.destroy(); }
    };
    const abort = () => finish(signal.reason || new TrendsError('TRENDS_CANCELLED', 'Запрос Trends отменён.', 499));
    const headers = { ...connection.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': payload.length };
    if (session) headers['Mcp-Session-Id'] = session;
    if (protocol) headers['MCP-Protocol-Version'] = protocol;
    const req = https.request({ hostname: url.hostname, servername: url.hostname, port: 443, path: url.pathname + url.search,
      method: 'POST', headers, agent: false, lookup(_host, options, cb) { cb(null, options?.all ? [ip] : ip.address, ip.family); }
    }, res => {
      response = res;
      if (settled) { res.destroy(); return; }
      if (res.statusCode === 401 || res.statusCode === 403) return finish(new TrendsError('TRENDS_AUTH_REQUIRED', 'Trends отклонил подключение. Проверьте действующий вход или ключ Trends в Codex.', 401));
      if (res.statusCode < 200 || res.statusCode >= 300) return finish(new TrendsError('TRENDS_HTTP_ERROR', 'Trends временно недоступен (HTTP ' + res.statusCode + ').', 502));
      if (!body.id || res.statusCode === 202 || res.statusCode === 204) { res.resume(); return finish(null, {}); }
      const sse = String(res.headers['content-type'] || '').includes('text/event-stream');
      const complete = message => { if (message?.id === body.id) finish(null, { message, session: res.headers['mcp-session-id'] }); };
      res.setEncoding('utf8');
      res.on('data', chunk => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 8 * 1024 * 1024) return finish(new TrendsError('TRENDS_TOO_LARGE', 'Ответ Trends слишком большой. Уточните запрос.', 502));
        text += chunk;
        if (sse) {
          const packets = text.split(/\r?\n\r?\n/); text = packets.pop();
          for (const packet of packets) {
            const data = packet.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (data) try { complete(JSON.parse(data)); } catch (_) {}
          }
        }
      });
      res.on('end', () => {
        if (settled) return;
        if (!sse) try { complete(JSON.parse(text)); } catch (_) {}
        if (!settled) finish(new TrendsError('TRENDS_PROTOCOL', 'Trends вернул неполный ответ. Повторите запрос.', 502));
      });
      res.on('error', () => finish(new TrendsError('TRENDS_NETWORK', 'Соединение с Trends прервано.', 502)));
    });
    const timer = setTimeout(() => finish(new TrendsError('TRENDS_TIMEOUT', 'Trends отвечает слишком долго. Повторите запрос.', 504)), timeoutMs);
    req.on('error', () => finish(new TrendsError('TRENDS_NETWORK', 'Не удалось соединиться с Trends.', 502)));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort(); else req.end(payload);
  });
}
function unpack(result) {
  if (!result || result.isError) throw new TrendsError('TRENDS_TOOL_FAILED', 'Trends не выполнил запрос. Проверьте подключение и доступ к библиотеке.', 502);
  let value = result.structuredContent;
  if (!value) for (const content of result.content || []) {
    if (content.type === 'text') try { value = JSON.parse(content.text); break; } catch (_) {}
  }
  if (!value || !Object.hasOwn(value, 'data')) throw new TrendsError('TRENDS_PROTOCOL', 'Trends не вернул данные библиотеки.', 502);
  const disabled = (value.notes || []).find(note => note.startsWith('library_not_enabled:'));
  if (disabled) throw new TrendsError('TRENDS_LIBRARY_DISABLED', disabled.endsWith(':links') ? 'Ссылки для предпросмотра и скачивания выключены в Trends.' : 'Библиотека этого клиента недоступна в Trends.');
  return value;
}
function createTrendsMcp({ loadConnection = loadTrendsConnection, transport = rpcHttp } = {}) {
  let connection, session, protocol, ready, sequence = 0;
  async function rpc(method, params, signal, notification = false) {
    const result = await transport(connection, { jsonrpc: '2.0', ...(notification ? {} : { id: ++sequence }), method, params }, { session, protocol, signal });
    if (result.session) session = result.session;
    if (result.message?.error) throw new TrendsError('TRENDS_PROTOCOL', 'Trends отклонил MCP-запрос.', 502);
    return result.message?.result;
  }
  async function initialize(signal) {
    if (!ready) ready = (async () => {
      connection = await loadConnection();
      const info = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'AI-BRoll-Assistant', version: '0.6.0' } }, signal);
      protocol = info?.protocolVersion;
      if (!protocol) throw new TrendsError('TRENDS_PROTOCOL', 'Trends не подтвердил MCP-подключение.', 502);
      await rpc('notifications/initialized', {}, signal, true);
      unpack(await rpc('tools/call', { name: 'trends_list_playbooks', arguments: {} }, signal));
    })().catch(error => { ready = null; throw error; });
    await ready;
  }
  async function call(name, args, signal) {
    if (!ALLOWED.has(name)) throw new TrendsError('TRENDS_TOOL_FORBIDDEN', 'Этот метод Trends недоступен библиотеке.');
    await initialize(signal);
    try { return unpack(await rpc('tools/call', { name, arguments: args }, signal)); }
    catch (error) {
      // Recover only on a subsequent explicit user action; never replay a call
      // that may already have issued a metered preview/download ticket.
      if (['TRENDS_AUTH_REQUIRED', 'TRENDS_HTTP_ERROR', 'TRENDS_PROTOCOL', 'TRENDS_NETWORK', 'TRENDS_TIMEOUT'].includes(error.code)) ready = null;
      throw error;
    }
  }
  return { call, clients: async signal => (await call('trends_my_clients', {}, signal)).data };
}
module.exports = { createTrendsMcp, loadTrendsConnection, TrendsError };
