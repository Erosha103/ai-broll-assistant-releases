"use strict";

// A short-lived forward proxy pins each destination to a DNS answer already
// checked here. CDP request interception alone cannot prevent DNS rebinding.
const http = require("node:http");
const net = require("node:net");
const dns = require("node:dns").promises;

class WebCaptureError extends Error {
  constructor(code, message) { super(message); this.name = "WebCaptureError"; this.code = code; this.status = 422; }
}
function publicAddress(value) {
  if (net.isIP(value) === 4) {
    const [a,b,c] = value.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
      a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0 || b === 2) ||
      a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113);
  }
  if (net.isIP(value) === 6) {
    // Only ordinary global unicast, excluding special-use and transition space.
    const parts = value.toLowerCase().split(":");
    const first = parseInt(parts[0], 16), second = parseInt(parts[1] || "0", 16);
    return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 &&
      !(first === 0x2001 && (second < 0x200 || second === 0xdb8));
  }
  return false;
}
function publicUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { throw new WebCaptureError("WEB_INVALID_URL", "Укажите публичный HTTP(S)-адрес страницы."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.port && !["80", "443"].includes(url.port)) {
    throw new WebCaptureError("WEB_UNSAFE_URL", "Разрешены публичные HTTP(S)-страницы на стандартных портах без встроенных учётных данных.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host || ["localhost", "local", "internal"].some(s => host === s || host.endsWith("." + s)) ||
      !net.isIP(host) && !host.includes(".") || net.isIP(host) && !publicAddress(host)) {
    throw new WebCaptureError("WEB_PRIVATE_NETWORK", "Локальные и служебные адреса недоступны для Web B-roll.");
  }
  return url;
}
async function resolvePublic(host, lookup = dns.lookup) {
  host = host.replace(/^\[|\]$/g, "");
  const answers = net.isIP(host) ? [{address:host,family:net.isIP(host)}] :
    await lookup(host, { all:true, verbatim:true });
  if (!answers.length || answers.some(a => !publicAddress(a.address))) {
    throw new WebCaptureError("WEB_PRIVATE_NETWORK", "DNS страницы указывает на закрытую или служебную сеть.");
  }
  return answers.find(a => a.family === 4) || answers[0];
}
async function startGuardProxy({ lookup = dns.lookup, byteLimit = 80 * 1024 * 1024 } = {}) {
  const sockets = new Set();
  const stats = { accepted:0, blocked:0, bytes:0 };
  let closed = false, closePromise;
  const track = socket => {
    sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(30000, () => socket.destroy());
    socket.on("data", chunk => { stats.bytes += chunk.length; if (stats.bytes > byteLimit) for (const s of sockets) s.destroy(); });
    return socket;
  };
  const server = http.createServer(async (req, res) => {
    try {
      if (closed || stats.bytes > byteLimit) { res.destroy(); return; }
      const url = publicUrl(req.url);
      if (url.protocol !== "http:" || !["GET", "HEAD"].includes(req.method)) throw new Error("method");
      const ip = await resolvePublic(url.hostname, lookup);
      // DNS can finish after cancellation has closed the proxy. Never create a
      // late upstream socket after cleanup or after the browser went away.
      if (closed || req.destroyed || res.destroyed || stats.bytes > byteLimit) return;
      stats.accepted++;
      const headers = {...req.headers, host:url.host}; delete headers["proxy-authorization"]; delete headers["proxy-connection"];
      const upstream = http.request({hostname:ip.address, family:ip.family, port:80, method:req.method,
        path:url.pathname+url.search, headers, timeout:30000}, reply => {
        res.writeHead(reply.statusCode, reply.headers); reply.pipe(res);
      });
      upstream.on("socket", track); upstream.on("error", () => res.destroy());
      upstream.on("timeout", () => upstream.destroy()); req.pipe(upstream);
    } catch (_) { stats.blocked++; res.writeHead(403); res.end("Blocked by Web B-roll network guard"); }
  });
  server.on("connect", async (req, client, head) => {
    try {
      if (closed || stats.bytes > byteLimit) { client.destroy(); return; }
      const url = publicUrl("https://" + req.url);
      const port = Number(url.port || 443);
      if (port !== 443 || sockets.size > 64) throw new Error("port/capacity");
      const ip = await resolvePublic(url.hostname, lookup);
      if (closed || client.destroyed || stats.bytes > byteLimit) return;
      const remote = track(net.connect({host:ip.address, family:ip.family, port:443}));
      remote.once("connect", () => {
        stats.accepted++; client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) remote.write(head); client.pipe(remote); remote.pipe(client);
      });
      remote.once("error", () => client.destroy()); client.once("close", () => remote.destroy());
    } catch (_) { stats.blocked++; client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); }
  });
  server.on("upgrade", (_req,socket) => socket.destroy());
  server.on("connection", track);
  await new Promise((resolve,reject) => { server.once("error",reject); server.listen(0,"127.0.0.1",resolve); });
  return { port:server.address().port, stats,
    close() {
      if (closed) return closePromise;
      closed = true;
      for(const s of sockets)s.destroy();
      closePromise = new Promise(resolve => server.close(resolve));
      return closePromise;
    }
  };
}
module.exports = { WebCaptureError, publicUrl, publicAddress, resolvePublic, startGuardProxy };
