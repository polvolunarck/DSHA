'use strict';
// DSHA MCP stdio bridge for OpenCode: exposes Android device shell + screen control via DSHA bridge.
const fs = require('node:fs');
const { spawn } = require('node:child_process');

const TOKEN_FILE = '/root/.dsh/.bridge_token';
const PORT_FILE = '/root/.dsh/.bridge_port';
const MAX = 2 * 1024 * 1024;
const TASK_SESSION = 'opencode-' + process.pid + '-' + Date.now();
let taskTurn = String(Date.now() % 1000000000);
let taskBegun = false;

function taskParams(extra) {
  return Object.assign({ taskSessionId: TASK_SESSION, turnId: taskTurn }, extra || {});
}
async function ensureTaskBegun() {
  if (taskBegun) return;
  const r = await bridgeRequest('/app/ui/task-begin', taskParams({ action: 'begin' }));
  // If already begun/ok, mark begun; otherwise surface error on actual call.
  if (r.ok || /OK|already|begun/i.test(r.text)) taskBegun = true;
  return r;
}

function decimalPort(raw) {
  if (typeof raw !== 'string' || raw.length < 1 || raw.length > 5 || /[^0-9]/.test(raw)) return undefined;
  const value = Number(raw);
  return value >= 1 && value <= 65535 ? value : undefined;
}
function regular(info) { return info.isFile() && !info.isSymbolicLink() && info.size >= 1 && info.size <= 64 && (info.mode & 0o077) === 0; }
function sameFile(left, right) { return regular(right) && ['dev','ino','mode','size','mtimeMs','ctimeMs'].every(k => left[k] === right[k]); }
function readSmall(path, max) {
  const before = fs.lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size < 1 || before.size > max || (before.mode & 0o077) !== 0) throw Error('BRIDGE_FILE_INVALID');
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (!sameFile(before, opened)) throw Error('BRIDGE_FILE_CHANGED');
    const buf = Buffer.alloc(max + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n !== opened.size || !sameFile(opened, fs.fstatSync(fd)) || !sameFile(opened, fs.lstatSync(path))) throw Error('BRIDGE_FILE_CHANGED');
    return buf.subarray(0, n).toString('latin1');
  } finally { fs.closeSync(fd); }
}
function bridgePort() {
  try { const p = decimalPort(readSmall(PORT_FILE, 5)); if (p !== undefined) return p; } catch {}
  const env = decimalPort(typeof process !== 'undefined' ? process.env?.DSHA_BRIDGE_PORT : undefined);
  if (env !== undefined) return env;
  throw Object.assign(Error('BRIDGE_PORT_UNAVAILABLE'), { code: 'BRIDGE_PORT_UNAVAILABLE' });
}
function bridgeToken() {
  const raw = readSmall(TOKEN_FILE, 128).trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(raw)) throw Error('BRIDGE_TOKEN_INVALID');
  return raw;
}

async function bridgeRequest(pathname, params, options) {
  const port = bridgePort();
  const token = bridgeToken();
  const url = new URL('http://127.0.0.1:' + port + pathname);
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const method = (options && options.method) || 'GET';
  const headers = { 'X-Token': token };
  let body;
  if (options && options.body !== undefined) {
    body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { method, headers, body, redirect: 'error', signal: options?.signal });
  const limit = options?.limit || MAX;
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > limit) throw Error('BRIDGE_RESPONSE_TOO_LARGE');
  const text = bytes.toString('utf8');
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { ok: res.ok, status: res.status, text, parsed };
}

function textResult(text, isError) {
  return { content: [{ type: 'text', text: String(text || '') }], isError: !!isError };
}
function imageResult(metaText, mimeType, data, isError) {
  return { content: [{ type: 'text', text: String(metaText || '') }, { type: 'image', data, mimeType }], isError: !!isError };
}

function runShell(command, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: opts?.cwd || '/root', env: Object.assign({}, process.env, opts?.env || {}), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const cap = (s, chunk) => { s += chunk; return s.length > 200000 ? s.slice(-200000) : s; };
    child.stdout.on('data', d => { out = cap(out, d.toString('utf8')); });
    child.stderr.on('data', d => { err = cap(err, d.toString('utf8')); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, opts?.timeout || 120000);
    child.on('error', e => { clearTimeout(timer); resolve({ code: 127, out, err: err + '\n' + String(e.message) }); });
    child.on('close', code => { clearTimeout(timer); resolve({ code: code == null ? 1 : code, out, err }); });
  });
}

const TOOLS = [
  { name: 'dsha_device_status', description: 'Retorna status do dispositivo/bridge DSHA (use para verificar conectividade Android/ADB/bridge).', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsha_android_task_begin', description: 'Inicia/binda tarefa de tela física no DSHA (necessário antes de screenshot/controle em alguns modos). Chamado automaticamente pelas tools de tela, mas pode ser chamado manualmente.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsha_android_task_end', description: 'Encerra a tarefa de tela física no DSHA.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsha_adb_shell', description: 'Executa um comando no dispositivo Android via DSHA adb-shell (shell do dispositivo, não shell do container). Use para adb/logcat/pm/am/dumpsys/ls etc. Ex.: command="getprop ro.product.model" ou "ls /sdcard".', inputSchema: { type: 'object', properties: { command: { type: 'string', description: 'Comando a executar no dispositivo (shell do Android).' }, timeoutMs: { type: 'number', description: 'Timeout em ms (opcional).' } }, required: ['command'], additionalProperties: false } },
  { name: 'dsha_android_screenshot', description: 'Captura screenshot da tela física (display 0) via DSHA. Retorna imagem PNG + metadata. Requer permissão/capacidade de tela ativa no DSHA.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsha_android_ui_dump', description: 'Lê a árvore/estado semântico da UI da tela física (display 0). Útil para ver elementos na tela.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsha_android_tap', description: 'Toque na tela física nas coordenadas x,y (use coordinates de screenshot fresco).', inputSchema: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' }, observationId: { type: 'string', description: 'observationId do screenshot fresco (quando exigido).' } }, required: ['x','y'], additionalProperties: false } },
  { name: 'dsha_android_double_click', description: 'Duplo clique na tela física.', inputSchema: { type: 'object', properties: { x:{type:'integer'}, y:{type:'integer'}, observationId:{type:'string'} }, required: ['x','y'], additionalProperties: false } },
  { name: 'dsha_android_long_press', description: 'Pressão longa na tela física (ms 500-5000).', inputSchema: { type: 'object', properties: { x:{type:'integer'}, y:{type:'integer'}, ms:{type:'integer'}, observationId:{type:'string'} }, required: ['x','y'], additionalProperties: false } },
  { name: 'dsha_android_swipe', description: 'Swipe na tela física.', inputSchema: { type: 'object', properties: { x1:{type:'integer'}, y1:{type:'integer'}, x2:{type:'integer'}, y2:{type:'integer'}, ms:{type:'integer'}, observationId:{type:'string'} }, required: ['x1','y1','x2','y2'], additionalProperties: false } },
  { name: 'dsha_android_type', description: 'Digita texto no campo focado na tela física.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
  { name: 'dsha_android_key', description: 'Envia tecla de navegação Android (back/home/recents/notifications/quicksettings).', inputSchema: { type: 'object', properties: { name: { type: 'string', enum: ['back','home','recents','notifications','quicksettings'] } }, required: ['name'], additionalProperties: false } },
  { name: 'dsha_android_apps', description: 'Lista apps instalados (bridge DSHA).', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsha_android_launch', description: 'Abre um app pelo package name.', inputSchema: { type: 'object', properties: { pkg: { type: 'string' } }, required: ['pkg'], additionalProperties: false } },
  { name: 'dsha_android_history', description: 'Lê histórico recente de atividade da tela (eventos de UI).', inputSchema: { type: 'object', properties: { since:{type:'integer'}, limit:{type:'integer'} }, additionalProperties: false } },
  { name: 'dsha_android_node_action', description: 'Ação semântica em nó da UI (treeId/nodeId do dump). action: click|long_click|scroll_forward|scroll_backward|focus.', inputSchema: { type: 'object', properties: { treeId:{type:'string'}, nodeId:{type:'string'}, action:{type:'string', enum:['click','long_click','scroll_forward','scroll_backward','focus']} }, required:['treeId','nodeId','action'], additionalProperties: false } },
  { name: 'dsha_read_image', description: 'Lê uma imagem PNG/JPEG/WebP existente no dispositivo/container via bridge DSHA (retorna imagem).', inputSchema: { type: 'object', properties: { path:{type:'string', description:'Caminho do arquivo de imagem'} }, required:['path'], additionalProperties: false } },
  { name: 'dsha_vscreen_status', description: 'Status da tela virtual (vscreen) do DSHA.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'dsha_vscreen_tap', description: 'Toque na tela virtual (vscreen).', inputSchema: { type: 'object', properties: { x:{type:'integer'}, y:{type:'integer'}, displayId:{type:'integer'} }, required:['x','y'], additionalProperties: false } },
  { name: 'dsha_vscreen_launch', description: 'Lança app na tela virtual (vscreen).', inputSchema: { type: 'object', properties: { pkg:{type:'string'}, activity:{type:'string'}, displayId:{type:'integer'} }, required:['pkg'], additionalProperties: false } },
  { name: 'dsha_bridge_get', description: 'Chamada GET autenticada a um endpoint /app/* da bridge DSHA (uso avançado). pathname deve começar com /app/.', inputSchema: { type: 'object', properties: { pathname: { type: 'string' }, params: { type: 'object' } }, required: ['pathname'], additionalProperties: false } },
];

async function callTool(name, args) {
  args = args || {};
  try {
    switch (name) {
      case 'dsha_device_status': {
        const r = await bridgeRequest('/app/device', {});
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_task_begin': {
        taskBegun = false;
        const r = await bridgeRequest('/app/ui/task-begin', taskParams({ action: 'begin' }));
        if (r.ok || /OK|begun/i.test(r.text)) taskBegun = true;
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_task_end': {
        const r = await bridgeRequest('/app/ui/task-end', taskParams({ action: 'finish' }));
        taskBegun = false;
        return textResult(r.text, !r.ok);
      }
      case 'dsha_adb_shell': {
        const cmd = String(args.command || '');
        if (!cmd) return textResult('command é obrigatório', true);
        const r = await runShell('python3', ['/root/.dsh/adb-shell.py', cmd], { timeout: Math.min(Math.max(Number(args.timeoutMs)||120000, 1000), 300000) });
        const text = (r.out || '') + (r.err ? (r.out ? '\n' : '') + r.err : '');
        return textResult(text || ('[exit ' + r.code + ']'), r.code !== 0);
      }
      case 'dsha_android_screenshot': {
        await ensureTaskBegun();
        const r = await bridgeRequest('/app/ui/screenshot', taskParams({ format: 'mcp' }), { limit: 24 * 1024 * 1024 });
        if (!r.ok) return textResult(r.text, true);
        let shot; try { shot = JSON.parse(r.text); } catch { return textResult(r.text, true); }
        if (shot && shot.kind === 'dsha-screenshot-v1' && typeof shot.data === 'string' && shot.mimeType === 'image/png') {
          const { data, ...meta } = shot;
          return imageResult(JSON.stringify(meta), 'image/png', data, false);
        }
        return textResult(r.text, false);
      }
      case 'dsha_android_ui_dump': {
        await ensureTaskBegun();
        const r = await bridgeRequest('/app/ui/dump', taskParams({}));
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_tap': {
        await ensureTaskBegun();
        const params = taskParams({ x: args.x, y: args.y });
        if (args.observationId) params.observationId = args.observationId;
        const r = await bridgeRequest('/app/ui/tap', params);
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_double_click': {
        await ensureTaskBegun();
        const params = taskParams({ x: args.x, y: args.y, action: 'double_click' });
        if (args.observationId) params.observationId = args.observationId;
        const r = await bridgeRequest('/app/ui/tap', params);
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_long_press': {
        await ensureTaskBegun();
        const params = taskParams({ x: args.x, y: args.y, action: 'long_press' });
        if (args.ms !== undefined) params.ms = args.ms;
        if (args.observationId) params.observationId = args.observationId;
        const r = await bridgeRequest('/app/ui/tap', params);
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_swipe': {
        await ensureTaskBegun();
        const p = taskParams({ x1: args.x1, y1: args.y1, x2: args.x2, y2: args.y2 });
        if (args.ms !== undefined) p.ms = args.ms;
        if (args.observationId) p.observationId = args.observationId;
        const r = await bridgeRequest('/app/ui/swipe', p);
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_type': {
        await ensureTaskBegun();
        const r = await bridgeRequest('/app/ui/input', taskParams({ text: args.text || '' }));
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_key': {
        await ensureTaskBegun();
        const r = await bridgeRequest('/app/ui/key', taskParams({ name: args.name }));
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_apps': {
        const r = await bridgeRequest('/app/apps', {});
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_launch': {
        const r = await bridgeRequest('/app/launch', { pkg: args.pkg });
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_history': {
        await ensureTaskBegun();
        const p = taskParams({}); if (args.since !== undefined) p.since = args.since; if (args.limit !== undefined) p.limit = args.limit;
        const r = await bridgeRequest('/app/ui/history', p);
        return textResult(r.text, !r.ok);
      }
      case 'dsha_android_node_action': {
        await ensureTaskBegun();
        const r = await bridgeRequest('/app/ui/node', taskParams({ treeId: args.treeId, nodeId: args.nodeId, action: args.action }));
        return textResult(r.text, !r.ok);
      }
      case 'dsha_read_image': {
        const r = await bridgeRequest('/app/readfile', { path: args.path || '' }, { limit: 24 * 1024 * 1024 });
        if (!r.ok) return textResult(r.text, true);
        let img; try { img = JSON.parse(r.text); } catch { return textResult(r.text, true); }
        if (img && img.kind === 'dsha-image-v1' && typeof img.data === 'string' && typeof img.mimeType === 'string') {
          const { data, ...meta } = img; return imageResult(JSON.stringify(meta), img.mimeType, data, false);
        }
        return textResult(r.text, false);
      }
      case 'dsha_vscreen_status': {
        const r = await bridgeRequest('/app/vscreen/status', {});
        return textResult(r.text, !r.ok);
      }
      case 'dsha_vscreen_tap': {
        const p = { x: args.x, y: args.y }; if (args.displayId !== undefined) p.displayId = args.displayId;
        const r = await bridgeRequest('/app/vscreen/tap', p);
        return textResult(r.text, !r.ok);
      }
      case 'dsha_vscreen_launch': {
        const p = { pkg: args.pkg }; if (args.activity) p.activity = args.activity; if (args.displayId !== undefined) p.displayId = args.displayId;
        const r = await bridgeRequest('/app/vscreen/launch', p);
        return textResult(r.text, !r.ok);
      }
      case 'dsha_bridge_get': {
        const pathname = String(args.pathname || '');
        if (!pathname.startsWith('/app/')) return textResult('pathname deve começar com /app/', true);
        const r = await bridgeRequest(pathname, args.params || {});
        return textResult(r.text, !r.ok);
      }
      default:
        return textResult('UNKNOWN_TOOL: ' + name, true);
    }
  } catch (e) {
    return textResult('DSHA_MCP_ERROR: ' + String(e && e.message || e), true);
  }
}

const serverInfo = { name: 'dsha-android-bridge', version: '0.1.0' };
function send(msg) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); }
async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notification
  try {
    let result;
    if (method === 'initialize') {
      result = { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo, instructions: 'DSHA Android bridge. Use dsha_device_status to check bridge. Use dsha_android_screenshot/dsha_android_ui_dump to see screen, dsha_android_tap/swipe/type/key to control, dsha_adb_shell for device shell commands (adb-shell semantics), dsha_android_apps/launch for apps. Coordinate taps require a fresh screenshot observationId when the bridge demands it. Screen task identity is auto-handled. If screenshot returns SCREEN_MODE_OFF, ask user to enable DSHA Settings > Device permissions > Screen > Physical screen (and accessibility).' };
    } else if (method === 'ping') {
      result = {};
    } else if (method === 'tools/list') {
      result = { tools: TOOLS };
    } else if (method === 'tools/call') {
      result = await callTool(params?.name, params?.arguments || {});
    } else {
      send({ id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    send({ id, result });
  } catch (e) {
    send({ id, error: { code: -32000, message: String(e && e.message || e) } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  if (buf.length > 4 * 1024 * 1024) { process.stderr.write('MCP_INPUT_LIMIT\n'); process.exit(1); }
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    void handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));
