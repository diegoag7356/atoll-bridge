#!/usr/bin/env node
// Mini MCP server (stdio) que pinta mensajes de Buffy en el notch con Atoll.
// Necesita Node 22+ y Atoll con el servidor RPC activo en localhost:9020.

import readline from 'node:readline';

const ATOLL_WS = process.env.ATOLL_WS || 'ws://127.0.0.1:9020';
const BUNDLE_ID = 'com.buffy.atoll';
const TOOL_NAME = 'notch_notify';

const log = (...a) => process.stderr.write('[atoll-mcp] ' + a.join(' ') + '\n');

// ---------- Cliente RPC mínimo para Atoll ----------
let sock = null;
let sockReady = null;
let nextId = 1;
const pending = new Map();

function connectAtoll() {
  if (sock && sock.readyState === 1) return Promise.resolve(sock);
  if (sockReady) return sockReady;
  sockReady = new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      return reject(new Error('Node 22+ hace falta para WebSocket global'));
    }
    const ws = new WebSocket(ATOLL_WS);
    sock = ws;
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      sockReady = null;
      reject(new Error('Atoll no responde en ' + ATOLL_WS));
    }, 4000);
    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      sockReady = null;
      reject(new Error('No se puede conectar a Atoll en ' + ATOLL_WS));
    });
    ws.addEventListener('close', () => {
      sock = null;
      sockReady = null;
      for (const [, p] of pending) p.reject(new Error('Conexión con Atoll cerrada'));
      pending.clear();
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
      if (msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    });
  });
  return sockReady;
}

async function rpc(method, params = {}) {
  const ws = await connectAtoll();
  const id = String(nextId++);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Atoll no contestó a ' + method));
    }, 5000);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}

let lastActivityId = null;
let lastVersion = 'desconocida';

function clip(s, n) {
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

const KINDS = {
  info:     { icon: 'bubble.left.and.bubble.right.fill',      color: [0.38, 0.70, 1.0],  trailing: 'Buffy',  priority: 'normal' },
  question: { icon: 'questionmark.bubble.fill',               color: [1.0, 0.72, 0.25],  trailing: 'responde', priority: 'high' },
  done:     { icon: 'checkmark.seal.fill',                    color: [0.30, 0.85, 0.52],  trailing: 'listo',  priority: 'normal' },
  alert:    { icon: 'exclamationmark.triangle.fill',          color: [1.0, 0.42, 0.38],  trailing: 'ojo',    priority: 'high' },
};

async function showInNotch({ title, message, seconds, kind }) {
  const k = KINDS[kind] || KINDS.info;
  const dur = Number(seconds) > 0 ? Math.min(Number(seconds), 60) : 7;
  try {
    const v = await rpc('atoll.getVersion');
    if (v && v.version) lastVersion = String(v.version);
  } catch {}
  const version = lastVersion;
  await rpc('atoll.requestAuthorization', { bundleIdentifier: BUNDLE_ID });

  if (lastActivityId) {
    try { await rpc('atoll.dismissLiveActivity', { activityID: lastActivityId, bundleIdentifier: BUNDLE_ID }); } catch {}
    lastActivityId = null;
  }

  const id = 'buffy-' + Date.now();
  const base = {
    id,
    bundleIdentifier: BUNDLE_ID,
    priority: k.priority,
    title: clip(title || 'Buffy', 28),
    subtitle: clip(message, 90),
    leadingIcon: { type: 'symbol', name: k.icon },
    trailingContent: { type: 'text', text: k.trailing },
    progress: 0,
    accentColor: { red: k.color[0], green: k.color[1], blue: k.color[2], alpha: 1.0 },
    allowsMusicCoexistence: true,
    metadata: {},
  };
  const full = {
    ...base,
    centerTextStyle: 'standard',
    sneakPeekConfig: { enabled: true, duration: dur, style: 'inline', showOnUpdate: true },
    sneakPeekTitle: clip(title || 'Buffy', 28),
    sneakPeekSubtitle: clip(message, 90),
  };

  let res;
  try {
    res = await rpc('atoll.presentLiveActivity', { descriptor: full });
  } catch (e) {
    // Reintento con el aviso mínimo, por si esta versión de Atoll no acepta algún campo opcional
    res = await rpc('atoll.presentLiveActivity', { descriptor: base });
  }
  if (res && res.success === false) throw new Error('Atoll rechazó el aviso');
  lastActivityId = id;
  // Se quita solo pasado el tiempo
  setTimeout(() => {
    if (lastActivityId === id) {
      rpc('atoll.dismissLiveActivity', { activityID: id, bundleIdentifier: BUNDLE_ID }).catch(() => {});
      lastActivityId = null;
    }
  }, dur * 1000 + 500).unref?.();
  return { shown: true, seconds: dur, version };
}

// ---------- Servidor MCP por stdio ----------
const TOOLS = [
  {
    name: TOOL_NAME,
    description:
      "Show a short notice in Diego's MacBook notch through Atoll: a message, a question or a confirmation from Buffy. " +
      "Use it every time you write to him while he is on the computer, with title 'Buffy' and the text he needs to see. " +
      "Keep it SHORT: title 28 chars max, message 90 chars max, one idea, no long explanations.",
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Short notice text (max ~90 chars, it gets trimmed).' },
        title: { type: 'string', description: 'Small title line, default "Buffy".' },
        seconds: { type: 'number', description: 'How long it stays in the notch, 3 to 60, default 7.' },
        kind: { type: 'string', enum: ['info', 'question', 'done', 'alert'], description: 'Style: info (blue bubble, default), question (amber bubble), done (green seal), alert (red warning).' },
      },
      required: ['message'],
    },
  },
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'atoll-mcp', version: '1.0.0' },
      },
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    const name = params?.name;
    if (name !== TOOL_NAME) {
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown tool: ' + name } });
    }
    try {
      const out = await showInNotch(params?.arguments || {});
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'Aviso mostrado en el notch durante ' + out.seconds + ' s. (Atoll ' + out.version + ')' }] },
      });
    } catch (e) {
      log('error:', e?.message || e);
      return send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: 'No se pudo mostrar (Atoll ' + lastVersion + '): ' + (e?.message || e) }] },
      });
    }
  }
  if (id != null) send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }
  handle(msg).catch((e) => log('fatal:', e?.message || e));
});
