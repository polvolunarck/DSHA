#!/usr/bin/env node
'use strict';

/*
 * DSHA <-> OpenCode bridge.
 *
 * DSHA's lifecycle understands one thing: a `dsh web` process that prints
 * `dsh web: http://127.0.0.1:<port>/?token=<43 chars>` and then speaks the
 * BrowserAuth cookie protocol.  OpenCode instead speaks HTTP Basic auth and
 * prints its own `server listening on ...` line.
 *
 * This process keeps that contract intact: it launches `opencode serve` on an
 * ephemeral loopback port, prints the DSH-looking line with a fresh one-time
 * token, exchanges that token for the usual dsh-auth cookie, and reverse
 * proxies every authenticated request (including SSE and WebSocket) to
 * OpenCode with the Basic credentials injected.  DSHA never needs to know the
 * OpenCode password, and the password never appears in argv or on disk.
 */

const crypto = require('crypto');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

function usage(message) {
  if (message) process.stderr.write(message + '\n');
  process.stderr.write(
    'usage: proxy.cjs --opencode <binary> [--port <port>] [--cwd <dir>]\n');
  process.exit(64);
}

function option(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return '';
  if (index + 1 >= process.argv.length) usage('missing value for ' + name);
  return process.argv[index + 1];
}

const opencode = option('--opencode');
if (!opencode) usage('missing --opencode');
const listenPort = Number(option('--port') || '0');
if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535)
  usage('invalid --port');
const cwd = option('--cwd') || process.env.HOME || '/root';
const mcpServer = option('--mcp-server') || '';

const password = crypto.randomBytes(32).toString('hex');
const token = crypto.randomBytes(32).toString('base64url').replace(/=+$/, '').slice(0, 43);
const cookieName = 'dsh-auth-' + crypto.randomBytes(32).toString('base64url').slice(0, 43);
const cookieValue =
  'v1.' + crypto.randomBytes(24).toString('base64url') + '.' +
  crypto.randomBytes(32).toString('base64url').slice(0, 43);
const cookie = cookieName + '=' + cookieValue;
const basic = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');

let upstreamPort = 0;
let child = null;
let server = null;
let stopping = false;

function redact(line) {
  // Never let the generated OpenCode password reach DSHA's host log.
  if (/password/i.test(line)) return '[opencode] credentials line suppressed';
  return line.replace(/[a-f0-9]{32,}/gi, '***');
}

function ensureDshaMcpConfig() {
  if (!mcpServer) return;
  const fs = require('fs');
  const path = require('path');
  const configDir = path.join(process.env.HOME || '/root', '.config', 'opencode');
  const configPath = path.join(configDir, 'opencode.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (_) {}
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  if (!cfg.mcp || typeof cfg.mcp !== 'object' || Array.isArray(cfg.mcp)) cfg.mcp = {};
  if (!cfg.mcp.servers || typeof cfg.mcp.servers !== 'object' || Array.isArray(cfg.mcp.servers)) cfg.mcp.servers = {};
  cfg.mcp.servers['dsha-android'] = {
    type: 'local',
    command: [process.execPath, mcpServer],
    enabled: true,
    timeout: 10000,
  };
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n');
  const agentsPath = path.join(configDir, 'AGENTS.md');
  const marker = '<!-- DSHA_ANDROID_BRIDGE -->';
  const block = marker + '\n## DSHA Android Bridge\nThis environment is DSHA (Android). For device/Android tasks use the MCP tools from server `dsha-android`:\n- `dsha_device_status` - check bridge/device connectivity\n- `dsha_android_screenshot` - see the physical phone screen (returns image). Requires DSHA screen mode = Physical screen (Tela física) and accessibility enabled.\n- `dsha_android_ui_dump` - read UI tree/semantic screen state\n- `dsha_android_tap` / `dsha_android_swipe` / `dsha_android_type` / `dsha_android_key` - control the phone screen\n- `dsha_android_apps` / `dsha_android_launch` - list/launch apps\n- `dsha_adb_shell` - run commands on the Android device shell (adb-shell semantics; NOT the container shell). Use this for adb-like device commands.\n- `dsha_bridge_get` - advanced raw /app/* bridge GET\nWhen the user asks to see/look at the screen, use `dsha_android_screenshot` (and/or `dsha_android_ui_dump`). When they ask to run adb/device commands, use `dsha_adb_shell`. Do not say you cannot see the screen without trying these tools first. If screenshot returns SCREEN_MODE_OFF, tell the user to enable Settings > Device permissions > Screen > Physical screen in DSHA. Screen task binding is handled automatically by the MCP server.\n';
  try {
    const existing = fs.readFileSync(agentsPath, 'utf8');
    if (!existing.includes(marker)) {
      fs.writeFileSync(agentsPath, existing.replace(/\s*$/, '\n\n') + block);
    } else {
      // Replace previous DSHA block
      const re = new RegExp(marker + '[\\s\\S]*$');
      fs.writeFileSync(agentsPath, existing.replace(re, block));
    }
  } catch (_) {
    fs.writeFileSync(agentsPath, block);
  }
}

function startOpenCode() {
  ensureDshaMcpConfig();
  child = spawn(
    opencode,
    ['serve', '--hostname', '127.0.0.1', '--port', '0'],
    {
      cwd,
      env: Object.assign({}, process.env, {
        OPENCODE_SERVER_USERNAME: 'opencode',
        OPENCODE_SERVER_PASSWORD: password,
        NODE_OPTIONS: '',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  let scan = '';
  const consume = (chunk) => {
    const text = chunk.toString('utf8');
    scan += text;
    if (scan.length > 65536) scan = scan.slice(-65536);
    const match = scan.match(/server listening on http:\/\/127\.0\.0\.1:(\d+)/);
    if (match && !upstreamPort) {
      upstreamPort = Number(match[1]);
      startProxy();
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const safe = redact(line);
      if (safe !== line || /server listening|opencode/i.test(line))
        process.stderr.write(safe + '\n');
    }
  };
  child.stdout.on('data', consume);
  child.stderr.on('data', consume);
  child.on('error', (error) => {
    process.stderr.write('[opencode] spawn failed: ' + String(error && error.message) + '\n');
    shutdown(1);
  });
  child.on('exit', (code, signal) => {
    if (stopping) return;
    process.stderr.write(
      '[opencode] exited code=' + code + ' signal=' + (signal || '') + '\n');
    shutdown(code === 0 ? 1 : (code || 1));
  });
}

function startProxy() {
  if (server) return;
  server = http.createServer(handle);
  server.on('upgrade', handleUpgrade);
  server.on('clientError', (error, socket) => {
    try { socket.destroy(); } catch (ignored) {}
  });
  server.on('error', (error) => {
    process.stderr.write('[opencode] proxy listen failed: ' + String(error && error.message) + '\n');
    shutdown(1);
  });
  server.listen(listenPort, '127.0.0.1', () => {
    const actual = server.address().port;
    process.stdout.write('dsh web: http://127.0.0.1:' + actual + '/?token=' + token + '\n');
  });
}

function cookies(req) {
  return String(req.headers.cookie || '');
}

function hasCookie(req) {
  return cookies(req).split(';').some((part) => part.trim() === cookie);
}

function isLoopback(req) {
  const host = req.headers.host || '';
  return /^127\.0\.0\.1(:\d+)?$/.test(host);
}

function requestTarget(req) {
  const raw = req.url || '/';
  const query = raw.indexOf('?');
  return {
    path: query < 0 ? raw : raw.slice(0, query),
    query: query < 0 ? '' : raw.slice(query + 1),
    raw,
  };
}

function tokenMatches(target) {
  if (target.path !== '/' && target.path !== '/index.html') return false;
  for (const pair of target.query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    if (decodeURIComponent(pair.slice(0, eq)) === 'token' &&
        decodeURIComponent(pair.slice(eq + 1)) === token) return true;
  }
  return false;
}

function reject(res) {
  res.writeHead(401, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'WWW-Authenticate': 'Basic realm="DSHA"',
  });
  res.end('Authentication required\n');
}

function handle(req, res) {
  if (!isLoopback(req)) return reject(res);
  const target = requestTarget(req);
  if (req.method === 'GET' && tokenMatches(target)) {
    res.writeHead(303, {
      'Location': '/',
      'Set-Cookie': cookie + '; Path=/; HttpOnly; SameSite=Strict',
      'Cache-Control': 'no-store',
    });
    res.end();
    return;
  }
  if (!hasCookie(req)) return reject(res);
  proxyHttp(req, res);
}

function upstreamHeaders(req, options) {
  const upgrade = options && options.upgrade;
  const headers = Object.assign({}, req.headers);
  delete headers.host;
  if (!upgrade) {
    delete headers.connection;
    delete headers['keep-alive'];
    delete headers['transfer-encoding'];
  }
  delete headers['proxy-connection'];
  headers.host = '127.0.0.1:' + upstreamPort;
  headers.authorization = basic;
  if (headers.cookie) {
    const kept = headers.cookie
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part && part !== cookie);
    if (kept.length) headers.cookie = kept.join('; ');
    else delete headers.cookie;
  }
  const origin = 'http://127.0.0.1:' + upstreamPort;
  if (headers.origin) headers.origin = origin;
  if (headers.referer) headers.referer = origin + '/';
  return headers;
}

function proxyHttp(req, res) {
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: upstreamPort,
      method: req.method,
      path: req.url || '/',
      headers: upstreamHeaders(req),
    },
    (response) => {
      const headers = Object.assign({}, response.headers);
      delete headers.connection;
      delete headers['keep-alive'];
      delete headers['transfer-encoding'];
      res.writeHead(response.statusCode || 502, headers);
      res.flushHeaders();
      response.pipe(res);
    });
  upstream.on('error', (error) => {
    if (res.headersSent) {
      try { res.destroy(); } catch (ignored) {}
      return;
    }
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('OpenCode unavailable\n');
  });
  req.pipe(upstream);
}

function handleUpgrade(req, socket, head) {
  if (!isLoopback(req) || !hasCookie(req)) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(upstreamPort, '127.0.0.1', () => {
    const headers = upstreamHeaders(req, { upgrade: true });
    let raw = req.method + ' ' + (req.url || '/') + ' HTTP/1.1\r\n';
    for (const [name, value] of Object.entries(headers)) {
      if (Array.isArray(value)) {
        for (const item of value) raw += name + ': ' + item + '\r\n';
      } else if (value !== undefined) {
        raw += name + ': ' + value + '\r\n';
      }
    }
    raw += '\r\n';
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.on('close', () => socket.destroy());
}

function shutdown(code) {
  if (stopping) return;
  stopping = true;
  if (child && child.exitCode === null && !child.killed) {
    try { child.kill('SIGTERM'); } catch (ignored) {}
    setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (ignored) {}
    }, 2000).unref();
  }
  if (server) {
    try { server.close(); } catch (ignored) {}
  }
  setTimeout(() => process.exit(code), code === 0 ? 150 : 2500).unref();
  if (code === 0) process.exit(0);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));

startOpenCode();
