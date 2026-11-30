/**
 * Instance-side relay tunnel client (M3).
 *
 * Opens ONE outbound WebSocket to the relay
 * (wss://<relay>/relay/instance-tunnel?instanceToken=..&id=..&name=..) and
 * serves relay-forwarded HTTP requests against the LOCAL gateway
 * (http://127.0.0.1:<gatewayPort>). Wire protocol: docs/research/relay-protocol.md.
 *
 * The tunnel is transport only: device authentication happens inside the
 * gateway, never here. The relay forwards the client's Authorization header
 * verbatim (see protocol §6).
 */

import os from 'node:os';
import net from 'node:net';
import http from 'node:http';

const STREAM_LIMIT = 32;
const HOP_BY_HOP_RES = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'content-encoding',
]);

/** Sanitize an instance id / display name to ^[a-z0-9-]{1,64}$. */
function sanitizeName(value, fallback) {
  const cleaned = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || sanitizeName(String(fallback ?? 'dsh'), 'dsh');
}

function tunnelUrl(config, hostname) {
  const base = String(config.relay?.url ?? '').replace(/\/+$/, '');
  if (!base) throw new Error('relay.url is not configured');
  const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  const id = sanitizeName(config.relay?.instanceId, hostname);
  const name = sanitizeName(config.relay?.displayName, hostname);
  const params = new URLSearchParams({
    instanceToken: String(config.relay?.instanceToken ?? ''),
    id,
    name,
  });
  return `${wsBase}/relay/instance-tunnel?${params}`;
}

export function createTunnelClient(deps = {}) {
  const {
    config,
    targetPort,
    hostname = () => os.hostname(),
    wsCtor = globalThis.WebSocket,
    authority,
    writeStatus = () => {},
    log = console,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 30000,
    streamLimit = STREAM_LIMIT,
  } = deps;

  if (!config) throw new Error('config is required');
  if (!targetPort) throw new Error('targetPort is required');

  const inflight = new Map();
  const wsStreams = new Map(); // streamId -> raw socket to the gateway (WS upgrades)
  let ws = null;
  let stopped = false;
  let reconnectTimer = null;
  let backoffMs = reconnectBaseMs;
  let connectedSince = null;

  function status(connected, lastError = null) {
    try {
      writeStatus({
        connected,
        since: connected && connectedSince ? new Date(connectedSince).toISOString() : null,
        instanceId: config.relay?.instanceId ?? '',
        lastError,
      });
    } catch {
      /* status is best-effort */
    }
  }

  function send(frame) {
    if (ws && ws.readyState === 1 /* OPEN */) ws.send(JSON.stringify(frame));
  }

  /**
   * Serve a tunneled WebSocket upgrade: connect a RAW socket to the local
   * gateway, replay the client's upgrade request verbatim (the 101 response
   * bytes flow back through wdata frames to the client browser), then pipe
   * bytes in both directions. The relay is a byte pipe; the real handshake
   * happens between the browser and the dsh web app.
   */
  function handleWsReq(frame) {
    const id = frame.id;
    if(!validFrame(frame)||frame.method!=='GET'||wsStreams.has(id)||wsStreams.size>=streamLimit){send({v:1,t:'wend',id});return;}
    let socket;
    try {
      socket = net.connect(targetPort, '127.0.0.1');
    } catch (error) {
      send({ v: 1, t: 'wend', id });
      return;
    }
    wsStreams.set(id, { socket });

    socket.setNoDelay(true);
    socket.on('connect', () => {
      const lines = [`${frame.method ?? 'GET'} ${frame.url ?? '/'} HTTP/1.1`];
      for (const [key, value] of Object.entries(frame.headers ?? {})) {
        lines.push(`${key}: ${Array.isArray(value) ? value.join(', ') : value}`);
      }
      const head = frame.headBase64 ? Buffer.from(frame.headBase64, 'base64') : Buffer.alloc(0);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) socket.write(head);
    });
    socket.on('data', (chunk) => {
      send({ v: 1, t: 'wdata', id, bodyBase64: chunk.toString('base64') });
    });
    socket.on('error', () => {
      if (wsStreams.delete(id)) send({ v: 1, t: 'wend', id });
    });
    socket.on('close', () => {
      if (wsStreams.delete(id)) send({ v: 1, t: 'wend', id });
    });
  }

  function validFrame(frame) {
    return typeof frame.url==='string'&&frame.url.startsWith('/')&&!frame.url.startsWith('//')&&
      !/[\x00-\x20\x7f\\]/.test(frame.url)&&frame.headers?.host===authority;
  }

  function handleReq(frame) {
    const id=frame.id;
    if(!validFrame(frame)||inflight.has(id)||inflight.size>=streamLimit){
      send({v:1,t:'res',id,status:503,headers:{}});send({v:1,t:'end',id});return;
    }
    const headers={...frame.headers};
    const body=frame.bodyBase64?Buffer.from(frame.bodyBase64,'base64'):undefined;
    if(body)headers['content-length']=body.length;
    let started=false;
    const out=http.request({hostname:'127.0.0.1',port:targetPort,path:frame.url,method:frame.method,headers}, async res=>{
      started=true;
      const responseHeaders={};
      for(const [key,value] of Object.entries(res.headers)){
        if(!HOP_BY_HOP_RES.has(key)||key==='content-encoding')responseHeaders[key]=value;
      }
      send({v:1,t:'res',id,status:res.statusCode,headers:responseHeaders});
      try{for await(const chunk of res)send({v:1,t:'chunk',id,bodyBase64:chunk.toString('base64')});}
      catch{}finally{send({v:1,t:'end',id});inflight.delete(id);}
    });
    inflight.set(id,{abort:()=>out.destroy()});
    out.on('error',()=>{
      if(!started){send({v:1,t:'res',id,status:502,headers:{}});send({v:1,t:'end',id});}
      inflight.delete(id);
    });
    out.end(body);
  }
  function connect() {
    if (stopped) return;
    let url;
    try {
      url = tunnelUrl(config, hostname());
    } catch (error) {
      log.error(`[relay-tunnel] ${error.message}`);
      status(false, error.message);
      return;
    }
    log.log(`[relay-tunnel] connecting to ${url.replace(/instanceToken=[^&]+/, 'instanceToken=***')}`);
    try {
      ws = new wsCtor(url);
    } catch (error) {
      scheduleReconnect(`failed to construct WebSocket: ${error.message}`);
      return;
    }
    ws.addEventListener('open', () => {
      backoffMs = reconnectBaseMs;
      connectedSince = Date.now();
      status(true);
      log.log('[relay-tunnel] connected');
    });
    ws.addEventListener('message', (event) => {
      let frame;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return; // ignore malformed frames
      }
      if (!frame || frame.v !== 1 || !Number.isInteger(frame.id)) return;
      if (frame.t === 'req') {
        try{handleReq(frame);}catch{send({v:1,t:'res',id:frame.id,status:502,headers:{}});send({v:1,t:'end',id:frame.id});}
      } else if (frame.t === 'wreq') {
        handleWsReq(frame);
      } else if (frame.t === 'wdata') {
        const entry = wsStreams.get(frame.id);
        if (!entry) return;
        try {
          if (frame.bodyBase64) entry.socket.write(Buffer.from(frame.bodyBase64, 'base64'));
        } catch {
          /* socket gone */
        }
      } else if (frame.t === 'wend') {
        const entry = wsStreams.get(frame.id);
        if (!entry) return;
        wsStreams.delete(frame.id);
        try {
          entry.socket.destroy();
        } catch {
          /* already closed */
        }
      }
    });
    ws.addEventListener('close', (event) => {
      const wasConnected = connectedSince !== null;
      connectedSince = null;
      abortAll();
      status(false, 'connection closed');
      const code = event && typeof event.code === 'number' ? event.code : '?';
      const reason = event && event.reason ? String(event.reason) : '';
      log.log(`[relay-tunnel] disconnected (code=${code} reason=${JSON.stringify(reason)})`);
      scheduleReconnect('connection closed');
    });
    ws.addEventListener('error', (event) => {
      // close follows; nothing to do here beyond a log line
      const err = event && (event.error || event.message);
      log.error(`[relay-tunnel] websocket error: ${err ? String(err.message ?? err) : 'unknown'}`);
    });
  }

  function abortAll() {
    for (const controller of inflight.values()) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
    inflight.clear();
    for (const entry of wsStreams.values()) {
      try {
        entry.socket.destroy();
      } catch {
        /* ignore */
      }
    }
    wsStreams.clear();
  }

  function scheduleReconnect(reason) {
    if (stopped) return;
    if (reconnectTimer) return;
    log.log(`[relay-tunnel] reconnecting in ${backoffMs}ms (${reason})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      backoffMs = Math.min(backoffMs * 2, reconnectMaxMs);
      try {
        if (ws && ws.readyState !== 3 /* CLOSED */) ws.close();
      } catch {
        /* ignore */
      }
      connect();
    }, backoffMs);
    if (reconnectTimer.unref) reconnectTimer.unref();
  }

  function start() {
    connect();
    return {
      stop() {
        stopped = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        abortAll();
        try {
          if (ws && ws.readyState !== 3 /* CLOSED */) ws.close();
        } catch {
          /* ignore */
        }
        status(false, 'stopped');
      },
      get connected() {
        return connectedSince !== null;
      },
    };
  }

  return { start };
}

